export { formatSize, fileName, progressText };

/** A byte count as readable text in B, KB or MB. */
function formatSize(size) { if (size < 1024) return `${size} B`; if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`; return `${(size / 1024 / 1024).toFixed(1)} MB`; }
/** The last part of a path: the file's name without its folders. */
function fileName(path) { return String(path || '').split(/[\\/]/).pop() || ''; }

/** Download progress as text: a percentage when the total is known, otherwise the size so far. */
function progressText(bytesDone, totalBytes) {
  if (!totalBytes) return formatSize(bytesDone);
  const percent = Math.min(100, Math.floor((bytesDone / totalBytes) * 100));
  return `${percent}% (${formatSize(bytesDone)} / ${formatSize(totalBytes)})`;
}
