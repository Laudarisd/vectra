import { Attachment, ModelInfo, ProviderRequest, TextProvider } from '../SharedUtilities/types';
import { fetchJson } from '../SharedUtilities/http';

/** The part of OpenAI's reply we read: ready-made text, or output items that contain text. */
interface OpenAIResponse { output_text?: string; output?: Array<{ type?: string; content?: Array<{ type?: string; text?: string }> }> }
/** The shape of OpenAI's "list models" reply. */
interface OpenAIModelsResponse { data?: Array<{ id: string; owned_by?: string }> }

/** Sends prompts to OpenAI's models using an API key. */
export class OpenAIProvider implements TextProvider {
  /** Name Vectra uses to recognise this provider. */
  readonly id = 'openai' as const;
  /** Remembers the API key and the server address to send requests to. */
  constructor(private readonly apiKey: string, private readonly baseUrl: string) {}

  /** Sends one prompt (plus any attachments) and returns the model's text answer. */
  async complete(request: ProviderRequest): Promise<string> {
    // Start the user message with the prompt text, then add each attachment after it.
    const content: Array<Record<string, unknown>> = [{ type: 'input_text', text: request.userPrompt }];
    for (const file of request.attachments ?? []) appendOpenAIAttachment(content, file);
    // Post the request to the Responses API.
    const data = await fetchJson<OpenAIResponse>(`${this.baseUrl}/responses`, {
      method: 'POST', headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: request.model, instructions: request.systemPrompt, input: [{ role: 'user', content }] }), signal: request.signal
    });
    // Pull the text out of the reply and fail clearly if there was none.
    const text = extractOpenAIText(data); if (!text) throw new Error('OpenAI returned no text output.'); return text;
  }
  /** Asks OpenAI which models this API key can use, sorted by name. */
  async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    const data = await fetchJson<OpenAIModelsResponse>(`${this.baseUrl}/models`, { headers: { Authorization: `Bearer ${this.apiKey}` }, signal });
    return (data.data ?? []).map((m)=>({id:m.id,detail:m.owned_by})).sort((a,b)=>a.id.localeCompare(b.id));
  }
  /** Checks the key and address work by listing models, without generating a reply. */
  async testConnection(signal?: AbortSignal): Promise<string> { const models=await this.listModels(signal); return `Connected to OpenAI. ${models.length} model(s) available.`; }
}
/** Adds one attachment to the message; a PDF is sent as a file and also as extracted text when available. */
function appendOpenAIAttachment(content: Array<Record<string, unknown>>, file: Attachment): void {
  if ((file.kind === 'text' || file.kind === 'document') && file.text) content.push({ type:'input_text', text:`\n[Attachment: ${file.name}]\n${file.text}` });
  else if (file.kind === 'image' && file.base64) content.push({ type:'input_image', image_url:`data:${file.mime};base64,${file.base64}`, detail:'auto' });
  else if (file.kind === 'pdf' && file.base64) content.push({ type:'input_file', filename:file.name, file_data:`data:${file.mime};base64,${file.base64}` });
  if (file.kind === 'pdf' && file.text) content.push({ type:'input_text', text:`\n[Extracted PDF text fallback: ${file.name}]\n${file.text}` });
}
/** Returns the reply's text, using the ready-made field or else joining the text pieces in the output. */
function extractOpenAIText(data: OpenAIResponse): string { if(data.output_text?.trim()) return data.output_text.trim(); const p:string[]=[]; for(const i of data.output??[]) for(const c of i.content??[]) if((c.type==='output_text'||c.type==='text')&&c.text)p.push(c.text); return p.join('\n').trim(); }
