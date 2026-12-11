/** A file named by its extension, such as `src/simple_gnn.py`. */
const FILE_NAME = /[\w./\\-]*[\w-]+\.(?:[a-z][a-z0-9]{1,5}|[chr])\b/gi;
/** A fenced Markdown code block; the capture group is the code inside it. */
const CODE_BLOCK = /```[^\n]*\n([\s\S]*?)\n```/g;
/** Below this share of the current file's length, a code block is a snippet, not the whole file. */
const WHOLE_FILE_SHARE = 0.6;

/** A file change the model described in its answer instead of making with a tool. */
export interface DescribedChange {
  path: string;
  content: string;
}

/**
 * Small models often reply "the file has been updated, here is the content"
 * with the full file in one code block, without calling any write tool. When
 * the answer names exactly one file and shows exactly one code block, that is
 * enough to turn the claim into a real proposal the user can review.
 */
export function describedFileChange(answer: string): DescribedChange | undefined {
  const blocks = [...answer.matchAll(CODE_BLOCK)].map((match) => match[1]);
  if (blocks.length !== 1 || blocks[0].split('\n').length < 3) return undefined;
  const prose = answer.replace(CODE_BLOCK, ' ');
  const names = new Set((prose.match(FILE_NAME) ?? []).map((name) => name.replace(/\\/g, '/').replace(/^\.\//, '')));
  if (names.size !== 1) return undefined;
  return { path: [...names][0], content: `${blocks[0]}\n` };
}

/**
 * Asking for "the whole updated file in one code block" is a far easier job
 * than choosing and filling a tool call, and small local models that skip the
 * edit tools usually get it right. Vectra then proposes the result itself.
 */
export const GUIDED_EDIT_SYSTEM =
  'You edit exactly one file. Apply the requested change to the file below and reply with the COMPLETE updated file inside one fenced code block. ' +
  'Keep every part of the file that the request does not change. Write real, working code, not placeholders. ' +
  'Do not explain, and do not write anything outside the code block.';

/** The file must leave room in the context for the model to write it back out in full. */
export const GUIDED_EDIT_FILE_SHARE = 0.35;

/** The one file an edit is about: named in the request, or failing that, in the model's answer. */
export function editTarget(request: string, answer: string): string | undefined {
  for (const text of [request, answer.replace(CODE_BLOCK, ' ')]) {
    const names = new Set((text.match(FILE_NAME) ?? []).map((name) => name.replace(/\\/g, '/').replace(/^\.\//, '')));
    if (names.size === 1) return [...names][0];
    if (names.size > 1) return undefined;
  }
  return undefined;
}

/** The user prompt for a guided edit: the request plus the file's current content, or a note that it is new. */
export function guidedEditPrompt(request: string, path: string, current: { exists: boolean; content: string }): string {
  return current.exists
    ? `REQUEST\n${request}\n\nFILE ${path}\n\`\`\`\n${current.content}\n\`\`\``
    : `REQUEST\n${request}\n\nFILE ${path}\nThis file does not exist yet. Reply with its complete content.`;
}

/** The first fenced code block of a reply, ignoring any hidden reasoning before it. */
export function firstCodeBlock(reply: string): string | undefined {
  const visible = reply.replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '');
  const block = new RegExp(CODE_BLOCK.source).exec(visible)?.[1];
  return block?.trim() ? `${block}\n` : undefined;
}

/** True when the block is plausibly the complete new file rather than an excerpt of an existing one. */
export function looksLikeWholeFile(content: string, current: { exists: boolean; content: string }): boolean {
  if (!current.exists) return true;
  return content.split('\n').length >= current.content.split('\n').length * WHOLE_FILE_SHARE;
}
