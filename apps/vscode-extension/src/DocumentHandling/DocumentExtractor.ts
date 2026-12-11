import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { inflateRawSync, inflateSync } from 'node:zlib';

/** Runs an outside program and waits for its output, using `await` instead of a callback. */
const execFileAsync = promisify(execFile);

/** Reads the text of a PDF held in memory: first with the `pdftotext` program, then with the built-in reader. */
export async function extractPdfTextFromBuffer(bytes: Uint8Array): Promise<string> {
  return withTempFile('.pdf', bytes, async (filePath) => {
    const native = await tryPdfToText(filePath);
    if (isMeaningfulText(native)) return formatPdfPages(native);
    return extractPdfTextFallback(bytes);
  });
}

/** Reads the text of a Word .docx file; returns an empty string if the file cannot be read. */
export async function extractDocxTextFromBuffer(bytes: Uint8Array): Promise<string> {
  try {
    const xml = extractZipEntry(Buffer.from(bytes), 'word/document.xml').toString('utf8');
    return normalizeDocumentXml(xml);
  } catch {
    return '';
  }
}

/** Reads an old-style .doc file using `textutil` (macOS) or `antiword`, if either is installed. */
export async function extractDocTextFromPath(filePath: string): Promise<string> {
  if (process.platform === 'darwin') {
    try {
      const { stdout } = await execFileAsync('textutil', ['-convert', 'txt', '-stdout', filePath], { timeout: 30_000, maxBuffer: 12 * 1024 * 1024 });
      if (isMeaningfulText(stdout)) return normalizeExtractedText(stdout);
    } catch { /* continue */ }
  }
  try {
    const { stdout } = await execFileAsync('antiword', [filePath], { timeout: 30_000, maxBuffer: 12 * 1024 * 1024 });
    if (isMeaningfulText(stdout)) return normalizeExtractedText(stdout);
  } catch { /* unsupported */ }
  return '';
}

/** Decides whether extracted text is real writing rather than garbage, by counting kinds of characters. */
export function isMeaningfulText(text: string): boolean {
  const value = normalizeExtractedText(text || '');
  if (!value) return false;
  const sample = value.slice(0, 20_000);
  let printable = 0;
  let letters = 0;
  let suspicious = 0;
  for (const ch of sample) {
    const code = ch.charCodeAt(0);
    if (ch === '\n' || ch === '\r' || ch === '\t' || code >= 32) printable++;
    if (/\p{L}|\p{N}/u.test(ch)) letters++;
    if (ch === '\ufffd' || (code >= 0x80 && code <= 0x9f)) suspicious++;
  }
  const length = Math.max(1, sample.length);
  return printable / length > 0.96 && letters / length > 0.08 && suspicious / length < 0.02;
}

/** Built-in PDF reader used when `pdftotext` is unavailable: finds the text commands inside the file. */
function extractPdfTextFallback(bytes: Uint8Array): string {
  // Read the file one byte per character so the binary parts survive untouched.
  const latin = Buffer.from(bytes).toString('latin1');
  const chunks: string[] = [];
  collectTextOperators(latin, chunks);
  // Page content sits in "stream" blocks, which are usually compressed and must be unpacked first.
  const streamRegex = /<<(.*?)>>\s*stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let match: RegExpExecArray | null;
  while ((match = streamRegex.exec(latin))) {
    const dictionary = match[1];
    const raw = Buffer.from(match[2], 'latin1');
    if (!/\/FlateDecode\b/.test(dictionary)) {
      collectTextOperators(match[2], chunks);
      continue;
    }
    try { collectTextOperators(inflateSync(raw).toString('latin1'), chunks); } catch { /* ignore unsupported streams */ }
  }
  // Only return the result if it looks like real text.
  const normalized = normalizeExtractedText(chunks.join('\n'));
  return isMeaningfulText(normalized) ? normalized : '';
}

/** Runs the `pdftotext` program if it is installed; returns an empty string if it is missing or fails. */
async function tryPdfToText(filePath: string): Promise<string> {
  try {
    // Large reports can legitimately produce tens of MiB of text. Keep the
    // extraction bounded, but do not truncate at the former 20 MiB ceiling.
    const { stdout } = await execFileAsync('pdftotext', ['-layout', '-enc', 'UTF-8', filePath, '-'], { maxBuffer: 64 * 1024 * 1024, timeout: 120_000 });
    return stdout || '';
  } catch { return ''; }
}

/** Keep form-feed page boundaries as explicit evidence for citations and page reads. */
export function formatPdfPages(text: string): string {
  return String(text || '').split('\f').map((page, index) => {
    const normalized = normalizeExtractedText(page);
    return normalized ? `[PDF PAGE ${index + 1}]\n${normalized}` : '';
  }).filter(Boolean).join('\n\n');
}

/** Finds the "show text" commands in PDF page content and adds the text of each to `output`. */
function collectTextOperators(source: string, output: string[]): void {
  // Text written in round brackets, e.g. (Hello) Tj.
  const literal = /\(((?:\\.|[^\\)])*)\)\s*(?:Tj|'|")/g;
  let m: RegExpExecArray | null;
  while ((m = literal.exec(source))) output.push(decodePdfLiteral(m[1]));
  // Text written as a list of pieces in square brackets, e.g. [(Hel) (lo)] TJ.
  const arrays = /\[((?:.|\n|\r)*?)\]\s*TJ/g;
  while ((m = arrays.exec(source))) {
    const inner: string[] = [];
    const part = /\(((?:\\.|[^\\)])*)\)|<([0-9A-Fa-f\s]+)>/g;
    let p: RegExpExecArray | null;
    while ((p = part.exec(m[1]))) inner.push(p[1] !== undefined ? decodePdfLiteral(p[1]) : decodePdfHex(p[2] || ''));
    if (inner.length) output.push(inner.join(''));
  }
  // Text written as hexadecimal digits in angle brackets.
  const hex = /<([0-9A-Fa-f\s]{4,})>\s*Tj/g;
  while ((m = hex.exec(source))) output.push(decodePdfHex(m[1]));
}

/** Converts PDF escape codes (such as \n or \050) inside bracketed text back into real characters. */
function decodePdfLiteral(value: string): string {
  return value
    .replace(/\\([nrtbf()\\])/g, (_m, c: string) => ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', '(': '(', ')': ')', '\\': '\\' }[c] ?? c))
    .replace(/\\([0-7]{1,3})/g, (_m, oct: string) => String.fromCharCode(parseInt(oct, 8)))
    .replace(/\\\r?\n/g, '');
}

/** Converts hexadecimal PDF text into characters, handling both UTF-16 (marked FE FF) and UTF-8. */
function decodePdfHex(value: string): string {
  const clean = value.replace(/\s+/g, '');
  if (!clean) return '';
  const bytes = Buffer.from(clean.length % 2 ? `${clean}0` : clean, 'hex');
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let text = '';
    for (let i = 2; i + 1 < bytes.length; i += 2) text += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
    return text;
  }
  return bytes.toString('utf8');
}

/** Turns Word's XML into plain text: tabs, line breaks and table cells are kept, all tags are removed. */
function normalizeDocumentXml(xml: string): string {
  return normalizeExtractedText(xml
    .replace(/<w:tab\b[^>]*\/>/g, '\t')
    .replace(/<w:br\b[^>]*\/>/g, '\n')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<\/w:tr>/g, '\n')
    .replace(/<\/w:tc>/g, '\t')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&apos;/g, "'"));
}

/** Tidies extracted text: removes invisible control characters, trailing spaces, and long runs of blank lines. */
function normalizeExtractedText(text: string): string {
  return text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').replace(/[ \t]+\n/g, '\n').replace(/\n{4,}/g, '\n\n\n').trim();
}

/** Saves bytes to a temporary file, runs `callback` with its path, and always deletes it afterwards. */
export async function withTempFile<T>(extension: string, bytes: Uint8Array, callback: (filePath: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vectra-'));
  const filePath = path.join(dir, `attachment${extension.startsWith('.') ? extension : `.${extension}`}`);
  try { await fs.writeFile(filePath, bytes); return await callback(filePath); }
  finally { await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined); }
}

/** One PDF page turned into a PNG picture, so a model that reads images can look at it. */
export interface RenderedPdfPage { name: string; mime: 'image/png'; base64: string; size: number }

/** Turns up to `maxPages` pages of a PDF into pictures, for scanned PDFs that contain no readable text. */
export async function renderPdfPagesFromBuffer(bytes: Uint8Array, sourceName = 'document.pdf', maxPages = 6): Promise<RenderedPdfPage[]> {
  return withTempFile('.pdf', bytes, async (pdfPath) => {
    const dir = path.dirname(pdfPath); const prefix = path.join(dir, 'page');
    try {
      const totalPages = await pdfPageCount(pdfPath);
      const selectedPages = selectPdfPages(totalPages || maxPages, maxPages);
      // Render a balanced sample across oversized/scanned PDFs. Rendering only
      // pages 1..6 made conclusions about later sections look more complete
      // than the visual evidence really was.
      for (const pageNumber of selectedPages) {
        await execFileAsync('pdftoppm', ['-png', '-f', String(pageNumber), '-l', String(pageNumber), '-singlefile', '-r', '120', pdfPath, `${prefix}-${pageNumber}`], { maxBuffer: 4 * 1024 * 1024, timeout: 45_000 });
      }
      // Collect the pictures that were produced, in page order.
      const names = (await fs.readdir(dir)).filter((name) => /^page-\d+\.png$/i.test(name)).sort((a,b)=>numericPage(a)-numericPage(b));
      const pages: RenderedPdfPage[] = [];
      for (const name of names.slice(0, maxPages)) {
        const pageNumber = numericPage(name);
        const data = await fs.readFile(path.join(dir, name));
        pages.push({ name: `${sourceName} · page ${pageNumber}`, mime: 'image/png', base64: data.toString('base64'), size: data.length });
      }
      if (pages.length) return pages;
    } catch { /* continue */ }
    // If that produced nothing, macOS can still render the first page with its built-in `sips` tool.
    if (process.platform === 'darwin') {
      try {
        const out = path.join(dir, 'page-1.png');
        await execFileAsync('sips', ['-s', 'format', 'png', pdfPath, '--out', out], { timeout: 30_000, maxBuffer: 2 * 1024 * 1024 });
        const data = await fs.readFile(out);
        return [{ name: `${sourceName} · page 1`, mime: 'image/png', base64: data.toString('base64'), size: data.length }];
      } catch { return []; }
    }
    return [];
  });
}

/** Asks the `pdfinfo` program how many pages a PDF has; returns 0 when that is not possible. */
async function pdfPageCount(pdfPath: string): Promise<number> {
  try {
    const { stdout } = await execFileAsync('pdfinfo', [pdfPath], { timeout: 15_000, maxBuffer: 2 * 1024 * 1024 });
    return Math.max(0, Number(stdout.match(/^Pages:\s+(\d+)/mi)?.[1]) || 0);
  } catch { return 0; }
}

/** Chooses which pages to render: all of them if they fit, otherwise an even spread from first to last. */
export function selectPdfPages(totalPages: number, maxPages: number): number[] {
  const total = Math.max(0, Math.floor(totalPages));
  const limit = Math.max(0, Math.min(total, Math.floor(maxPages)));
  if (!limit) return [];
  if (limit >= total) return Array.from({ length: total }, (_, index) => index + 1);
  if (limit === 1) return [1];
  const selected = new Set<number>([1, total]);
  for (let index = 1; selected.size < limit; index++) {
    selected.add(1 + Math.round(index * (total - 1) / (limit - 1)));
  }
  return [...selected].sort((left, right) => left - right).slice(0, limit);
}

/** Reads the page number out of a file name such as "page-3.png". */
function numericPage(name:string):number { return Number(name.match(/(\d+)/)?.[1] || 0); }

/** Pulls one named file out of a ZIP archive (.docx, .pptx and .xlsx files are ZIP archives). */
function extractZipEntry(zip: Buffer, wanted: string): Buffer {
  // Find the record at the end of the archive, which says where the index of files starts.
  const eocd = findSignatureBackwards(zip, 0x06054b50);
  if (eocd < 0) throw new Error('Invalid ZIP archive.');
  const total = zip.readUInt16LE(eocd + 10);
  let offset = zip.readUInt32LE(eocd + 16);
  // Walk through the index one entry at a time, reading each file's name, size and position.
  for (let i = 0; i < total; i++) {
    if (zip.readUInt32LE(offset) !== 0x02014b50) throw new Error('Invalid ZIP central directory.');
    const method = zip.readUInt16LE(offset + 10);
    const compressedSize = zip.readUInt32LE(offset + 20);
    const nameLen = zip.readUInt16LE(offset + 28);
    const extraLen = zip.readUInt16LE(offset + 30);
    const commentLen = zip.readUInt16LE(offset + 32);
    const localOffset = zip.readUInt32LE(offset + 42);
    const name = zip.subarray(offset + 46, offset + 46 + nameLen).toString('utf8');
    // Found it: jump to the file's data and return it, unpacking it if it was compressed.
    if (name === wanted) {
      if (zip.readUInt32LE(localOffset) !== 0x04034b50) throw new Error('Invalid ZIP local header.');
      const localNameLen = zip.readUInt16LE(localOffset + 26);
      const localExtraLen = zip.readUInt16LE(localOffset + 28);
      const start = localOffset + 30 + localNameLen + localExtraLen;
      const data = zip.subarray(start, start + compressedSize);
      if (method === 0) return Buffer.from(data);
      if (method === 8) return inflateRawSync(data);
      throw new Error(`Unsupported ZIP compression method ${method}.`);
    }
    offset += 46 + nameLen + extraLen + commentLen;
  }
  throw new Error(`ZIP entry not found: ${wanted}`);
}

/** Searches backwards from the end of the data for a four-byte marker; returns its position or -1. */
function findSignatureBackwards(buffer: Buffer, signature: number): number {
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 70_000); i--) if (buffer.readUInt32LE(i) === signature) return i;
  return -1;
}

/** Reads the text of every slide in a PowerPoint file, slide by slide in order. */
export async function extractPptxTextFromBuffer(bytes: Uint8Array): Promise<string> {
  try {
    const entries = extractZipEntriesMatching(Buffer.from(bytes), /^ppt\/slides\/slide\d+\.xml$/i).sort((a,b)=>a.name.localeCompare(b.name, undefined, { numeric: true }));
    const chunks: string[] = [];
    for (const entry of entries) {
      const texts = [...entry.data.toString('utf8').matchAll(/<a:t[^>]*>([\s\S]*?)<\/a:t>/g)].map(m => decodeXmlEntities(m[1]));
      if (texts.length) chunks.push(`[${path.basename(entry.name)}]\n${texts.join(' ')}`);
    }
    return normalizeExtractedText(chunks.join('\n\n'));
  } catch { return ''; }
}

/** Reads an Excel file as text: one line per row, with cells separated by tabs. */
export async function extractXlsxTextFromBuffer(bytes: Uint8Array): Promise<string> {
  try {
    // Excel keeps repeated text in one shared list, and cells refer to it by position.
    const zip = Buffer.from(bytes); let shared: string[] = [];
    try { shared = [...extractZipEntry(zip, 'xl/sharedStrings.xml').toString('utf8').matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map(m => decodeXmlEntities(m[1])); } catch { /* optional */ }
    const sheets = extractZipEntriesMatching(zip, /^xl\/worksheets\/sheet\d+\.xml$/i).sort((a,b)=>a.name.localeCompare(b.name, undefined, { numeric: true }));
    const out: string[] = [];
    // For each sheet, read every row and every cell, looking up shared text where a cell points to it.
    for (const sheet of sheets) {
      const rows: string[] = []; const xml = sheet.data.toString('utf8');
      for (const rm of xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
        const vals: string[] = [];
        for (const cm of rm[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
          const attrs = cm[1], body = cm[2]; let value = '';
          const inline = body.match(/<t[^>]*>([\s\S]*?)<\/t>/); const v = body.match(/<v[^>]*>([\s\S]*?)<\/v>/);
          if (inline) value = decodeXmlEntities(inline[1]);
          else if (v) { value = decodeXmlEntities(v[1]); if (/\bt=["']s["']/.test(attrs)) value = shared[Number(value)] ?? value; }
          vals.push(value);
        }
        if (vals.some(Boolean)) rows.push(vals.join('\t'));
      }
      if (rows.length) out.push(`[${path.basename(sheet.name)}]\n${rows.join('\n')}`);
    }
    return normalizeExtractedText(out.join('\n\n'));
  } catch { return ''; }
}

/** Reads an RTF file as plain text by removing its formatting commands and braces. */
export async function extractRtfTextFromBuffer(bytes: Uint8Array): Promise<string> {
  return normalizeExtractedText(Buffer.from(bytes).toString('utf8')
    .replace(/\\par[d]?\b/g, '\n')
    .replace(/\\'[0-9a-fA-F]{2}/g, m => String.fromCharCode(parseInt(m.slice(2), 16)))
    .replace(/\\[a-zA-Z]+-?\d* ?/g, '')
    .replace(/[{}]/g, ''));
}

/** Like extractZipEntry, but returns every file in the archive whose name matches a pattern. */
function extractZipEntriesMatching(zip: Buffer, pattern: RegExp): Array<{name:string;data:Buffer}> {
  const eocd = findSignatureBackwards(zip, 0x06054b50); if (eocd < 0) throw new Error('Invalid ZIP archive.');
  const total = zip.readUInt16LE(eocd + 10); let offset = zip.readUInt32LE(eocd + 16); const out: Array<{name:string;data:Buffer}> = [];
  for (let i=0;i<total;i++) {
    if (zip.readUInt32LE(offset)!==0x02014b50) throw new Error('Invalid ZIP central directory.');
    const method=zip.readUInt16LE(offset+10), compressedSize=zip.readUInt32LE(offset+20), nameLen=zip.readUInt16LE(offset+28), extraLen=zip.readUInt16LE(offset+30), commentLen=zip.readUInt16LE(offset+32), localOffset=zip.readUInt32LE(offset+42);
    const name=zip.subarray(offset+46,offset+46+nameLen).toString('utf8');
    if (pattern.test(name)) {
      const localNameLen=zip.readUInt16LE(localOffset+26), localExtraLen=zip.readUInt16LE(localOffset+28), start=localOffset+30+localNameLen+localExtraLen, raw=zip.subarray(start,start+compressedSize);
      out.push({name,data:method===0?Buffer.from(raw):method===8?inflateRawSync(raw):Buffer.alloc(0)});
    }
    offset+=46+nameLen+extraLen+commentLen;
  }
  return out;
}
/** Converts XML codes such as &lt; and &amp; back into the characters they stand for. */
function decodeXmlEntities(value:string):string { return value.replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&amp;/g,'&').replace(/&quot;/g,'"').replace(/&apos;/g,"'"); }
