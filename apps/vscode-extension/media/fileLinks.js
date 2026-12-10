// Beginner guide: Turns file and line mentions in a chat answer into links that open the file at that line.
//
// main.js calls VectraFileLinks.linkify(text, open) for each piece of answer
// text. Mentions such as "app.py:12", "app.py (line 12)" or a bare "line 12"
// come back as clickable elements; everything else stays plain text.
//
// The patterns match src/navigation/fileReferences.ts on the extension side,
// which uses them to open a location by itself when the user asked "which line?".
(function () {
  // Extensions that mark a word as a file, so "example.com" or "e.g." are not linked.
  const FILE_EXTENSIONS = 'py|ipynb|js|jsx|mjs|cjs|ts|tsx|json|md|txt|html|htm|css|scss|c|h|cpp|hpp|cc|cs|java|kt|go|rs|rb|php|swift|lua|r|sh|bat|ps1|sql|yml|yaml|toml|xml|ini|cfg|vue|svelte|gradle';
  const LINES = String.raw`lines?\s+(\d+)(?:\s*(?:-|–|to)\s*(\d+))?`;
  // One pattern, two alternatives: a file (optionally with lines), or a line number on its own.
  const REFERENCE = new RegExp(
    String.raw`((?:[\w.-]+[\\/])*[\w-]+\.(?:${FILE_EXTENSIONS}))\b(?:(?::|#L)(\d+)(?:[-–]L?(\d+))?|\s*\(?(?:at\s+|on\s+)?${LINES}\)?)?|\b${LINES}`,
    'gi'
  );
  const number = (value) => (value ? Number(value) : undefined);

  /**
   * Splits `text` into plain text nodes and link elements.
   * @param {string} text
   * @param {(reference: { path: string, line?: number, endLine?: number }) => void} open called when a link is clicked
   * @returns {Node[]}
   */
  function linkify(text, open) {
    const nodes = [];
    let last = 0;
    for (const match of text.matchAll(REFERENCE)) {
      const reference = match[1]
        ? { path: match[1].replace(/\\/g, '/'), line: number(match[2] ?? match[4]), endLine: number(match[3] ?? match[5]) }
        : { path: '', line: Number(match[6]), endLine: number(match[7]) };
      if (match.index > last) nodes.push(document.createTextNode(text.slice(last, match.index)));
      const link = document.createElement('span');
      link.className = 'md-file-link';
      link.textContent = match[0];
      link.title = reference.line ? `Open ${reference.path || 'the open file'} at line ${reference.line}` : `Open ${reference.path}`;
      link.setAttribute('role', 'link');
      link.tabIndex = 0;
      link.addEventListener('click', () => open(reference));
      link.addEventListener('keydown', (event) => { if (event.key === 'Enter') open(reference); });
      nodes.push(link);
      last = match.index + match[0].length;
    }
    if (last < text.length) nodes.push(document.createTextNode(text.slice(last)));
    return nodes;
  }

  window.VectraFileLinks = { linkify };
})();
