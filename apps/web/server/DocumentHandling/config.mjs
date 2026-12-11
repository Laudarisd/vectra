export const MAX_DOCUMENT_TEXT_CHARS=8_000_000;
// Whole-document sampling keeps coverage broad; 24 rendered pages keeps peak
// image/base64 memory reasonable on 16 GB laptops. Operators can raise this
// with VECTRA_MAX_PDF_VISUAL_PAGES for deliberate exhaustive OCR runs.
export const DEFAULT_PDF_VISUAL_PAGES=24;
// Hard upper limit on rendered PDF pages, even when the environment variable asks for more.
export const MAX_PDF_VISUAL_PAGES=200;
// Resolution (dots per inch) used when turning a PDF page into an image.
export const PDF_RENDER_DPI=200;
// How many times reading text from one image (OCR) is attempted before giving up.
export const OCR_RETRY_COUNT=3;
// How many images are read at the same time; one keeps memory use low.
export const OCR_CONCURRENCY=1;
// Longest side, in pixels, of an image sent to a vision model.
export const MAX_VISION_IMAGE_EDGE=2560;
// Largest total pixel count of an image sent to a vision model.
export const MAX_VISION_IMAGE_PIXELS=4_000_000;

// Reads the page limit from the environment, falling back to the default and capping at the maximum.
export function pdfVisualPageLimit(value=process.env.VECTRA_MAX_PDF_VISUAL_PAGES){
  const parsed=Math.floor(Number(value));
  return Number.isFinite(parsed)&&parsed>0?Math.min(parsed,MAX_PDF_VISUAL_PAGES):DEFAULT_PDF_VISUAL_PAGES;
}
