import { state } from './state.js';
export { pushWebActivityStep, handleWebToolActivity, finishWebActivity, handleWebSubagentEvent, buildWebThinkingBlock, webElapsed, buildWebActivityLog, webStepStatus, buildWebExecutionTrail, webActivityStepRow, webActivityCode };

/** The subagent box a step belongs in. Without an id from the server, only a lone running agent can own it. */
function webStepOwner(log, agentId) {
  const running = log.filter((step) => step.agent && step.status === 'active');
  const agent = agentId ? log.find((step) => step.agent && step.id === agentId) : running.length === 1 ? running[0] : null;
  return agent ? { role: agent.role, agentId: agent.id } : {};
}

/** Adds one progress line to a reply's work log, skipping an exact repeat of the last line. */
function pushWebActivityStep(placeholder, text, owner = webStepOwner(placeholder.activityLog), note = false) {
  if (typeof text !== 'string' || !text) return;
  const last = placeholder.activityLog[placeholder.activityLog.length - 1];
  if (last && last.text === text && last.role === owner.role) return;
  if (last) last.until = Date.now();
  // A note is what the model said while calling a tool; it is instant, so it carries no timer.
  placeholder.activityLog.push(note ? { text, note, ...owner, status: 'done' } : { text, ...owner, at: Date.now() });
}

/** Records a tool event in the work log: a note, a tool starting, or a tool finishing or failing. */
function handleWebToolActivity(placeholder, activity) {
  if (activity.event === 'note') {
    const text = String(activity.label || '').trim();
    pushWebActivityStep(placeholder, text.length > 320 ? `${text.slice(0, 319)}…` : text, activity.agentId ? webStepOwner(placeholder.activityLog, activity.agentId) : {}, true);
    return;
  }
  // The `task` call is drawn as its subagent's own box, not as a second tool row.
  if (!activity.runId || !activity.tool || activity.tool === 'task') return;
  const step = placeholder.activityLog.find((item) => item.runId === activity.runId);
  if (activity.event === 'started') {
    if (step) return;
    const last = placeholder.activityLog[placeholder.activityLog.length - 1];
    if (last) last.until = Date.now();
    placeholder.activityLog.push({ runId: activity.runId, tool: activity.tool,
      text: activity.label || webToolLabel(activity.tool), input: safeWebActivityValue(activity.input), digest: webStepDigest(activity.tool, activity.input),
      ...(activity.agentId ? webStepOwner(placeholder.activityLog, activity.agentId) : {}), at: Date.now(), status: 'active' });
    return;
  }
  if (!step) return;
  step.until = Date.now();
  step.status = activity.event === 'failed' ? 'failed' : 'done';
  step.summary = activity.summary || '';
  step.output = safeWebActivityValue(activity.event === 'failed' ? activity.error : activity.output);
}

/** What one tool call looked at or did, read from its arguments before they are shortened for display. */
function webStepDigest(tool, input) {
  const args = input && typeof input === 'object' ? input : {};
  const name = String(tool).replace(/^vectra_/, '');
  // Turns one value or an array into a list of plain strings (paths, queries and so on).
  const list = (value) => (Array.isArray(value) ? value : value ? [value] : []).map((item) => (typeof item === 'string' ? item : item?.path)).filter(Boolean);
  const paths = [...list(args.path), ...list(args.paths), ...list(args.files)];
  if (name === 'invoke_tool') return webStepDigest(args.name, args.arguments);
  if (name === 'workspace_context') return { kind: 'Started from', values: [...list(args.activeFile), ...list(args.openFiles)] };
  if (name === 'web_search' || name === 'web_fetch') return { kind: 'Web', values: list(args.query ?? args.url) };
  if (name === 'search_text' || name === 'search_attachments') return { kind: 'Searched for', values: list(args.query) };
  if (/^run_/.test(name)) return { kind: 'Ran', values: list(args.command ?? args.path) };
  if (/^(propose|create|replace|delete|insert|edit|rename|move|copy)_/.test(name)) return { kind: 'Changed', values: paths };
  if (/^(read|inspect|list|workspace_summary|get_diagnostics|git)/.test(name)) return { kind: 'Looked at', values: paths.length ? paths : [/^git/.test(name) ? name.replace('_', ' ') : 'workspace root'] };
  return null;
}

/** The finished run in a few lines: everything it looked at, searched for, changed and ran. */
function webRunDigest(steps) {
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

/** Closes the work log when the reply ends: every open step gets an end time and counts as done. */
function finishWebActivity(message) {
  const now = Date.now();
  for (const step of message.activityLog || []) {
    if (!step.until) step.until = now;
    if (!step.status || step.status === 'active') step.status = 'done';
  }
}

/** Turns a tool id such as `vectra_read_file` into a readable label such as `Read File`. */
function webToolLabel(value) {
  return String(value).replace(/^vectra_/, '').replace(/[_-]+/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());
}

/** Makes a tool's input or output safe to display: as text, with secrets hidden and long values cut. */
function safeWebActivityValue(value) {
  if (value == null || value === '') return '';
  const secret = /token|secret|password|authorization|api.?key/i;
  const seen = new WeakSet();
  let text;
  try { text = typeof value === 'string' ? value : JSON.stringify(value, (key, item) => {
    if (secret.test(key)) return '[redacted]';
    if (item && typeof item === 'object') { if (seen.has(item)) return '[circular]'; seen.add(item); }
    return item;
  }, 2); } catch { text = String(value); }
  return text.length > 2400 ? `${text.slice(0, 2400)}\n… output shortened` : text;
}

/** One `agent` step per subagent instance, keyed by its run id so several
 * can run in parallel. Steps tagged with that id render inside its box, and
 * the agent count and Agent map read these steps too. */
function handleWebSubagentEvent(placeholder, subagent) {
  const role = subagent.role || 'general-purpose';
  const log = placeholder.activityLog;
  if (subagent.event === 'started') {
    if (log.length) log[log.length - 1].until = Date.now();
    log.push({ agent: true, id: subagent.runId, text: webRoleLabel(role), input: subagent.description || '', role, at: Date.now(), status: 'active' });
  } else {
    const agent = log.findLast((step) => step.agent && step.status === 'active' && (subagent.runId ? step.id === subagent.runId : step.role === role));
    if (!agent) return;
    agent.until = Date.now();
    agent.status = subagent.event === 'failed' ? 'failed' : 'done';
    agent.output = safeWebActivityValue(subagent.error || subagent.output);
  }
}

/** The display name for a subagent role. */
function webRoleLabel(role) {
  const known = {
    planner: 'Planner', researcher: 'Researcher', coder: 'Coder', tester: 'Tester',
    reviewer: 'Reviewer', security: 'Security', documentation: 'Documentation'
  };
  return known[role] || (role.charAt(0).toUpperCase() + role.slice(1));
}

/**
 * Mirrors the VS Code extension's step log: earlier phases get a check,
 * the newest gets a spinner. Consecutive entries sharing the same
 * subagent role (planner/researcher/coder/tester/reviewer/security/
 * documentation) collapse into one collapsible group instead of flat
 * lines, same idiom as the extension's activity log.
 */
// Collapsible live thinking status for provider-visible <think> output.
let webThinkingCollapsed = false;
/** Builds the expandable Thinking box: the model's reasoning so far and how long it has been running. */
function buildWebThinkingBlock(message) {
  const details = document.createElement('details');
  details.className = 'thinking-block';
  details.open = !webThinkingCollapsed;
  details.addEventListener('toggle', () => { webThinkingCollapsed = !details.open; });
  const summary = document.createElement('summary');
  const label = document.createElement('span'); label.textContent = 'Thinking';
  const time = document.createElement('span');
  time.className = 'thinking-time';
  time.dataset.start = String(message.thinkingStartedAt || Date.now());
  summary.append(label, time);
  const body = document.createElement('div');
  body.className = 'thinking-text';
  body.textContent = message.thinking;
  details.append(summary, body);
  requestAnimationFrame(() => { body.scrollTop = body.scrollHeight; });
  return details;
}

// One shared ticker keeps every live timer counting between renders.
function webElapsed(ms) {
  const seconds = Math.round(ms / 1000);
  return seconds < 1 ? '' : seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}
// Once a second, update every timer on the page that is still running.
setInterval(() => {
  for (const el of document.querySelectorAll('[data-start]')) el.textContent = webElapsed(Date.now() - Number(el.dataset.start));
}, 1000);

// The working indicator is a spark that blooms and folds back, glyph by glyph.
// Frames come from the wall clock so a rebuilt row continues instead of restarting.
// The working icon is the Vectra "V"; CSS pulses it, so every frame is the same glyph.
const SPARK_FRAMES = 'V';
// Tells whether the user has asked their system for less animation.
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
/** The glyph the working icon should show at this moment. */
function sparkFrame() {
  return reducedMotion.matches ? 'V' : SPARK_FRAMES[Math.floor(Date.now() / 130) % SPARK_FRAMES.length];
}
// Refresh the working icons while a reply is being generated.
setInterval(() => {
  if (state.busy) for (const el of document.querySelectorAll('.web-spark')) el.textContent = sparkFrame();
}, 130);

/** Builds the work log: plain steps as rows, and each subagent as one box holding its own steps. */
function buildWebActivityLog(steps) {
  const log = document.createElement('div'); log.className = 'web-activity-log';
  const list = steps && steps.length ? steps : [{ text: 'Starting…' }];
  // Each subagent is one box holding its own steps, wherever they fall in
  // the timeline: parallel agents interleave, so position cannot group them.
  const boxed = new Set(list.filter((step) => step.agent && step.id).map((step) => step.id));
  let index = 0;
  while (index < list.length) {
    const first = list[index];
    if (boxed.has(first.agentId)) { index++; continue; }
    if (boxed.has(first.id)) {
      log.appendChild(buildWebActivityGroup(first.role, [first, ...list.filter((step) => step.agentId === first.id)], first.status === 'active'));
      index++;
      continue;
    }
    // Steps without an agent id (older logs) group by consecutive role instead.
    const role = first.role;
    let end = index + 1;
    // A new `agent` step starts a new group, so each delegation gets its own box.
    if (role) while (end < list.length && list[end].role === role && !list[end].agent) end++;
    const group = list.slice(index, end);
    const isLastGroup = end === list.length;
    if (role) log.appendChild(buildWebActivityGroup(role, group, isLastGroup));
    else group.forEach((step, i) => log.appendChild(webActivityStepRow(step, webStepStatus(step, isLastGroup && i === group.length - 1))));
    index = end;
  }
  return log;
}

/** Decides a step's state: failed, still running (the newest unfinished step), or done. */
function webStepStatus(step, isLast) {
  if (step.agent) return step.status || 'done';
  return step.status === 'failed' ? 'failed' : isLast && step.status !== 'done' ? 'active' : 'done';
}

/** One subagent's work: its box is the header, its own steps nest underneath. */
function buildWebActivityGroup(role, steps, isLastGroup) {
  const head = steps[0].agent ? steps[0] : { text: webRoleLabel(role), at: steps[0].at, until: steps[steps.length - 1].until, status: steps[steps.length - 1].status };
  const own = steps[0].agent ? steps.slice(1) : steps;
  const details = document.createElement('details'); details.className = 'web-activity-group'; details.open = steps[0].groupOpen ?? isLastGroup;
  details.addEventListener('toggle', () => { steps[0].groupOpen = details.open; });
  const summary = document.createElement('summary');
  summary.appendChild(webActivityStepRow({ ...head, hint: head.input, input: '', output: '' }, webStepStatus(head, isLastGroup)));
  details.appendChild(summary);
  own.forEach((step, i) => details.appendChild(webActivityStepRow(step, webStepStatus(step, isLastGroup && i === own.length - 1))));
  if (head.output) details.appendChild(webActivityCode(head.status === 'failed' ? 'Error' : 'Report', head.output));
  return details;
}

/** The expandable work log above an answer: totals in its title, a short digest, then every step. */
function buildWebExecutionTrail(message) {
  const details = document.createElement('details'); details.className = 'web-execution-trail'; details.open = !!message.pending;
  const summary = document.createElement('summary');
  const duration = webActivityDuration(message.activityLog);
  // Formats a count such as " · 3 steps", or nothing at all when the count is zero.
  const plural = (total, word) => (total ? ` · ${total} ${word}${total === 1 ? '' : 's'}` : '');
  summary.textContent = `${message.pending ? 'Vectra is working' : 'Work log'}${plural(message.activityLog.length, 'step')}` +
    plural(message.activityLog.filter((step) => step.tool && step.tool !== 'model_call' && step.tool !== 'workspace_context').length, 'tool call') +
    `${plural(message.activityLog.filter((step) => step.agent).length, 'agent')}${duration ? ` · ${duration}` : ''}`;
  details.appendChild(summary);
  for (const line of webRunDigest(message.activityLog)) {
    const digest = document.createElement('div'); digest.className = 'web-activity-digest'; digest.textContent = line;
    details.appendChild(digest);
  }
  details.appendChild(buildWebActivityLog(message.activityLog));
  return details;
}

/** Time from the first step's start to the last step's end, as text such as `12s` or `1m 5s`. */
function webActivityDuration(steps) {
  const timed = (steps || []).filter((step) => step.at);
  if (!timed.length) return '';
  const ms = Math.max(...timed.map((step) => step.until || Date.now())) - Math.min(...timed.map((step) => step.at));
  const seconds = Math.max(1, Math.round(ms / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/**
 * One log entry: a status icon on the timeline rail and a box beside it.
 * A step with tool input or output is a <details> box, so its arrow expands
 * the details; a plain progress line is the same box without an arrow.
 */
function webActivityStepRow(step, status) {
  const row = document.createElement('div'); row.className = `web-activity-step ${status}${step.note ? ' note' : ''}`;
  const icon = document.createElement('span'); icon.setAttribute('aria-hidden', 'true');
  icon.className = status === 'active' ? 'web-spark' : 'web-activity-check';
  icon.textContent = status === 'active' ? sparkFrame() : status === 'failed' ? '!' : step.note ? '›' : '✓';
  const expandable = Boolean(step.input || step.output);
  const box = document.createElement(expandable ? 'details' : 'div'); box.className = 'web-activity-box';
  const head = document.createElement(expandable ? 'summary' : 'div');
  const label = document.createElement('span'); label.className = 'web-activity-label'; label.textContent = step.text;
  // Rows are rebuilt on every event; a wall-clock delay keeps the shimmer from restarting.
  if (status === 'active') label.style.animationDelay = `-${Date.now() % 1800}ms`;
  head.appendChild(label);
  const hint = [step.hint ?? webStepHint(step.input), step.summary || (step.tool && status === 'done' ? webResultHint(step.output) : '')].filter(Boolean).join(' · ');
  if (hint) { const detail = document.createElement('span'); detail.className = 'web-activity-hint'; detail.textContent = hint; head.appendChild(detail); }
  if (step.at) { const time = document.createElement('span'); time.className = 'web-activity-time';
    if (status === 'active') time.dataset.start = String(step.at);
    time.textContent = status === 'active' ? webElapsed(Date.now() - step.at) : webActivityDuration([step]); head.appendChild(time); }
  box.appendChild(head);
  if (expandable) {
    box.open = Boolean(step.open);
    box.addEventListener('toggle', () => { step.open = box.open; });
    if (step.tool) box.appendChild(webActivityCode('Tool', step.tool));
    if (step.input) box.appendChild(webActivityCode('Input', step.input));
    if (step.output) box.appendChild(webActivityCode(status === 'failed' ? 'Error' : 'Result', step.output));
  }
  row.append(icon, box);
  return row;
}

/** The one argument worth showing on a collapsed tool box, such as its path or command. */
function webStepHint(input) {
  try {
    const args = JSON.parse(input);
    const value = args.path ?? args.file_path ?? args.command ?? args.query ?? args.url ?? args.pattern;
    return typeof value === 'string' ? value : '';
  } catch { return ''; }
}

/** The outcome worth showing on a collapsed tool box: its one result line, or how many lines came back. */
function webResultHint(output) {
  const lines = String(output || '').replace(/^ACTION [^\n]*\n(?:RESULT\n)?/, '').split('\n').filter((line) => line.trim());
  if (!lines.length || /^[[{]/.test(lines[0].trim())) return '';
  return lines.length > 1 ? `${lines.length} lines` : lines[0].length > 80 ? `${lines[0].slice(0, 79)}…` : lines[0].trim();
}

/** A titled block of preformatted text, used for a step's input, output or report. */
function webActivityCode(title, value) {
  const wrap = document.createElement('div'); wrap.className = 'web-activity-code';
  const heading = document.createElement('span'); heading.textContent = title;
  const pre = document.createElement('pre'); pre.textContent = value;
  wrap.append(heading, pre); return wrap;
}
