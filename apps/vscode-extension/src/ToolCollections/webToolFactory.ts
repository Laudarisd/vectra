import { z } from 'zod';
import { VectraDeepTool } from './contracts';
import { ATTACHMENT_TOOL_DEFINITIONS, createAttachmentTools, VectraAttachmentRecord } from './attachments';
import { VECTRA_TOOL_DEFINITIONS } from './catalog';
import { DOCUMENT_EXTRACTION_TOOL_DEFINITION, createDocumentExtractionTool } from './Web/documentExtractionTool';
import { searchWeb, fetchWebPage } from './Web/liveWeb';
import { IMAGE_TOOL_DEFINITIONS, createImageTools, VectraImageBox, VectraImageToolOptions } from './Web/imageTools';

export * from './Web/documentExtractionTool';
export * from './Web/liveWeb';
export * from './Web/imageTools';

// view/title/boxes are display hints for the browser's split image viewer.
export interface VectraWebArtifact { name: string; mime: string; base64: string; previewText?: string; view?: 'image'; title?: string; boxes?: VectraImageBox[] }

/** Metadata for every tool the web app offers. */
export const WEB_TOOL_DEFINITIONS = [
  ...ATTACHMENT_TOOL_DEFINITIONS,
  DOCUMENT_EXTRACTION_TOOL_DEFINITION,
  ...IMAGE_TOOL_DEFINITIONS,
  ...VECTRA_TOOL_DEFINITIONS.filter((item) => item.surface === 'web' || item.surface === 'all')
];

/** Portable web tools operate on uploaded files and downloadable artifacts.
 * They never gain arbitrary server filesystem or shell access. The attachment
 * list is mutable so fetch_image can register downloaded web images on it. */
export function createWebTools<TContext = unknown>(
  attachments: VectraAttachmentRecord[],
  artifacts: VectraWebArtifact[],
  imageOptions?: VectraImageToolOptions
): VectraDeepTool<TContext>[] {
  // Build the attachment tools, and one input shape shared by batches of generated files.
  const attachmentTools = createAttachmentTools<TContext>(attachments);
  const filesSchema = z.array(z.object({ path: z.string().min(1), content: z.string() })).min(1).max(30);
  return [
    ...attachmentTools,
    createDocumentExtractionTool<TContext>(),
    ...createImageTools<TContext>(attachments, artifacts, imageOptions),
    {
      // Previews the extracted text of several uploaded files in one call.
      name: 'vectra_read_files',
      description: 'Read bounded previews from multiple uploaded files by exact attachment name. Use for PDFs/documents; never use scratch read_file. Also discoverable as parse_files.',
      schema: z.object({
        paths: z.array(z.string().min(1)).min(1).max(20),
        maxCharsPerFile: z.number().int().min(1000).max(30000).optional()
      }),
      execute: ({ paths, maxCharsPerFile }) => (paths as string[]).map((name) => {
        const file = attachments.find((item) => item.name === name);
        const limit = typeof maxCharsPerFile === 'number' ? maxCharsPerFile : 12000;
        if (!file) return `FILE ${name}\n[Not found]`;
        const text = file.text || '';
        return `FILE ${file.name} (showing ${Math.min(text.length, limit)} of ${text.length} characters)\n${text.slice(0, limit) || '[No parsed text available; use vision inspection]'}`;
      }).join('\n\n')
    },
    {
      // Saves one generated file as a downloadable artifact.
      name: 'vectra_create_file',
      description: 'Generate one complete text/code file as a downloadable web artifact.',
      schema: z.object({ path: z.string().min(1), content: z.string() }),
      execute: ({ path, content }) => addArtifact(artifacts, String(path), String(content))
    },
    {
      // Saves several generated files as downloadable artifacts.
      name: 'vectra_propose_files',
      description: 'Generate multiple complete text/code files, including nested folder paths, as downloadable web artifacts. Also covers create_files and generate_folder_files.',
      schema: z.object({ files: filesSchema }),
      execute: ({ files }) => (files as Array<{ path: string; content: string }>).map((file) => addArtifact(artifacts, file.path, file.content)).join('\n')
    },
    // Live internet access (shared with the extension via ./liveWeb): lets the
    // agent answer real-world questions - weather, time, news, prices, docs.
    {
      name: 'web_search',
      description: 'Search the public web for current, real-world information: documentation, news, weather, prices, or anything not in the workspace.',
      schema: z.object({
        query: z.string().min(1).describe('Plain search query, e.g. "weather in Seoul today".'),
        maxResults: z.number().int().min(1).max(10).optional()
      }),
      execute: ({ query, maxResults }) => searchWeb(String(query), maxResults as number | undefined)
    },
    {
      // Reads one public web page as plain text.
      name: 'web_fetch',
      description: 'Fetch readable text from one public http(s) URL, e.g. a search result or a live-data page.',
      schema: z.object({ url: z.string().min(1).describe('Full public URL, starting with http:// or https://.') }),
      execute: ({ url }) => fetchWebPage(String(url))
    }
  ];
}

/** Adds or replaces a downloadable file in the artifact list after checking its path is safe. */
function addArtifact(artifacts: VectraWebArtifact[], requestedPath: string, content: string): string {
  const name = requestedPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!name || name.includes('../')) throw new Error('Artifact paths must be relative and cannot traverse parent folders.');
  const existing = artifacts.findIndex((item) => item.name === name);
  const artifact = { name, mime: mimeFor(name), base64: Buffer.from(content, 'utf8').toString('base64'), previewText: content };
  if (existing >= 0) artifacts[existing] = artifact;
  else artifacts.push(artifact);
  return `Prepared downloadable artifact ${name} (${content.length} characters).`;
}

/** Picks a MIME type from the file extension, defaulting to plain text. */
function mimeFor(name: string): string {
  if (/\.html?$/i.test(name)) return 'text/html';
  if (/\.json$/i.test(name)) return 'application/json';
  if (/\.csv$/i.test(name)) return 'text/csv';
  if (/\.md$/i.test(name)) return 'text/markdown';
  if (/\.(?:js|mjs|cjs)$/i.test(name)) return 'text/javascript';
  return 'text/plain';
}
