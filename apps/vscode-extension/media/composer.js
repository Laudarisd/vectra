function send() {
  // Sends the typed prompt to the extension, as a new message or as an edit of an earlier one.
  const text = els.prompt.value.trim();
  if (!text || state.busy || !state.workspaceTrusted) return;
  activitySteps = [];
  vscode.postMessage({
    type: 'send',
    text,
    mode,
    ...(editingMessageId ? { editMessageId: editingMessageId } : {})
  });
  editingMessageId = '';
  els.prompt.value = '';
  persistComposerState();
  renderComposer();
  updatePlaceholder();
}

/** Fill the composer and resend from this message when the user submits. */
function beginEdit(message) {
  if (state.busy) return;
  editingMessageId = message.id;
  mode = message.mode || mode;
  els.prompt.value = message.content;
  persistComposerState();
  renderModes();
  renderComposer();
  updatePlaceholder();
  els.prompt.focus();
  els.prompt.setSelectionRange(els.prompt.value.length, els.prompt.value.length);
}

// Leaves edit mode, optionally clearing the prompt box.
function cancelEditing(clearText) {
  editingMessageId = '';
  if (clearText) els.prompt.value = '';
  persistComposerState();
  renderComposer();
  updatePlaceholder();
}

// Remembers the mode and the message being edited while the panel is hidden.
function persistComposerState() {
  vscode.setState({ mode, editingMessageId });
}

// Shows the current permission choice on its button.
function renderPermissionMode() {
  const full = state.permissionMode === 'full';
  els.permission.innerHTML = `${full ? 'Full permission' : 'Ask me'} <span aria-hidden="true">⌄</span>`;
  // The button shows the current choice, so it is always drawn as selected, like the mode buttons.
  els.permission.classList.add('active');
  els.permission.disabled = state.busy;
  els.permission.title = full
    ? 'Full permission: edits and terminal commands run automatically for this workspace'
    : 'Ask me: approve plans, file changes, commands, and path operations';
}

// Highlights the selected mode button.
function renderModes() {
  document.querySelectorAll('.mode').forEach((control) => {
    control.classList.toggle('active', control.dataset.mode === mode);
  });
}

// Enables, hides and labels the composer buttons for the current state.
function renderComposer() {
  els.prompt.disabled = !state.workspaceTrusted;
  els.attach.disabled = state.busy || !state.workspaceTrusted;
  els.send.classList.toggle('hidden', state.busy);
  els.send.disabled = !state.workspaceTrusted;
  els.send.textContent = editingMessageId ? 'Resend' : 'Send';
  els.stop.classList.toggle('hidden', !state.busy);
  renderSuggestions();
}

/**
 * Typing suggestions happen in the editor, not in this panel, so their state is
 * shown here at the top: a small label next to the logo says whether suggestions
 * are on, and blinks slowly while one is being written.
 */
function renderSuggestionState(state, detail) {
  const labels = { ready: 'Suggestions on', working: 'Suggesting…', blocked: 'Suggestions off', empty: 'No suggestion', failed: 'Suggestion failed' };
  els.suggestionChip.textContent = labels[state] || '';
  els.suggestionChip.title = detail || '';
  els.suggestionChip.className = `suggestion-chip ${state}`;
  els.suggestionChip.classList.toggle('hidden', !labels[state]);
}

/** Follow-up prompts suggested by the extension. Clicking one fills the box; the user still presses Send. */
function renderSuggestions() {
  const items = state.busy || els.prompt.value.trim() ? [] : (state.suggestions || []);
  els.suggestions.replaceChildren(...items.map((text) => button(text, 'suggestion', () => {
    els.prompt.value = text;
    els.prompt.focus();
    renderSuggestions();
  })));
  els.suggestions.classList.toggle('hidden', !items.length);
}

// Lists the files waiting to be sent, each with a remove button.
function renderAttachments() {
  els.attachments.replaceChildren();
  for (const attachment of state.attachments || []) {
    const chip = document.createElement('div');
    chip.className = 'attachment-chip';
    const label = document.createElement('span');
    label.textContent = `${iconFor(attachment.kind)} ${attachment.name} · ${formatSize(attachment.size)}`;
    const remove = document.createElement('button');
    remove.textContent = '×';
    remove.title = 'Remove';
    remove.addEventListener('click', () => vscode.postMessage({ type: 'removeAttachment', id: attachment.id }));
    chip.append(label, remove);
    els.attachments.appendChild(chip);
  }
}

// Sets the hint text in the prompt box for the current mode.
function updatePlaceholder() {
  if (editingMessageId) {
    els.prompt.placeholder = 'Edit this message, then choose Resend. Press Escape to cancel editing.';
    return;
  }
  els.prompt.placeholder = mode === 'agent'
    ? 'Tell Vectra what to build, edit, create, delete, run, or test…'
    : mode === 'ask'
      ? 'Ask about this repository or attach PDF, Word, code, or images…'
      : 'Ask Vectra to explain the exact selected code…';
}
