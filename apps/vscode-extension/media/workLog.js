let thinkingCollapsed = false;
// Show that reasoning is active without exposing private chain-of-thought.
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

// Whether a step is drawn as active, done or failed.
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

// A titled block of preformatted text, such as a tool's input or result.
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

// Once a second, refresh every timer that is still running.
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
