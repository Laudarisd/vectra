import * as vscode from 'vscode';
import { AgentMode, Attachment, PermissionMode, TodoItem } from '../SharedUtilities/types';
import { truncateMiddle } from '../SharedUtilities/text';
import { agentWorktreeScope } from '../WorkspaceAccess/path';
import { harvestWorktree } from '../AgentWorktrees/WorktreeHarvest';
import { AGENT_TOOL_DEFINITIONS } from '../ToolCollections/ExtensionToolCatalog';
import { buildVectraSubagentSpecs, createVectraDiscoveryTools, createVectraHostTools, describeDeepAgentTool, describeVectraToolResult } from '../ToolCollections';
import { Semaphore } from '../SharedUtilities/concurrency';
import { learnContextLimit, promptCharBudget } from '../ContextAndTokens/ContextLimits';
import { buildSystemPrompt, parseAgentEnvelope } from './protocol';
import { AgentEventStream, AgentRuntimeEvent } from './AgentSession';
import { VectraDeepAgentRunResult, VectraDeepAgentRuntime } from './DeepAgentRuntime';
import { needsMoreResearch, requestsWorkspaceMutation } from './TaskIntent';
import { buildUserPrompt } from './UserPrompt';
import { AgentServices, RunLoopOptions, logToolEnd, logToolStart, resolveProposals } from './RunContext';
import { deepToolLabel, describeWorkspaceMutation, summarizeLogValue } from './RunLogText';
import { rescueScratchFiles } from './ScratchRecovery';
import { runLoop } from './CompactLoop';

/** Instructions for the extra pass where the agent re-checks its own changes before answering. */
const VALIDATION_TASK =
  'VALIDATION PASS: check the work just done against the original request before it reaches the user. ' +
  'Re-read every file that was created or changed (pending changes are visible through the read tools) and confirm each requested item is present, ' +
  'fits the surrounding code, and has no obvious errors such as broken imports, wrong paths, or unfinished placeholders. ' +
  'Fix anything wrong with the real workspace tools. Then give the complete final answer for the user: what was done, what you verified, ' +
  'and anything that still needs attention. Never answer with only a statement that it was validated.\n\nORIGINAL REQUEST\n';

/** The mode, permissions and attachments every tool call in a run is executed with. */
interface DeepExecutionContext {
  mode: AgentMode;
  permissionMode: PermissionMode;
  mediaAttachments: Attachment[];
  signal: AbortSignal | undefined;
  subagent: boolean;
}

/** What one Vectra Agent run keeps track of while its tools and subagents work. */
interface DeepRunState {
  // Counters that later decide whether to fall back, research further, or validate the work.
  hostToolCalls: number;
  proposalsAtStart: number;
  successfulWorkspaceMutations: number;
  researchSearchCalls: number;
  researchFetchCalls: number;
  /** The workspace folder subagent worktrees are made from, when worktrees are in use. */
  worktreeFolder: string | undefined;
  writeTools: Set<string>;
  isolatedAgents: Set<string>;
  keptWorktrees: string[];
  harvestQueue: Promise<unknown>;
}

/** Run LangChain Deep Agents while keeping every real capability behind Vectra's tool registry. */
export async function runDeepAgent(services: AgentServices, opts: RunLoopOptions): Promise<string> {
  // Deep Agents already owns read_file/write_file names for scratch space,
  // so the shared factory namespaces real project tools as vectra_*.
  const hostDefinitions = AGENT_TOOL_DEFINITIONS.filter((definition) => definition.name !== 'delegate_task');
  // A subagent gets its own git worktree the first time it writes; from then
  // on all of its tools work there. Needs one workspace folder inside a repo.
  const folders = vscode.workspace.workspaceFolders;
  const state: DeepRunState = {
    hostToolCalls: 0,
    proposalsAtStart: opts.proposalIds.size,
    successfulWorkspaceMutations: 0,
    researchSearchCalls: 0,
    researchFetchCalls: 0,
    worktreeFolder: opts.config.agentWorktrees && folders?.length === 1 ? folders[0].uri.fsPath : undefined,
    writeTools: new Set(hostDefinitions.filter((definition) => definition.risk === 'write').map((definition) => definition.name)),
    isolatedAgents: new Set<string>(),
    keptWorktrees: [],
    harvestQueue: Promise.resolve()
  };
  const runtime = createDeepRuntime(services, opts, state, hostDefinitions);
  // Build the opening prompt from the task, the workspace context and the current run state.
  const prompt = buildUserPrompt(
    opts.task,
    [],
    opts.workspaceContext,
    // Host-collected evidence (the required web search and page text) must
    // reach this harness too, not only the compatibility loop.
    opts.observations,
    opts.mediaAttachments,
    resolveProposals(services.patches, [...opts.proposalIds]),
    services.todos.list(),
    services.plans.get(),
    opts.contextCharBudget
  );

  try {
    // First pass: let the agent work on the task.
    opts.onProgress?.('Starting the Vectra Agent…');
    let result = await runtime.run({
      task: prompt,
      history: opts.history.map((message) => ({ role: message.role, content: message.content })),
      signal: opts.signal
    });
    result = await fillResearchGaps(runtime, opts, state, result);
    result = await validateWork(runtime, opts, state, result);
    syncDeepTodos(services, result.state, opts.onTodosChanged);
    // Deep Agents' built-in write_file targets an ephemeral scratch backend,
    // and a small model regularly puts the actual deliverable there — the
    // folder gets created through a real host tool, but the README dies in
    // scratch and never reaches disk. Re-propose those files for review.
    if (opts.mode === 'agent' && requestsWorkspaceMutation(opts.task)) {
      await rescueScratchFiles(services, result.state, opts);
    }
    // A run ended by a harness guard (step budget, identical-tool-call loop)
    // already carries its own explanation and, by definition, never reached a
    // final answer. Running the fabricated-creation checks on it would only
    // bury that behind a fallback plan the user never asked for.
    if (result.stopReason) return result.text;
    if (
      state.successfulWorkspaceMutations === 0 &&
      resolveProposals(services.patches, [...opts.proposalIds]).length === 0 &&
      opts.mode === 'agent' &&
      // Only a task that asks for a change may raise an approval plan. An
      // answer that merely contains "created ... project" (e.g. "who created
      // Vectra?") is not a workspace change and must not stall on approval.
      requestsWorkspaceMutation(opts.task)
    ) {
      // A change was asked for but nothing happened: follow the plan decision, then redo the task with the compact loop.
      const refusal = await settlePlanForMissingChange(services, opts);
      if (refusal) return refusal;
      return runLoop(services, {
        ...opts,
        observations: ['PLAN APPROVED: use real workspace tools now; do not merely describe the requested changes.']
      });
    }
    // Return the answer, with a note about any subagent work that could not be merged in.
    const unmerged = state.keptWorktrees.length
      ? `\n\nSome subagent changes could not be brought into the workspace automatically and were left in a git worktree for you:\n${state.keptWorktrees.map((item) => `- ${item}`).join('\n')}`
      : '';
    return (result.text ||
      'I finished the run but the model returned no usable answer text. ' +
      'Nothing was written to your workspace by this message. Ask me to continue, or rephrase the request.') + unmerged;
  } catch (error) {
    // If the harness/model fails before any capability ran, the compact
    // Vectra loop is a safe compatibility fallback. Never replay after a
    // host tool ran because that could duplicate proposals or commands.
    if (state.hostToolCalls === 0 && !opts.signal?.aborted) {
      // A server that reports its context size in the error teaches Vectra the
      // limit, so this and later runs are sized to fit instead of failing again.
      const contextTokens = learnContextLimit(opts.config, error);
      opts.onProgress?.(contextTokens
        ? `The model server has a ${contextTokens}-token context, too small for the Vectra Agent; using the compact loop…`
        : 'Vectra Agent unavailable for this model; using the compact loop…');
      return runLoop(services, contextTokens ? { ...opts, contextCharBudget: Math.min(opts.contextCharBudget, promptCharBudget(opts.config)) } : opts);
    }
    throw error;
  } finally {
    // A stopped or failed run leaves no agent worktree behind.
    if (state.worktreeFolder) await services.worktrees.releaseAll(state.worktreeFolder).catch(() => undefined);
  }
}

/** Creates the agent for one run: its event forwarding, host tools, subagents and step limits. */
function createDeepRuntime(services: AgentServices, opts: RunLoopOptions, state: DeepRunState, hostDefinitions: typeof AGENT_TOOL_DEFINITIONS): VectraDeepAgentRuntime<DeepExecutionContext> {
  // Turn the agent's internal events into progress lines and work-log rows for the UI.
  const events = new AgentEventStream();
  events.subscribe((event) => forwardDeepAgentEvent(services, opts, event));
  // The mode, permissions and attachments every tool call in this run is executed with.
  const executionContext: DeepExecutionContext = {
    mode: opts.mode,
    permissionMode: opts.permissionMode,
    mediaAttachments: opts.mediaAttachments,
    signal: opts.signal,
    subagent: false
  };
  const executeHostTool = (toolName: string, input: Record<string, unknown>, context: DeepExecutionContext) =>
    runHostTool(services, opts, state, toolName, input, context);
  // Native llama.cpp tool calling gets a small, model-driven discovery pair
  // instead of embedding every host capability in every agent turn. Other
  // providers retain the complete direct-tool compatibility path.
  const tools = opts.provider.completeWithTools
    ? createVectraDiscoveryTools(hostDefinitions, executeHostTool)
    : createVectraHostTools(hostDefinitions, executeHostTool);

  // Role subagents (planner/researcher/coder/tester/reviewer/security/documentation)
  // share the same host-tool executor as the top-level agent, but every call they
  // make is gated by this semaphore -- it exists to stop several subagents from
  // hammering the single local llama.cpp process or spawning concurrent commands
  // at once, not to claim true parallel inference.
  const subagentSemaphore = new Semaphore(opts.config.maxConcurrentSubagents);
  const gatedExecuteHostTool = async (toolName: string, input: Record<string, unknown>, context: DeepExecutionContext) => {
    await subagentSemaphore.acquire();
    try {
      return await executeHostTool(toolName, input, context);
    } finally {
      subagentSemaphore.release();
    }
  };
  const subagentSpecs = buildVectraSubagentSpecs(hostDefinitions, gatedExecuteHostTool, !!opts.provider.completeWithTools);

  // Create the agent with its tools, subagents and step limits for this run.
  return new VectraDeepAgentRuntime({
    provider: opts.provider,
    model: opts.config.model,
    tools,
    context: executionContext,
    events,
    maxSteps: opts.maxSteps,
    recursionLimit: opts.config.deepAgentRecursionLimit,
    systemPrompt: buildSystemPrompt(opts.mode),
    subagentSpecs,
    plannedFirstTurn: opts.delegation,
    onSubagentSettled: (agentId, _role, failed) => harvestSettledSubagent(services, opts, state, agentId, failed)
  });
}

/** Turns one of the agent's internal events into progress lines and work-log rows for the UI. */
function forwardDeepAgentEvent(services: AgentServices, opts: RunLoopOptions, event: AgentRuntimeEvent): void {
  if (event.type === 'deepagent.tool.started' && typeof event.tool === 'string' && !event.tool.startsWith('vectra_')) {
    opts.onToolActivity?.({ event: 'started', runId: String(event.runId || event.tool), tool: event.tool, agentId: event.agentId as string | undefined, input: event.input });
    opts.onProgress?.(describeDeepAgentTool(event.tool, event.input));
    // Deep Agents writes its checklist through the built-in write_todos
    // middleware. Mirror the tool input immediately instead of waiting for
    // the entire agent run to finish, so the extension shows live progress.
    if (event.tool === 'write_todos') syncDeepTodos(services, event.input, opts.onTodosChanged);
  }
  if (event.type === 'deepagent.tool.finished' && typeof event.tool === 'string' && !event.tool.startsWith('vectra_')) {
    opts.onToolActivity?.({ event: 'finished', runId: String(event.runId || event.tool), tool: event.tool, output: event.output });
    if (!opts.onToolActivity) opts.onProgress?.(`Completed · ${deepToolLabel(event.tool)}${event.output ? ` · ${summarizeLogValue(event.output)}` : ''}`);
  }
  if (event.type === 'deepagent.tool.failed' && typeof event.tool === 'string') {
    opts.onToolActivity?.({ event: 'failed', runId: String(event.runId || event.tool), tool: event.tool, error: summarizeLogValue(event.error) });
    if (!opts.onToolActivity) opts.onProgress?.(`Failed · ${deepToolLabel(event.tool)} · ${summarizeLogValue(event.error)}`);
  }
  if (event.type === 'deepagent.delta' && typeof event.delta === 'string') opts.onProgress?.('Generating response…');
  if (event.type === 'deepagent.thinking' && typeof event.delta === 'string') opts.onThinking?.(event.delta);
  if (event.type === 'deepagent.stalled_narration') opts.onProgress?.('That turn described an action without running it; asking again…');
  if (event.type === 'deepagent.closing_answer.requested') opts.onProgress?.('Writing the final answer…');
  if (event.type === 'deepagent.step_budget.reached') opts.onProgress?.('Stopped safely · Vectra Agent run budget reached; preserving completed work…');
  if (event.type === 'deepagent.completed') opts.onProgress?.('Finished · verified the run state and prepared the response…');
  if (event.type === 'deepagent.narration' && typeof event.text === 'string') {
    opts.onToolActivity?.({ event: 'note', runId: '', tool: '', agentId: event.agentId as string | undefined, label: event.text });
  }
  // Pass each subagent's start, finish or failure on to the UI.
  const subagentRunId = typeof event.runId === 'string' ? event.runId : undefined;
  if (event.type === 'deepagent.subagent.started' && typeof event.role === 'string') {
    opts.onSubagentEvent?.({ event: 'started', role: event.role, runId: subagentRunId, description: typeof event.description === 'string' ? event.description : undefined });
  }
  if (event.type === 'deepagent.subagent.finished' && typeof event.role === 'string') {
    opts.onSubagentEvent?.({ event: 'finished', role: event.role, runId: subagentRunId, output: event.output });
  }
  if (event.type === 'deepagent.subagent.failed' && typeof event.role === 'string') {
    opts.onSubagentEvent?.({ event: 'failed', role: event.role, runId: subagentRunId, error: typeof event.error === 'string' ? event.error : undefined });
  }
}

/** Runs one real Vectra tool for the agent and hands the result back to it as text. */
async function runHostTool(
  services: AgentServices,
  opts: RunLoopOptions,
  state: DeepRunState,
  toolName: string,
  input: Record<string, unknown>,
  context: DeepExecutionContext
): Promise<string> {
  // Check the tool name and arguments with the same parser the compact loop uses.
  const envelope = parseAgentEnvelope(JSON.stringify({
    message: '',
    actions: [{ type: toolName, ...input }],
    done: false
  }));
  const action = envelope.actions[0];
  if (!action || envelope.actionError) {
    throw new Error(envelope.actionError || `Invalid ${toolName} arguments.`);
  }
  state.hostToolCalls++;
  if (action.type === 'web_search') state.researchSearchCalls++;
  if (action.type === 'web_fetch') state.researchFetchCalls++;
  const agentId = (context as { agentId?: string }).agentId;
  const toolRunId = logToolStart(services, action, opts, agentId);
  // A subagent that writes gets its own worktree, and its tools then run inside it.
  const tree = agentId && state.worktreeFolder ? await services.worktrees.get(agentId, state.worktreeFolder, state.writeTools.has(action.type)) : undefined;
  if (tree && agentId && !state.isolatedAgents.has(agentId)) {
    state.isolatedAgents.add(agentId);
    opts.onToolActivity?.({ event: 'note', runId: '', tool: '', agentId, label: 'Working in its own git worktree' });
  }
  const result = tree
    ? await agentWorktreeScope.run({ root: tree.root }, () => services.toolRegistry.execute(action, context))
    : await services.toolRegistry.execute(action, context);
  logToolEnd(toolRunId, action, result.observation, opts);
  // The tool row above already carries the outcome; a host without
  // structured rows still gets it as a plain progress line.
  if (!opts.onToolActivity) opts.onProgress?.(describeVectraToolResult(action.type, action as unknown as Record<string, unknown>, result));
  // A change inside a worktree is not a workspace change until it is harvested.
  if (!tree && result.effect === 'workspace' && !/\b(?:ERROR|Denied):/i.test(result.observation)) {
    state.successfulWorkspaceMutations++;
    opts.workspaceMutations.push(describeWorkspaceMutation(action));
  }
  // Remember new proposals and refresh the UI's proposals, todo list and plan.
  for (const id of result.proposalIds) opts.proposalIds.add(id);
  if (result.proposalIds.length) opts.onProposalsChanged?.();
  opts.onTodosChanged?.(services.todos.list());
  const plan = services.plans.get();
  if (plan?.status === 'pending') opts.onPlanChanged?.(plan);
  // A newly proposed plan pauses here until the user approves or rejects it.
  if (action.type === 'propose_plan' && plan?.status === 'pending') {
    opts.onProgress?.('Waiting for you to approve the plan…');
    const decision = await services.plans.waitForDecision(plan.id, opts.signal);
    if (decision === 'approved') {
      services.todos.set(plan.steps.map((step) => ({ id: step.id, content: step.text, status: 'pending' as const })));
      opts.onTodosChanged?.(services.todos.list());
      return `${result.observation}\nPLAN APPROVED: proceed now using the real Vectra workspace tools.`;
    }
    return `${result.observation}\nPLAN REJECTED: do not make workspace changes; ask what should be revised.`;
  }
  return result.observation;
}

/** Brings a finished subagent's worktree changes into the real workspace as review proposals. */
async function harvestSettledSubagent(services: AgentServices, opts: RunLoopOptions, state: DeepRunState, agentId: string, failed: boolean): Promise<void> {
  const worktreeFolder = state.worktreeFolder;
  if (!worktreeFolder) return;
  // Outside any agent's scope: the harvest proposes into the real workspace.
  // One at a time, so two agents that touched the same file are merged
  // in turn instead of one replacing the other's proposal.
  const turn = state.harvestQueue.then(() => agentWorktreeScope.exit(() => harvestWorktree(services.worktrees, services.patches, services.tools, agentId, worktreeFolder, failed, opts)));
  state.harvestQueue = turn.catch(() => undefined);
  const harvest = await turn;
  if (opts.permissionMode === 'full') {
    state.successfulWorkspaceMutations += harvest.proposed.length;
    opts.workspaceMutations.push(...harvest.proposed.map((filePath) => `changed ${filePath}`));
  }
  if (harvest.kept) state.keptWorktrees.push(harvest.kept);
}

/**
 * Deep research is iterative: a model-generated draft is not necessarily
 * evidence-complete. For explicitly research-shaped requests, audit the
 * tool coverage and re-enter the same guarded agent loop when it stopped
 * after too little searching/fetching. This is intentionally bounded and
 * does not affect simple live facts, ordinary chat, or workspace tasks.
 */
async function fillResearchGaps(runtime: VectraDeepAgentRuntime<DeepExecutionContext>, opts: RunLoopOptions, state: DeepRunState, firstResult: VectraDeepAgentRunResult): Promise<VectraDeepAgentRunResult> {
  let result = firstResult;
  for (let auditPass = 1; auditPass <= 2 && !result.stopReason && needsMoreResearch(opts.task, state.researchSearchCalls, state.researchFetchCalls); auditPass++) {
    if (opts.signal?.aborted) throw new Error('Request cancelled.');
    opts.onProgress?.(`Checking research coverage and filling evidence gaps (${auditPass}/2)…`);
    const previousDraft = truncateMiddle(result.text || '', 18_000);
    result = await runtime.run({
      task:
        'RESEARCH COVERAGE AUDIT: Continue the original request; do not merely rewrite the draft. ' +
        'The evidence collected so far is insufficient. Run additional focused web searches with meaningfully different queries, ' +
        'open credible primary or authoritative sources, resolve contradictions and freshness dates, then return one complete answer ' +
        'with source URLs. Do not stop at search snippets when readable sources are available.',
      history: [
        ...opts.history.map((message) => ({ role: message.role, content: message.content })),
        { role: 'assistant' as const, content: previousDraft }
      ],
      signal: opts.signal
    });
  }
  return result;
}

/**
 * Vectra checks its own work: when this run changed or proposed files, one
 * bounded pass re-reads the result against the request before handing it over.
 */
async function validateWork(runtime: VectraDeepAgentRuntime<DeepExecutionContext>, opts: RunLoopOptions, state: DeepRunState, result: VectraDeepAgentRunResult): Promise<VectraDeepAgentRunResult> {
  const changedSomething = opts.proposalIds.size > state.proposalsAtStart || state.successfulWorkspaceMutations > 0;
  if (opts.config.validateWork && changedSomething && !result.stopReason && !opts.signal?.aborted) {
    opts.onProgress?.('Validating the work against the request…');
    const checked = await runtime.run({
      task: `${VALIDATION_TASK}${opts.task}`,
      history: [
        ...opts.history.map((message) => ({ role: message.role, content: message.content })),
        { role: 'assistant' as const, content: truncateMiddle(result.text || '', 18_000) }
      ],
      signal: opts.signal
    });
    if (checked.text && !checked.stopReason) return checked;
  }
  return result;
}

/**
 * A change was asked for but no real workspace action ran. Follows a plan
 * decision the user already made, or proposes a generic plan and waits for
 * one. Returns the reply for a rejected plan, or undefined when the plan is
 * approved and the task should be redone with the compact loop.
 */
async function settlePlanForMissingChange(services: AgentServices, opts: RunLoopOptions): Promise<string | undefined> {
  const existingPlan = services.plans.get();
  if (existingPlan?.status === 'rejected') {
    return 'I did not make any workspace changes because the plan was rejected.';
  }
  if (existingPlan?.status === 'approved') {
    opts.onProgress?.('The approved change was not executed; continuing with the real workspace tools…');
    return undefined;
  }
  // No plan exists yet: propose a generic one and wait for the user's decision.
  opts.onProgress?.('No real workspace action was called; preparing a safe approval plan…');
  const fallbackPlan = services.plans.propose(
    [
      'Inspect the requested destination and relevant existing files',
      'Apply the requested folder and file changes with real workspace tools',
      'Verify the resulting structure and generated content'
    ],
    `Complete the requested workspace change safely: ${truncateMiddle(opts.task, 180)}`
  );
  opts.onPlanChanged?.(fallbackPlan);
  let decision: 'approved' | 'rejected' = 'approved';
  if (opts.permissionMode === 'full') {
    // Full permission: the fallback plan must not stall on a human gate.
    services.plans.approve();
  } else {
    opts.onProgress?.('Waiting for you to approve the plan…');
    decision = await services.plans.waitForDecision(fallbackPlan.id, opts.signal);
  }
  if (decision !== 'approved') {
    return 'I did not make any workspace changes because the fallback plan was rejected.';
  }
  // Approved: show the plan steps as todos and redo the task with the compact loop.
  services.todos.set(fallbackPlan.steps.map((step) => ({ id: step.id, content: step.text, status: 'pending' as const })));
  opts.onTodosChanged?.(services.todos.list());
  return undefined;
}

/** Copies the agent's own checklist into Vectra's todo list so the UI shows live progress. */
function syncDeepTodos(services: AgentServices, state: unknown, callback?: (todos: TodoItem[]) => void): void {
  const raw = (state as { todos?: unknown[] } | undefined)?.todos;
  if (!Array.isArray(raw) || !raw.length) return;
  const todos: TodoItem[] = raw.slice(0, 100).flatMap((item, index) => {
    if (!item || typeof item !== 'object') return [];
    const record = item as Record<string, unknown>;
    const content = String(record.content ?? '').trim();
    const status = record.status;
    if (!content || !['pending', 'in_progress', 'completed'].includes(String(status))) return [];
    return [{ id: String(record.id ?? index + 1), content, status: status as TodoItem['status'] }];
  });
  if (!todos.length) return;
  services.todos.set(todos);
  callback?.(services.todos.list());
}
