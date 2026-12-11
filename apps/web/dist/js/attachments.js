import { els, state } from './state.js';
import { formatSize } from './format.js';
import { api } from './server-requests.js';
export { renderAttachments };

// Composer controls: attach files.
els.attach.addEventListener('click', () => els.fileInput.click());
els.fileInput.addEventListener('change', async () => { await addFiles([...els.fileInput.files]); els.fileInput.value = ''; });

// Dragging files over the page highlights the drop zone; dropping them attaches them.
['dragenter', 'dragover'].forEach((type) => els.dropZone.addEventListener(type, (event) => { event.preventDefault(); els.dropZone.classList.add('dragging'); }));
['dragleave', 'drop'].forEach((type) => els.dropZone.addEventListener(type, (event) => { event.preventDefault(); els.dropZone.classList.remove('dragging'); }));
els.dropZone.addEventListener('drop', async (event) => { await addFiles([...event.dataTransfer.files]); });

/** Attaches chosen or dropped files: checks size limits, reads each one and prepares it for the model. */
async function addFiles(files) {
  // At most 12 attachments per message.
  const allowed = files.slice(0, Math.max(0, 12 - state.attachments.length));
  let currentBytes = state.attachments.reduce((sum, file) => sum + file.size, 0);
  for (const file of allowed) {
    // The per-file limit is the user's own choice in Settings.
    if (file.size > window.VectraLimits.uploadBytes()) { alert(`${file.name} is larger than your ${window.VectraLimits.uploadMegabytes()} MB upload limit and was skipped. You can raise the limit in Settings.`); continue; }
    if (currentBytes + file.size > 180 * 1024 * 1024) { alert('Attachment total is limited to 180 MB per message.'); break; }
    // Work out what kind of file this is, then read it as text or as base64.
    const textLike = isTextLike(file);
    const mime = file.type || mimeFromName(file.name);
    const documentLike = /\.(doc|docx|pptx|xlsx|rtf)$/i.test(file.name) || /msword|wordprocessingml|spreadsheetml|presentationml|rtf/.test(mime);
    const kind = textLike ? 'text' : mime === 'application/pdf' ? 'pdf' : documentLike ? 'document' : mime.startsWith('image/') ? 'image' : 'binary';
    const item = { name: file.name, mime, size: file.size, kind, text: '', base64: '', parseStatus: textLike ? 'ready' : 'pending' };
    if (textLike) item.text = await file.text();
    else item.base64 = await toBase64(file);
    state.attachments.push(item); renderAttachments();
    // PDFs and Office files go to the server to have their text read; images are resized for vision.
    if (kind === 'pdf' || kind === 'document') {
      try {
        const parsed = await api('/api/attachments/inspect', { provider: state.provider, attachment: item });
        item.text = parsed.text || '';
        item.kind = parsed.kind || item.kind;
        item.parseStatus = parsed.visualPages > 0
          ? `${parsed.visualPages} page(s) need vision OCR`
          : (parsed.parsedCharacters > 0 ? `native text ready · ${parsed.parsedCharacters.toLocaleString()} chars` : 'no readable content');
      } catch (error) { item.parseStatus = `parse error: ${error.message}`; }
    } else if (kind === 'image') {
      item.parseStatus = 'Parsing... spectacles on, facts only!'; renderAttachments();
      try {
        const prepared = await prepareDocumentImage(file);
        item.width = prepared.width; item.height = prepared.height;
        item.sourceWidth = prepared.sourceWidth; item.sourceHeight = prepared.sourceHeight;
        item.mime = prepared.mime; item.base64 = prepared.base64; item.ocrRequired = true;
        item.text = `Original image: ${prepared.sourceWidth} x ${prepared.sourceHeight} px. Whole-image vision input: ${prepared.width} x ${prepared.height} px.`;
        item.parseStatus = prepared.resized ? 'Vision ready · whole image optimized' : 'Vision ready · original resolution';
      } catch (error) { item.ocrRequired = true; item.parseStatus = `vision input ready: ${error.message}`; }
    }
    else if (kind === 'binary') item.parseStatus = 'binary';
    currentBytes += file.size; renderAttachments();
  }
}

/** Draws a chip for each file waiting to be sent, with a button to remove it. */
function renderAttachments() {
  els.attachments.replaceChildren();
  state.attachments.forEach((file, index) => {
    const chip = document.createElement('div'); chip.className = 'attachment-chip';
    const label = document.createElement('span'); label.textContent = `${file.name} · ${formatSize(file.size)}${file.parseStatus ? ` · ${file.parseStatus}` : ''}`;
    const remove = document.createElement('button'); remove.textContent = '×'; remove.title = 'Remove';
    remove.addEventListener('click', () => { state.attachments.splice(index, 1); renderAttachments(); });
    chip.append(label, remove); els.attachments.appendChild(chip);
  });
}

/** True for files that can be read as plain text, judged by type or extension. */
function isTextLike(file) { return file.type.startsWith('text/') || /\.(txt|md|json|jsonl|ya?ml|xml|csv|tsv|js|mjs|cjs|ts|tsx|jsx|py|java|c|cc|cpp|h|hpp|cs|go|rs|rb|php|swift|kt|kts|sql|sh|bash|zsh|ps1|html?|css|scss|less|vue|svelte|toml|ini|cfg|conf|log|tex)$/i.test(file.name); }
/** Guesses a file's type from its extension, for when the browser does not report one. */
function mimeFromName(name) { if (/\.docx$/i.test(name)) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'; if (/\.pptx$/i.test(name)) return 'application/vnd.openxmlformats-officedocument.presentationml.presentation'; if (/\.xlsx$/i.test(name)) return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'; if (/\.rtf$/i.test(name)) return 'application/rtf'; if (/\.doc$/i.test(name)) return 'application/msword'; if (/\.pdf$/i.test(name)) return 'application/pdf'; if (/\.png$/i.test(name)) return 'image/png'; if (/\.jpe?g$/i.test(name)) return 'image/jpeg'; if (/\.webp$/i.test(name)) return 'image/webp'; if (/\.gif$/i.test(name)) return 'image/gif'; if (/\.bmp$/i.test(name)) return 'image/bmp'; if (/\.svg$/i.test(name)) return 'image/svg+xml'; return 'application/octet-stream'; }
/** Reads a file and resolves with its content as base64 text. */
function toBase64(file) { return new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result).split(',')[1] || ''); reader.onerror = () => reject(reader.error); reader.readAsDataURL(file); }); }
/** Shrinks a large image if needed and re-encodes it, so the model can look at the whole picture. */
async function prepareDocumentImage(file) {
  const image = await decodeImage(file);
  const sourceWidth = image.width; const sourceHeight = image.height;
  if (!sourceWidth || !sourceHeight) throw new Error('image dimensions could not be read');
  // Preserve the complete image while bounding vision cost and browser memory.
  const maxEdge = 3072; const maxPixels = 8_000_000;
  const scale = Math.min(1, maxEdge / Math.max(sourceWidth, sourceHeight), Math.sqrt(maxPixels / (sourceWidth * sourceHeight)));
  const width = Math.max(1, Math.round(sourceWidth * scale)); const height = Math.max(1, Math.round(sourceHeight * scale));
  const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height;
  const context = canvas.getContext('2d', { alpha: false });
  if (!context) throw new Error('canvas is unavailable');
  context.fillStyle = '#fff'; context.fillRect(0, 0, width, height);
  context.imageSmoothingEnabled = true; context.imageSmoothingQuality = 'high';
  context.drawImage(image, 0, 0, sourceWidth, sourceHeight, 0, 0, width, height);
  // Lossless PNG protects hard edges in drawings and document screenshots.
  const mime = /png|gif|bmp|tiff|svg/i.test(file.type || file.name) ? 'image/png' : 'image/jpeg';
  const blob = await canvasBlob(canvas, mime, .95);
  image.close?.();
  return { sourceWidth, sourceHeight, width, height, mime, base64: await toBase64(blob), resized: scale < 1 };
}
/** Decodes an image file into a picture that can be drawn on a canvas. */
async function decodeImage(file) {
  if ('createImageBitmap' in window) return createImageBitmap(file, { imageOrientation: 'from-image' });
  return await new Promise((resolve, reject) => { const url = URL.createObjectURL(file); const image = new Image(); image.onload = () => { URL.revokeObjectURL(url); resolve(image); }; image.onerror = () => { URL.revokeObjectURL(url); reject(new Error('image decode failed')); }; image.src = url; });
}
/** Encodes a canvas as an image file of the given type, as a Promise. */
function canvasBlob(canvas, type, quality) { return new Promise((resolve, reject) => canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('image encoding failed')), type, quality)); }
