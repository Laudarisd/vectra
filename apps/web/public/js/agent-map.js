import { els, state } from './state.js';
import { fileName } from './format.js';
import { webElapsed, webStepStatus, webActivityCode, webActivityStepRow } from './work-log.js';
export { renderStatusBar };

// The Agents button opens the agent map.
els.agents.addEventListener('click', () => { renderAgentMap(); els.agentDialog.showModal(); });

/** The newest answer that kept a work log: the run in progress, or the last finished one. */
function currentRun() {
  return [...state.messages].reverse().find((message) => message.role === 'assistant' && message.activityLog?.length);
}

/** The strip under the composer: run timer and running agent count. */
function renderStatusBar() {
  const run = currentRun();
  const running = state.busy && run ? run.activityLog.filter((step) => step.agent && step.status === 'active').length : 0;
  els.agentsCount.textContent = `${running} agent${running === 1 ? '' : 's'}`;
  els.agents.classList.toggle('running', running > 0);
  els.runTimer.hidden = !state.busy;
  els.runTimer.dataset.start = String(run?.createdAt || Date.now());
  els.runTimer.textContent = webElapsed(Date.now() - Number(els.runTimer.dataset.start));
  if (els.agentDialog.open) renderAgentMap();
}

/** Agent map: Vectra on the left, every subagent of the current run on the right. */
function renderAgentMap() {
  const run = currentRun();
  const steps = run?.activityLog || [];
  const agents = steps.filter((step) => step.agent);
  els.agentSummary.textContent = agents.length
    ? `${agents.length} agent${agents.length === 1 ? '' : 's'} · click an agent for details`
    : 'No subagents in this run';
  const root = document.createElement('div'); root.className = 'agent-node agent-root';
  root.append(agentHeading('Vectra', run?.pending ? 'active' : 'done'), agentMeta(fileName(state.model) || 'No model selected', `${steps.length} step${steps.length === 1 ? '' : 's'}`));
  const list = document.createElement('div');
  if (agents.length) {
    list.className = 'agent-list';
    for (const agent of agents) list.appendChild(agentCard(agent, steps));
  } else {
    list.className = 'agent-empty';
    list.textContent = 'Vectra hands parts of larger tasks to planner, researcher, coder, tester, reviewer, security and documentation agents. They appear here while they work.';
  }
  els.agentMap.replaceChildren(root, list);
}

/** One subagent on the Agent map: an expandable card with its task, its report and its steps. */
function agentCard(agent, steps) {
  // An agent owns the steps tagged with its id. A log without ids falls back
  // to its role, until the same role is started again.
  const own = agent.id ? steps.filter((step) => step.agentId === agent.id) : [];
  for (const step of agent.id ? [] : steps.slice(steps.indexOf(agent) + 1)) {
    if (step.role !== agent.role) continue;
    if (step.agent) break;
    own.push(step);
  }
  const status = webStepStatus(agent);
  const card = document.createElement('details'); card.className = 'agent-node'; card.open = Boolean(agent.mapOpen);
  card.addEventListener('toggle', () => { agent.mapOpen = card.open; });
  const summary = document.createElement('summary');
  const time = document.createElement('span');
  if (status === 'active') time.dataset.start = String(agent.at);
  time.textContent = webElapsed((status === 'active' ? Date.now() : agent.until || Date.now()) - agent.at);
  summary.append(agentHeading(agent.input || agent.text, status), agentMeta(agent.text, time, `${own.length} step${own.length === 1 ? '' : 's'}`));
  card.appendChild(summary);
  if (agent.input) card.appendChild(webActivityCode('Task', agent.input));
  if (agent.output) card.appendChild(webActivityCode(status === 'failed' ? 'Error' : 'Report', agent.output));
  own.forEach((step, i) => card.appendChild(webActivityStepRow(step, webStepStatus(step, status === 'active' && i === own.length - 1))));
  return card;
}

/** A coloured status dot followed by a name. */
function agentHeading(text, status) {
  const heading = document.createElement('div'); heading.className = `agent-name ${status}`;
  const dot = document.createElement('span'); dot.className = 'agent-dot';
  const label = document.createElement('span'); label.textContent = text;
  heading.append(dot, label);
  return heading;
}

/** A row of small details under a heading, such as the model name, a timer and a step count. */
function agentMeta(...parts) {
  const meta = document.createElement('div'); meta.className = 'agent-meta';
  // Parts are spans so CSS can add the dot separator and skip a timer that is still empty.
  meta.append(...parts.map((part) => (typeof part === 'string' ? Object.assign(document.createElement('span'), { textContent: part }) : part)));
  return meta;
}
