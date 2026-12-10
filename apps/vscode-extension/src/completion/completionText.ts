// Beginner guide: Decides when to suggest code while typing, builds the request, and cleans the model's reply into insertable text.

/** How much of the file around the cursor is sent: enough to continue sensibly, small enough to answer fast. */
export const PREFIX_CHARACTERS = 3_000;
export const SUFFIX_CHARACTERS = 800;
const MAX_SUGGESTION_LINES = 40;
/** A block this long, made at least this much of lines the file already has, is treated as a copy. */
const REPEAT_MIN_LINES = 3;
const REPEAT_SHARE = 0.6;

export const COMPLETION_SYSTEM =
  'You are a code completion engine inside an editor. Continue the file at <CURSOR>. ' +
  'Reply with ONLY the text to insert at the cursor: no explanation, no code fences, and do not repeat text that is already before the cursor. ' +
  'When the text before the cursor ends with a comment that describes code, write that code. ' +
  'In a text or Markdown file, continue the writing instead. ' +
  'Never repeat a line that is already in the file, above or below the cursor. ' +
  'Keep it short: finish the current statement, function, block or sentence, then stop.';

/** Claude's fastest model. Suggestions need speed far more than depth, whatever model is chosen for chat. */
const FAST_CLAUDE_MODEL = 'claude-haiku-5-5';
/** Finishing a line needs a few words; writing a block under a comment needs room for a function. */
const LINE_REPLY_TOKENS = 96;
const BLOCK_REPLY_TOKENS = 512;

/**
 * The model that answers suggestions: the one set in vectra.inlineSuggestionModel,
 * else the fastest Claude model when Anthropic is connected, else the chat model.
 */
export function completionModel(config: { provider: string; model: string; inlineSuggestionModel: string }): string {
  if (config.inlineSuggestionModel) return config.inlineSuggestionModel;
  return config.provider === 'anthropic' ? FAST_CLAUDE_MODEL : config.model;
}

/** A small reply limit is the main thing that makes a suggestion fast: the model stops as soon as it has enough. */
export function replyTokenLimit(lineBeforeCursor: string): number {
  return lineBeforeCursor.trim() ? LINE_REPLY_TOKENS : BLOCK_REPLY_TOKENS;
}

const COMMENT_LINE = /^\s*(?:#|\/\/|--|\/\*|\*|<!--|%|;;)/;

/**
 * A suggestion is worth requesting only at the end of a line the user is
 * writing, or on a fresh line directly under a comment that says what to
 * write. Typing in the middle of existing code, or on a blank line with
 * nothing to go on, asks for nothing.
 */
export function shouldSuggest(lineBeforeCursor: string, lineAfterCursor: string, previousLine: string): boolean {
  if (/[\w"'`]/.test(lineAfterCursor)) return false;
  if (lineBeforeCursor.trim()) return lineBeforeCursor.trim().length >= 3;
  return COMMENT_LINE.test(previousLine);
}

export function completionPrompt(language: string, fileName: string, prefix: string, suffix: string): string {
  return `Language: ${language}\nFile: ${fileName}\n\n${prefix.slice(-PREFIX_CHARACTERS)}<CURSOR>${suffix.slice(0, SUFFIX_CHARACTERS)}`;
}

/**
 * Removes what the file already says from a suggestion. Small local models in
 * particular tend to echo the comment they were asked to implement, run on
 * into code that already follows the cursor, or hand back a block that exists
 * elsewhere in the file. None of that is a suggestion worth showing.
 */
export function removeRepeats(text: string, prefix: string, suffix: string): string {
  const tidy = (line: string) => line.trim();
  let lines = text.split('\n');
  // 1. An echo of the lines just above the cursor, such as the comment being implemented.
  const above = prefix.split('\n').map(tidy).filter(Boolean).slice(-3);
  while (lines.length && tidy(lines[0]) && above.includes(tidy(lines[0]))) lines.shift();
  // 2. Running on into the text that already follows the cursor: stop where they meet.
  const next = suffix.split('\n').map(tidy).find(Boolean);
  const meets = next ? lines.findIndex((line) => tidy(line) === next) : -1;
  if (meets >= 0) lines = lines.slice(0, meets);
  // 3. A block made mostly of lines the file already contains is a copy, not a suggestion.
  const existing = new Set(`${prefix}\n${suffix}`.split('\n').map(tidy).filter((line) => line.length > 3));
  const written = lines.map(tidy).filter((line) => line.length > 3);
  if (written.length >= REPEAT_MIN_LINES && written.filter((line) => existing.has(line)).length / written.length >= REPEAT_SHARE) return '';
  return lines.join('\n');
}

/**
 * The model's reply as text that can be inserted at the cursor: hidden
 * reasoning and code fences removed, an echo of the line being typed dropped,
 * and the length capped. Empty when there is nothing usable.
 */
export function cleanCompletion(reply: string, lineBeforeCursor: string, prefix = '', suffix = ''): string {
  let text = reply.replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '').replace(/<CURSOR>/g, '');
  const fenced = /^\s*```[^\n]*\n([\s\S]*?)\n?```\s*$/.exec(text);
  if (fenced) text = fenced[1];
  // Models often start by repeating the line the user is in the middle of.
  const typed = lineBeforeCursor.trimStart();
  if (typed && text.trimStart().startsWith(typed)) text = text.trimStart().slice(typed.length);
  // On a fresh line the suggestion starts at the cursor, so leading blank lines are noise.
  if (!lineBeforeCursor.trim()) text = text.replace(/^\s*\n/, '');
  text = removeRepeats(text, prefix, suffix);
  return text.split('\n').slice(0, MAX_SUGGESTION_LINES).join('\n').replace(/\s+$/, '');
}
