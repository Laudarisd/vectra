export { renderMarkdownInto };

/**
 * Small dependency-free markdown-lite renderer (no CDN dependency, keeps
 * the page self-contained): fenced code with a copy button, inline code,
 * bold/italic, headings, lists, and links.
 */
function renderMarkdownInto(container, text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  let i = 0;
  // The list currently being filled, if any; neighbouring list items share it.
  let listEl = null;
  const closeList = () => { listEl = null; };

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block: collect the lines up to the closing fence.
    const fence = line.match(/^```\s*([\w+-]*)\s*$/);
    if (fence) {
      closeList();
      const lang = fence[1] || '';
      const codeLines = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) { codeLines.push(lines[i]); i++; }
      i++;
      container.appendChild(buildCodeBlock(codeLines.join('\n'), lang));
      continue;
    }

    // A blank line ends the current list.
    if (!line.trim()) { closeList(); i++; continue; }

    // Table: a header row, a divider row, then the data rows.
    if (isMarkdownTable(lines, i)) {
      closeList();
      const tableLines = [line];
      i += 2; // The divider controls alignment but has no visible row.
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) { tableLines.push(lines[i]); i++; }
      container.appendChild(buildMarkdownTable(tableLines));
      continue;
    }

    // Heading: a line starting with one to six # signs.
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      closeList();
      const h = document.createElement('div');
      h.className = 'md-heading';
      applyInline(h, heading[2]);
      container.appendChild(h);
      i++; continue;
    }

    // List item, numbered or bulleted.
    const ordered = line.match(/^\s*\d+[.)]\s+(.*)$/);
    const unordered = !ordered && line.match(/^\s*[-*]\s+(.*)$/);
    if (ordered || unordered) {
      const tag = ordered ? 'ol' : 'ul';
      if (!listEl || listEl.tagName.toLowerCase() !== tag) {
        listEl = document.createElement(tag);
        listEl.className = 'md-list';
        container.appendChild(listEl);
      }
      const li = document.createElement('li');
      applyInline(li, (ordered || unordered)[1]);
      listEl.appendChild(li);
      i++; continue;
    }
    closeList();

    // Anything else is a paragraph, running until a blank line or another kind of block.
    const paraLines = [line];
    i++;
    while (
      i < lines.length && lines[i].trim() &&
      !/^```/.test(lines[i]) && !/^#{1,6}\s+/.test(lines[i]) && !/^\s*(\d+[.)]|[-*])\s+/.test(lines[i]) && !isMarkdownTable(lines, i)
    ) {
      paraLines.push(lines[i]); i++;
    }
    const p = document.createElement('div');
    p.className = 'md-paragraph';
    applyInline(p, paraLines.join('\n'));
    container.appendChild(p);
  }
}

/** True when this line and the divider line below it begin a Markdown table. */
function isMarkdownTable(lines, index) {
  if (!/^\s*\|.*\|\s*$/.test(lines[index] || '')) return false;
  const divider = splitMarkdownTableRow(lines[index + 1] || '');
  return divider.length > 0 && divider.every((cell) => /^:?-{3,}:?$/.test(cell.trim()));
}

/** Builds a scrollable HTML table; the first line becomes the header row. */
function buildMarkdownTable(lines) {
  const scroll = document.createElement('div');
  scroll.className = 'md-table-scroll';
  const table = document.createElement('table');
  table.className = 'md-table';
  const head = document.createElement('thead');
  const body = document.createElement('tbody');
  lines.forEach((line, rowIndex) => {
    const tr = document.createElement('tr');
    splitMarkdownTableRow(line).forEach((value) => {
      const cell = document.createElement(rowIndex === 0 ? 'th' : 'td');
      applyInline(cell, value);
      tr.appendChild(cell);
    });
    (rowIndex === 0 ? head : body).appendChild(tr);
  });
  table.append(head, body);
  scroll.appendChild(table);
  return scroll;
}

/** Splits a table line into cells at each | sign; a | after a backslash stays inside its cell. */
function splitMarkdownTableRow(line) {
  const cells = [];
  let current = '';
  let escaped = false;
  for (const character of String(line).trim().replace(/^\|/, '').replace(/\|$/, '')) {
    if (escaped) { current += character; escaped = false; continue; }
    if (character === '\\') { escaped = true; continue; }
    if (character === '|') { cells.push(current.trim()); current = ''; continue; }
    current += character;
  }
  cells.push(current.trim());
  return cells;
}

/** Adds text to an element, turning inline code, links, bold, italic and line breaks into elements. */
function applyInline(el, raw) {
  const text = String(raw);
  // One pattern finds the next special piece: code, link, bold (** or __), italic, or a line break.
  const tokenRe = /(`[^`\n]+`)|(\[[^\]]+\]\(\S+\))|(\*\*[^*\n]+\*\*)|(__[^_\n]+__)|(\*[^*\n]+\*)|(\n)/g;
  let lastIndex = 0;
  let match;
  while ((match = tokenRe.exec(text))) {
    if (match.index > lastIndex) el.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
    const token = match[0];
    if (token === '\n') {
      el.appendChild(document.createElement('br'));
    } else if (token[0] === '`') {
      const code = document.createElement('code');
      code.className = 'md-inline-code';
      code.textContent = token.slice(1, -1);
      el.appendChild(code);
    } else if (token[0] === '[') {
      const linkMatch = token.match(/^\[([^\]]+)\]\((\S+)\)$/);
      if (linkMatch) el.appendChild(buildLink(linkMatch[1], linkMatch[2]));
      else el.appendChild(document.createTextNode(token));
    } else if (token.startsWith('**') || token.startsWith('__')) {
      const strong = document.createElement('strong');
      strong.textContent = token.slice(2, -2);
      el.appendChild(strong);
    } else {
      const em = document.createElement('em');
      em.textContent = token.slice(1, -1);
      el.appendChild(em);
    }
    lastIndex = tokenRe.lastIndex;
  }
  if (lastIndex < text.length) el.appendChild(document.createTextNode(text.slice(lastIndex)));
}

/** A clickable link that opens in a new tab; only http and https addresses become links. */
function buildLink(label, url) {
  const safeUrl = /^https?:\/\//i.test(url) ? url : '';
  const span = document.createElement('span');
  if (safeUrl) {
    span.className = 'md-link';
    span.title = safeUrl;
    span.addEventListener('click', () => window.open(safeUrl, '_blank', 'noopener,noreferrer'));
  } else {
    span.className = 'md-inline-code';
  }
  span.textContent = label;
  return span;
}

/** A code block with a language label and a Copy button. */
function buildCodeBlock(code, lang) {
  const wrap = document.createElement('div');
  wrap.className = 'md-code-block';
  const bar = document.createElement('div');
  bar.className = 'md-code-bar';
  const label = document.createElement('span');
  label.className = 'md-code-lang';
  label.textContent = lang || 'text';
  const copy = document.createElement('button');
  copy.type = 'button';
  copy.className = 'md-copy-button';
  copy.textContent = 'Copy';
  copy.addEventListener('click', () => {
    copyToClipboard(code);
    copy.textContent = 'Copied';
    setTimeout(() => { copy.textContent = 'Copy'; }, 1500);
  });
  bar.append(label, copy);
  const pre = document.createElement('pre');
  const codeEl = document.createElement('code');
  codeEl.textContent = code;
  pre.appendChild(codeEl);
  wrap.append(bar, pre);
  return wrap;
}

/** Copies text with the modern clipboard API, or with the older method when that is unavailable. */
function copyToClipboard(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).catch(() => fallbackCopy(text));
  } else {
    fallbackCopy(text);
  }
}

/** Older copy method: select the text in a hidden text box and ask the browser to copy it. */
function fallbackCopy(text) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand('copy'); } catch { /* clipboard unavailable */ }
  document.body.removeChild(ta);
}
