// Beginner guide: Knows how much context the current model really has, so Vectra never sends a prompt that cannot fit.
import { AgentConfiguration } from '../utils/config';
import { estimateContextCharBudget } from '../utils/text';

/**
 * The Vectra Agent's fixed prompt (its instructions, built-in tools and the
 * subagent roster) is about 10,800 tokens before the user's task is added, and
 * it needs room to answer. Below this size a model runs the compact loop.
 */
export const VECTRA_AGENT_MIN_CONTEXT_TOKENS = 12_000;

/** Context sizes reported by a server in its own "prompt too long" error, per connection. */
const learned = new Map<string, number>();

const connectionKey = (config: AgentConfiguration) => `${config.provider}|${config.model}|${config.openaiCompatibleBaseUrl}`;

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
  if (config.provider !== 'openaiCompatible' || learned.has(connectionKey(config))) return;
  try {
    const server = new URL(config.openaiCompatibleBaseUrl);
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

/**
 * How many characters of task, files and history fit in one prompt. Cloud
 * models advertise very large windows, so the configured maximum applies;
 * a model with a known, smaller window gets a budget cut to fit it, because
 * a local server rejects an oversized request outright instead of trimming it.
 */
export function promptCharBudget(config: AgentConfiguration): number {
  const tokens = knownContextTokens(config);
  return tokens ? estimateContextCharBudget(tokens, config.maxContextCharacters) : config.maxContextCharacters;
}
