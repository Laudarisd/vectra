import { ModelInfo, ProviderRequest, TextProvider } from '../SharedUtilities/types';
import { AGENT_ENVELOPE_SCHEMA } from '../AgentManagement/protocol';
import { fetchJson, streamNdjson } from '../SharedUtilities/http';

/** The part of Ollama's chat reply we read: the message text. */
interface OllamaChatResponse {
  message?: { content?: string };
}

/** Ollama's list of installed models, with size and family details for each. */
interface OllamaTagsResponse {
  models?: Array<{
    name: string;
    model?: string;
    size?: number;
    details?: { parameter_size?: string; quantization_level?: string; family?: string };
  }>;
}

/** Upper bound on a conversational reply, so a greeting cannot become an essay. */
const BRIEF_REPLY_TOKENS = 512;

/** Talks to an Ollama server, which runs models on this computer. */
export class OllamaProvider implements TextProvider {
  /** Name Vectra uses to recognise this provider. */
  readonly id = 'ollama' as const;

  /** Remembers the server address, CPU/GPU choice, context size, and how long to wait for replies. */
  constructor(
    private readonly baseUrl: string,
    private readonly deviceMode: 'auto' | 'gpu' | 'cpu' = 'auto',
    private readonly contextSize = 8192,
    private readonly timeoutMs = 3_600_000
  ) {}

  /** Sends one prompt and returns the answer, streaming it live for conversational replies. */
  async complete(request: ProviderRequest): Promise<string> {
    // Model settings for this request: context size, CPU-only mode, and a cap on quick replies.
    const options: Record<string, unknown> = {
      // Ollama silently truncates context to a small default (often 2K-4K)
      // unless told otherwise, which is a frequent cause of degraded answers
      // and mid-conversation "forgetting" on local models.
      num_ctx: this.contextSize,
      ...(this.deviceMode === 'cpu' ? { num_gpu: 0 } : {}),
      // Small talk gets a short leash so a thinking-capable model cannot turn
      // "hello" into a page of prose.
      ...(request.reasoning === 'minimal' ? { num_predict: BRIEF_REPLY_TOKENS } : {})
    };
    // The request itself: system and user messages plus the options built above.
    const body = {
      model: request.model,
      messages: [
        { role: 'system', content: request.systemPrompt },
        { role: 'user', content: request.userPrompt }
      ],
      // Long enough to avoid a reload between turns of one working session,
      // short enough that an unused model stops holding RAM/VRAM.
      keep_alive: '10m',
      options,
      // Ollama's own switch for models that support extended reasoning.
      ...(request.reasoning === 'minimal' ? { think: false } : {}),
      // Conversational turns must not be forced into the tool envelope.
      ...(request.structured === false ? {} : { format: AGENT_ENVELOPE_SCHEMA })
    };

    // Free-form replies with a listener are streamed so the user sees text as it is written.
    if (request.structured === false && request.onDelta) {
      const text = await streamNdjson(`${this.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, stream: true }),
        signal: request.signal
      }, { onDelta: request.onDelta, onThinking: request.onThinking, idleTimeoutMs: this.timeoutMs, signal: request.signal });
      if (!text.trim()) throw new Error('Ollama returned no text output.');
      return text.trim();
    }

    // Everything else waits for the whole reply in one piece.
    const data = await fetchJson<OllamaChatResponse>(`${this.baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, stream: false }),
      signal: request.signal
    }, this.timeoutMs);
    const text = data.message?.content?.trim();
    if (!text) {
      throw new Error('Ollama returned no text output.');
    }
    return text;
  }

  /** Lists the installed models with a short description (family, size, compression level). */
  async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    const data = await fetchJson<OllamaTagsResponse>(`${this.baseUrl}/api/tags`, { signal }, this.timeoutMs);
    return (data.models ?? []).map((model) => {
      const detailParts = [
        model.details?.family,
        model.details?.parameter_size,
        model.details?.quantization_level,
        model.size ? formatBytes(model.size) : undefined
      ].filter(Boolean);
      return { id: model.name, detail: detailParts.join(' · ') };
    });
  }

  /** Checks the Ollama server is reachable by listing its models. */
  async testConnection(signal?: AbortSignal): Promise<string> {
    const models = await this.listModels(signal);
    return `Connected to Ollama. ${models.length} local model(s) available.`;
  }
}

/** Shows a file size in gibibytes, e.g. "4.7 GiB". */
function formatBytes(bytes: number): string {
  const gib = bytes / 1024 / 1024 / 1024;
  return `${gib.toFixed(gib >= 10 ? 0 : 1)} GiB`;
}
