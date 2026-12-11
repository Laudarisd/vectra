import { AgentAction, AgentMode, AgentRunResult, Attachment, ChatMessage, PermissionMode, Plan, SubagentEvent, TextProvider, TodoItem, ToolActivity, WorkspaceContext } from '../SharedUtilities/types';
import { AgentConfiguration } from '../Settings/config';
import { EditProposalManager } from '../ChangeReview/EditProposalManager';
import { PlanManager } from '../PlansAndTodos/PlanManager';
import { TodoManager } from '../PlansAndTodos/TodoManager';
import { WorkspaceTools } from '../WorkspaceAccess/WorkspaceTools';
import { AgentWorktrees } from '../AgentWorktrees/AgentWorktrees';
import { ExtensionToolExecutor } from '../ToolCollections/ExtensionToolExecutor';
import { PlannedTurn } from './DeepAgentRuntime';

/** Everything one agent run needs: the task, its limits, shared state, and callbacks that update the UI. */
export interface RunLoopOptions {
  task: string;
  mode: AgentMode;
  permissionMode: PermissionMode;
  history: ChatMessage[];
  workspaceContext: WorkspaceContext;
  observations: string[];
  mediaAttachments: Attachment[];
  proposalIds: Set<string>;
  maxSteps: number;
  /** True for a delegated sub-run: read-only, no history, no plan/todo involvement, cannot delegate further. */
  subagent: boolean;
  /** Human-readable log of path mutations already applied this run (folders created, renames, moves…), shown in the final summary. */
  workspaceMutations: string[];
  preload: boolean;
  provider: TextProvider;
  config: AgentConfiguration;
  contextCharBudget: number;
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
  /** Live <think> reasoning from the model, streamed to the "Thinking..." UI. */
  onThinking?: (delta: string) => void;
  onTodosChanged?: (todos: TodoItem[]) => void;
  onPlanChanged?: (plan: Plan) => void;
  onProposalsChanged?: () => void;
  /** Only fires on the Deep Agents harness -- classic runLoop's delegate_task is unaffected. */
  onSubagentEvent?: (event: SubagentEvent) => void;
  onToolActivity?: (event: ToolActivity) => void;
  /** A split across subagents that Vectra decided on before the model's first turn. */
  delegation?: PlannedTurn;
}

/** The controller's services, handed to each step of a run that lives outside the controller class. */
export interface AgentServices {
  /** Runs every real tool (read, write, search, command, web) on the model's behalf. */
  toolRegistry: ExtensionToolExecutor;
  tools: WorkspaceTools;
  patches: EditProposalManager;
  todos: TodoManager;
  plans: PlanManager;
  /** Separate git worktrees that subagents write into, so their changes do not collide. */
  worktrees: AgentWorktrees;
  /** Counter that gives each tool call in the work log its own id. */
  toolRunSeq: number;
}

/** Open an expandable work-log row for a host tool; logToolEnd fills in its result. */
export function logToolStart(services: AgentServices, action: AgentAction, opts: Pick<RunLoopOptions, 'onToolActivity' | 'onProgress'>, agentId?: string): string {
  const runId = `host-${++services.toolRunSeq}`;
  const label = services.toolRegistry.describe(action);
  if (opts.onToolActivity) opts.onToolActivity({ event: 'started', runId, tool: action.type, agentId, label, input: action });
  else opts.onProgress?.(label);
  return runId;
}

/** Closes a work-log row with the tool's result, marked as failed when the result reports an error. */
export function logToolEnd(runId: string, action: AgentAction, observation: string, opts: Pick<RunLoopOptions, 'onToolActivity'>): void {
  const failed = /\b(?:ERROR|Denied):/i.test(observation);
  opts.onToolActivity?.({ event: failed ? 'failed' : 'finished', runId, tool: action.type, ...(failed ? { error: observation } : { output: observation }) });
}

/** Looks up proposals by id and keeps only the ones still waiting for the user's review. */
export function resolveProposals(patches: EditProposalManager, ids: string[]): AgentRunResult['proposals'] {
  // Only 'pending' survives here: once a proposal is accepted, rejected, or
  // goes stale mid-run (e.g. the user actioned it from the panel while this
  // run was still going), it must stop being announced as awaiting review.
  return ids
    .map((id) => patches.get(id))
    .filter((proposal): proposal is NonNullable<typeof proposal> => proposal?.status === 'pending');
}
