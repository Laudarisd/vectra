import { AgentConfiguration } from '../Settings/config';
import { estimateContextCharBudget } from '../SharedUtilities/text';

/**
 * The Vectra Agent's fixed prompt (its instructions, built-in tools and the
 * subagent roster) is about 10,800 tokens before the user's task is added, and
 * it needs room to answer. Below this size a model runs the compact loop.
 */
export const VECTRA_AGENT_MIN_CONTEXT_TOKENS = 12_000;

/**
 * Even the compact loop sends about 4,000 tokens of instructions and tool
 * descriptions before the user's task, and the model needs room to answer.
 * Below this size Vectra answers without tools instead (see tooSmallForTools).
 */
export const COMPACT_LOOP_MIN_CONTEXT_TOKENS = 6_000;

/** Formats a number with thousands separators, for example 12,000. */
const withCommas = (value: number) => value.toLocaleString('en-US');

/**
 * A server's "prompt too long" error in plain words, or undefined for any
 * other error. The raw message is a line of JSON that means nothing to most users.
 */
export function explainContextOverflow(error: unknown): string | undefined {
  if (!isContextOverflow(error)) return undefined;
  const message = error instanceof Error ? error.message : String(error);
  const size = Number(/"n_ctx"\s*:\s*(\d+)/.exec(message)?.[1]);
  const needed = Number(/"n_prompt_tokens"\s*:\s*(\d+)/.exec(message)?.[1]);
  if (!size) return 'The request was larger than this model can read at once. Use a model with a larger context window, or shorten the request.';
  return `The request needed ${needed ? withCommas(needed) : 'more'} tokens, but this model can only read ${withCommas(size)} at a time. ` +
    'Start a new chat, attach fewer or smaller files, or use a model with a larger context window.';
}

/** True when a model server rejected a request because it was longer than the model can read. */
export function isContextOverflow(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /exceed_context_size_error|exceeds the available context size/i.test(message);
}

/** Context sizes reported by a server in its own "prompt too long" error, per connection. */
const learned = new Map<string, number>();

/** When each connection was last asked for its context size, so a silent server is not asked on every request. */
const lastProbe = new Map<string, number>();
/** Wait this long before asking the same server for its context size again. */
const PROBE_AGAIN_AFTER_MS = 30_000;

/** Identifies one model connection, so a size learned for one is never used for another. */
const connectionKey = (config: AgentConfiguration) =>
  `${config.provider}|${config.model}|${config.openaiCompatibleBaseUrl}|${config.provider === 'llamaCpp' ? `${config.localModelPath}|${config.llamaCppPort}` : ''}`;

/**
 * Records the context size a server names when it rejects a prompt as too
 * long (llama.cpp: `"n_ctx":8192`), which is the only way to know it for a
 * server Vectra did not start itself. Returns the size when the error was one.
 */
export function learnContextLimit(config: AgentConfiguration, error: unknown): number | undefined {
  const message = error instanceof Error ? error.message : String(error);
  const size = Number(/exceed_context_size_error[\s\S]*?"n_ctx"\s*:\s*(\d+)|"n_ctx"\s*:\s*(\d+)[\s\S]*?exceed_context_size_error/.exec(message)?.slice(1).find(Boolean));
  if (!Number.isFinite(size) || size <= 0) return undefined;
  learned.set(connectionKey(config), size);
  return size;
}

/**
 * Asks a model server on this computer for its context size before the first
 * call (llama.cpp reports it at /props), so a run is sized correctly from the
 * start instead of learning the limit from a rejected request.
 */
export async function probeContextLimit(config: AgentConfiguration): Promise<void> {
  if (!['openaiCompatible', 'llamaCpp'].includes(config.provider) || learned.has(connectionKey(config))) return;
  // A server that did not answer is not asked again for a while.
  const key = connectionKey(config);
  if (Date.now() - (lastProbe.get(key) ?? 0) < PROBE_AGAIN_AFTER_MS) return;
  lastProbe.set(key, Date.now());
  try {
    // Vectra's own llama.cpp server is asked too: llama.cpp caps the window at what the
    // model was trained with, which can be far below the size Vectra requested.
    const server = new URL(config.provider === 'llamaCpp' ? `http://127.0.0.1:${config.llamaCppPort}` : config.openaiCompatibleBaseUrl);
    if (!['localhost', '127.0.0.1', '[::1]'].includes(server.hostname)) return;
    const response = await fetch(`${server.origin}/props`, { signal: AbortSignal.timeout(1_500) });
    const size = Number((await response.json() as { default_generation_settings?: { n_ctx?: number } })?.default_generation_settings?.n_ctx);
    if (Number.isFinite(size) && size > 0) learned.set(connectionKey(config), size);
  } catch {
    // Not a llama.cpp server, or not reachable: its first error will teach the limit instead.
  }
}

/** The model's context size in tokens when Vectra knows it: set by the user for a local model, or learned from the server. */
export function knownContextTokens(config: AgentConfiguration): number | undefined {
  const fromServer = learned.get(connectionKey(config));
  if (fromServer) return fromServer;
  if (config.provider === 'llamaCpp') return config.llamaCppContextSize;
  if (config.provider === 'ollama') return config.ollamaContextSize;
  return undefined;
}

/** True when the model is known to be too small to hold the Vectra Agent's own prompt. */
export function tooSmallForVectraAgent(config: AgentConfiguration): boolean {
  const tokens = knownContextTokens(config);
  return tokens !== undefined && tokens < VECTRA_AGENT_MIN_CONTEXT_TOKENS;
}

/** True when the model is known to be too small for even the compact loop's instructions and tools. */
export function tooSmallForTools(config: AgentConfiguration): boolean {
  const tokens = knownContextTokens(config);
  return tokens !== undefined && tokens < COMPACT_LOOP_MIN_CONTEXT_TOKENS;
}

/** A rough average for mixed prose and code; exact counts differ by model. */
const CHARACTERS_PER_TOKEN = 3;
/** Used when the user has not chosen a context size. */
const DEFAULT_CONTEXT_TOKENS = 200_000;

/**
 * How many characters of task, files and history fit in one prompt: the
 * user's choice in vectra.contextTokens, cut down to the model's own window
 * when that is known. A local server rejects an oversized request outright
 * instead of trimming it, so its limit always wins over a larger choice.
 */
export function promptCharBudget(config: AgentConfiguration): number {
  const chosen = config.contextTokens || DEFAULT_CONTEXT_TOKENS;
  const known = knownContextTokens(config);
  return known ? estimateContextCharBudget(Math.min(known, chosen), chosen * CHARACTERS_PER_TOKEN) : chosen * CHARACTERS_PER_TOKEN;
}

/** The share of a small window a tool-free request may fill; the rest is left for the answer. */
const DIRECT_ANSWER_PROMPT_SHARE = 0.6;
/** The most text a tool-free request ever needs, whatever the window. */
const DIRECT_ANSWER_MAX_CHARACTERS = 24_000;

/** How many characters a tool-free request may use beside its system prompt, sized to the model's window. */
export function directAnswerCharBudget(config: AgentConfiguration, systemPromptCharacters: number): number {
  const known = knownContextTokens(config);
  if (!known) return DIRECT_ANSWER_MAX_CHARACTERS;
  const room = Math.floor(known * CHARACTERS_PER_TOKEN * DIRECT_ANSWER_PROMPT_SHARE) - systemPromptCharacters;
  return Math.max(300, Math.min(DIRECT_ANSWER_MAX_CHARACTERS, room));
}
