/** One block of changed lines. Line indexes are zero-based. */
export interface DiffHunk {
  /** Where the block starts in the old text. */
  oldStart: number;
  oldLines: string[];
  /** Where the block starts in the new text. */
  newStart: number;
  newLines: string[];
}

/** Above this many line pairs the middle of a file is treated as one block instead of being aligned line by line. */
const MAX_ALIGNMENT_CELLS = 4_000_000;

/** Splits text into lines, accepting both Windows and Unix line endings. */
const linesOf = (text: string) => text.split(/\r?\n/);
/** The line ending the text uses. */
const endOfLine = (text: string) => (text.includes('\r\n') ? '\r\n' : '\n');

/** Every block of lines that differs between `before` and `after`, in file order. */
export function diffLines(before: string, after: string): DiffHunk[] {
  const a = linesOf(before);
  const b = linesOf(after);
  // Skip the lines both texts share at the start and at the end.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  if (start === endA && start === endB) return [];

  // A very large differing middle is returned as one block instead of being aligned.
  const rows = endA - start;
  const columns = endB - start;
  if (rows * columns > MAX_ALIGNMENT_CELLS) {
    return [{ oldStart: start, oldLines: a.slice(start, endA), newStart: start, newLines: b.slice(start, endB) }];
  }

  // Longest common subsequence of the differing middle, filled from the end
  // so the walk below can read matches forward.
  const width = columns + 1;
  const common = new Uint32Array((rows + 1) * width);
  for (let i = rows - 1; i >= 0; i--) {
    for (let j = columns - 1; j >= 0; j--) {
      common[i * width + j] = a[start + i] === b[start + j]
        ? common[(i + 1) * width + j + 1] + 1
        : Math.max(common[(i + 1) * width + j], common[i * width + j + 1]);
    }
  }

  // Walk both texts together, grouping neighbouring removed and added lines into blocks.
  const hunks: DiffHunk[] = [];
  let open: DiffHunk | undefined;
  let i = 0;
  let j = 0;
  while (i < rows || j < columns) {
    if (i < rows && j < columns && a[start + i] === b[start + j]) { open = undefined; i++; j++; continue; }
    if (!open) { open = { oldStart: start + i, oldLines: [], newStart: start + j, newLines: [] }; hunks.push(open); }
    if (j < columns && (i === rows || common[i * width + j + 1] >= common[(i + 1) * width + j])) open.newLines.push(b[start + j++]);
    else open.oldLines.push(a[start + i++]);
  }
  return hunks;
}

/** `before` with one block changed to its new lines: what accepting that block writes. */
export function applyHunk(before: string, hunk: DiffHunk): string {
  const lines = linesOf(before);
  lines.splice(hunk.oldStart, hunk.oldLines.length, ...hunk.newLines);
  return lines.join(endOfLine(before));
}

/** `after` with one block put back to its old lines: what rejecting that block leaves proposed. */
export function revertHunk(after: string, hunk: DiffHunk): string {
  const lines = linesOf(after);
  lines.splice(hunk.newStart, hunk.newLines.length, ...hunk.oldLines);
  return lines.join(endOfLine(after));
}
