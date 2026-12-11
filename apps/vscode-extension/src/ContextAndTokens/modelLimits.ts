import { knownContextTokens, probeContextLimit } from './ContextLimits';
import { AgentConfiguration } from '../Settings/config';

/** What Settings shows about the context size. */
export interface ContextSupport {
  /** The user's choice in vectra.contextTokens. */
  chosenTokens: number;
  /** What the model supports, when that can be found out. */
  modelTokens?: number;
  /** One sentence for the Settings panel. */
  summary: string;
}

/** How long to wait for a provider's model details before giving up. */
const LOOKUP_TIMEOUT_MS = 6_000;
/** A provider's answer per model, so Settings does not ask again every time it is drawn. */
const published = new Map<string, number | undefined>();

/** When a lookup last failed, so an offline computer is not made to wait on every redraw. */
const lastFailure = new Map<string, number>();
/** Wait this long after a failed lookup before trying again. */
const RETRY_AFTER_MS = 60_000;

/** Formats a number with thousands separators, for example 12,000. */
const withCommas = (value: number) => value.toLocaleString('en-US');

/**
 * What the selected model supports and what Vectra will actually send: the
 * smaller of the model's limit and the user's choice.
 *
 * A local model reports its own window. Claude and Gemini publish theirs
 * through their model APIs, which needs the saved API key. For other
 * providers the limit is unknown, and that is said rather than guessed.
 */
export async function describeContextSupport(config: AgentConfiguration, apiKey: () => Promise<string | undefined>): Promise<ContextSupport> {
  const chosenTokens = config.contextTokens;
  await probeContextLimit(config);
  const modelTokens = knownContextTokens(config) ?? await publishedContextTokens(config, apiKey);
  if (!modelTokens) {
    return { chosenTokens, summary: `Model limit unknown for this connection. Vectra will send up to ${withCommas(chosenTokens)} tokens.` };
  }
  const note = chosenTokens > modelTokens ? ' Your choice is larger than the model allows, so the model limit applies.' : '';
  return {
    chosenTokens,
    modelTokens,
    summary: `This model supports ${withCommas(modelTokens)} tokens. Vectra will send up to ${withCommas(Math.min(chosenTokens, modelTokens))}.${note}`
  };
}

/** The context window a cloud provider publishes for the selected model, if it publishes one. */
async function publishedContextTokens(config: AgentConfiguration, apiKey: () => Promise<string | undefined>): Promise<number | undefined> {
  if (!config.model || !['anthropic', 'gemini'].includes(config.provider)) return undefined;
  const cacheKey = `${config.provider}|${config.model}`;
  if (published.has(cacheKey)) return published.get(cacheKey);
  if (Date.now() - (lastFailure.get(cacheKey) ?? 0) < RETRY_AFTER_MS) return undefined;
  try {
    const key = await apiKey();
    if (!key) return undefined;
    const tokens = config.provider === 'anthropic'
      ? (await getJson(`${config.anthropicBaseUrl}/models/${encodeURIComponent(config.model)}`, { 'x-api-key': key, 'anthropic-version': '2023-06-01' })).max_input_tokens
      : (await getJson(`${config.geminiBaseUrl}/${config.model.startsWith('models/') ? config.model : `models/${config.model}`}`, { 'x-goog-api-key': key })).inputTokenLimit;
    const value = typeof tokens === 'number' && tokens > 0 ? tokens : undefined;
    published.set(cacheKey, value);
    return value;
  } catch {
    // Offline, or a model the provider does not list: unknown, and worth asking again later.
    lastFailure.set(cacheKey, Date.now());
    return undefined;
  }
}

/** Fetches a URL as JSON with a timeout, and throws when the server reports an error status. */
async function getJson(url: string, headers: Record<string, string>): Promise<Record<string, unknown>> {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return await response.json() as Record<string, unknown>;
}
