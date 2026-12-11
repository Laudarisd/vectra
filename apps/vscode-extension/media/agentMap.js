function currentSteps() {
  // Steps of the run in progress, or of the newest finished run that kept a work log.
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

// One subagent in the map: its task, its report, and the steps it took.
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

// A status dot followed by a name.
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

// The small line under a name, built from text or ready-made elements.
function agentMeta(...parts) {
  const meta = document.createElement('div');
  meta.className = 'agent-meta';
  // Parts are spans so CSS can add the dot separator and skip a timer that is still empty.
  meta.append(...parts.map((part) => (typeof part === 'string' ? Object.assign(document.createElement('span'), { textContent: part }) : part)));
  return meta;
}
