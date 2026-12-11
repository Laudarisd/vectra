import { VECTRA_TOOL_DEFINITIONS } from './catalog';

/** Names of the tools that change files or run commands, so they get extra checks. */
export const VECTRA_WRITE_OR_EXECUTE_TOOL_NAMES = new Set(
  VECTRA_TOOL_DEFINITIONS.filter((item) => item.risk === 'write' || item.risk === 'execute').map((item) => item.name)
);

/** Tools a read-only subagent may never use. */
export const VECTRA_SUBAGENT_DENIED_TOOL_NAMES = new Set([
  ...VECTRA_WRITE_OR_EXECUTE_TOOL_NAMES,
  'delegate_task',
  'propose_plan',
  'todo_write'
]);

/** Describe the exact operation shown in Vectra's live work tree. */
export function describeVectraTool(name: string, input: Record<string, unknown> = {}): string {
  // Pull out the inputs most tools share once, so each case below stays short.
  const path = text(input.path);
  const lines = lineRange(input.startLine, input.endLine);
  const paths = Array.isArray(input.paths) ? input.paths.filter((item): item is string => typeof item === 'string') : [];
  const files = Array.isArray(input.files) ? input.files as Array<Record<string, unknown>> : [];
  // One short status line per tool name.
  switch (name) {
    case 'workspace_summary': return `Scanning workspace${path ? ` · ${path}` : ''}`;
    case 'list_directory': return `Listing directory · ${path || '.'}${typeof input.maxDepth === 'number' ? ` · depth ${input.maxDepth}` : ''}`;
    case 'list_files': return `Finding files · ${text(input.glob) || 'all files'}`;
    case 'read_file': return `Reading file · ${path || 'unknown file'}${lines}`;
    case 'read_files': return `Reading ${paths.length} files · ${preview(paths)}`;
    case 'read_document': return `Extracting document text · ${path}`;
    case 'inspect_file': return `Inspecting visual file · ${path}`;
    case 'search_text': return `Searching workspace · “${short(text(input.query))}”${path ? ` · ${path}` : ''}`;
    case 'get_diagnostics': return `Checking editor diagnostics${path ? ` · ${path}` : ''}`;
    case 'git_status': return 'Reading Git status';
    case 'git_diff': return `Reading Git diff${path ? ` · ${path}` : ''}${input.staged ? ' · staged' : ''}`;
    case 'create_file': return `Preparing new file · ${path}`;
    case 'propose_file': return `Preparing file update · ${path}`;
    case 'propose_files': return `Preparing ${files.length} files · ${preview(files.map((file) => text(file.path)))}`;
    case 'replace_lines': return `Replacing lines · ${path}${lines}`;
    case 'delete_lines': return `Deleting lines · ${path}${lines}`;
    case 'insert_lines': return `Inserting lines · ${path}${lineRange(input.line, input.line)}`;
    case 'create_document': return `Preparing document · ${path}`;
    case 'edit_document': return `Updating document · ${path}`;
    case 'delete_file': return `Preparing file deletion · ${path}`;
    case 'create_directory': return `Creating directory · ${path}`;
    case 'rename_path': return `Renaming path · ${path} → ${text(input.destinationPath)}`;
    case 'move_path': return `Moving path · ${path} → ${text(input.destinationPath)}`;
    case 'copy_path': return `Copying path · ${path} → ${text(input.destinationPath)}`;
    case 'delete_directory': return `Deleting directory · ${path}`;
    case 'run_file': return `Running file · ${path}`;
    case 'run_project': return `Running project · ${path || 'workspace'}`;
    case 'run_command': return `Running command · ${short(text(input.command))}`;
    case 'run_tests': return `Running tests${text(input.command) ? ` · ${short(text(input.command))}` : ''}`;
    case 'todo_write': return 'Updating task checklist';
    case 'propose_plan': return 'Preparing approval plan';
    case 'web_search': return `Searching web · “${short(text(input.query))}”`;
    case 'web_fetch': return `Fetching web page · ${short(text(input.url))}`;
    case 'delegate_task': return `Delegating focused task · ${short(text(input.task))}`;
    default: return 'Checking a tool step…';
  }
}

/** Describe the observable outcome without copying file contents into the UI. */
export function describeVectraToolResult(
  name: string,
  input: Record<string, unknown>,
  result: { observation: string; proposalIds: string[]; effect: 'none' | 'proposal' | 'workspace' }
): string {
  const label = VECTRA_TOOL_DEFINITIONS.find((item) => item.name === name)?.displayName ?? name.replace(/_/g, ' ');
  const target = text(input.path);
  const targetWithLines = `${target}${lineRange(input.startLine ?? input.line, input.endLine ?? input.line)}`;
  if (/\b(?:ERROR|Denied):/i.test(result.observation)) return `Failed · ${label} · ${short(result.observation.split(/\r?\n/, 1)[0])}`;
  if (result.proposalIds.length) return `Ready for review · ${label}${targetWithLines ? ` · ${targetWithLines}` : ''} · ${result.proposalIds.length} change${result.proposalIds.length === 1 ? '' : 's'}`;
  if (result.effect === 'workspace') return `Applied · ${label}${targetWithLines ? ` · ${targetWithLines}` : ''}`;
  const count = result.observation.match(/\b(\d+)\s+(files?|matches?|results?|diagnostics?|lines?)\b/i);
  // An observation opens with an "ACTION {...}" echo of the call; the outcome is what follows it.
  const firstLine = short(result.observation.replace(/^ACTION [^\n]*\r?\n/, '').split(/\r?\n/, 1)[0].replace(/^(?:RESULT|OK):?\s*/i, ''));
  return `Completed · ${label}${text(input.path) ? ` · ${text(input.path)}` : ''}${count ? ` · ${count[1]} ${count[2].toLowerCase()}` : ''}${firstLine ? ` · ${firstLine}` : ''}`;
}

/** Returns the value trimmed, or '' when it is not a string. */
function text(value: unknown): string { return typeof value === 'string' ? value.trim() : ''; }
/** Formats a line range as ":12" or ":12-20", or '' when no start line is given. */
function lineRange(start: unknown, end: unknown): string {
  if (typeof start !== 'number') return '';
  return typeof end === 'number' && end !== start ? `:${start}-${end}` : `:${start}`;
}
/** Lists the first three names and counts the rest as "+N more". */
function preview(values: string[]): string {
  const clean = values.filter(Boolean);
  if (!clean.length) return 'targets unavailable';
  return `${clean.slice(0, 3).join(', ')}${clean.length > 3 ? ` +${clean.length - 3} more` : ''}`;
}
/** Shortens long text to 88 characters, ending with an ellipsis. */
function short(value: string): string { return value.length > 88 ? `${value.slice(0, 87)}…` : value; }
