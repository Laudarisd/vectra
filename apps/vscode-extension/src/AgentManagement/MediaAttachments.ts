import { randomUUID } from 'node:crypto';
import { Attachment } from '../SharedUtilities/types';
import { renderPdfPagesFromBuffer } from '../DocumentHandling/DocumentExtractor';

/** Keeps only images and PDFs and drops their extracted text, which the prompt already contains. */
export function providerMediaAttachments(attachments: Attachment[]): Attachment[] {
  return attachments
    .filter((attachment) => attachment.kind === 'image' || attachment.kind === 'pdf')
    .map((attachment) => ({ ...attachment, text: undefined }));
}

/** Adds the first pages of up to three attached PDFs as images, so a local vision model can see them. */
export async function addLocalVisionPdfPages(attachments: Attachment[]): Promise<void> {
  const pdfs = attachments.filter((attachment) => attachment.kind === 'pdf' && attachment.base64).slice(0, 3);
  for (const pdf of pdfs) {
    try {
      const pages = await renderPdfPagesFromBuffer(Buffer.from(pdf.base64!, 'base64'), pdf.name, 6);
      for (const page of pages) {
        attachments.push({
          id: randomUUID(),
          name: page.name,
          mime: page.mime,
          size: page.size,
          kind: 'image',
          source: pdf.source,
          base64: page.base64
        });
      }
    } catch {
      // Embedded PDF text remains available when optional rendering tools are absent.
    }
  }
}
