// Beginner guide: Controls the VS Code sidebar interface and sends user actions to the extension host.
(function () {
  const vscode = acquireVsCodeApi();
  const saved = vscode.getState() || {};
  let mode = saved.mode || 'agent';
  let editingMessageId = saved.editingMessageId || '';
  // A running log of step entries for the current request, oldest first. The
  // last entry is "in progress" (spinner); everything before it is "done"
  // (checkmark) — this is what makes file-by-file progress visible instead
  // of one line that keeps getting silently overwritten. Each entry is
  // { text, role? } -- role is set while a Deep Agents role subagent
  // (planner/researcher/coder/tester/reviewer/security/documentation) is
  // active, so consecutive same-role entries can render nested under one
  // collapsible group instead of a flat line.
  let activitySteps = [];
  let activeSubagentRoles = [];
  let streamId = '';
  let streamText = '';
  // Live model reasoning (<think> text) for the current request, plus when it started.
  let thinkingText = '';
  let thinkingStartedAt = 0;
  // Attach finished work logs to their response without rerunning any task.
  const executionHistory = new Map();
  let resolvedPlans = [];
  const collapsedPlanIds = new Set();
  const dismissedPlanIds = new Set();
  const reviewedPlanSteps = new Map();
  // Signature of the checklist the user closed. The panel stays hidden until
  // the agent actually changes the list, so dismissing it once does not hide
  // real progress on the next step.
  let dismissedTodoSignature = '';
  let state = {
    messages: [], history: [], proposals: [], todos: [], plan: null, attachments: [], busy: false,
    provider: 'llamaCpp', model: '', localModelName: '', localModelRunning: false,
    visionEnabled: false, hasKey: true, chatgptConnected: false, chatgptAccount: '', isLocal: true, workspaceTrusted: true,
    deviceMode: 'auto', permissionMode: 'ask', gpuInfo: '', theme: 'auto'
  };

  const $ = (id) => document.getElementById(id);
  const els = {
    messages: $('messages'), history: $('chatHistory'), historyPanel: $('historyPanel'), attachments: $('attachments'),
    prompt: $('prompt'), send: $('sendButton'), stop: $('stopButton'), attach: $('attachButton'),
    clear: $('clearButton'), historyToggle: $('historyButton'), permission: $('permissionButton'), cloud: $('cloudConnectionButton'), api: $('apiKeyButton'), local: $('localModelButton'), test: $('testButton'),
    download: $('downloadModelButton'),
    settings: $('settingsButton'), dialog: $('settingsDialog'), runtime: $('runtimeInfo'),
    capability: $('capabilityInfo'), advanced: $('advancedSettingsButton'), support: $('supportButton'),
    deviceMode: $('deviceMode'), gpuInfo: $('gpuInfo'), themeMode: $('themeMode')
  };

  document.querySelectorAll('.mode').forEach((control) => control.addEventListener('click', () => {
    mode = control.dataset.mode;
    persistComposerState();
    renderModes();
    updatePlaceholder();
  }));
  els.send.addEventListener('click', send);
  els.stop.addEventListener('click', () => vscode.postMessage({ type: 'stop' }));
  els.attach.addEventListener('click', () => vscode.postMessage({ type: 'attachFiles' }));
  els.clear.addEventListener('click', () => {
    cancelEditing(true);
    vscode.postMessage({ type: 'clearChat' });
  });
  els.historyToggle.addEventListener('click', () => setHistoryOpen(els.historyPanel.classList.contains('hidden')));
  els.permission.addEventListener('click', () => vscode.postMessage({ type: 'selectPermissionMode' }));
  els.api.addEventListener('click', () => vscode.postMessage({ type: 'setApiKey' }));
  els.cloud.addEventListener('click', () => vscode.postMessage({ type: 'selectCloudConnection' }));
  els.local.addEventListener('click', () => vscode.postMessage({ type: 'selectLocalModel' }));
  els.test.addEventListener('click', () => vscode.postMessage({ type: 'testConnection' }));
  els.download.addEventListener('click', () => vscode.postMessage({ type: 'downloadModel' }));
  els.settings.addEventListener('click', () => {
    renderSettings();
    els.dialog.showModal();
  });
  els.advanced.addEventListener('click', () => vscode.postMessage({ type: 'openSettings' }));
  els.deviceMode.addEventListener('change', () => vscode.postMessage({ type: 'setDeviceMode', value: els.deviceMode.value }));
  els.themeMode.addEventListener('change', () => vscode.postMessage({ type: 'setTheme', value: els.themeMode.value }));
  els.support.addEventListener('click', () => vscode.postMessage({ type: 'supportDeveloper' }));
  els.prompt.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && editingMessageId) {
      event.preventDefault();
      cancelEditing(false);
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      send();
    }
  });

  window.addEventListener('message', (event) => {
    const message = event.data || {};
    if (message.type === 'state') {
      const wasBusy = state.busy;
      state = { ...state, ...message };
      document.body.dataset.theme = state.theme === 'grayWhite' ? 'grayWhite' : '';
      if (wasBusy && !state.busy && activitySteps.length) {
        const answer = [...state.messages].reverse().find((item) => item.role === 'assistant');
        if (answer) {
          const finishedAt = Date.now();
          executionHistory.set(answer.id, activitySteps.map((step, index) => ({
            ...step,
            until: step.until ?? (index === activitySteps.length - 1 ? finishedAt : undefined)
          })));
        }
      }
      // A fresh run starts a fresh step log; a finished run clears it so the
      // next busy period starts empty instead of showing stale steps.
      if (!state.busy || (state.busy && !wasBusy)) {
        activitySteps = [];
        activeSubagentRoles = [];
        resolvedPlans = [];
        collapsedPlanIds.clear();
        dismissedPlanIds.clear();
      }
      // Only a brand-new request re-opens a closed checklist. Clearing this on
      // every idle state message made the panel pop back the moment the run
      // finished, which is precisely what the close button is for.
      if (state.busy && !wasBusy) dismissedTodoSignature = '';
      // A finished run auto-hides its checklist: the final summary message now
      // carries what was done, so the panel would only repeat completed items.
      if (wasBusy && !state.busy) dismissedTodoSignature = todoSignature(state.todos);
      streamId = '';
      streamText = '';
      if (!state.busy) { thinkingText = ''; thinkingStartedAt = 0; }
      if (editingMessageId && !state.messages.some((item) => item.id === editingMessageId)) {
        editingMessageId = '';
        persistComposerState();
      }
      renderAll();
    } else if (message.type === 'progress') {
      pushActivityStep(cleanActivity(message.message));
      renderMessages();
    } else if (message.type === 'thinking') {
      if (!thinkingText) thinkingStartedAt = Date.now();
      thinkingText += message.delta || '';
      renderMessages();
    } else if (message.type === 'chatDelta') {
      if (message.id !== streamId) {
        streamId = message.id;
        streamText = '';
      }
      streamText += message.delta || '';
      renderMessages();
    } else if (message.type === 'todoUpdate') {
      state.todos = message.todos || [];
      renderMessages();
    } else if (message.type === 'planUpdate') {
      const plan = message.plan || null;
      if (plan && plan.status !== 'pending') archiveResolvedPlan(plan);
      state.plan = plan?.status === 'pending' ? plan : null;
      renderMessages();
    } else if (message.type === 'subagentUpdate') {
      handleSubagentEvent(message.subagent || {});
      renderMessages();
    } else if (message.type === 'toolActivity') {
      handleToolActivity(message.activity || {});
      renderMessages();
    } else if (message.type === 'error') {
      pushActivityStep("Uh-oh, somethin' went sideways…");
      renderMessages();
    }
  });

  // Show that reasoning is active without exposing private chain-of-thought.
  let thinkingCollapsed = false;
  function buildThinkingBlock() {
    const details = document.createElement('details');
    details.className = 'thinking-block';
    details.open = !thinkingCollapsed;
    details.addEventListener('toggle', () => { thinkingCollapsed = !details.open; });
    const summary = document.createElement('summary');
    const label = document.createElement('span');
    label.textContent = 'Reasoning';
    const time = document.createElement('span');
    time.className = 'activity-time live';
    time.dataset.start = String(thinkingStartedAt);
    time.textContent = formatElapsed(Date.now() - thinkingStartedAt);
    summary.append(label, time);
    const body = document.createElement('div');
    body.className = 'thinking-text';
    body.textContent = 'Analyzing the available context and deciding the next safe action…';
    details.append(summary, body);
    // Keep the newest reasoning in view as it streams.
    requestAnimationFrame(() => { body.scrollTop = body.scrollHeight; });
    return details;
  }

  function pushActivityStep(text) {
    const role = activeSubagentRoles[activeSubagentRoles.length - 1];
    const last = activitySteps[activitySteps.length - 1];
    // Structured lifecycle events already updated this tool row with its
    // result. Keep the legacy progress callback for compatibility without
    // rendering a duplicate "Completed" row beside it.
    if (last?.tool && ((last.status === 'done' && text.startsWith('Completed ·')) || (last.status === 'failed' && text.startsWith('Failed ·')))) return;
    if (last && last.text === text && last.role === role) return;
    if (last) last.until = Date.now();
    activitySteps.push({ text, role, at: Date.now() });
  }

  function handleToolActivity(activity) {
    if (!activity.runId || !activity.tool) return;
    const existing = activitySteps.find((step) => step.runId === activity.runId);
    if (activity.event === 'started') {
      if (existing) return;
      const last = activitySteps[activitySteps.length - 1];
      if (last) last.until = Date.now();
      activitySteps.push({
        runId: activity.runId,
        tool: activity.tool,
        text: toolDisplayName(activity.tool),
        input: safeActivityValue(activity.input),
        role: activeSubagentRoles[activeSubagentRoles.length - 1],
        at: Date.now(), status: 'active'
      });
      return;
    }
    if (!existing) return;
    existing.until = Date.now();
    existing.status = activity.event === 'failed' ? 'failed' : 'done';
    existing.output = safeActivityValue(activity.event === 'failed' ? activity.error : activity.output);
  }

  function toolDisplayName(value) {
    return String(value).replace(/^vectra_/, '').replace(/[_-]+/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());
  }

  function safeActivityValue(value) {
    if (value == null || value === '') return '';
    const secret = /token|secret|password|authorization|api.?key/i;
    const seen = new WeakSet();
    let text;
    try {
      text = typeof value === 'string' ? value : JSON.stringify(value, (key, item) => {
        if (secret.test(key)) return '[redacted]';
        if (item && typeof item === 'object') { if (seen.has(item)) return '[circular]'; seen.add(item); }
        return item;
      }, 2);
    } catch { text = String(value); }
    return text.length > 2400 ? `${text.slice(0, 2400)}\n… output shortened` : text;
  }

  /** Tracks which role subagent (if any) is currently active so subsequent
   * progress lines land inside its collapsible group until it finishes. */
  function handleSubagentEvent(subagent) {
    const role = subagent.role || 'general-purpose';
    if (subagent.event === 'started') {
      activeSubagentRoles.push(role);
      const last = activitySteps[activitySteps.length - 1];
      if (last) last.until = Date.now();
      activitySteps.push({ text: `${roleLabel(role)}…`, role, at: Date.now() });
    } else {
      const index = activeSubagentRoles.lastIndexOf(role);
      if (index !== -1) activeSubagentRoles.splice(index, 1);
    }
  }

  function roleLabel(role) {
    const known = {
      planner: 'Planner', researcher: 'Researcher', coder: 'Coder', tester: 'Tester',
      reviewer: 'Reviewer', security: 'Security', documentation: 'Documentation'
    };
    return known[role] || (role.charAt(0).toUpperCase() + role.slice(1));
  }

  function send() {
    const text = els.prompt.value.trim();
    if (!text || state.busy || !state.workspaceTrusted) return;
    activitySteps = [];
    activeSubagentRoles = [];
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

  function cancelEditing(clearText) {
    editingMessageId = '';
    if (clearText) els.prompt.value = '';
    persistComposerState();
    renderComposer();
    updatePlaceholder();
  }

  function persistComposerState() {
    vscode.setState({ mode, editingMessageId });
  }

  function renderAll() {
    renderModes();
    renderPermissionMode();
    renderConnections();
    renderHistory();
    renderMessages();
    renderAttachments();
    renderComposer();
    renderSettings();
    updatePlaceholder();
  }

  function renderPermissionMode() {
    const full = state.permissionMode === 'full';
    els.permission.innerHTML = `${full ? 'Full permission' : 'Ask me'} <span aria-hidden="true">⌄</span>`;
    els.permission.classList.toggle('full-permission', full);
    els.permission.disabled = state.busy;
    els.permission.title = full
      ? 'Full permission: edits and terminal commands run automatically for this workspace'
      : 'Ask me: approve plans, file changes, commands, and path operations';
  }

  function renderModes() {
    document.querySelectorAll('.mode').forEach((control) => {
      control.classList.toggle('active', control.dataset.mode === mode);
    });
  }

  function renderConnections() {
    const provider = providerLabel(state.provider);
    const isChatGPT = state.provider === 'chatgpt';
    const isClaude = state.provider === 'anthropic';
    const cloudLabel = isChatGPT ? `GPT · ${shortName(state.model || state.chatgptAccount || 'Connected', 13)}` : isClaude ? `Claude · ${shortName(state.model || 'Connected', 12)}` : 'Cloud AI';
    els.cloud.replaceChildren(document.createTextNode(`${cloudLabel} `), Object.assign(document.createElement('span'), { textContent: '⌄' }));
    els.cloud.title = isChatGPT ? `ChatGPT connected as ${state.chatgptAccount || 'current account'}` : isClaude ? 'Claude connected with Anthropic API' : 'Choose ChatGPT or Claude';
    els.api.textContent = state.isLocal || isChatGPT ? 'API Key' : `API · ${shortName(state.model || provider, 14)}`;
    els.local.textContent = state.localModelName ? `Local · ${shortName(state.localModelName, 17)}` : 'Local Model';
    els.local.classList.toggle('active-connection', state.isLocal);
    els.cloud.classList.toggle('active-connection', isChatGPT || isClaude);
    els.api.classList.toggle('active-connection', !state.isLocal && !isChatGPT);
    els.api.classList.toggle('warning', !state.isLocal && !isChatGPT && !state.hasKey);
    els.test.disabled = state.busy;
    els.download.disabled = state.busy;
  }

  function renderMessages() {
    els.messages.replaceChildren();
    if (!state.messages.length && !state.busy) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.innerHTML = '<div class="empty-title">Vectra</div><div>Ask about code, create or edit files, parse PDF/DOCX, attach images, or run approved tools in Agent mode.</div>';
      els.messages.appendChild(empty);
    }

    for (const message of state.messages) {
      const card = document.createElement('article');
      card.className = `message ${message.role}`;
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

      const content = document.createElement('div');
      content.className = 'message-content';
      if (message.role === 'assistant') {
        renderMarkdownInto(content, message.content);
      } else {
        content.textContent = message.content;
      }
      card.append(header, content);
      const completedSteps = executionHistory.get(message.id);
      if (message.role === 'assistant' && completedSteps?.length) {
        const trail = document.createElement('details');
        trail.className = 'execution-trail';
        const summary = document.createElement('summary');
        summary.textContent = `Work log · ${completedSteps.length} step${completedSteps.length === 1 ? '' : 's'}`;
        trail.append(summary, buildActivityLog(completedSteps, true));
        card.appendChild(trail);
      }
      if (message.attachments?.length) {
        const row = document.createElement('div');
        row.className = 'message-attachments';
        for (const attachment of message.attachments) {
          const chip = document.createElement('span');
          chip.className = 'attachment-readonly';
          chip.textContent = `${iconFor(attachment.kind)} ${attachment.name}`;
          row.appendChild(chip);
        }
        card.appendChild(row);
      }
      els.messages.appendChild(card);
    }

    if (state.busy) {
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
      els.messages.appendChild(card);
    }

    // A pending plan normally lives inside the active assistant message. Keep
    // this fallback for restored/host state where no active run is visible.
    if (!state.busy) renderPlans(els.messages);
    renderProposals(els.messages);
    requestAnimationFrame(() => { els.messages.scrollTop = els.messages.scrollHeight; });
  }

  /** Approval cards are part of the assistant turn, so they move with the chat instead of floating above the composer. */
  function renderPlans(container) {
    for (const plan of resolvedPlans) {
      if (!dismissedPlanIds.has(plan.id)) renderPlanCard(container, plan, true);
    }
    if (state.plan && !dismissedPlanIds.has(state.plan.id)) {
      renderPlanCard(container, state.plan, collapsedPlanIds.has(state.plan.id));
    }
  }

  function setHistoryOpen(open) {
    els.historyPanel.classList.toggle('hidden', !open);
    els.historyToggle.classList.toggle('active', open);
    els.historyToggle.setAttribute('aria-expanded', String(open));
    if (open) vscode.postMessage({ type: 'refreshHistory' });
  }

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

  function renderPlanCard(container, plan, collapsed) {
    const card = document.createElement('article');
    card.className = `inline-plan ${plan.status}${collapsed ? ' collapsed' : ''}`;
    const top = document.createElement('div');
    top.className = 'inline-plan-header';
    const statusIcon = document.createElement('span');
    statusIcon.className = `plan-status-icon ${plan.status}`;
    statusIcon.textContent = plan.status === 'approved' ? '✓' : plan.status === 'rejected' ? '×' : '';
    const title = document.createElement('div');
    title.className = 'inline-plan-title';
    title.textContent = plan.status === 'pending' ? 'Review plan' : `Plan ${plan.status}`;
    const controls = document.createElement('div');
    controls.className = 'inline-plan-controls';
    const minimize = button(collapsed ? 'Expand' : 'Minimize', 'plan-icon-button', () => {
      if (collapsedPlanIds.has(plan.id)) collapsedPlanIds.delete(plan.id);
      else collapsedPlanIds.add(plan.id);
      renderMessages();
    });
    minimize.textContent = collapsed ? '□' : '−';
    minimize.title = collapsed ? 'Expand plan' : 'Minimize plan';
    minimize.setAttribute('aria-label', minimize.title);
    const cancel = button('Cancel', 'plan-icon-button plan-cancel-button', () => cancelOrDismissPlan(plan));
    cancel.textContent = '×';
    cancel.title = plan.status === 'pending' ? 'Cancel this task' : 'Dismiss this plan';
    cancel.setAttribute('aria-label', cancel.title);
    controls.append(minimize, cancel);
    top.append(statusIcon, title, controls);
    card.append(top);
    if (collapsed) {
      container.appendChild(card);
      return;
    }

    const body = document.createElement('div');
    body.className = 'inline-plan-body';
    const reason = document.createElement('div');
    reason.className = 'proposal-reason';
    reason.textContent = plan.reason || '';
    const steps = document.createElement('div');
    steps.className = 'plan-steps';
    const reviewed = reviewedPlanSteps.get(plan.id) || new Set();
    for (const step of plan.steps || []) {
      const row = document.createElement('label');
      row.className = 'plan-step';
      const check = document.createElement('input');
      check.type = 'checkbox';
      check.className = `plan-step-check ${plan.status}`;
      check.checked = plan.status === 'approved' || (plan.status === 'pending' && reviewed.has(step.id));
      check.disabled = plan.status !== 'pending';
      check.title = plan.status === 'pending' ? 'Mark this plan step as reviewed' : `Plan ${plan.status}`;
      check.addEventListener('change', () => {
        if (check.checked) reviewed.add(step.id);
        else reviewed.delete(step.id);
        reviewedPlanSteps.set(plan.id, reviewed);
        updatePlanReviewProgress(plan.id, reviewed.size, (plan.steps || []).length);
      });
      const label = document.createElement('span');
      label.textContent = step.text;
      row.append(check, label);
      steps.appendChild(row);
    }
    if (plan.reason) body.append(reason);
    body.append(steps);
    if (plan.status === 'pending') {
      const progress = document.createElement('div');
      progress.className = 'plan-review-progress';
      progress.dataset.planReview = plan.id;
      progress.textContent = `${reviewed.size} of ${(plan.steps || []).length} steps reviewed · optional`;
      body.append(progress);

      const revision = document.createElement('div');
      revision.className = 'plan-revision hidden';
      const revisionInput = document.createElement('textarea');
      revisionInput.rows = 2;
      revisionInput.className = 'plan-revision-input';
      revisionInput.placeholder = 'Tell Vectra what to add, remove, or change…';
      const revisionActions = document.createElement('div');
      revisionActions.className = 'proposal-actions';
      revisionActions.append(
        button('Send changes', 'primary', () => requestPlanChanges(plan, revisionInput)),
        button('Back', 'secondary', () => revision.classList.add('hidden'))
      );
      revision.append(revisionInput, revisionActions);
      body.append(revision);

      const actions = document.createElement('div');
      actions.className = 'proposal-actions plan-decision-actions';
      actions.append(
        button('Approve', 'primary', () => decidePlan(plan, 'approved')),
        button('Request changes', 'secondary', () => {
          revision.classList.remove('hidden');
          revisionInput.focus();
        }),
        button('Reject', 'danger-outline', () => decidePlan(plan, 'rejected'))
      );
      body.append(actions);
    }
    card.append(body);
    container.appendChild(card);
  }

  function updatePlanReviewProgress(planId, count, total) {
    const progress = document.querySelector(`[data-plan-review="${planId}"]`);
    if (progress) progress.textContent = `${count} of ${total} steps reviewed · optional`;
  }

  function requestPlanChanges(plan, input) {
    const feedback = input.value.trim();
    if (!feedback) {
      input.focus();
      return;
    }
    archiveResolvedPlan({ ...plan, status: 'rejected' });
    state.plan = null;
    renderMessages();
    vscode.postMessage({ type: 'requestPlanChanges', text: feedback });
  }

  function decidePlan(plan, decision) {
    archiveResolvedPlan({ ...plan, status: decision });
    state.plan = null;
    renderMessages();
    vscode.postMessage({ type: decision === 'approved' ? 'approvePlan' : 'rejectPlan' });
  }

  function archiveResolvedPlan(plan) {
    resolvedPlans = resolvedPlans.filter((item) => item.id !== plan.id);
    resolvedPlans.push(plan);
    collapsedPlanIds.add(plan.id);
  }

  function cancelOrDismissPlan(plan) {
    dismissedPlanIds.add(plan.id);
    if (plan.status === 'pending') {
      state.plan = null;
      vscode.postMessage({ type: 'cancelPlan' });
    } else {
      resolvedPlans = resolvedPlans.filter((item) => item.id !== plan.id);
    }
    renderMessages();
  }

  /** Identity of a checklist: closing it must only hide that exact list. */
  function todoSignature(todos) {
    return (todos || []).map((item) => `${item.id}:${item.status}:${item.content}`).join('|');
  }

  /**
   * A live checklist for multi-step tasks, rendered inline inside the active
   * assistant message so it reads as part of the chat output rather than a
   * separate box. It only exists while a run is busy; a finished run's final
   * summary replaces it. The close button hides the current list only — it
   * comes back as soon as the agent updates the checklist.
   */
  function renderTodos(container) {
    if (!state.todos || !state.todos.length) return;
    const signature = todoSignature(state.todos);
    if (signature === dismissedTodoSignature) return;
    const wrap = document.createElement('div');
    wrap.className = 'todo-panel';
    const header = document.createElement('div');
    header.className = 'todo-header';
    const title = document.createElement('div');
    title.className = 'todo-title';
    title.textContent = 'Update Todos';
    const close = button('Close', 'plan-icon-button plan-cancel-button', () => {
      dismissedTodoSignature = signature;
      renderMessages();
    });
    close.textContent = '×';
    close.title = 'Hide this checklist';
    close.setAttribute('aria-label', close.title);
    header.append(title, close);
    wrap.appendChild(header);
    for (const item of state.todos) {
      const row = document.createElement('div');
      row.className = `todo-item ${item.status}`;
      const icon = document.createElement('span');
      if (item.status === 'completed') {
        icon.className = 'activity-check';
        icon.textContent = '✓';
      } else if (item.status === 'in_progress') {
        icon.className = 'activity-spinner';
      } else {
        icon.className = 'todo-bullet';
      }
      const label = document.createElement('span');
      label.textContent = item.content;
      row.append(icon, label);
      wrap.appendChild(row);
    }
    container.appendChild(wrap);
  }

  /**
   * Renders the current run as a connected tree. A live run stays compact,
   * while the finished, collapsed Work log keeps every step for inspection.
   */
  function buildActivityLog(sourceSteps = activitySteps, complete = false) {
    const MAX_LIVE_STEPS = 10;
    const log = document.createElement('div');
    log.className = 'activity-log';
    const steps = sourceSteps.length ? sourceSteps : [{ text: "Wakin' up…" }];
    const visibleLimit = complete ? steps.length : MAX_LIVE_STEPS;
    const overflow = Math.max(0, steps.length - visibleLimit);
    if (overflow > 0) {
      log.appendChild(activityStepRow({ text: `${overflow} more step${overflow === 1 ? '' : 's'} done` }, 'done', '…'));
    }
    const visible = steps.slice(-visibleLimit);
    // Consecutive steps sharing the same subagent role collapse into one
    // group instead of flat lines, so a delegated task reads as one entry
    // the user can expand rather than interleaving with the main flow.
    let index = 0;
    while (index < visible.length) {
      const role = visible[index].role;
      let end = index + 1;
      if (role) while (end < visible.length && visible[end].role === role) end++;
      const group = visible.slice(index, end);
      const isLastGroup = end === visible.length;
      if (role) {
        log.appendChild(buildActivityGroup(role, group, isLastGroup, complete));
      } else {
        group.forEach((step, i) => {
          const isLast = !complete && isLastGroup && i === group.length - 1 && step.status !== 'done' && step.status !== 'failed';
          const status = step.status === 'failed' ? 'failed' : isLast ? 'active' : 'done';
          log.appendChild(activityStepRow(step, status, status === 'active' ? null : status === 'failed' ? '!' : '✓'));
        });
      }
      index = end;
    }
    return log;
  }

  function buildActivityGroup(role, steps, isLastGroup, complete = false) {
    const details = document.createElement('details');
    details.className = 'activity-group';
    details.open = isLastGroup;
    const summary = document.createElement('summary');
    summary.textContent = roleLabel(role);
    details.appendChild(summary);
    steps.forEach((step, i) => {
      const isLast = !complete && isLastGroup && i === steps.length - 1;
      details.appendChild(activityStepRow(step, isLast ? 'active' : 'done', isLast ? null : '✓'));
    });
    return details;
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

  function activityStepRow(step, status, checkGlyph) {
    const row = document.createElement('div');
    row.className = `activity-step ${status}`;
    const icon = document.createElement('span');
    if (checkGlyph) {
      icon.className = 'activity-check';
      icon.textContent = checkGlyph;
    } else {
      icon.className = 'activity-spinner';
    }
    const label = document.createElement('span');
    label.className = 'activity-label';
    label.textContent = step.text;
    row.append(icon, label);
    // Timed like a timeline: finished steps show how long they took, the
    // active step ticks live (updated by the shared 1s interval below).
    if (step.at) {
      const time = document.createElement('span');
      if (status === 'active') {
        time.className = 'activity-time live';
        time.dataset.start = String(step.at);
        time.textContent = formatElapsed(Date.now() - step.at);
      } else {
        time.className = 'activity-time';
        time.textContent = formatElapsed((step.until ?? Date.now()) - step.at);
      }
      row.appendChild(time);
    }
    if (step.input || step.output) {
      const details = document.createElement('details');
      details.className = 'activity-detail';
      const summary = document.createElement('summary');
      summary.textContent = step.output ? (status === 'failed' ? 'Error' : 'Input & result') : 'Input';
      details.appendChild(summary);
      if (step.input) details.appendChild(activityCode('Input', step.input));
      if (step.output) details.appendChild(activityCode(status === 'failed' ? 'Error' : 'Result', step.output));
      row.appendChild(details);
    }
    return row;
  }

  function activityCode(title, value) {
    const wrap = document.createElement('div');
    wrap.className = 'activity-code';
    const heading = document.createElement('span'); heading.textContent = title;
    const pre = document.createElement('pre'); pre.textContent = value;
    wrap.append(heading, pre);
    return wrap;
  }

  /** Sub-second steps show no time at all; the badge only appears once a step has taken a while. */
  function formatElapsed(ms) {
    const seconds = Math.round(ms / 1000);
    if (seconds < 1) return '';
    return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  }

  setInterval(() => {
    for (const el of document.querySelectorAll('.activity-time.live')) {
      el.textContent = formatElapsed(Date.now() - Number(el.dataset.start));
    }
  }, 1000);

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

  /** Proposal review lives inline in the main chat scroll — no separate scrollable panel. */
  function renderProposals(container) {
    if (!state.proposals.length) return;
    const wrap = document.createElement('div');
    wrap.className = 'proposals';
    const pending = state.proposals.filter((proposal) => proposal.status === 'pending');

    const header = document.createElement('div');
    header.className = 'proposal-section-header';
    const title = document.createElement('strong');
    title.textContent = 'Proposed changes · not written yet';
    header.appendChild(title);
    if (pending.length > 1) {
      const actions = document.createElement('div');
      actions.className = 'proposal-batch-actions';
      actions.append(
        button('Accept all', 'primary small', () => vscode.postMessage({ type: 'acceptAll' })),
        button('Reject all', 'secondary small', () => vscode.postMessage({ type: 'rejectAll' }))
      );
      header.appendChild(actions);
    }
    wrap.appendChild(header);

    for (const proposal of state.proposals) {
      const card = document.createElement('article');
      card.className = `proposal ${proposal.status}`;
      const top = document.createElement('div');
      top.className = 'proposal-top';
      const filePath = document.createElement('div');
      filePath.className = 'proposal-path';
      filePath.textContent = proposal.path;
      const badge = document.createElement('span');
      badge.className = `badge ${proposal.kind}`;
      badge.textContent = `${proposal.kind} · ${proposal.status}`;
      top.append(filePath, badge);
      const reason = document.createElement('div');
      reason.className = 'proposal-reason';
      reason.textContent = proposal.reason || 'Vectra-proposed change';
      const actions = document.createElement('div');
      actions.className = 'proposal-actions';
      actions.appendChild(button('View diff', 'secondary', () => vscode.postMessage({ type: 'showDiff', id: proposal.id })));
      if (proposal.status === 'pending') {
        actions.append(
          button('Accept', 'primary', () => vscode.postMessage({ type: 'accept', id: proposal.id })),
          button('Reject', 'danger-outline', () => vscode.postMessage({ type: 'reject', id: proposal.id }))
        );
      } else if (proposal.status === 'accepted') {
        actions.appendChild(button('Undo', 'danger-outline', () => vscode.postMessage({ type: 'undo', id: proposal.id })));
      }
      card.append(top, reason, actions);
      wrap.appendChild(card);
    }
    if (!pending.length) {
      wrap.appendChild(button('Clear reviewed changes', 'secondary wide', () => vscode.postMessage({ type: 'clearCompleted' })));
    }
    container.appendChild(wrap);
  }

  function renderComposer() {
    els.prompt.disabled = !state.workspaceTrusted;
    els.attach.disabled = state.busy || !state.workspaceTrusted;
    els.send.classList.toggle('hidden', state.busy);
    els.send.disabled = !state.workspaceTrusted;
    els.send.textContent = editingMessageId ? 'Resend' : 'Send';
    els.stop.classList.toggle('hidden', !state.busy);
  }

  function renderSettings() {
    if (!els.runtime) return;
    const status = state.provider === 'llamaCpp'
      ? (state.localModelRunning ? 'Ready' : 'Stopped')
      : state.provider === 'chatgpt'
        ? (state.chatgptConnected ? `Connected · ${state.chatgptAccount}` : 'Sign-in required')
        : (state.hasKey ? 'Configured' : 'API key required');
    els.runtime.replaceChildren(
      row('Status', status),
      row('Provider', providerLabel(state.provider)),
      row('Model', state.localModelName || state.model || 'Not selected'),
      row('Workspace', state.workspaceTrusted ? 'Trusted' : 'Restricted')
    );
    const vision = state.visionEnabled
      ? 'Vision enabled: images and visual PDF pages can be analyzed with the selected VLM/projector.'
      : 'Text/document mode: code, text files, extracted PDF text and Word documents are supported. Images, scans and visual PDF pages require a vision-capable GGUF with its matching mmproj.';
    els.capability.textContent = vision;
    els.deviceMode.value = state.deviceMode || 'auto';
    els.themeMode.value = state.theme === 'grayWhite' ? 'grayWhite' : 'auto';
    els.gpuInfo.textContent = state.gpuInfo || '';
    els.gpuInfo.classList.toggle('hidden', !state.gpuInfo);
  }

  function row(key, value) {
    const element = document.createElement('div');
    element.className = 'runtime-row';
    const label = document.createElement('span');
    label.textContent = key;
    const detail = document.createElement('strong');
    detail.textContent = value;
    element.append(label, detail);
    return element;
  }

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

  /**
   * Small dependency-free markdown-lite renderer. The VS Code webview CSP
   * forbids remote scripts, so this stays hand-rolled instead of vendoring a
   * markdown/highlight library — it covers what model output actually uses:
   * fenced code, inline code, bold/italic, headings, lists, and links.
   */
  function renderMarkdownInto(container, text) {
    const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
    let i = 0;
    let listEl = null;
    const closeList = () => { listEl = null; };

    while (i < lines.length) {
      const line = lines[i];

      const fence = line.match(/^```\s*([\w+-]*)\s*$/);
      if (fence) {
        closeList();
        const lang = fence[1] || '';
        const codeLines = [];
        i++;
        while (i < lines.length && !/^```\s*$/.test(lines[i])) { codeLines.push(lines[i]); i++; }
        i++;
        container.appendChild(buildCodeBlock(codeLines.join('\n'), lang));
        continue;
      }

      if (!line.trim()) { closeList(); i++; continue; }

      const heading = line.match(/^(#{1,6})\s+(.*)$/);
      if (heading) {
        closeList();
        const h = document.createElement('div');
        h.className = 'md-heading';
        applyInline(h, heading[2]);
        container.appendChild(h);
        i++; continue;
      }

      const ordered = line.match(/^\s*\d+[.)]\s+(.*)$/);
      const unordered = !ordered && line.match(/^\s*[-*]\s+(.*)$/);
      if (ordered || unordered) {
        const tag = ordered ? 'ol' : 'ul';
        if (!listEl || listEl.tagName.toLowerCase() !== tag) {
          listEl = document.createElement(tag);
          listEl.className = 'md-list';
          container.appendChild(listEl);
        }
        const li = document.createElement('li');
        applyInline(li, (ordered || unordered)[1]);
        listEl.appendChild(li);
        i++; continue;
      }
      closeList();

      const paraLines = [line];
      i++;
      while (
        i < lines.length && lines[i].trim() &&
        !/^```/.test(lines[i]) && !/^#{1,6}\s+/.test(lines[i]) && !/^\s*(\d+[.)]|[-*])\s+/.test(lines[i])
      ) {
        paraLines.push(lines[i]); i++;
      }
      const p = document.createElement('div');
      p.className = 'md-paragraph';
      applyInline(p, paraLines.join('\n'));
      container.appendChild(p);
    }
  }

  function applyInline(el, raw) {
    const text = String(raw);
    const tokenRe = /(`[^`\n]+`)|(\[[^\]]+\]\(\S+\))|(\*\*[^*\n]+\*\*)|(__[^_\n]+__)|(\*[^*\n]+\*)|(\n)/g;
    let lastIndex = 0;
    let match;
    while ((match = tokenRe.exec(text))) {
      if (match.index > lastIndex) el.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
      const token = match[0];
      if (token === '\n') {
        el.appendChild(document.createElement('br'));
      } else if (token[0] === '`') {
        const code = document.createElement('code');
        code.className = 'md-inline-code';
        code.textContent = token.slice(1, -1);
        el.appendChild(code);
      } else if (token[0] === '[') {
        const linkMatch = token.match(/^\[([^\]]+)\]\((\S+)\)$/);
        if (linkMatch) el.appendChild(buildLink(linkMatch[1], linkMatch[2]));
        else el.appendChild(document.createTextNode(token));
      } else if (token.startsWith('**') || token.startsWith('__')) {
        const strong = document.createElement('strong');
        strong.textContent = token.slice(2, -2);
        el.appendChild(strong);
      } else {
        const em = document.createElement('em');
        em.textContent = token.slice(1, -1);
        el.appendChild(em);
      }
      lastIndex = tokenRe.lastIndex;
    }
    if (lastIndex < text.length) el.appendChild(document.createTextNode(text.slice(lastIndex)));
  }

  function buildLink(label, url) {
    const safeUrl = /^https?:\/\//i.test(url) ? url : '';
    const span = document.createElement('span');
    if (safeUrl) {
      span.className = 'md-link';
      span.title = safeUrl;
      span.addEventListener('click', () => vscode.postMessage({ type: 'openExternal', value: safeUrl }));
    } else {
      span.className = 'md-inline-code';
    }
    span.textContent = label;
    return span;
  }

  function buildCodeBlock(code, lang) {
    const wrap = document.createElement('div');
    wrap.className = 'md-code-block';
    const bar = document.createElement('div');
    bar.className = 'md-code-bar';
    const label = document.createElement('span');
    label.className = 'md-code-lang';
    label.textContent = lang || 'text';
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'md-copy-button';
    copy.textContent = 'Copy';
    copy.addEventListener('click', () => {
      copyToClipboard(code);
      copy.textContent = 'Copied';
      setTimeout(() => { copy.textContent = 'Copy'; }, 1500);
    });
    bar.append(label, copy);
    const pre = document.createElement('pre');
    const codeEl = document.createElement('code');
    codeEl.textContent = code;
    pre.appendChild(codeEl);
    wrap.append(bar, pre);
    return wrap;
  }

  function copyToClipboard(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).catch(() => fallbackCopy(text));
    } else {
      fallbackCopy(text);
    }
  }

  function fallbackCopy(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch { /* clipboard unavailable */ }
    document.body.removeChild(ta);
  }

  function button(label, className, handler) {
    const element = document.createElement('button');
    element.className = className;
    element.textContent = label;
    element.addEventListener('click', handler);
    return element;
  }

  function providerLabel(provider) {
    return ({
      llamaCpp: 'Local llama.cpp', ollama: 'Ollama', chatgpt: 'ChatGPT', openai: 'OpenAI',
      anthropic: 'Anthropic', gemini: 'Gemini', openaiCompatible: 'OpenAI-compatible'
    })[provider] || provider;
  }

  function shortName(value, length) {
    return String(value).length > length ? `${String(value).slice(0, length - 1)}…` : String(value);
  }

  function formatSize(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1048576).toFixed(1)} MB`;
  }

  function iconFor(kind) {
    return kind === 'pdf' ? 'PDF' : kind === 'document' ? 'DOC' : kind === 'image' ? 'IMG' : kind === 'text' ? 'FILE' : 'BIN';
  }

  function cleanActivity(value) {
    const text = String(value || '').trim();
    if (!text || /agent step/i.test(text)) return "Snoopy-snoopin' at errythin'…";
    return text.length > 180 ? `${text.slice(0, 177)}…` : text;
  }

  renderModes();
  updatePlaceholder();
  vscode.postMessage({ type: 'ready' });
})();
