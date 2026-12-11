import { ModelInfo, NativeToolCall, NativeToolRequest, NativeToolResult, ProviderRequest, TextProvider } from '../SharedUtilities/types';
import { fetchJson } from '../SharedUtilities/http';
import { OpenAICompatibleProvider } from './OpenAICompatibleProvider';

/** Talks to the llama.cpp server that runs a model on this computer. */
export class LlamaCppProvider implements TextProvider {
  /** Name Vectra uses to recognise this provider. */
  readonly id = 'llamaCpp' as const;
  /** llama.cpp speaks the OpenAI-style API, so plain requests are handed to that provider. */
  private readonly delegate: OpenAICompatibleProvider;
  /** Set once the server shows it cannot do tool calling, so later requests skip the attempt. */
  private nativeToolsUnavailable = false;
  /** Remembers the server address and how long to wait for a reply (one hour by default). */
  constructor(private readonly baseUrl: string, private readonly timeoutMs = 3_600_000) { this.delegate = new OpenAICompatibleProvider(baseUrl, undefined, true, timeoutMs); }
  /** Sends one prompt and returns the model's text answer. */
  complete(request: ProviderRequest): Promise<string> { return this.delegate.complete(request); }
  /** Sends a conversation plus a list of tools, and returns the reply and any tools the model wants run. */
  async completeWithTools(request: NativeToolRequest): Promise<NativeToolResult> {
    // Fail fast if an earlier request already showed tool calling does not work here.
    if (this.nativeToolsUnavailable) throw new Error('NATIVE_TOOL_CALLING_UNSUPPORTED: disabled after an incompatible response.');
    // Convert Vectra's message format into the field names the OpenAI-style API uses.
    const messages = request.messages.map((message) => ({
      role: message.role,
      content: message.content,
      ...(message.toolCallId ? { tool_call_id: message.toolCallId } : {}),
      ...(message.toolCalls?.length ? { tool_calls: message.toolCalls.map(openAiToolCall) } : {})
    }));
    // Build the request: the messages, the tools on offer, and a low temperature for steady output.
    const body = {
      model: request.model,
      messages,
      tools: request.tools.map((item) => ({
        type: 'function',
        function: { name: item.name, description: item.description ?? '', parameters: item.parameters }
      })),
      tool_choice: 'auto',
      temperature: 0.2,
      cache_prompt: true,
      stream: false
    };
    // Send it and read back the assistant's text and requested tool calls.
    try {
      const data = await fetchJson<NativeChatResponse>(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: request.signal
      }, this.timeoutMs);
      const message = data.choices?.[0]?.message;
      if (!message) throw new Error('llama.cpp returned no assistant message.');
      return { text: message.content?.trim() ?? '', toolCalls: parseToolCalls(message.tool_calls ?? []) };
    } catch (error) {
      // Errors that look like "this server or model cannot do tool calls" switch the feature off.
      const detail = error instanceof Error ? error.message : String(error);
      if (/HTTP (400|404|422)|tool.?call|chat template|jinja/i.test(detail)) {
        this.nativeToolsUnavailable = true;
        throw new Error(`NATIVE_TOOL_CALLING_UNSUPPORTED: ${detail}`);
      }
      throw error;
    }
  }
  /** Asks the local server which models it has loaded. */
  listModels(signal?: AbortSignal): Promise<ModelInfo[]> { return this.delegate.listModels(signal); }
  /** Checks the local server is reachable by listing its models. */
  async testConnection(signal?: AbortSignal): Promise<string> {
    const models = await this.listModels(signal);
    return `Connected to local llama.cpp. ${models.length || 1} model(s) available.`;
  }
}

/** The part of the chat reply we read: the assistant message and its tool calls. */
interface NativeChatResponse {
  choices?: Array<{ message?: { content?: string | null; tool_calls?: unknown[] } }>;
}

/** Converts one of Vectra's tool calls into the OpenAI-style shape, with arguments as JSON text. */
function openAiToolCall(call: NativeToolCall): Record<string, unknown> {
  return { id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } };
}

/** Reads the model's tool calls, skipping malformed ones and tolerating arguments sent as text or objects. */
function parseToolCalls(values: unknown[]): NativeToolCall[] {
  const calls: NativeToolCall[] = [];
  for (const value of values) {
    if (!value || typeof value !== 'object') continue;
    const record = value as { id?: string; function?: { name?: string; arguments?: unknown } };
    const name = record.function?.name;
    if (!name) continue;
    let args: Record<string, unknown> = {};
    const raw = record.function?.arguments;
    if (typeof raw === 'string') {
      try { args = JSON.parse(raw) as Record<string, unknown>; } catch { args = {}; }
    } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) args = raw as Record<string, unknown>;
    calls.push({ id: record.id ?? `call-${Date.now()}-${calls.length}`, name, args });
  }
  return calls;
}
