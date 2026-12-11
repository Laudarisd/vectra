function handleHostMessage(event) {
  // Applies one message from the extension, then redraws the part of the panel it affects.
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
  } else if (message.type === 'contextSupport') {
    state.contextSupport = message.text || '';
    els.contextSupport.textContent = state.contextSupport;
  } else if (message.type === 'suggestionState') {
    renderSuggestionState(message.state, message.detail);
  } else if (message.type === 'activeFile') {
    state.activeFile = message.value || '';
    renderStatusBar();
  } else if (message.type === 'error') {
    pushActivityStep('Something went wrong…');
    renderMessages();
  }
}

// Redraws every part of the panel from the current state.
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
