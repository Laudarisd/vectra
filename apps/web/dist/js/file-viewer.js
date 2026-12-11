import { els, state } from './state.js';
import { formatSize } from './format.js';
import { api } from './server-requests.js';
import { persistChat } from './chat-history.js';
import { renderMarkdownInto } from './markdown.js';
export { openArtifactViewer, downloadSvgAsPng };

// --- Universal artifact inspector: safe previews before download ---
let viewerObjectUrl = '';
/** Opens the side panel with a preview that suits the file: image, PDF, editable text, or a notice. */
function openArtifactViewer(artifact) {
  if (viewerObjectUrl) { URL.revokeObjectURL(viewerObjectUrl); viewerObjectUrl = ''; }
  els.viewerTitle.textContent = artifact.title || artifact.name;
  els.viewerMeta.textContent = `${artifactTypeLabel(artifact)} · ${formatSize(base64ByteLength(artifact.base64))}`;
  els.viewerDownload.download = artifact.name;
  els.viewerDownload.href = `data:${artifact.mime};base64,${artifact.base64}`;
  els.viewerStage.replaceChildren();
  if (artifact.view === 'image' || String(artifact.mime).startsWith('image/')) return openImageArtifact(artifact);
  if (artifact.mime === 'application/pdf') {
    const frame = document.createElement('iframe'); frame.className = 'viewer-document'; frame.title = `${artifact.name} PDF preview`;
    viewerObjectUrl = URL.createObjectURL(base64Blob(artifact.base64, artifact.mime)); frame.src = viewerObjectUrl; els.viewerStage.appendChild(frame);
  } else if (isTextArtifact(artifact) || artifact.mime === 'text/markdown') {
    openArtifactEditor(artifact);
  } else if (artifact.previewText) {
    const content = document.createElement('article'); content.className = 'viewer-markdown'; renderMarkdownInto(content, artifact.previewText); els.viewerStage.appendChild(content);
  } else {
    const empty = document.createElement('div'); empty.className = 'viewer-empty'; empty.innerHTML = '<div><strong>Preview unavailable</strong>This file can still be downloaded and opened in its native application.</div>'; els.viewerStage.appendChild(empty);
  }
  showViewerPanel();
}

// --- Editor: text, code and Markdown results open in an editable side panel, like a canvas ---
let editorSaveTimer = 0;
/** Shows a text file in an editable box with Copy, a Markdown preview switch and typing suggestions. */
function openArtifactEditor(artifact) {
  const markdown = artifact.mime === 'text/markdown' || artifact.name.toLowerCase().endsWith('.md');
  // The text box, filled with the file's text.
  const editor = document.createElement('textarea');
  editor.className = 'viewer-editor'; editor.spellcheck = false;
  editor.setAttribute('aria-label', `Edit ${artifact.name}`);
  editor.value = artifact.previewText || decodeArtifactText(artifact);
  // The rendered Markdown view, and a toolbar holding a note and a Copy button.
  const preview = document.createElement('article'); preview.className = 'viewer-markdown';
  const bar = document.createElement('div'); bar.className = 'viewer-toolbar';
  const note = document.createElement('span'); note.className = 'viewer-note'; note.textContent = 'Edit here. Changes are kept in this chat and used by Download.';
  const copy = document.createElement('button'); copy.type = 'button'; copy.className = 'artifact-view'; copy.textContent = 'Copy';
  copy.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(editor.value); copy.textContent = 'Copied'; } catch { copy.textContent = 'Copy failed'; }
    setTimeout(() => { copy.textContent = 'Copy'; }, 1400);
  });
  bar.append(note, copy);
  // Markdown opens as the rendered page, with a switch to its source.
  const showPreview = (on) => {
    if (on) { preview.replaceChildren(); renderMarkdownInto(preview, editor.value); }
    preview.hidden = !on; editor.hidden = on;
  };
  // Markdown files get a button that switches between the rendered page and its source.
  if (markdown) {
    const toggle = document.createElement('button'); toggle.type = 'button'; toggle.className = 'artifact-view'; toggle.textContent = 'Edit';
    toggle.addEventListener('click', () => { const editing = !editor.hidden; showPreview(editing); toggle.textContent = editing ? 'Edit' : 'Preview'; });
    bar.insertBefore(toggle, copy);
  }
  // Every edit updates the file held in the chat, and is saved shortly after typing stops.
  editor.addEventListener('input', () => {
    // The artifact itself is updated, so Download, the chat card and saved history all carry the edit.
    artifact.base64 = textToBase64(editor.value);
    artifact.previewText = editor.value;
    els.viewerDownload.href = `data:${artifact.mime};base64,${artifact.base64}`;
    els.viewerMeta.textContent = `${artifactTypeLabel(artifact)} · ${formatSize(base64ByteLength(artifact.base64))} · edited`;
    clearTimeout(editorSaveTimer);
    editorSaveTimer = setTimeout(() => { void persistChat().catch((error) => console.warn('Could not save the edit:', error)); }, 700);
  });
  els.viewerStage.append(bar, editor, preview);
  // Typing suggestions (editor-suggestions.js): the server asks the model the user has connected.
  window.VectraEditorSuggestions?.attach(editor, {
    language: artifact.name.includes('.') ? artifact.name.split('.').pop().toLowerCase() : 'text',
    fileName: artifact.name,
    request: (body) => api('/api/complete', {
      provider: state.provider, apiKey: state.apiKey, baseUrl: state.baseUrl,
      allowInsecureTls: state.allowInsecureTls, model: state.model, ...body
    })
  });
  showPreview(markdown);
  showViewerPanel();
}

/** UTF-8 text as base64, built in chunks so a large file does not overflow the call stack. */
function textToBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
}

/** Shows an image in the side panel, with any labelled boxes drawn on top of it. */
function openImageArtifact(artifact) {
  const frame = document.createElement('div'); frame.className = 'viewer-frame';
  const img = document.createElement('img');
  img.alt = artifact.title || artifact.name;
  img.src = `data:${artifact.mime};base64,${artifact.base64}`;
  frame.appendChild(img);
  // Box coordinates are fractions of the image (0..1), so plain % positioning scales with it.
  for (const box of artifact.boxes || []) {
    const overlay = document.createElement('div'); overlay.className = 'viewer-box';
    overlay.style.left = `${box.x * 100}%`; overlay.style.top = `${box.y * 100}%`;
    overlay.style.width = `${box.w * 100}%`; overlay.style.height = `${box.h * 100}%`;
    if (box.label) { const tag = document.createElement('span'); tag.className = 'viewer-box-label'; tag.textContent = box.label; overlay.appendChild(tag); }
    frame.appendChild(overlay);
  }
  els.viewerStage.appendChild(frame);
  showViewerPanel();
}

/** Reveals the side panel and tells the page layout that it is open. */
function showViewerPanel() {
  els.viewerPanel.hidden = false;
  document.querySelector('.app-shell').classList.add('viewer-open');
}

/** Hides the side panel and frees the temporary link made for a PDF preview. */
function closeImageViewer() {
  if (viewerObjectUrl) { URL.revokeObjectURL(viewerObjectUrl); viewerObjectUrl = ''; }
  els.viewerPanel.hidden = true;
  document.querySelector('.app-shell').classList.remove('viewer-open');
}
// The side panel's close button.
els.viewerClose.addEventListener('click', closeImageViewer);

/** Turns base64 text back into a binary Blob of the given type. */
function base64Blob(base64, mime) { const bytes=Uint8Array.from(atob(base64), char=>char.charCodeAt(0)); return new Blob([bytes], { type:mime }); }
/** The size in bytes of the data that a base64 string holds. */
function base64ByteLength(base64) { return Math.max(0, Math.floor(String(base64||'').length * .75) - ((String(base64||'').match(/=*$/)||[''])[0].length)); }
/** Decodes a file's base64 content into readable text. */
function decodeArtifactText(artifact) { try { return new TextDecoder().decode(Uint8Array.from(atob(artifact.base64), char=>char.charCodeAt(0))); } catch { return 'This text preview could not be decoded.'; } }
/** True for files that can be shown and edited as plain text, judged by type or extension. */
function isTextArtifact(artifact) { return /^text\//i.test(artifact.mime) || /\.(?:txt|json|csv|html?|py|js|mjs|cjs|ts|tsx|jsx|cs|cpp|cc|cxx|c|h|hpp|java|go|rs|rb|php|sh|sql|ya?ml|xml)$/i.test(artifact.name); }
/** A friendly name for the file's type, shown in the side panel's header. */
function artifactTypeLabel(artifact) { if (artifact.mime==='application/pdf') return 'PDF'; if (/wordprocessingml|\.docx$/i.test(`${artifact.mime} ${artifact.name}`)) return 'Word document'; if (artifact.mime==='text/markdown') return 'Markdown'; if (String(artifact.mime).startsWith('image/')) return 'Image'; return artifact.mime || 'File'; }

// Rasterize an SVG artifact to PNG in the browser and trigger the download.
function downloadSvgAsPng(artifact) {
  const img = new Image();
  img.onload = () => {
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth || 1200; canvas.height = img.naturalHeight || 800;
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    const a = document.createElement('a');
    a.download = artifact.name.replace(/\.svg$/i, '') + '.png';
    a.href = canvas.toDataURL('image/png');
    a.click();
  };
  img.src = `data:${artifact.mime};base64,${artifact.base64}`;
}
