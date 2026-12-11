import * as path from 'node:path';
import { Attachment } from '../SharedUtilities/types';
import {
  extractDocTextFromPath,
  extractDocxTextFromBuffer,
  extractPdfTextFromBuffer,
  extractPptxTextFromBuffer,
  extractRtfTextFromBuffer,
  extractXlsxTextFromBuffer
} from './DocumentExtractor';

/** The fields this parser fills in; the caller adds the rest (id, name, size). */
type ParsedAttachment = Pick<Attachment, 'kind' | 'mime' | 'text' | 'base64'>;

/** File endings that are read as plain text. */
const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.json', '.jsonl', '.yaml', '.yml', '.xml', '.csv', '.tsv',
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.java', '.c', '.cc', '.cpp',
  '.h', '.hpp', '.cs', '.go', '.rs', '.rb', '.php', '.swift', '.kt', '.kts', '.sql',
  '.sh', '.bash', '.zsh', '.ps1', '.html', '.htm', '.css', '.scss', '.less', '.vue',
  '.svelte', '.toml', '.ini', '.cfg', '.conf', '.log', '.tex', '.ipynb'
]);

/** Image file endings and the content type sent to the model for each. */
const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp'
};

/**
 * Convert an uploaded file into model-ready text and/or multimodal bytes.
 *
 * Keeping this logic independent from VS Code makes every attachment source
 * (file picker, workspace inspection, and tests) follow the same rules.
 */
export async function parseAttachmentBytes(
  fileName: string,
  bytes: Uint8Array,
  sourcePath?: string
): Promise<ParsedAttachment> {
  const extension = path.extname(fileName).toLowerCase();

  // Plain text and source code files are simply decoded.
  if (TEXT_EXTENSIONS.has(extension)) {
    return { kind: 'text', mime: textMime(extension), text: decodeText(bytes) };
  }

  // Office documents and PDFs keep their original bytes and also get their text pulled out.
  if (extension === '.pdf') {
    return binaryDocument('pdf', 'application/pdf', await extractPdfTextFromBuffer(bytes), bytes);
  }
  if (extension === '.docx') {
    return binaryDocument(
      'document',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      await extractDocxTextFromBuffer(bytes),
      bytes
    );
  }
  if (extension === '.pptx') {
    return binaryDocument(
      'document',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      await extractPptxTextFromBuffer(bytes),
      bytes
    );
  }
  if (extension === '.xlsx') {
    return binaryDocument(
      'document',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      await extractXlsxTextFromBuffer(bytes),
      bytes
    );
  }
  if (extension === '.rtf') {
    return binaryDocument('document', 'application/rtf', await extractRtfTextFromBuffer(bytes), bytes);
  }
  // Old .doc files need an outside program, which can only read a file saved on disk.
  if (extension === '.doc') {
    const text = sourcePath ? await extractDocTextFromPath(sourcePath) : '';
    return binaryDocument('document', 'application/msword', text, bytes);
  }

  // Images are sent as-is; anything else is kept as unknown binary data.
  const imageMime = IMAGE_MIME[extension];
  if (imageMime) return { kind: 'image', mime: imageMime, base64: toBase64(bytes) };
  return { kind: 'binary', mime: 'application/octet-stream', base64: toBase64(bytes) };
}

/** Builds the result for a document that has both original bytes and (possibly empty) extracted text. */
function binaryDocument(
  kind: 'pdf' | 'document',
  mime: string,
  text: string,
  bytes: Uint8Array
): ParsedAttachment {
  return {
    kind,
    mime,
    text: text.trim() || undefined,
    base64: toBase64(bytes)
  };
}

/** Decode common editor text encodings and remove a leading byte-order mark. */
function decodeText(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const swapped = Uint8Array.from(bytes.subarray(2));
    for (let index = 0; index + 1 < swapped.length; index += 2) {
      [swapped[index], swapped[index + 1]] = [swapped[index + 1], swapped[index]];
    }
    return new TextDecoder('utf-16le').decode(swapped);
  }
  const offset = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  return new TextDecoder('utf-8').decode(bytes.subarray(offset));
}

/** Picks the content type for a text file from its ending, defaulting to plain text. */
function textMime(extension: string): string {
  if (extension === '.md' || extension === '.markdown') return 'text/markdown';
  if (extension === '.json' || extension === '.ipynb') return 'application/json';
  if (extension === '.csv') return 'text/csv';
  if (extension === '.html' || extension === '.htm') return 'text/html';
  if (extension === '.css') return 'text/css';
  return 'text/plain';
}

/** Encodes raw bytes as base64 text so they can travel inside a JSON request. */
function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}
