function renderMessages() {
  // Redraws the whole chat: past messages, the run in progress, plans and proposed changes.
  els.messages.replaceChildren();
  if (!state.messages.length && !state.busy) els.messages.appendChild(emptyStateCard());
  for (const message of state.messages) els.messages.appendChild(messageCard(message));
  if (state.busy) els.messages.appendChild(activeRunCard());

  // A pending plan normally lives inside the active assistant message. Keep
  // this fallback for restored/host state where no active run is visible.
  if (!state.busy) renderPlans(els.messages);
  renderProposals(els.messages);
  renderStatusBar();
  requestAnimationFrame(() => { els.messages.scrollTop = els.messages.scrollHeight; });
}

// The welcome text shown before the first message.
function emptyStateCard() {
  const empty = document.createElement('div');
  empty.className = 'empty-state';
  empty.innerHTML = '<div class="empty-title">Vectra</div><div>Ask about code, create or edit files, parse PDF/DOCX, attach images, or run approved tools in Agent mode.</div>';
  return empty;
}

// One finished message: who wrote it, its text, its work log and its attachments.
function messageCard(message) {
  const card = document.createElement('article');
  card.className = `message ${message.role}`;
  const content = document.createElement('div');
  content.className = 'message-content';
  if (message.role === 'assistant') {
    renderMarkdownInto(content, message.content);
  } else {
    content.textContent = message.content;
  }
  card.append(messageHeader(message), content);
  const completedSteps = executionHistory.get(message.id);
  if (message.role === 'assistant' && completedSteps?.length) card.appendChild(workLogTrail(completedSteps));
  if (message.attachments?.length) card.appendChild(messageAttachments(message.attachments));
  return card;
}

// The line above a message: the sender, plus "Edit & resend" on the user's own prompts.
function messageHeader(message) {
  const header = document.createElement('div');
  header.className = 'message-header';
  const meta = document.createElement('div');
  meta.className = 'message-meta';
  if (message.role === 'assistant') meta.append(...agentIdentity(false));
  else meta.textContent = 'You';
  header.appendChild(meta);
  if (message.role === 'user') {
    const edit = button('Edit & resend', 'message-action', () => beginEdit(message));
    edit.disabled = state.busy;
    edit.title = 'Edit this prompt and resend from this point';
    header.appendChild(edit);
  }
  return header;
}

// The collapsed "Work log" under a finished answer: totals first, then every step.
function workLogTrail(completedSteps) {
  const trail = document.createElement('details');
  trail.className = 'execution-trail';
  const summary = document.createElement('summary');
  summary.textContent = workLogSummary(completedSteps);
  trail.appendChild(summary);
  const usage = completedSteps.usage;
  if (usage) {
    const local = usage.provider === 'llamaCpp' || usage.provider === 'ollama' || (usage.provider === 'openaiCompatible' && state.isLocal);
    const totals = document.createElement('div');
    totals.className = 'activity-usage';
    totals.textContent = `${usage.model} · ${usage.calls} model call${usage.calls === 1 ? '' : 's'} · ` +
      `≈${shortCount(usage.inputTokens)} tokens in, ≈${shortCount(usage.outputTokens)} out (estimated) · ` +
      (local ? 'local model, no API cost' : 'API cost is billed by your provider and not tracked here');
    trail.appendChild(totals);
  }
  for (const line of runDigest(completedSteps)) {
    const digest = document.createElement('div');
    digest.className = 'activity-usage';
    digest.textContent = line;
    trail.appendChild(digest);
  }
  trail.appendChild(buildActivityLog(completedSteps, true));
  return trail;
}

// The one-line title of a work log: steps, tool calls, agents, time taken and tokens.
function workLogSummary(completedSteps) {
  const usage = completedSteps.usage;
  const plural = (total, word) => (total ? ` · ${total} ${word}${total === 1 ? '' : 's'}` : '');
  const startedAt = completedSteps.find((step) => step.at)?.at;
  const endedAt = Math.max(0, ...completedSteps.map((step) => step.until || 0));
  return `Work log · ${completedSteps.length} step${completedSteps.length === 1 ? '' : 's'}` +
    plural(completedSteps.filter((step) => step.tool && step.tool !== 'model_call' && step.tool !== 'workspace_context').length, 'tool call') +
    plural(completedSteps.filter((step) => step.agent).length, 'agent') +
    (startedAt && endedAt > startedAt ? ` · ${formatElapsed(endedAt - startedAt)}` : '') +
    (usage ? ` · ≈${shortCount(usage.inputTokens + usage.outputTokens)} tokens` : '');
}

// A token count short enough for one line: 1500 becomes 1.5k.
function shortCount(value) {
  return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value);
}

// The files that were sent with a message, as read-only chips.
function messageAttachments(attachments) {
  const row = document.createElement('div');
  row.className = 'message-attachments';
  for (const attachment of attachments) {
    const chip = document.createElement('span');
    chip.className = 'attachment-readonly';
    chip.textContent = `${iconFor(attachment.kind)} ${attachment.name}`;
    row.appendChild(chip);
  }
  return row;
}

// The message for the run in progress: reasoning, the streaming answer or the step log, then checklist and plans.
function activeRunCard() {
  const card = document.createElement('article');
  card.className = 'message assistant activity-message';
  card.setAttribute('aria-live', 'polite');
  card.setAttribute('aria-busy', 'true');
  const meta = document.createElement('div');
  meta.className = 'message-meta';
  meta.append(...agentIdentity(true));
  card.appendChild(meta);
  // Live model reasoning renders above the answer/steps, Claude-style.
  if (thinkingText) card.appendChild(buildThinkingBlock());
  if (streamText) {
    // A conversational (Ask) reply streams live; tool/agent steps still
    // only report progress text, since partial tool-call JSON isn't
    // meaningful to show mid-generation.
    const content = document.createElement('div');
    content.className = 'message-content';
    renderMarkdownInto(content, streamText);
    const cursor = document.createElement('span');
    cursor.className = 'stream-cursor';
    content.appendChild(cursor);
    card.appendChild(content);
  } else {
    card.appendChild(buildActivityLog());
  }
  // The checklist is part of Vectra's in-progress turn, not a separate
  // floating panel: it renders inside this message card, under the step
  // log, exactly like the plan approval cards below it.
  renderTodos(card);
  renderPlans(card);
  return card;
}

/** Use Vectra's real logo as the response identity; animate only live work. */
function agentIdentity(active) {
  const icon = document.querySelector('.brand-icon').cloneNode(true);
  icon.removeAttribute('alt');
  icon.className = `response-brain${active ? ' active' : ''}`;
  const label = document.createElement('span');
  label.textContent = active ? 'Vectra is working' : 'Vectra';
  return [icon, label];
}
