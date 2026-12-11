function setHistoryOpen(open) {
  // Shows or hides the saved-chats panel, and asks for a fresh list when it opens.
  els.historyPanel.classList.toggle('hidden', !open);
  els.historyToggle.classList.toggle('active', open);
  els.historyToggle.setAttribute('aria-expanded', String(open));
  if (open) vscode.postMessage({ type: 'refreshHistory' });
}

// Lists the saved chats, each with an open and a delete button.
function renderHistory() {
  els.history.replaceChildren();
  for (const chat of state.history || []) {
    const row = document.createElement('div');
    row.className = 'history-item';
    const open = button(chat.title || 'New chat', 'history-open', () => {
      setHistoryOpen(false);
      vscode.postMessage({ type: 'openHistory', id: chat.id });
    });
    open.title = chat.title || 'New chat';
    open.disabled = state.busy;
    const remove = button('×', 'history-delete', () => vscode.postMessage({ type: 'deleteHistory', id: chat.id }));
    remove.title = 'Delete local chat';
    remove.disabled = state.busy;
    row.append(open, remove);
    els.history.appendChild(row);
  }
  if (!(state.history || []).length) {
    const empty = document.createElement('div');
    empty.className = 'history-empty';
    empty.textContent = 'Saved chats appear here.';
    els.history.appendChild(empty);
  }
}
