/** Claude's standard context window, used as the default choice. */
export const DEFAULT_CONTEXT_TOKENS = 200_000;
/** Claude's per-file upload limit in megabytes, used as the default choice. */
export const DEFAULT_UPLOAD_MEGABYTES = 30;
/** The setting accepts anything from a tiny local model to the largest windows offered today. */
export const MIN_CONTEXT_TOKENS = 2_000;
/** The largest context size the setting accepts. */
export const MAX_CONTEXT_TOKENS = 2_000_000;

/** A rough average for mixed prose and code. Exact counts differ by model. */
const CHARACTERS_PER_TOKEN = 3;
/** A local server rejects an oversized request outright, so a share of its window is kept free for the reply. */
const LOCAL_PROMPT_SHARE = 0.65;
/** Characters-per-token estimate used when sizing a request for a local model. */
export const LOCAL_CHARACTERS_PER_TOKEN = 3.3;
/** Give up on a provider's limits lookup after six seconds. */
const LOOKUP_TIMEOUT_MS = 6_000;

/** The user's chosen context size, kept inside the supported range. */
export function chosenContextTokens(value) {
  const tokens = Math.floor(Number(value));
  if (!Number.isFinite(tokens) || tokens <= 0) return DEFAULT_CONTEXT_TOKENS;
  return Math.min(MAX_CONTEXT_TOKENS, Math.max(MIN_CONTEXT_TOKENS, tokens));
}

/**
 * How many characters of conversation and documents fit in one request.
 * @param {number} chosenTokens what the user picked in Settings
 * @param {number} modelTokens the model's own window when it must be respected exactly (a local server), else 0
 */
export function contextCharacterBudget(chosenTokens, modelTokens = 0) {
  if (modelTokens > 0) {
    // No minimum here: a floor would ask a tiny model to read more than it can hold.
    return Math.floor(Math.min(modelTokens, chosenTokens) * LOCAL_CHARACTERS_PER_TOKEN * LOCAL_PROMPT_SHARE);
  }
  return Math.max(4_000, chosenTokens * CHARACTERS_PER_TOKEN);
}

/**
 * Looks up what a model supports. Resolves to
 * `{ contextTokens, outputTokens, source }`; a number is null when the
 * provider does not publish it, and `source` says where the answer came from
 * in words that can be shown to the user.
 */
export async function lookUpModelLimits({ provider, apiKey = '', baseUrl = '', model = '', localContextTokens = 0, timeoutMs = LOOKUP_TIMEOUT_MS }) {
  const unknown = (source) => ({ contextTokens: null, outputTokens: null, source });
  try {
    if (provider === 'llamaCpp') {
      return localContextTokens
        ? { contextTokens: localContextTokens, outputTokens: null, source: 'the running local model' }
        : unknown('no local model is running');
    }
    if (provider === 'anthropic') {
      if (!apiKey || !model) return unknown('add an API key and choose a model');
      const data = await getJson(`${baseUrl || 'https://api.anthropic.com/v1'}/models/${encodeURIComponent(model)}`, { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' });
      return { contextTokens: data.max_input_tokens ?? null, outputTokens: data.max_tokens ?? null, source: 'Anthropic' };
    }
    if (provider === 'gemini') {
      if (!apiKey || !model) return unknown('add an API key and choose a model');
      const name = model.startsWith('models/') ? model : `models/${model}`;
      const data = await getJson(`${baseUrl || 'https://generativelanguage.googleapis.com/v1beta'}/${name}`, { 'x-goog-api-key': apiKey });
      return { contextTokens: data.inputTokenLimit ?? null, outputTokens: data.outputTokenLimit ?? null, source: 'Google' };
    }
    if (provider === 'openaiCompatible' || provider === 'localAuto') {
      // llama.cpp reports its window at /props, next to (not under) the /v1 API.
      if (!baseUrl) return unknown('no server address is set');
      const data = await getJson(`${new URL(baseUrl).origin}/props`, apiKey ? { Authorization: `Bearer ${apiKey}` } : {}, timeoutMs);
      const tokens = data?.default_generation_settings?.n_ctx;
      return tokens ? { contextTokens: tokens, outputTokens: null, source: 'the model server' } : unknown('this server does not report its context size');
    }
    return unknown('this provider does not publish model limits');
  } catch {
    return unknown('the limit could not be read just now');
  }
}

/** Fetches a URL with a timeout and returns its JSON, throwing on an error status. */
async function getJson(url, headers, timeoutMs = LOOKUP_TIMEOUT_MS) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}
