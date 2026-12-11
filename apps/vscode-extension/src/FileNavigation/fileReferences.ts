export interface FileReference {
  /** The file as written in the text, or '' when only a line number was given. */
  path: string;
  /** First line, 1-based. Undefined when the text names the file only. */
  line?: number;
  /** Last line of a range such as "lines 10-20". */
  endLine?: number;
}

/**
 * Extensions that mark a word as a file. Without this list, text like
 * "example.com" or "e.g." would be mistaken for a file name.
 */
const FILE_EXTENSIONS = 'py|ipynb|js|jsx|mjs|cjs|ts|tsx|json|md|txt|html|htm|css|scss|c|h|cpp|hpp|cc|cs|java|kt|go|rs|rb|php|swift|lua|r|sh|bat|ps1|sql|yml|yaml|toml|xml|ini|cfg|vue|svelte|gradle';

/** Pattern text for "line 12" or "lines 10-20" (also "10 to 20"), reused in the patterns below. */
const LINES = String.raw`lines?\s+(\d+)(?:\s*(?:-|–|to)\s*(\d+))?`;
/** "src/app.py:12", "app.py:12-20", "app.py#L12", "app.py (line 12)", "app.py lines 3 to 9", or just "app.py". */
const FILE_REFERENCE = new RegExp(
  String.raw`((?:[\w.-]+[\\/])*[\w-]+\.(?:${FILE_EXTENSIONS}))\b(?:(?::|#L)(\d+)(?:[-–]L?(\d+))?|\s*\(?(?:at\s+|on\s+)?${LINES}\)?)?`,
  'gi'
);
/** A line number on its own, which refers to the file the user has open. */
const LINE_ONLY = new RegExp(String.raw`\b${LINES}`, 'gi');

/** Converts matched digits to a number, or gives undefined when nothing was matched. */
const number = (value: string | undefined) => (value ? Number(value) : undefined);

/** Every file mention in `text`, in the order they appear. */
export function findFileReferences(text: string): FileReference[] {
  const references: FileReference[] = [];
  for (const match of text.matchAll(FILE_REFERENCE)) {
    references.push({ path: match[1].replace(/\\/g, '/'), line: number(match[2] ?? match[4]), endLine: number(match[3] ?? match[5]) });
  }
  return references;
}

/** The first place worth jumping to: a file with a line, else a bare "line N", else nothing. */
export function firstLineReference(text: string): FileReference | undefined {
  const withLine = findFileReferences(text).find((reference) => reference.line !== undefined);
  if (withLine) return withLine;
  const bare = new RegExp(LINE_ONLY.source, 'i').exec(text);
  return bare ? { path: '', line: Number(bare[1]), endLine: number(bare[2]) } : undefined;
}

/** True when the user asked where something is, so the answer's location should open by itself. */
export function asksForLocation(question: string): boolean {
  return /\b(?:which|what|where)\b[^.?!\n]{0,60}\b(?:lines?|file|place|part)\b|\bwhere (?:is|are|does|do|did|should)\b|\b(?:show|take|point) me\b|\bgo to\b|\bjump to\b/i.test(question);
}
