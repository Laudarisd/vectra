import { LOCAL_CHARACTERS_PER_TOKEN, contextCharacterBudget, lookUpModelLimits } from './model-limits.mjs';

// The window assumed for a local server that does not report one.
export const ASSUMED_WINDOW_TOKENS = 8192;
// A window learned from a server is trusted for two minutes, then asked for again.
const WINDOW_CACHE_MS = 120_000;
// A local server answers /props at once; never hold a chat up longer than this.
const PROBE_TIMEOUT_MS = 1_500;
// Characters of instructions plus tool descriptions the agent sends before any conversation:
// in full (measured), then at the two compaction levels server.mjs already has.
const AGENT_PROMPT_CHARACTERS = [31_000, 8_200, 4_300];
// Characters kept free for one message at compaction levels 1 and 2 (level 0 keeps the whole message).
const AGENT_MESSAGE_CHARACTERS = [0, 1_800, 1_000];
// How many times a request that was still too long is shortened and sent again.
const MAX_RETRIES = 2;
// Tokens kept aside for the chat template's own markers around each message.
const TEMPLATE_MARGIN_TOKENS = 128;
// The short instructions used when the window is too small for the agent.
export const LIGHT_SYSTEM_PROMPT = 'You are Vectra, a helpful AI assistant created by Laudari Sudip. Answer the user\'s latest message directly. When text from an attached file is included, use it; it may be only the first part of the file.';
// Wording servers use when a request is longer than the model's window.
const OVERFLOW_PATTERN = /exceed_context_size|exceeds? the available context size|ContextWindowExceeded|maximum context length|context window|input tokens|too many tokens/i;
// Windows learned per server and model: key -> { tokens, at }.
const windowCache = new Map();

// The cache key for one model on one server.
function connectionKey(baseUrl, model) {
  return `${baseUrl}|${model}`;
}

// True when the address points at this computer.
function isLocalAddress(baseUrl) {
  try {
    return ['localhost', '127.0.0.1', '[::1]', '0.0.0.0'].includes(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

// Remembers a model's window (0 means the server does not report one).
export function rememberWindow(baseUrl, model, tokens) {
  windowCache.set(connectionKey(baseUrl, model), { tokens, at: Date.now() });
}

// The model's real window in tokens, or 0 when it is not known. A local server is asked at
// /props, because llama.cpp can run with a smaller window than it was launched with.
export async function readServerWindow({ baseUrl, apiKey = '', model = '' }) {
  const cached = windowCache.get(connectionKey(baseUrl, model));
  if (cached && Date.now() - cached.at < WINDOW_CACHE_MS) return cached.tokens;
  let tokens = 0;
  if (isLocalAddress(baseUrl)) {
    const limits = await lookUpModelLimits({ provider: 'openaiCompatible', baseUrl, apiKey, timeoutMs: PROBE_TIMEOUT_MS });
    tokens = limits.contextTokens || 0;
  }
  rememberWindow(baseUrl, model, tokens);
  return tokens;
}

// True when an error says the request was longer than the model's window.
export function isContextOverflow(error) {
  return OVERFLOW_PATTERN.test(error instanceof Error ? error.message : String(error));
}

// The first number any of the patterns finds in the text, or 0.
function firstNumber(text, patterns) {
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) return Number(match[1]);
  }
  return 0;
}

// Reads the real window and the size of the rejected request out of an overflow error.
// Returns null for any other error; a number the server did not give is 0.
export function readOverflow(error) {
  if (!isContextOverflow(error)) return null;
  const text = error instanceof Error ? error.message : String(error);
  return {
    windowTokens: firstNumber(text, [/"n_ctx"\s*:\s*(\d+)/, /context size \((\d+) tokens\)/i, /maximum context length is (\d+)/i]),
    promptTokens: firstNumber(text, [/"n_prompt_tokens"\s*:\s*(\d+)/, /request \((\d+) tokens\)/i])
  };
}

// Works out how one chat request must be sized. The window is, in order: what the server
// reports, what the model was launched with, then an assumption. The result says how many
// characters of history and documents fit (contentCharacters), how far tool descriptions
// must be compacted (toolLevel 0-2), and whether only a short plain chat fits (light).
export function planRequest({ baseUrl = '', model = '', chosenTokens, userCharacters = 0, serverTokens = 0, launchTokens = 0, assumedTokens = ASSUMED_WINDOW_TOKENS }) {
  const known = serverTokens > 0 || launchTokens > 0;
  const windowTokens = serverTokens || launchTokens || assumedTokens;
  const budget = contextCharacterBudget(chosenTokens, windowTokens);
  // The lightest agent form that leaves room for the user's message; -1 when none does.
  const level = known ? AGENT_PROMPT_CHARACTERS.findIndex((size, index) => size + (index ? AGENT_MESSAGE_CHARACTERS[index] : userCharacters) <= budget) : 0;
  const light = level < 0;
  const fixedCharacters = !known ? 0 : light ? LIGHT_SYSTEM_PROMPT.length : AGENT_PROMPT_CHARACTERS[level];
  return { baseUrl, model, chosenTokens, windowTokens, known, light, toolLevel: light ? 0 : level, contentCharacters: Math.max(0, budget - fixedCharacters), promptTokens: 0, noticeSent: false };
}

// Call with any error from the model server. For an overflow it stores the real window on
// the plan (half the old one when the server gave no number), makes the agent's later
// calls start one step more compact, and returns true.
export function learnFromOverflow(fit, error) {
  const seen = readOverflow(error);
  if (!seen) return false;
  fit.promptTokens = seen.promptTokens;
  fit.toolLevel = Math.min(2, fit.toolLevel + 1);
  if (seen.windowTokens) {
    fit.windowTokens = seen.windowTokens;
    fit.known = true;
    rememberWindow(fit.baseUrl, fit.model, seen.windowTokens);
  } else {
    fit.windowTokens = Math.floor(fit.windowTokens / 2);
    fit.known = false;
  }
  return true;
}

// The one progress line shown when a request is shortened; empty after the first call.
export function adaptationNotice(fit) {
  if (fit.noticeSent) return '';
  fit.noticeSent = true;
  if (!fit.known) return 'This model could not read the whole request, so Vectra is sending a shorter one.';
  return `This model reads ${fit.windowTokens.toLocaleString('en-US')} tokens at a time, so Vectra is sending a shorter request.`;
}

// Builds the short plain chat: brief instructions, the user's whole latest message, then as
// much web evidence, file text and recent history as the window holds. `scale` below 1
// shrinks everything; `userOnly` sends nothing but the user's message.
export function lightRequest({ fit, messages = [], latestUser = '', attachments = [], evidence = '', scale = 1, userOnly = false }) {
  const question = latestUser || 'Please analyze the attached files.';
  const budget = Math.floor(contextCharacterBudget(fit.chosenTokens, fit.windowTokens) * scale);
  const fixedCharacters = LIGHT_SYSTEM_PROMPT.length + question.length;
  const freeCharacters = userOnly ? 0 : Math.max(0, budget - fixedCharacters);
  let room = freeCharacters;
  // Web evidence may use up to 40% of the free room.
  const evidenceText = String(evidence).slice(0, Math.floor(room * 0.4));
  room -= evidenceText.length;
  // File text shares 60% of what is left; images are only sent on the first try.
  const textFiles = attachments.filter((file) => file.text);
  const perFile = Math.floor(room * 0.6 / Math.max(1, textFiles.length));
  const files = [];
  for (const file of attachments) {
    const text = (file.text || '').slice(0, perFile);
    const image = scale === 1 && !userOnly && file.mime?.startsWith('image/') && file.base64;
    if (text || image) files.push({ ...file, text, base64: image ? file.base64 : '' });
    room -= text.length;
  }
  // The rest goes to earlier messages, newest first.
  const history = [];
  for (const message of messages.slice(0, -1).reverse()) {
    if (room < 200) break;
    const content = message.content.slice(0, room);
    history.unshift({ ...message, content });
    room -= content.length;
  }
  const characters = fixedCharacters + freeCharacters - room;
  return {
    system: LIGHT_SYSTEM_PROMPT,
    messages: [...history, { role: 'user', content: question + evidenceText }],
    attachments: files,
    // Whatever the prompt does not use is left for the answer.
    maxTokens: Math.max(64, fit.windowTokens - Math.ceil(characters / (LOCAL_CHARACTERS_PER_TOKEN * scale)) - TEMPLATE_MARGIN_TOKENS),
    characters,
    userOnly: !history.length && !files.length && !evidenceText
  };
}

// Counts the characters of text (messages and file text, not images) in a request.
function textCharacters(request) {
  const messageCharacters = request.messages.reduce((total, message) => total + message.content.length, 0);
  return messageCharacters + request.attachments.reduce((total, file) => total + (file.text || '').length, 0);
}

// Sends a plain chat and, when the server says it is too long, learns the real window and
// sends a shorter one (at most MAX_RETRIES more times; the last holds only the user's message).
// `first` is the full-size request used when the plan is not light; `send(request)` calls the model.
export async function sendFitted({ fit, first, messages, latestUser, attachments, evidence, onAdapt = () => {} }, send) {
  let scale = 1;
  let request = fit.light ? lightRequest({ fit, messages, latestUser, attachments, evidence }) : first;
  for (let attempt = 0; ; attempt++) {
    try {
      return await send(request);
    } catch (error) {
      if (!learnFromOverflow(fit, error)) throw error;
      if (request.userOnly || attempt >= MAX_RETRIES) {
        throw new Error(`Your message is longer than this model can read at once (${fit.windowTokens.toLocaleString('en-US')} tokens), so please shorten it or choose a model with a larger context size.`);
      }
      // The server's own token count shows how many characters one token really is here.
      const sent = request.characters || textCharacters(request);
      if (fit.promptTokens) scale = Math.min(scale, sent / (fit.promptTokens * LOCAL_CHARACTERS_PER_TOKEN));
      scale *= 0.8;
      onAdapt();
      request = lightRequest({ fit, messages, latestUser, attachments, evidence, scale, userOnly: attempt + 1 >= MAX_RETRIES });
    }
  }
}
