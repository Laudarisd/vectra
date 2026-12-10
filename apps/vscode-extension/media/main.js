// Beginner guide: Controls the VS Code sidebar interface and sends user actions to the extension host.
(function () {
  const vscode = acquireVsCodeApi();
  const saved = vscode.getState() || {};
  let mode = saved.mode || 'ask';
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
  let streamId = '';
  let streamText = '';
  // Live model reasoning (<think> text) for the current request, plus when it started.
  let thinkingText = '';
  let thinkingStartedAt = 0;
  let runStartedAt = 0;
  let runUsage = null;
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
    deviceMode: 'auto', permissionMode: 'ask', gpuInfo: '', theme: 'auto', activeFile: ''
  };

  const $ = (id) => document.getElementById(id);
  const els = {
    messages: $('messages'), history: $('chatHistory'), historyPanel: $('historyPanel'), attachments: $('attachments'), suggestions: $('suggestions'), suggestionChip: $('suggestionChip'),
    prompt: $('prompt'), send: $('sendButton'), stop: $('stopButton'), attach: $('attachButton'),
    clear: $('clearButton'), historyToggle: $('historyButton'), permission: $('permissionButton'), cloud: $('cloudConnectionButton'), api: $('apiKeyButton'), local: $('localModelButton'), test: $('testButton'),
    download: $('downloadModelButton'),
    settings: $('settingsButton'), dialog: $('settingsDialog'), runtime: $('runtimeInfo'),
    capability: $('capabilityInfo'), advanced: $('advancedSettingsButton'), support: $('supportButton'),
    deviceMode: $('deviceMode'), gpuInfo: $('gpuInfo'), themeMode: $('themeMode'),
    runTimer: $('runTimer'), agents: $('agentsButton'), agentsCount: $('agentsCount'), activeFile: $('activeFile'),
    agentDialog: $('agentDialog'), agentSummary: $('agentSummary'), agentMap: $('agentMap')
  };

  document.querySelectorAll('.mode').forEach((control) => control.addEventListener('click', () => {
    mode = control.dataset.mode;
    persistComposerState();
    // The extension needs the mode too: typing suggestions are offered in Agent mode only.
    vscode.postMessage({ type: 'modeChanged', mode });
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
  els.agents.addEventListener('click', () => {
    renderAgentMap();
    els.agentDialog.showModal();
  });
  // Suggestions step aside as soon as the user starts typing their own prompt.
  els.prompt.addEventListener('input', () => renderSuggestions());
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
          const finished = activitySteps.map((step, index) => ({
            ...step,
            status: step.status === 'active' ? 'done' : step.status,
            until: step.until ?? (index === activitySteps.length - 1 ? finishedAt : undefined)
          }));
          finished.usage = runUsage;
          executionHistory.set(answer.id, finished);
        }
      }
      // A fresh run starts a fresh step log; a finished run clears it so the
      // next busy period starts empty instead of showing stale steps.
      if (!state.busy || (state.busy && !wasBusy)) {
        activitySteps = [];
        resolvedPlans = [];
        collapsedPlanIds.clear();
        dismissedPlanIds.clear();
      }
      // Only a brand-new request re-opens a closed checklist. Clearing this on
      // every idle state message made the panel pop back the moment the run
      // finished, which is precisely what the close button is for.
      if (state.busy && !wasBusy) { dismissedTodoSignature = ''; runStartedAt = Date.now(); runUsage = null; }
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
    } else if (message.type === 'usage') {
      runUsage = message.usage || null;
    } else if (message.type === 'suggestionState') {
      renderSuggestionState(message.state, message.detail);
    } else if (message.type === 'activeFile') {
      state.activeFile = message.value || '';
      renderStatusBar();
    } else if (message.type === 'error') {
      pushActivityStep('Something went wrong…');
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

  /** The subagent box a step belongs in. Without an id from the host, only a lone running agent can own it. */
  function stepOwner(agentId) {
    const running = activitySteps.filter((step) => step.agent && step.status === 'active');
    const agent = agentId ? activitySteps.find((step) => step.agent && step.id === agentId) : running.length === 1 ? running[0] : null;
    return agent ? { role: agent.role, agentId: agent.id } : {};
  }

  function pushActivityStep(text, owner = stepOwner(), note = false) {
    const { role } = owner;
    const last = activitySteps[activitySteps.length - 1];
    // Structured lifecycle events already updated this tool row with its
    // result. Keep the legacy progress callback for compatibility without
    // rendering a duplicate "Completed" row beside it.
    if (last?.tool && ((last.status === 'done' && text.startsWith('Completed ·')) || (last.status === 'failed' && text.startsWith('Failed ·')))) return;
    if (last && last.text === text && last.role === role) return;
    if (last) last.until = Date.now();
    // A note is what the model said while calling a tool; it is instant, so it carries no timer.
    activitySteps.push(note ? { text, note, ...owner, status: 'done' } : { text, ...owner, at: Date.now() });
  }

  function handleToolActivity(activity) {
    if (activity.event === 'note') {
      const text = String(activity.label || '').trim();
      if (text) pushActivityStep(text.length > 320 ? `${text.slice(0, 319)}…` : text, activity.agentId ? stepOwner(activity.agentId) : {}, true);
      return;
    }
    // The `task` call is drawn as its subagent's own box, not as a second tool row.
    if (!activity.runId || !activity.tool || activity.tool === 'task') return;
    const existing = activitySteps.find((step) => step.runId === activity.runId);
    if (activity.event === 'started') {
      if (existing) return;
      const last = activitySteps[activitySteps.length - 1];
      if (last) last.until = Date.now();
      activitySteps.push({
        runId: activity.runId,
        tool: activity.tool,
        text: activity.label || toolDisplayName(activity.tool),
        // A host label already names the target, so the path hint would repeat it.
        hint: activity.label ? '' : undefined,
        input: safeActivityValue(activity.input),
        digest: stepDigest(activity.tool, activity.input),
        ...(activity.agentId ? stepOwner(activity.agentId) : {}),
        at: Date.now(), status: 'active'
      });
      return;
    }
    if (!existing) return;
    existing.until = Date.now();
    existing.status = activity.event === 'failed' ? 'failed' : 'done';
    existing.summary = activity.summary || '';
    existing.output = safeActivityValue(activity.event === 'failed' ? activity.error : activity.output);
  }

  /** What one tool call looked at or did, read from its arguments before they are shortened for display. */
  function stepDigest(tool, input) {
    const args = input && typeof input === 'object' ? input : {};
    const name = String(tool).replace(/^vectra_/, '');
    const list = (value) => (Array.isArray(value) ? value : value ? [value] : []).map((item) => (typeof item === 'string' ? item : item?.path)).filter(Boolean);
    const paths = [...list(args.path), ...list(args.paths), ...list(args.files)];
    if (name === 'invoke_tool') return stepDigest(args.name, args.arguments);
    if (name === 'workspace_context') return { kind: 'Started from', values: [...list(args.activeFile), ...list(args.openFiles)] };
    if (name === 'web_search' || name === 'web_fetch') return { kind: 'Web', values: list(args.query ?? args.url) };
    if (name === 'search_text' || name === 'search_attachments') return { kind: 'Searched for', values: list(args.query) };
    if (/^run_/.test(name)) return { kind: 'Ran', values: list(args.command ?? args.path) };
    if (/^(propose|create|replace|delete|insert|edit|rename|move|copy)_/.test(name)) return { kind: 'Changed', values: paths };
    if (/^(read|inspect|list|workspace_summary|get_diagnostics|git)/.test(name)) return { kind: 'Looked at', values: paths.length ? paths : [/^git/.test(name) ? name.replace('_', ' ') : 'workspace root'] };
    return null;
  }

  /** The finished run in a few lines: everything it looked at, searched for, changed and ran. */
  function runDigest(steps) {
    const groups = new Map();
    for (const step of steps) {
      if (!step.digest || step.status === 'failed') continue;
      const values = groups.get(step.digest.kind) || new Set();
      step.digest.values.forEach((value) => values.add(value));
      groups.set(step.digest.kind, values);
    }
    return [...groups].filter(([, values]) => values.size)
      .map(([kind, values]) => `${kind}: ${[...values].slice(0, 8).join(', ')}${values.size > 8 ? ` +${values.size - 8} more` : ''}`);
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

  /** One `agent` step per subagent instance, keyed by its run id so several
   * can run in parallel. Steps tagged with that id render inside its box, and
   * the agent count and Agent map read these steps too. */
  function handleSubagentEvent(subagent) {
    const role = subagent.role || 'general-purpose';
    if (subagent.event === 'started') {
      const last = activitySteps[activitySteps.length - 1];
      if (last) last.until = Date.now();
      activitySteps.push({ agent: true, id: subagent.runId, text: roleLabel(role), input: subagent.description || '', role, at: Date.now(), status: 'active' });
    } else {
      const agent = activitySteps.findLast((step) => step.agent && step.status === 'active' && (subagent.runId ? step.id === subagent.runId : step.role === role));
      if (!agent) return;
      agent.until = Date.now();
      agent.status = subagent.event === 'failed' ? 'failed' : 'done';
      agent.output = safeActivityValue(subagent.error || subagent.output);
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
    // The button shows the current choice, so it is always drawn as selected, like the mode buttons.
    els.permission.classList.add('active');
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
    const cloudLabel = isChatGPT ? `GPT · ${shortName(state.model || state.chatgptAccount || 'Connected', 13)}` : 'ChatGPT';
    // This button is the account sign-in. Providers that use a key, Claude included, live under API Key.
    els.cloud.textContent = cloudLabel;
    els.cloud.title = isChatGPT ? `ChatGPT connected as ${state.chatgptAccount || 'current account'}` : 'Sign in with your ChatGPT account';
    els.api.textContent = state.isLocal || isChatGPT ? 'API Key' : `API · ${shortName(state.model || provider, 14)}`;
    els.local.textContent = state.localModelName ? `Local · ${shortName(state.localModelName, 17)}` : 'Local Model';
    els.local.classList.toggle('active-connection', state.isLocal);
    els.cloud.classList.toggle('active-connection', isChatGPT);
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
        const usage = completedSteps.usage;
        const count = (value) => (value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value));
        const plural = (total, word) => (total ? ` · ${total} ${word}${total === 1 ? '' : 's'}` : '');
        const startedAt = completedSteps.find((step) => step.at)?.at;
        const endedAt = Math.max(0, ...completedSteps.map((step) => step.until || 0));
        summary.textContent = `Work log · ${completedSteps.length} step${completedSteps.length === 1 ? '' : 's'}` +
          plural(completedSteps.filter((step) => step.tool && step.tool !== 'model_call' && step.tool !== 'workspace_context').length, 'tool call') +
          plural(completedSteps.filter((step) => step.agent).length, 'agent') +
          (startedAt && endedAt > startedAt ? ` · ${formatElapsed(endedAt - startedAt)}` : '') +
          (usage ? ` · ≈${count(usage.inputTokens + usage.outputTokens)} tokens` : '');
        trail.appendChild(summary);
        if (usage) {
          const local = usage.provider === 'llamaCpp' || usage.provider === 'ollama' || (usage.provider === 'openaiCompatible' && state.isLocal);
          const totals = document.createElement('div');
          totals.className = 'activity-usage';
          totals.textContent = `${usage.model} · ${usage.calls} model call${usage.calls === 1 ? '' : 's'} · ` +
            `≈${count(usage.inputTokens)} tokens in, ≈${count(usage.outputTokens)} out (estimated) · ` +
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
    renderStatusBar();
    requestAnimationFrame(() => { els.messages.scrollTop = els.messages.scrollHeight; });
  }

  /** Steps of the run in progress, or of the newest finished run that kept a work log. */
  function currentSteps() {
    if (state.busy) return activitySteps;
    const answer = [...state.messages].reverse().find((item) => executionHistory.has(item.id));
    return answer ? executionHistory.get(answer.id) : [];
  }

  /** The strip under the composer: run timer, running agent count, and the open editor file. */
  function renderStatusBar() {
    const running = state.busy ? activitySteps.filter((step) => step.agent && step.status === 'active').length : 0;
    els.agentsCount.textContent = `${running} agent${running === 1 ? '' : 's'}`;
    els.agents.classList.toggle('running', running > 0);
    els.runTimer.classList.toggle('hidden', !state.busy);
    els.runTimer.dataset.start = String(runStartedAt);
    els.runTimer.textContent = formatElapsed(Date.now() - runStartedAt);
    els.activeFile.classList.toggle('hidden', !state.activeFile);
    els.activeFile.textContent = state.activeFile.split(/[\\/]/).pop();
    els.activeFile.title = `${state.activeFile} · open in the editor`;
    if (els.agentDialog.open) renderAgentMap();
  }

  /** Agent map: Vectra on the left, every subagent of the current run on the right. */
  function renderAgentMap() {
    const steps = currentSteps();
    const agents = steps.filter((step) => step.agent);
    els.agentSummary.textContent = agents.length
      ? `${agents.length} agent${agents.length === 1 ? '' : 's'} · click an agent for details`
      : 'No subagents in this run';
    const root = document.createElement('div');
    root.className = 'agent-node agent-root';
    root.append(
      agentHeading('Vectra', state.busy ? 'active' : 'done'),
      agentMeta(state.localModelName || state.model || providerLabel(state.provider), `${steps.length} step${steps.length === 1 ? '' : 's'}`)
    );
    const list = document.createElement('div');
    list.className = 'agent-list';
    for (const agent of agents) list.appendChild(agentCard(agent, steps));
    if (!agents.length) {
      const empty = document.createElement('div');
      empty.className = 'agent-empty';
      empty.textContent = 'Vectra hands parts of larger Agent tasks to planner, researcher, coder, tester, reviewer, security and documentation agents. They appear here while they work.';
      list.appendChild(empty);
    }
    els.agentMap.replaceChildren(root, list);
  }

  function agentCard(agent, steps) {
    // An agent owns the steps tagged with its id. A log without ids falls back
    // to its role, until the same role is started again.
    const own = agent.id ? steps.filter((step) => step.agentId === agent.id) : [];
    for (const step of agent.id ? [] : steps.slice(steps.indexOf(agent) + 1)) {
      if (step.role !== agent.role) continue;
      if (step.agent) break;
      own.push(step);
    }
    const status = stepStatus(agent);
    const card = document.createElement('details');
    card.className = 'agent-node';
    card.open = Boolean(agent.mapOpen);
    card.addEventListener('toggle', () => { agent.mapOpen = card.open; });
    const summary = document.createElement('summary');
    const time = document.createElement('span');
    if (status === 'active') time.dataset.start = String(agent.at);
    time.textContent = formatElapsed((status === 'active' ? Date.now() : agent.until ?? Date.now()) - agent.at);
    summary.append(agentHeading(agent.input || agent.text, status), agentMeta(agent.text, time, `${own.length} step${own.length === 1 ? '' : 's'}`));
    card.appendChild(summary);
    if (agent.input) card.appendChild(activityCode('Task', agent.input));
    if (agent.output) card.appendChild(activityCode(status === 'failed' ? 'Error' : 'Report', agent.output));
    own.forEach((step, i) => card.appendChild(activityStepRow(step, stepStatus(step, status === 'active' && i === own.length - 1))));
    return card;
  }

  function agentHeading(text, status) {
    const heading = document.createElement('div');
    heading.className = `agent-name ${status}`;
    const dot = document.createElement('span');
    dot.className = 'agent-dot';
    const label = document.createElement('span');
    label.textContent = text;
    heading.append(dot, label);
    return heading;
  }

  function agentMeta(...parts) {
    const meta = document.createElement('div');
    meta.className = 'agent-meta';
    // Parts are spans so CSS can add the dot separator and skip a timer that is still empty.
    meta.append(...parts.map((part) => (typeof part === 'string' ? Object.assign(document.createElement('span'), { textContent: part }) : part)));
    return meta;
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
        icon.className = 'spark';
        icon.textContent = sparkFrame();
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
    const steps = sourceSteps.length ? sourceSteps : [{ text: 'Starting…' }];
    const visibleLimit = complete ? steps.length : MAX_LIVE_STEPS;
    // A running agent keeps its box on screen however many steps the others add.
    const visible = steps.filter((step, i) => i >= steps.length - visibleLimit || (step.agent && step.status === 'active'));
    const overflow = steps.length - visible.length;
    if (overflow > 0) {
      log.appendChild(activityStepRow({ text: `${overflow} more step${overflow === 1 ? '' : 's'} done` }, 'done', '…'));
    }
    // Each subagent is one box holding its own steps, wherever they fall in
    // the timeline: parallel agents interleave, so position cannot group them.
    const boxed = new Set(visible.filter((step) => step.agent && step.id).map((step) => step.id));
    let index = 0;
    while (index < visible.length) {
      const first = visible[index];
      if (boxed.has(first.agentId)) { index++; continue; }
      if (boxed.has(first.id)) {
        const own = steps.filter((step) => step.agentId === first.id);
        log.appendChild(buildActivityGroup(first.role, [first, ...(complete ? own : own.slice(-5))], !complete && first.status === 'active'));
        index++;
        continue;
      }
      // Steps without an agent id (older logs) group by consecutive role instead.
      const role = first.role;
      let end = index + 1;
      // A new `agent` step starts a new group, so each delegation gets its own box.
      if (role) while (end < visible.length && visible[end].role === role && !visible[end].agent) end++;
      const group = visible.slice(index, end);
      const live = !complete && end === visible.length;
      if (role) log.appendChild(buildActivityGroup(role, group, live));
      else group.forEach((step, i) => log.appendChild(activityStepRow(step, stepStatus(step, live && i === group.length - 1))));
      index = end;
    }
    return log;
  }

  function stepStatus(step, isLast) {
    if (step.agent) return step.status || 'done';
    return step.status === 'failed' ? 'failed' : isLast && step.status !== 'done' ? 'active' : 'done';
  }

  /** One subagent's work: its box is the header, its own steps nest underneath. */
  function buildActivityGroup(role, steps, live) {
    const head = steps[0].agent ? steps[0] : { text: roleLabel(role), at: steps[0].at, until: steps[steps.length - 1].until };
    const own = steps[0].agent ? steps.slice(1) : steps;
    const details = document.createElement('details');
    details.className = 'activity-group';
    details.open = steps[0].groupOpen ?? live;
    details.addEventListener('toggle', () => { steps[0].groupOpen = details.open; });
    const summary = document.createElement('summary');
    summary.appendChild(activityStepRow({ ...head, hint: head.input, input: '', output: '' }, stepStatus(head, live)));
    details.appendChild(summary);
    own.forEach((step, i) => details.appendChild(activityStepRow(step, stepStatus(step, live && i === own.length - 1))));
    if (head.output) details.appendChild(activityCode(head.status === 'failed' ? 'Error' : 'Report', head.output));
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

  /**
   * One log entry: a status icon on the timeline rail and a box beside it.
   * A step with tool input or output is a <details> box, so its arrow expands
   * the details; a plain progress line is the same box without an arrow.
   */
  function activityStepRow(step, status, glyph = status === 'failed' ? '!' : step.note ? '›' : '✓') {
    const row = document.createElement('div');
    row.className = `activity-step ${status}${step.note ? ' note' : ''}`;
    const icon = document.createElement('span');
    icon.className = status === 'active' ? 'spark' : 'activity-check';
    icon.textContent = status === 'active' ? sparkFrame() : glyph;
    const expandable = Boolean(step.input || step.output);
    const box = document.createElement(expandable ? 'details' : 'div');
    box.className = 'activity-box';
    const head = document.createElement(expandable ? 'summary' : 'div');
    const label = document.createElement('span');
    label.className = 'activity-label';
    label.textContent = step.text;
    // Rows are rebuilt on every event; a wall-clock delay keeps the shimmer from restarting.
    if (status === 'active') label.style.animationDelay = `-${Date.now() % 1800}ms`;
    head.appendChild(label);
    const hint = [step.hint ?? stepHint(step.input), step.summary || (step.tool && status === 'done' ? resultHint(step.output) : '')].filter(Boolean).join(' · ');
    if (hint) {
      const detail = document.createElement('span');
      detail.className = 'activity-hint';
      detail.textContent = hint;
      head.appendChild(detail);
    }
    // Timed like a timeline: finished steps show how long they took, the
    // active step ticks live (updated by the shared 1s interval below).
    if (step.at) {
      const time = document.createElement('span');
      time.className = 'activity-time';
      if (status === 'active') time.dataset.start = String(step.at);
      time.textContent = formatElapsed((status === 'active' ? Date.now() : step.until ?? Date.now()) - step.at);
      head.appendChild(time);
    }
    box.appendChild(head);
    if (expandable) {
      box.open = Boolean(step.open);
      box.addEventListener('toggle', () => { step.open = box.open; });
      if (step.tool) box.appendChild(activityCode('Tool', step.tool));
      if (step.input) box.appendChild(activityCode('Input', step.input));
      if (step.output) box.appendChild(activityCode(status === 'failed' ? 'Error' : 'Result', step.output));
    }
    row.append(icon, box);
    return row;
  }

  /** The one argument worth showing on a collapsed tool box, such as its path or command. */
  function stepHint(input) {
    try {
      const args = JSON.parse(input);
      const value = args.path ?? args.file_path ?? args.command ?? args.query ?? args.url ?? args.pattern;
      return typeof value === 'string' ? value : '';
    } catch { return ''; }
  }

  /** The outcome worth showing on a collapsed tool box: its one result line, or how many lines came back. */
  function resultHint(output) {
    const lines = String(output || '').replace(/^ACTION [^\n]*\n(?:RESULT\n)?/, '').split('\n').filter((line) => line.trim());
    if (!lines.length || /^[[{]/.test(lines[0].trim())) return '';
    return lines.length > 1 ? `${lines.length} lines` : lines[0].length > 80 ? `${lines[0].slice(0, 79)}…` : lines[0].trim();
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
    for (const el of document.querySelectorAll('[data-start]')) {
      el.textContent = formatElapsed(Date.now() - Number(el.dataset.start));
    }
  }, 1000);

  // The working indicator is a spark that blooms and folds back, glyph by glyph.
  // Frames come from the wall clock so a rebuilt row continues instead of restarting.
  // The working icon is the Vectra "V"; CSS pulses it, so every frame is the same glyph.
  const SPARK_FRAMES = 'V';
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  function sparkFrame() {
    return reducedMotion.matches ? 'V' : SPARK_FRAMES[Math.floor(Date.now() / 130) % SPARK_FRAMES.length];
  }
  setInterval(() => {
    if (state.busy) for (const el of document.querySelectorAll('.spark')) el.textContent = sparkFrame();
  }, 130);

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
    renderSuggestions();
  }

  /**
   * Typing suggestions happen in the editor, not in this panel, so their state is
   * shown here at the top: the Vectra logo animates while a suggestion is being
   * written, and a small label says whether suggestions are on.
   */
  function renderSuggestionState(state, detail) {
    const labels = { ready: 'Suggestions on', working: 'Suggesting…', blocked: 'Suggestions off', empty: 'No suggestion', failed: 'Suggestion failed' };
    els.suggestionChip.textContent = labels[state] || '';
    els.suggestionChip.title = detail || '';
    els.suggestionChip.className = `suggestion-chip ${state}`;
    els.suggestionChip.classList.toggle('hidden', !labels[state]);
    document.querySelector('.brand-icon').classList.toggle('suggesting', state === 'working');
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
      if (match.index > lastIndex) el.append(...fileLinks(text.slice(lastIndex, match.index)));
      const token = match[0];
      if (token === '\n') {
        el.appendChild(document.createElement('br'));
      } else if (token[0] === '`') {
        const code = document.createElement('code');
        code.className = 'md-inline-code';
        code.append(...fileLinks(token.slice(1, -1)));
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
    if (lastIndex < text.length) el.append(...fileLinks(text.slice(lastIndex)));
  }

  /** Text with its file and line mentions turned into links (fileLinks.js) that open that place in the editor. */
  function fileLinks(text) {
    if (!window.VectraFileLinks) return [document.createTextNode(text)];
    return window.VectraFileLinks.linkify(text, (reference) => vscode.postMessage({ type: 'openFile', value: reference.path, line: reference.line, endLine: reference.endLine }));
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
    if (!text || /agent step/i.test(text)) return 'Working…';
    return text.length > 180 ? `${text.slice(0, 177)}…` : text;
  }

  renderModes();
  updatePlaceholder();
  vscode.postMessage({ type: 'ready' });
  vscode.postMessage({ type: 'modeChanged', mode });
})();
