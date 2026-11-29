import { ChatGPTAuthManager } from '../auth/chatgpt';
import { Attachment, ModelInfo, ProviderRequest, TextProvider } from '../types';

interface ChatGPTModelRecord { id?: string; slug?: string; name?: string; display_name?: string; visibility?: string }
interface ChatGPTModelsResponse { models?: ChatGPTModelRecord[]; data?: ChatGPTModelRecord[] }

export class ChatGPTProvider implements TextProvider {
  readonly id = 'chatgpt' as const;
  constructor(private readonly auth: ChatGPTAuthManager) {}

  async complete(request: ProviderRequest): Promise<string> {
    const token = await this.auth.accessToken();
    const content: Array<Record<string, unknown>> = [{ type: 'input_text', text: request.userPrompt }];
    for (const file of request.attachments ?? []) appendAttachment(content, file);
    const response = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: request.model,
        instructions: request.systemPrompt,
        input: [{ role: 'user', content }],
        store: false,
        stream: true
      }),
      signal: request.signal
    });
    if (!response.ok) throw new Error(await responseError(response));
    if (!response.body) throw new Error('ChatGPT returned no response stream.');
    return consumeResponseStream(response.body, request.onDelta);
  }

  async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    const token = await this.auth.accessToken();
    const response = await fetch('https://api.openai.com/v1/models', { headers: { Authorization: `Bearer ${token}` }, signal });
    if (!response.ok) throw new Error(await responseError(response));
    const data = await response.json() as ChatGPTModelsResponse;
    return (data.models ?? data.data ?? [])
      .filter((model) => model.visibility !== 'hidden' && (model.slug || model.id))
      .map((model) => ({
        id: (model.slug || model.id)!,
        label: model.display_name || model.name || model.slug || model.id
      }));
  }

  async testConnection(signal?: AbortSignal): Promise<string> {
    const models = await this.listModels(signal);
    return `Connected to ChatGPT. ${models.length} model(s) available.`;
  }
}

async function consumeResponseStream(stream: ReadableStream<Uint8Array>, onDelta?: (delta: string) => void): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let output = '';
  while (true) {
    const { done, value } = await reader.read();
    buffer += decoder.decode(value, { stream: !done });
    const events = buffer.split('\n\n');
    buffer = events.pop() || '';
    for (const event of events) {
      const dataLine = event.split('\n').find((line) => line.startsWith('data:'));
      if (!dataLine) continue;
      const raw = dataLine.slice(5).trim();
      if (!raw || raw === '[DONE]') continue;
      let payload: { type?: string; delta?: string; error?: { message?: string }; response?: { error?: { message?: string } } };
      try { payload = JSON.parse(raw) as typeof payload; } catch { continue; }
      if (payload.type === 'response.output_text.delta' && payload.delta) {
        output += payload.delta;
        onDelta?.(payload.delta);
      } else if (payload.type === 'response.failed' || payload.type === 'error') {
        throw new Error(payload.response?.error?.message || payload.error?.message || 'ChatGPT could not complete the request.');
      }
    }
    if (done) break;
  }
  if (!output.trim()) throw new Error('ChatGPT returned no text output.');
  return output.trim();
}

function appendAttachment(content: Array<Record<string, unknown>>, file: Attachment): void {
  if ((file.kind === 'text' || file.kind === 'document') && file.text) content.push({ type: 'input_text', text: `\n[Attachment: ${file.name}]\n${file.text}` });
  else if (file.kind === 'image' && file.base64) content.push({ type: 'input_image', image_url: `data:${file.mime};base64,${file.base64}`, detail: 'auto' });
  else if (file.kind === 'pdf' && file.base64) content.push({ type: 'input_file', filename: file.name, file_data: `data:${file.mime};base64,${file.base64}` });
  if (file.kind === 'pdf' && file.text) content.push({ type: 'input_text', text: `\n[Extracted PDF text fallback: ${file.name}]\n${file.text}` });
}

async function responseError(response: Response): Promise<string> {
  const text = await response.text();
  try {
    const data = JSON.parse(text) as { error?: { message?: string; code?: string }; detail?: string };
    const code = data.error?.code ? ` (${data.error.code})` : '';
    return `${data.error?.message || data.detail || `ChatGPT returned HTTP ${response.status}`}${code}`;
  } catch { return `ChatGPT returned HTTP ${response.status}.`; }
}
