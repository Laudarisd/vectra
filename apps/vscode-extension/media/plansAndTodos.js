function renderPlans(container) {
  // Approval cards are part of the assistant turn, so they move with the chat instead of floating above the composer.
  for (const plan of resolvedPlans) {
    if (!dismissedPlanIds.has(plan.id)) renderPlanCard(container, plan, true);
  }
  if (state.plan && !dismissedPlanIds.has(state.plan.id)) {
    renderPlanCard(container, state.plan, collapsedPlanIds.has(state.plan.id));
  }
}

// One plan card: its header always, and its steps and buttons unless it is minimized.
function renderPlanCard(container, plan, collapsed) {
  const card = document.createElement('article');
  card.className = `inline-plan ${plan.status}${collapsed ? ' collapsed' : ''}`;
  card.append(planCardHeader(plan, collapsed));
  if (collapsed) {
    container.appendChild(card);
    return;
  }

  const body = document.createElement('div');
  body.className = 'inline-plan-body';
  const reason = document.createElement('div');
  reason.className = 'proposal-reason';
  reason.textContent = plan.reason || '';
  const reviewed = reviewedPlanSteps.get(plan.id) || new Set();
  if (plan.reason) body.append(reason);
  body.append(planStepList(plan, reviewed));
  if (plan.status === 'pending') body.append(...planReviewControls(plan, reviewed));
  card.append(body);
  container.appendChild(card);
}

// The top row of a plan card: status icon, title, and the minimize and cancel buttons.
function planCardHeader(plan, collapsed) {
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
  return top;
}

// The plan's steps, each with a checkbox the user can tick while reviewing.
function planStepList(plan, reviewed) {
  const steps = document.createElement('div');
  steps.className = 'plan-steps';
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
  return steps;
}

// What a pending plan shows under its steps: review progress, the "request changes" box, and the decision buttons.
function planReviewControls(plan, reviewed) {
  const progress = document.createElement('div');
  progress.className = 'plan-review-progress';
  progress.dataset.planReview = plan.id;
  progress.textContent = `${reviewed.size} of ${(plan.steps || []).length} steps reviewed · optional`;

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
  return [progress, revision, actions];
}

// Updates the "n of m steps reviewed" line without redrawing the card.
function updatePlanReviewProgress(planId, count, total) {
  const progress = document.querySelector(`[data-plan-review="${planId}"]`);
  if (progress) progress.textContent = `${count} of ${total} steps reviewed · optional`;
}

// Sends the user's requested changes and files the plan as rejected.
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

// Approves or rejects the pending plan.
function decidePlan(plan, decision) {
  archiveResolvedPlan({ ...plan, status: decision });
  state.plan = null;
  renderMessages();
  vscode.postMessage({ type: decision === 'approved' ? 'approvePlan' : 'rejectPlan' });
}

// Keeps a decided plan in the chat as a minimized card.
function archiveResolvedPlan(plan) {
  resolvedPlans = resolvedPlans.filter((item) => item.id !== plan.id);
  resolvedPlans.push(plan);
  collapsedPlanIds.add(plan.id);
}

// The × button: cancels a pending plan's task, or just hides a decided plan.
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
