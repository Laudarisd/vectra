function stepOwner(agentId) {
  // The subagent box a step belongs in. Without an id from the host, only a lone running agent can own it.
  const running = activitySteps.filter((step) => step.agent && step.status === 'active');
  const agent = agentId ? activitySteps.find((step) => step.agent && step.id === agentId) : running.length === 1 ? running[0] : null;
  return agent ? { role: agent.role, agentId: agent.id } : {};
}

// Adds one line to the step log, skipping a repeat of the line before it.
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

// Records a tool call starting, finishing or failing, or a note the model wrote alongside it.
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

// Turns a tool id such as vectra_read_file into "Read File".
function toolDisplayName(value) {
  return String(value).replace(/^vectra_/, '').replace(/[_-]+/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());
}

// Tool input or output as display text: secrets hidden, long values shortened.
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

// The display name of a subagent role.
function roleLabel(role) {
  const known = {
    planner: 'Planner', researcher: 'Researcher', coder: 'Coder', tester: 'Tester',
    reviewer: 'Reviewer', security: 'Security', documentation: 'Documentation'
  };
  return known[role] || (role.charAt(0).toUpperCase() + role.slice(1));
}

// Tidies a progress message from the extension and keeps it short.
function cleanActivity(value) {
  const text = String(value || '').trim();
  if (!text || /agent step/i.test(text)) return 'Working…';
  return text.length > 180 ? `${text.slice(0, 177)}…` : text;
}
