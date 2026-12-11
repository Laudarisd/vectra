import { ChatGPTAuthManager } from '../ChatGPTSignIn';
import { Attachment, ModelInfo, ProviderRequest, TextProvider } from '../SharedUtilities/types';

/** One model as the ChatGPT catalog describes it; the catalog names the same thing in several ways. */
interface ChatGPTModelRecord { id?: string; slug?: string; name?: string; display_name?: string; visibility?: string }
/** The "list models" reply, which may put the list under either `models` or `data`. */
interface ChatGPTModelsResponse { models?: ChatGPTModelRecord[]; data?: ChatGPTModelRecord[] }

// Pick an economical default from the account’s catalog, since available models vary by plan.
export function preferredChatGPTModel(models: ModelInfo[]): ModelInfo | undefined {
  // Use names as a rough guide: smaller models come first and premium models come last.
  const rank = (model: ModelInfo): number => {
    const name = `${model.id} ${model.label ?? ''}`.toLowerCase();
    if (name.includes('luna') || name.includes('mini') || name.includes('nano')) return 0;
    if (name.includes('terra') || name.includes('haiku')) return 1;
    if (name.includes('sol') || name.includes('sonnet')) return 2;
    if (name.includes('astra') || name.includes('opus') || name.includes('pro')) return 4;
    // Put unfamiliar names ahead of models recognized as premium.
    return 3;
  };

  // Keep models in catalog order when they have the same rank.
  return models
    .map((model, index) => ({ model, index, rank: rank(model) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)[0]?.model;
}

/** Sends prompts to OpenAI using the user's ChatGPT sign-in instead of an API key. */
export class ChatGPTProvider implements TextProvider {
  /** Name Vectra uses to recognise this provider. */
  readonly id = 'chatgpt' as const;
  /** Keeps the sign-in manager, which supplies a fresh access token for every request. */
  constructor(private readonly auth: ChatGPTAuthManager) {}

  /** Sends one prompt and returns the full answer, reporting each piece of text as it arrives. */
  async complete(request: ProviderRequest): Promise<string> {
    const token = await this.auth.accessToken();
    // Send the prompt and its attachments together in one user message.
    const content: Array<Record<string, unknown>> = [{ type: 'input_text', text: request.userPrompt }];
    for (const file of request.attachments ?? []) appendAttachment(content, file);
    const response = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: request.model,
        instructions: request.systemPrompt,
        input: [{ role: 'user', content }],
        // Ask the API not to save this response for later retrieval.
        store: false,
        stream: true
      }),
      // Let the caller cancel both the request and any reply still streaming.
      signal: request.signal
    });
    // Stop on an error status or a missing stream, otherwise read the streamed answer.
    if (!response.ok) throw new Error(await responseError(response));
    if (!response.body) throw new Error('ChatGPT returned no response stream.');
    return consumeResponseStream(response.body, request.onDelta);
  }

  /** Asks which models the signed-in account can use. */
  async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    const token = await this.auth.accessToken();
    const response = await fetch('https://api.openai.com/v1/models', { headers: { Authorization: `Bearer ${token}` }, signal });
    if (!response.ok) throw new Error(await responseError(response));
    const data = await response.json() as ChatGPTModelsResponse;
    // Accept either list format and skip hidden models or models without an identifier.
    return (data.models ?? data.data ?? [])
      .filter((model) => model.visibility !== 'hidden' && (model.slug || model.id))
      .map((model) => ({
        id: (model.slug || model.id)!,
        // Prefer a human-readable name, but show the identifier if no name is provided.
        label: model.display_name || model.name || model.slug || model.id
      }));
  }

  /** Confirms the sign-in works and reports how many models are available. */
  async testConnection(signal?: AbortSignal): Promise<string> {
    // Check that the account can list models without asking ChatGPT to generate a reply.
    const models = await this.listModels(signal);
    return `Connected to ChatGPT. ${models.length} model(s) available.`;
  }
}

/** Reads a streamed reply event by event and returns the complete answer text. */
async function consumeResponseStream(stream: ReadableStream<Uint8Array>, onDelta?: (delta: string) => void): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let output = '';
  let completed = false;
  // Handles one server event: adds new text, notes completion, or raises a reported error.
  const consumeEvent = (event: string): void => {
    // An event can span several "data:" lines; join them back into one payload.
    const raw = event
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n')
      .trim();
    if (!raw) return;
    if (raw === '[DONE]') {
      completed = true;
      return;
    }
    // Skip payloads that are not valid JSON, then act on the event type.
    let payload: { type?: string; delta?: string; error?: { message?: string; code?: string }; response?: { error?: { message?: string; code?: string } } };
    try { payload = JSON.parse(raw) as typeof payload; } catch { return; }
    if (payload.type === 'response.output_text.delta' && payload.delta) {
      output += payload.delta;
      onDelta?.(payload.delta);
    } else if (payload.type === 'response.completed') {
      completed = true;
    } else if (payload.type === 'response.failed' || payload.type === 'error') {
      throw new Error(chatGPTErrorMessage(payload.response?.error || payload.error));
    }
  };
  // Read the stream chunk by chunk until the server closes it.
  while (true) {
    const { done, value } = await reader.read();
    // Keep partial characters between reads so split UTF-8 characters decode correctly.
    buffer += decoder.decode(value, { stream: !done }).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    // SSE blank lines separate events; keep an unfinished event across chunks.
    const events = buffer.split(/\n\n+/);
    buffer = events.pop() || '';
    for (const event of events) consumeEvent(event);
    if (done) break;
  }
  // Handle a last event that arrived without a trailing blank line.
  if (buffer.trim()) consumeEvent(buffer);
  // A reply with only spaces or line breaks still counts as empty.
  if (!output.trim()) throw new Error('ChatGPT returned no text output.');
  // A stream that stopped early is treated as a failure, not as a finished answer.
  if (!completed) throw new Error('ChatGPT connection ended before the response completed. Please retry; partial output was not accepted as final.');
  return output.trim();
}

/** Adds one attachment to the message in the form the Responses API expects. */
function appendAttachment(content: Array<Record<string, unknown>>, file: Attachment): void {
  // Send document text directly and use file data for images and PDFs.
  if ((file.kind === 'text' || file.kind === 'document') && file.text) content.push({ type: 'input_text', text: `\n[Attachment: ${file.name}]\n${file.text}` });
  else if (file.kind === 'image' && file.base64) content.push({ type: 'input_image', image_url: `data:${file.mime};base64,${file.base64}`, detail: 'auto' });
  else if (file.kind === 'pdf' && file.base64) content.push({ type: 'input_file', filename: file.name, file_data: `data:${file.mime};base64,${file.base64}` });
  // Include extracted PDF text when available, even if the PDF itself was sent.
  if (file.kind === 'pdf' && file.text) content.push({ type: 'input_text', text: `\n[Extracted PDF text fallback: ${file.name}]\n${file.text}` });
}

/** Turns a failed HTTP response into a message that can be shown to the user. */
async function responseError(response: Response): Promise<string> {
  const text = await response.text();
  // Use the API’s error details when available; otherwise show the HTTP status.
  try {
    const data = JSON.parse(text) as { error?: { message?: string; code?: string }; detail?: string };
    return data.error ? chatGPTErrorMessage(data.error) : (data.detail || `ChatGPT returned HTTP ${response.status}.`);
  } catch { return `ChatGPT returned HTTP ${response.status}.`; }
}

/** Rewrites known ChatGPT error codes as friendly text and passes other errors through. */
function chatGPTErrorMessage(error?: { message?: string; code?: string }): string {
  // Give users a clear next step when ChatGPT reports a usage issue.
  if (error?.code === 'subscription_sharing_usage_limit_exceeded') {
    return 'Your included ChatGPT usage limit has been reached. Vectra will not purchase credits automatically. Check ChatGPT Settings → Usage for the limit and reset time.';
  }
  if (error?.code === 'subscription_sharing_usage_unavailable') {
    return 'ChatGPT could not check your included usage right now. Please try again shortly.';
  }
  // Keep the API error code in the message so it can help with troubleshooting.
  const code = error?.code ? ` (${error.code})` : '';
  return `${error?.message || 'ChatGPT could not complete the request.'}${code}`;
}
