import { els, state, persistSession } from './state.js';
import { request } from './server-requests.js';
import { render } from './chat-messages.js';
import { autoGrow } from './chat-send.js';
import { syncModelSelect } from './model-connection.js';
import { updateProviderUi } from './local-models.js';
export { loadHistory, persistChat };

// Sidebar buttons: new chat, refresh the chat list.
els.newChat.addEventListener('click', newChat);
els.refreshHistory.addEventListener('click', () => loadHistory().catch((error) => alert(error.message)));

/** Clears the screen and state for a fresh, unsaved chat. */
function newChat() {
  if (state.busy) return;
  state.currentChatId = '';
  state.messages = [];
  state.attachments = [];
  state.editingIndex = -1;
  els.prompt.value = '';
  els.prompt.placeholder = 'Message Vectra';
  autoGrow();
  render();
  renderHistory();
}

/** Fetches the list of saved chats from the server and redraws the sidebar. */
async function loadHistory() {
  const data = await request('/api/chats');
  state.history = data.chats || [];
  renderHistory();
}

/** Loads one saved chat, along with the provider and model it was using. */
async function openChat(id) {
  if (state.busy || id === state.currentChatId) return;
  const chat = await request(`/api/chats/${encodeURIComponent(id)}`);
  state.currentChatId = chat.id;
  state.messages = Array.isArray(chat.messages) ? chat.messages : [];
  state.attachments = [];
  state.editingIndex = -1;
  if (chat.provider) state.provider = chat.provider;
  if (chat.model) state.model = chat.model;
  persistSession();
  syncModelSelect();
  updateProviderUi();
  render();
  renderHistory();
}

/** Deletes a saved chat after the user confirms. */
async function deleteChat(id) {
  if (state.busy || !confirm('Delete this local chat permanently?')) return;
  await request(`/api/chats/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (state.currentChatId === id) newChat();
  await loadHistory();
}

/** Draws the sidebar: one row per saved chat, with buttons to open and delete it. */
function renderHistory() {
  els.chatHistory.replaceChildren();
  for (const chat of state.history) {
    const row = document.createElement('div');
    row.className = `history-item${chat.id === state.currentChatId ? ' active' : ''}`;
    const open = document.createElement('button');
    open.className = 'history-open';
    open.title = chat.title;
    open.textContent = chat.title || 'New chat';
    open.addEventListener('click', () => openChat(chat.id).catch((error) => alert(error.message)));
    const remove = document.createElement('button');
    remove.className = 'history-delete';
    remove.title = 'Delete chat';
    remove.textContent = '×';
    remove.addEventListener('click', () => deleteChat(chat.id).catch((error) => alert(error.message)));
    row.append(open, remove);
    els.chatHistory.appendChild(row);
  }
  if (!state.history.length) {
    const empty = document.createElement('div');
    empty.className = 'history-empty';
    empty.textContent = 'Your local chats will appear here.';
    els.chatHistory.appendChild(empty);
  }
}

/** Saves the current chat on the server (as new, or as an update), leaving out unfinished replies. */
async function persistChat() {
  const cleanMessages = state.messages.filter((message) => !message.pending).map(({ role, content, artifacts, files, createdAt }) => ({ role, content, artifacts: artifacts || [], ...(files?.length ? { files } : {}), createdAt }));
  const payload = { provider: state.provider, model: state.model, messages: cleanMessages };
  const saved = state.currentChatId
    ? await request(`/api/chats/${encodeURIComponent(state.currentChatId)}`, { method: 'PUT', body: payload })
    : await request('/api/chats', { method: 'POST', body: payload });
  state.currentChatId = saved.id;
  await loadHistory();
}
