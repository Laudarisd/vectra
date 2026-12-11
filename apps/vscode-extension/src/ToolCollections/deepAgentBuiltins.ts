/** Deep Agents 1.13.x middleware tools made explicit for Vectra hosts. */
export type DeepAgentToolFamily = 'planning' | 'scratch-filesystem' | 'delegation' | 'async-delegation';
/** When a built-in tool is offered: always, only with a sandbox, or only with async subagents. */
export type DeepAgentToolAvailability = 'default' | 'sandbox-backend' | 'async-subagent';

/** Metadata describing one built-in Deep Agents tool. */
export interface DeepAgentBuiltinToolDefinition {
  name: string;
  displayName: string;
  family: DeepAgentToolFamily;
  availability: DeepAgentToolAvailability;
  description: string;
}

/** Built-in tools that work on the agent's scratch file storage. */
export const DEEP_AGENT_FILESYSTEM_TOOL_NAMES = [
  'ls', 'read_file', 'write_file', 'edit_file', 'delete', 'glob', 'grep', 'execute'
] as const;

/** Built-in tools for starting and managing background subagent tasks. */
export const DEEP_AGENT_ASYNC_TOOL_NAMES = [
  'start_async_task', 'check_async_task', 'update_async_task', 'cancel_async_task', 'list_async_tasks'
] as const;

/** Every built-in Deep Agents tool with its label, family and availability. */
export const DEEP_AGENT_BUILTIN_TOOL_DEFINITIONS = [
  { name: 'write_todos', displayName: 'Update Agent Checklist', family: 'planning', availability: 'default', description: 'Replace the agent planning todo list.' },
  { name: 'ls', displayName: 'List Scratch Files', family: 'scratch-filesystem', availability: 'default', description: 'List files in Vectra Agent scratch storage.' },
  { name: 'read_file', displayName: 'Read Scratch File', family: 'scratch-filesystem', availability: 'default', description: 'Read a file from Vectra Agent scratch storage.' },
  { name: 'write_file', displayName: 'Write Scratch File', family: 'scratch-filesystem', availability: 'default', description: 'Write a file to Vectra Agent scratch storage.' },
  { name: 'edit_file', displayName: 'Edit Scratch File', family: 'scratch-filesystem', availability: 'default', description: 'Edit a file in Vectra Agent scratch storage.' },
  { name: 'delete', displayName: 'Delete Scratch File', family: 'scratch-filesystem', availability: 'default', description: 'Delete a file from Vectra Agent scratch storage.' },
  { name: 'glob', displayName: 'Find Scratch Files', family: 'scratch-filesystem', availability: 'default', description: 'Find scratch files by glob pattern.' },
  { name: 'grep', displayName: 'Search Scratch Files', family: 'scratch-filesystem', availability: 'default', description: 'Search content in Vectra Agent scratch files.' },
  { name: 'execute', displayName: 'Run Sandbox Command', family: 'scratch-filesystem', availability: 'sandbox-backend', description: 'Execute a command through an execution-capable sandbox backend.' },
  { name: 'task', displayName: 'Delegate Synchronous Task', family: 'delegation', availability: 'default', description: 'Delegate a synchronous task to a configured subagent.' },
  { name: 'start_async_task', displayName: 'Start Background Task', family: 'async-delegation', availability: 'async-subagent', description: 'Start a remote asynchronous subagent task.' },
  { name: 'check_async_task', displayName: 'Check Background Task', family: 'async-delegation', availability: 'async-subagent', description: 'Check an asynchronous task status and result.' },
  { name: 'update_async_task', displayName: 'Update Background Task', family: 'async-delegation', availability: 'async-subagent', description: 'Send updated instructions to an asynchronous task.' },
  { name: 'cancel_async_task', displayName: 'Cancel Background Task', family: 'async-delegation', availability: 'async-subagent', description: 'Cancel an asynchronous task.' },
  { name: 'list_async_tasks', displayName: 'List Background Tasks', family: 'async-delegation', availability: 'async-subagent', description: 'List tracked asynchronous tasks and statuses.' }
] as const satisfies readonly DeepAgentBuiltinToolDefinition[];

/** Just the names of the built-in tools. */
export const DEEP_AGENT_BUILTIN_TOOL_NAMES = DEEP_AGENT_BUILTIN_TOOL_DEFINITIONS.map((tool) => tool.name);

/** Compatibility action name used by Vectra text/JSON providers. */
export function deepAgentActionName(name: string): string {
  return `deep_${name}`;
}

/** The built-in tool names with the "deep_" prefix applied. */
export const DEEP_AGENT_ACTION_TOOL_NAMES = DEEP_AGENT_BUILTIN_TOOL_NAMES.map(deepAgentActionName);

/** Builds the short progress line shown while a built-in tool runs. */
export function describeDeepAgentTool(name: string, rawInput?: unknown): string {
  const input = rawInput && typeof rawInput === 'object' ? rawInput as Record<string, unknown> : {};
  const path = firstString(input.path, input.file_path, input.file, input.glob, input.pattern);
  const query = firstString(input.query, input.search, input.text);
  const lines = lineLabel(input.startLine ?? input.start_line, input.endLine ?? input.end_line);
  const target = path ? ` · ${path}${lines}` : query ? ` · “${short(query)}”` : '';
  if (name === 'document_extraction') return 'Matching and validating structured document data...';
  const definition = DEEP_AGENT_BUILTIN_TOOL_DEFINITIONS.find((tool) => tool.name === name);
  if (!definition) return `Using ${name}...`;
  switch (definition.family) {
    case 'planning': return 'Updating the working plan...';
    case 'scratch-filesystem': return name === 'execute' ? 'Running a sandbox command...' : `${definition.displayName}${target}...`;
    case 'delegation': return 'Delegating a focused subtask...';
    case 'async-delegation': return `Managing an asynchronous task: ${name}...`;
  }
}

/** Returns the first non-blank string among the values, trimmed, or '' when there is none. */
function firstString(...values: unknown[]): string {
  return values.find((value): value is string => typeof value === 'string' && Boolean(value.trim()))?.trim() ?? '';
}

/** Formats a line range as ":12" or ":12-20", or '' when no start line is given. */
function lineLabel(start: unknown, end: unknown): string {
  if (typeof start !== 'number') return '';
  return typeof end === 'number' && end !== start ? `:${start}-${end}` : `:${start}`;
}

/** Shortens long text to 70 characters, ending with an ellipsis. */
function short(value: string): string {
  return value.length > 70 ? `${value.slice(0, 67)}…` : value;
}
