/** How much of the file around the cursor is sent: enough to continue sensibly, small enough to answer fast. */
const PREFIX_CHARACTERS = 3_000;
/** How many characters after the cursor are sent. */
const SUFFIX_CHARACTERS = 800;
/** A suggestion is cut off after this many lines. */
const MAX_SUGGESTION_LINES = 40;
/** A block this long, made at least this much of lines the file already has, is treated as a copy. */
const REPEAT_MIN_LINES = 3;
/** The share of a block's lines that must already exist in the file for it to count as a copy. */
const REPEAT_SHARE = 0.6;
/** Two comments sharing at least this much of their letter pairs say the same thing. */
const COMMENT_ECHO_SHARE = 0.75;

/** The standing instructions given to the model for every typing suggestion. */
export const COMPLETION_SYSTEM =
  'You are a code completion engine inside an editor. Continue the file at <CURSOR>. ' +
  'Reply with ONLY the text to insert at the cursor: no explanation, no code fences, and do not repeat text that is already before the cursor. ' +
  'When the text before the cursor ends with a comment that describes code, write that code. ' +
  'In a text or Markdown file, continue the writing instead. ' +
  'Never repeat a line that is already in the file, above or below the cursor. ' +
  'Keep it short: finish the current statement, function, block or sentence, then stop.';

/** Matches a line that starts with a comment marker in common languages (#, //, --, and so on). */
const COMMENT_LINE = /^\s*(?:#|\/\/|--|\/\*|\*|<!--|%|;;)/;

/**
 * True when a suggestion is worth requesting: at the end of a line the user
 * is writing, or on a fresh line directly under a comment that says what to
 * write. The middle of existing text, or a blank line with nothing to go on,
 * asks for nothing.
 */
export function shouldSuggest(lineBeforeCursor, lineAfterCursor, previousLine) {
  if (/[\w"'`]/.test(lineAfterCursor)) return false;
  if (lineBeforeCursor.trim()) return lineBeforeCursor.trim().length >= 3;
  return COMMENT_LINE.test(previousLine);
}

/** The request sent to the model: the file with a marker where the cursor is. */
export function completionPrompt(language, fileName, prefix, suffix, instruction = '') {
  // Stated first and as a task: a small model follows "do this" far better than it infers intent from a nearby comment.
  const task = instruction
    ? `TASK: the user wrote this comment and wants the code for it: "${instruction}".\n` +
      'Write new, working code that does exactly that task. Understand spelling mistakes in the comment instead of copying them. ' +
      `Never answer with a placeholder or with comments only. Reply with only the code, to be inserted at <CURSOR>.\n\n`
    : '';
  return `${task}Language: ${language}\nFile: ${fileName}\n\n${prefix.slice(-PREFIX_CHARACTERS)}<CURSOR>${suffix.slice(0, SUFFIX_CHARACTERS)}`;
}

/** The words of a comment, without its marker, capitals or punctuation. */
const commentWords = (line) => line.replace(COMMENT_LINE, '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();

/**
 * True when two comment lines say the same thing. A model that repeats the
 * user's comment usually fixes its spelling or capitals on the way, so the
 * comparison counts shared letter pairs instead of requiring an exact match.
 */
function sameComment(first, second) {
  if (!COMMENT_LINE.test(first) || !COMMENT_LINE.test(second)) return false;
  const pairs = (text) => Array.from({ length: Math.max(0, text.length - 1) }, (_, index) => text.slice(index, index + 2));
  const a = pairs(commentWords(first));
  const b = pairs(commentWords(second));
  if (!a.length || !b.length) return false;
  const remaining = [...b];
  const shared = a.filter((pair) => { const at = remaining.indexOf(pair); if (at < 0) return false; remaining.splice(at, 1); return true; }).length;
  return (2 * shared) / (a.length + b.length) >= COMMENT_ECHO_SHARE;
}

/**
 * The user's instruction, when the cursor sits right under a comment: the
 * comment's own words. A comment written just before asking for a suggestion
 * says what to write, so it is passed to the model as the task, not only as
 * nearby text.
 */
export function commentInstruction(lineBeforeCursor, previousLine) {
  return !lineBeforeCursor.trim() && COMMENT_LINE.test(previousLine) ? previousLine.replace(COMMENT_LINE, '').trim() : '';
}

/**
 * Removes what the file already says from a suggestion. Small local models in
 * particular tend to echo the comment they were asked to implement, run on
 * into code that already follows the cursor, or hand back a block that exists
 * elsewhere in the file. None of that is a suggestion worth showing.
 */
export function removeRepeats(text, prefix, suffix) {
  const tidy = (line) => line.trim();
  let lines = text.split('\n');
  // 1. An echo of the lines just above the cursor, such as the comment being implemented.
  const above = prefix.split('\n').map(tidy).filter(Boolean).slice(-3);
  while (lines.length && tidy(lines[0]) && above.some((line) => line === tidy(lines[0]) || sameComment(line, tidy(lines[0])))) lines.shift();
  // 2. Running on into the text that already follows the cursor: stop where they meet.
  const next = suffix.split('\n').map(tidy).find(Boolean);
  const meets = next ? lines.findIndex((line) => tidy(line) === next) : -1;
  if (meets >= 0) lines = lines.slice(0, meets);
  // 3. Answering an instruction comment with nothing but more comments is not a suggestion.
  const shown = lines.map(tidy).filter(Boolean);
  if (above.length && COMMENT_LINE.test(above[above.length - 1]) && shown.length && shown.every((line) => COMMENT_LINE.test(line))) return '';
  // 4. A block made mostly of lines the file already contains is a copy, not a suggestion.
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
export function cleanCompletion(reply, lineBeforeCursor, prefix = '', suffix = '') {
  let text = String(reply ?? '').replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '').replace(/<CURSOR>/g, '');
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
