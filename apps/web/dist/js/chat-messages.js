import { els, state } from './state.js';
import { formatSize } from './format.js';
import { editMessage, resendMessage } from './chat-send.js';
import { renderAttachments } from './attachments.js';
import { renderMarkdownInto } from './markdown.js';
import { openArtifactViewer, downloadSvgAsPng } from './file-viewer.js';
import { buildWebThinkingBlock, buildWebActivityLog, buildWebExecutionTrail } from './work-log.js';
import { renderStatusBar } from './agent-map.js';
export { render };

/** Redraws the whole conversation, the send button, the attachments and the status strip. */
function render() {
  els.messages.replaceChildren();
  // An empty chat shows the welcome screen.
  if (!state.messages.length) {
    const welcome = document.createElement('div'); welcome.className = 'welcome';
    welcome.innerHTML = '<img class="hero-mark" src="/VectraLogo.png" alt="Vectra logo" /><h1>How can Vectra help?</h1><p>Chat, analyze code and documents, or run a local GGUF model with llama.cpp.</p>';
    els.messages.appendChild(welcome);
  } else {
    state.messages.forEach((message, index) => {
      const wrap = document.createElement('article'); wrap.className = `web-message ${message.role}${message.pending ? ' pending' : ''}`;
      if (message.pending) { wrap.setAttribute('aria-live', 'polite'); wrap.setAttribute('aria-busy', 'true'); }
      // Avatar: the Vectra logo for the assistant, a letter for the user.
      const avatar = document.createElement('div'); avatar.className = `avatar ${message.role === 'assistant' ? 'vectra-avatar' : 'user-avatar'}`;
      if (message.role === 'assistant') {
        const logo = document.createElement('img');
        logo.src = '/VectraLogo.png';
        logo.alt = 'Vectra';
        avatar.appendChild(logo);
      } else {
        avatar.textContent = 'Y';
      }
      // The sender's name, then the content: a live work log, a formatted answer, or the user's plain text.
      const body = document.createElement('div'); body.className = 'web-message-body';
      const name = document.createElement('div'); name.className = 'web-message-name'; name.textContent = message.role === 'assistant' ? 'Vectra' : 'You';
      const content = document.createElement('div'); content.className = 'web-message-content';
      if (message.pending && !message.content) {
        if (message.thinking) content.appendChild(buildWebThinkingBlock(message));
        content.appendChild(buildWebActivityLog(message.activityLog));
      } else if (message.role === 'assistant') {
        if (message.pending && message.thinking) content.appendChild(buildWebThinkingBlock(message));
        if (message.activityLog?.length) content.appendChild(buildWebExecutionTrail(message));
        renderMarkdownInto(content, message.content);
        if (message.pending) { const cursor = document.createElement('span'); cursor.className = 'stream-cursor'; content.appendChild(cursor); }
      } else {
        content.textContent = message.content;
        // Uploaded files stay visible on the user's message for the whole chat.
        if (message.files?.length) {
          const filesRow = document.createElement('div'); filesRow.className = 'message-files';
          for (const file of message.files) {
            const chip = document.createElement('span'); chip.className = 'attachment-chip';
            chip.textContent = `📎 ${file.name} · ${formatSize(file.size)}`;
            filesRow.appendChild(chip);
          }
          content.appendChild(filesRow);
        }
      }
      body.append(name, content);
      // User messages get Edit and Resend buttons.
      if (message.role === 'user' && !message.pending) {
        const actions = document.createElement('div'); actions.className = 'message-actions';
        const edit = document.createElement('button'); edit.textContent = state.editingIndex === index ? 'Editing' : 'Edit'; edit.disabled = state.busy; edit.addEventListener('click', () => editMessage(index));
        const resend = document.createElement('button'); resend.textContent = 'Resend'; resend.disabled = state.busy; resend.addEventListener('click', () => void resendMessage(index));
        actions.append(edit, resend); body.appendChild(actions);
      }
      // Files the assistant produced get Preview and Download buttons.
      if (message.artifacts?.length) { const row=document.createElement('div'); row.className='artifact-row'; for (const artifact of message.artifacts) {
        // Every artifact stays previewable after the automatic viewer opening.
        const a=document.createElement('a'); a.className='artifact-download'; a.download=artifact.name; a.href=`data:${artifact.mime};base64,${artifact.base64}`; a.textContent=`Download ${artifact.name}`; row.appendChild(a);
        const view=document.createElement('button'); view.className='artifact-view'; view.textContent='Preview'; view.addEventListener('click', () => openArtifactViewer(artifact)); row.prepend(view);
        // Drawn SVG figures also download as PNG, rasterized in the browser.
        if (artifact.mime === 'image/svg+xml') { const png=document.createElement('button'); png.className='artifact-view'; png.textContent='Download PNG'; png.addEventListener('click', () => downloadSvgAsPng(artifact)); row.appendChild(png); } } body.appendChild(row); }
      wrap.append(avatar, body); els.messages.appendChild(wrap);
    });
    // Scroll to the newest message once the browser has laid the page out.
    requestAnimationFrame(() => { els.messages.scrollTop = els.messages.scrollHeight; });
  }
  // The send button becomes a stop button while a reply is being generated.
  els.send.disabled = false;
  els.send.textContent = state.busy ? '■' : '↑';
  els.send.title = state.busy ? 'Stop generating' : 'Send';
  renderAttachments();
  renderStatusBar();
}
