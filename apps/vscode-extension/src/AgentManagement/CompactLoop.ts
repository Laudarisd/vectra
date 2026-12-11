import { AgentAction } from '../SharedUtilities/types';
import { truncateMiddle, safeJson } from '../SharedUtilities/text';
import { describeVectraToolResult } from '../ToolCollections';
import { buildSystemPrompt, parseAgentEnvelope } from './protocol';
import { isStatusOnlyReply } from './ConversationContext';
import { claimsUnverifiedCreation } from './TaskIntent';
import { buildUserPrompt } from './UserPrompt';
import { isContextOverflow, learnContextLimit } from '../ContextAndTokens/ContextLimits';
import { AgentServices, RunLoopOptions, logToolEnd, logToolStart, resolveProposals } from './RunContext';
import { actionFingerprint, describeWorkspaceMutation } from './RunLogText';
import { providerMediaAttachments } from './MediaAttachments';
import { guidedEdit, rescueDescribedChange } from './RecoveredEdits';

/** The most sub-tasks the model may hand off during one request. */
const MAX_DELEGATIONS_PER_RUN = 3;

/** Bookkeeping for one loop run: actions already tried, checks already used, sub-tasks handed off. */
interface LoopState {
  observations: string[];
  attemptedActions: Set<string>;
  duplicateOnlySteps: number;
  verificationTurnUsed: boolean;
  delegateCallCount: number;
  lastMessage: string;
}

/**
 * The shared step loop. The top-level run() and a delegate_task sub-run both
 * call this — a sub-run passes subagent: true, fresh empty history/
 * observations/proposalIds, an independent (smaller) step budget, and no
 * plan/todo callbacks, so it can never see or mutate the parent's plan or
 * todo state. ExtensionToolExecutor additionally denies it any write, execution,
 * plan, todo, or further-delegation action regardless of what it requests.
 */
export async function runLoop(services: AgentServices, opts: RunLoopOptions): Promise<string> {
  const loop: LoopState = {
    observations: opts.observations,
    attemptedActions: new Set<string>(),
    duplicateOnlySteps: 0,
    verificationTurnUsed: false,
    delegateCallCount: 0,
    lastMessage: ''
  };
  const observations = loop.observations;

  // Ask and Agent begin with real workspace evidence. This makes a directory
  // question answerable in one user prompt even when a small model forgets to
  // request discovery on its first turn. A sub-run reuses the parent's
  // already-collected workspaceContext instead of preloading again.
  if (opts.preload) {
    opts.onProgress?.('Reading the workspace layout…');
    const preload = await services.toolRegistry.execute(
      { type: 'workspace_summary' },
      { mode: opts.mode, permissionMode: opts.permissionMode, mediaAttachments: opts.mediaAttachments, signal: opts.signal, subagent: opts.subagent }
    );
    observations.push(preload.observation);
  }

  // Each step is one model call followed by the tool actions it asked for.
  for (let step = 1; step <= opts.maxSteps; step++) {
    if (opts.signal?.aborted) throw new Error('Request cancelled.');
    // Each model call has its own work-log row; a host without those rows gets a plain step line.
    if (!opts.onToolActivity) opts.onProgress?.(`Model step ${step}…`);

    const raw = await askModelForNextStep(services, opts, observations);
    const envelope = parseAgentEnvelope(raw);
    loop.lastMessage = envelope.message || loop.lastMessage;

    // A badly formed tool call: explain the problem and let the model try again.
    if (envelope.actionError) {
      observations.push(
        `ERROR: Invalid tool action format: ${envelope.actionError} ` +
        'Return the same next step again using an action object that exactly matches the provided tool schema. ' +
        'Do not describe a tool call as a string.'
      );
      continue;
    }

    // No actions means the model is giving its final answer.
    if (!envelope.actions.length) {
      const answer = await finalAnswer(services, opts, loop, envelope.message || loop.lastMessage);
      if (answer === undefined) continue;
      return answer;
    }

    const { allActionsChangedWorkspace, executedActionCount } = await runRequestedActions(services, opts, loop, envelope.actions);

    // A freshly proposed plan suspends this run in place until the user
    // decides in the chat panel. No synthetic turn or resend is needed:
    // execution resumes in the same run with the same step budget. A
    // subagent can never propose a plan (denied by the registry), so this
    // never applies to one — it also must never react to the parent's plan.
    if (!opts.subagent && await waitForPendingPlan(services, opts, observations)) continue;

    // Stop when two steps in a row asked only for actions that were already tried.
    loop.duplicateOnlySteps = executedActionCount === 0 ? loop.duplicateOnlySteps + 1 : 0;
    if (loop.duplicateOnlySteps >= 2) {
      // The loop guard is an engine detail. The user gets a plain explanation
      // and a way forward instead of the internal reason.
      const progress = isStatusOnlyReply(loop.lastMessage) ? '' : `${loop.lastMessage}\n\n`;
      return `${progress}I stopped because I kept repeating the same step without making progress. ` +
        'Could you tell me a bit more about what you need, or point me at the file or folder to start from?';
    }

    // A model may submit a complete batch and explicitly mark it done. Before
    // accepting that, give it exactly one turn to check its own work against
    // the real filesystem, so the final summary is evidence-based rather than
    // an assertion. Read and error results always get another turn anyway.
    if (envelope.done && allActionsChangedWorkspace) {
      if (loop.verificationTurnUsed) {
        return loop.lastMessage || 'The workspace change was applied.';
      }
      loop.verificationTurnUsed = true;
      opts.onProgress?.('Checking the applied change against the real workspace…');
      observations.push(
        'VERIFICATION STEP: A real workspace path operation was applied. ' +
        'Check the real workspace now: use list_directory to confirm the layout, read_file for existing files, ' +
        'and search_text when relevant to confirm names and references line up. ' +
        'Fix anything wrong with a new action. If everything is correct, reply with actions=[] and a final summary that ' +
        'states what you created or changed and what you verified. Do not repeat an unchanged proposal.'
      );
      continue;
    }
  }

  const progress = isStatusOnlyReply(loop.lastMessage) ? '' : `${loop.lastMessage}\n\n`;
  // Out of steps: say so and explain how to carry on.
  return `${progress}I reached my limit of ${opts.maxSteps} steps for this request, so this is as far as I got. ` +
    'Ask me to continue, or narrow the request and I will pick it up from here.';
}

/**
 * Asks the model for its next step. When the server says the request was too
 * long (the notes grow with every step), the same step is asked again with
 * half the text, then a quarter, before the error is allowed through.
 */
async function askModelForNextStep(services: AgentServices, opts: RunLoopOptions, observations: string[]): Promise<string> {
  for (let shrink = 1; ; shrink /= 2) {
    try {
      return await askModelOnce(services, opts, observations, Math.floor(opts.contextCharBudget * shrink));
    } catch (error) {
      if (shrink < 0.5 || opts.signal?.aborted || !isContextOverflow(error)) throw error;
      learnContextLimit(opts.config, error);
      opts.onProgress?.('That was more text than this model can read at once, so Vectra is sending a shorter request…');
    }
  }
}

/** Rebuilds the prompt with everything learned so far, cut to `charBudget`, and sends it. */
function askModelOnce(services: AgentServices, opts: RunLoopOptions, observations: string[], charBudget: number): Promise<string> {
  // Rebuild the prompt with everything learned so far.
  const userPrompt = buildUserPrompt(
    opts.task,
    opts.history,
    opts.workspaceContext,
    observations,
    opts.mediaAttachments,
    resolveProposals(services.patches, [...opts.proposalIds]),
    opts.subagent ? [] : services.todos.list(),
    opts.subagent ? undefined : services.plans.get(),
    charBudget
  );

  // Ask the model for its next message and the actions it wants to take.
  return opts.provider.complete({
    systemPrompt: buildSystemPrompt(opts.mode),
    userPrompt,
    model: opts.config.model,
    // Extracted text already lives in userPrompt. Providers only receive
    // native visual/PDF bytes here, avoiding duplicate token-heavy text.
    attachments: providerMediaAttachments(opts.mediaAttachments),
    signal: opts.signal
  });
}

/** Handles a reply with no actions. Returns the final answer, or undefined when the model gets one more turn. */
async function finalAnswer(services: AgentServices, opts: RunLoopOptions, loop: LoopState, answer: string): Promise<string | undefined> {
  opts.onProgress?.('Writing the answer…');

  // A model can skip tools entirely and just narrate success in prose. A
  // change claim reaching here without a real workspace action is made
  // up by definition, and is never passed on as done.
  if (opts.mode === 'agent' && !resolveProposals(services.patches, [...opts.proposalIds]).length && !opts.workspaceMutations.length && claimsUnverifiedCreation(answer)) {
    // Cheapest first: the answer may already hold the whole file. Next, ask
    // for the updated file directly, which small models manage far better
    // than tool calls. Only then spend a turn challenging the claim.
    const recovered = await rescueDescribedChange(services, answer, opts) ?? await guidedEdit(services, answer, opts);
    if (recovered) return recovered;
    if (!loop.verificationTurnUsed) {
      loop.verificationTurnUsed = true;
      opts.onProgress?.('The model claimed a change it did not make; asking it to make the change or correct itself…');
      loop.observations.push(
        'GROUNDING CHECK: Your last reply claimed a file or folder change, but no real workspace write action ' +
        'was executed this run and no proposal is pending. Call the appropriate tool now ' +
        '(create_directory, propose_files, create_file, etc.) to actually do this, or reply with actions=[] and an honest ' +
        'message that does not claim anything was created, written, or saved.'
      );
      return undefined;
    }
    return 'Nothing was written. The model described this change but did not apply it; what it proposed is below. ' +
      `Ask me to apply it again, or use a model that follows tool instructions more reliably.${'\n\n'}${answer}`;
  }

  // A bare status line such as "done" is not an answer, so ask the user to rephrase.
  return isStatusOnlyReply(answer)
    ? 'I finished, but I do not have a useful summary to show for it. Could you rephrase what you need?'
    : answer;
}

/** Runs the actions of one step (40 at most) and reports how many ran and whether every one changed the workspace. */
async function runRequestedActions(
  services: AgentServices,
  opts: RunLoopOptions,
  loop: LoopState,
  actions: AgentAction[]
): Promise<{ allActionsChangedWorkspace: boolean; executedActionCount: number }> {
  let allActionsChangedWorkspace = true;
  let executedActionCount = 0;
  const requestedActions = actions.slice(0, 40);
  const proposedPlanAction = requestedActions.find((action) => action.type === 'propose_plan');
  // Plan approval is a hard boundary. Small/tool-tuned models sometimes
  // place the plan and the writes it describes in the same response. If
  // those writes are dispatched now they are (correctly) denied, but the
  // duplicate guard would then suppress the model's legitimate retry
  // after approval. Execute only the plan here; this same run resumes with
  // a clean chance to perform every approved action.
  const actionsToExecute = proposedPlanAction ? [proposedPlanAction] : requestedActions;
  for (const action of actionsToExecute) {
    if (opts.signal?.aborted) throw new Error('Request cancelled.');
    // Skip an action identical to one already tried in this run.
    const fingerprint = actionFingerprint(action);
    if (loop.attemptedActions.has(fingerprint)) {
      loop.observations.push(
        `ERROR: Repeated tool action suppressed: ${action.type}. ` +
        'Do not retry it. Follow the CURRENT USER TASK and either choose a different evidence-gathering action or finish with actions=[].'
      );
      allActionsChangedWorkspace = false;
      continue;
    }
    loop.attemptedActions.add(fingerprint);
    executedActionCount++;

    // A legitimate (non-subagent) delegation runs a nested, bounded,
    // read-only step loop and folds its summary back in as one
    // observation. A subagent requesting this itself falls through to
    // the normal dispatch below, where ExtensionToolExecutor denies it —
    // recursion is never allowed, not even once.
    if (action.type === 'delegate_task' && !opts.subagent) {
      await runDelegatedTask(services, opts, loop, action.task);
      // A delegation is exploration, not a write — it must not make the
      // step look like a completed write batch to the done-check below.
      allActionsChangedWorkspace = false;
      continue;
    }

    // Any other action: run the tool and record what happened.
    if (!await runToolAction(services, opts, loop, action)) allActionsChangedWorkspace = false;
  }
  return { allActionsChangedWorkspace, executedActionCount };
}

/** Runs one delegated sub-task in a nested read-only loop and records its summary as an observation. */
async function runDelegatedTask(services: AgentServices, opts: RunLoopOptions, loop: LoopState, task: string): Promise<void> {
  // Too many hand-offs already: refuse and tell the model to carry on itself.
  if (loop.delegateCallCount >= MAX_DELEGATIONS_PER_RUN) {
    loop.observations.push(
      `ACTION ${safeJson({ type: 'delegate_task', task })}\n` +
      `RESULT\nERROR: delegate_task call limit (${MAX_DELEGATIONS_PER_RUN}) reached this run. Proceed directly instead of delegating further.`
    );
    return;
  }
  // Run the sub-task in a nested read-only loop with a smaller step budget.
  loop.delegateCallCount++;
  opts.onProgress?.(`Delegating a sub-task: "${truncateMiddle(task, 80)}"…`);
  const subBudget = Math.max(1, Math.min(opts.config.maxAgentSteps, opts.config.maxSubagentSteps));
  const summary = await runLoop(services, {
    task: buildSubagentTask(task),
    mode: 'agent',
    permissionMode: 'ask',
    history: [],
    workspaceContext: opts.workspaceContext,
    observations: [],
    mediaAttachments: [],
    proposalIds: new Set<string>(),
    maxSteps: subBudget,
    subagent: true,
    workspaceMutations: [],
    preload: false,
    provider: opts.provider,
    config: opts.config,
    contextCharBudget: opts.contextCharBudget,
    signal: opts.signal,
    onProgress: (message) => opts.onProgress?.(`Sub-task: ${message}`)
  });
  loop.observations.push(`ACTION ${safeJson({ type: 'delegate_task', task })}\nRESULT\n${summary}`);
}

/** Runs one tool action and records what happened. Returns true when it successfully changed the workspace. */
async function runToolAction(services: AgentServices, opts: RunLoopOptions, loop: LoopState, action: AgentAction): Promise<boolean> {
  const toolRunId = logToolStart(services, action, opts);
  const result = await services.toolRegistry.execute(action, {
    mode: opts.mode,
    permissionMode: opts.permissionMode,
    mediaAttachments: opts.mediaAttachments,
    signal: opts.signal,
    subagent: opts.subagent
  });
  logToolEnd(toolRunId, action, result.observation, opts);
  // Keep the compatibility runtime's retained work log as informative
  // as the Deep Agent path: every start receives an observable outcome.
  if (!opts.onToolActivity) opts.onProgress?.(describeVectraToolResult(action.type, action as unknown as Record<string, unknown>, result));
  loop.observations.push(result.observation);
  for (const id of result.proposalIds) opts.proposalIds.add(id);
  if (result.proposalIds.length) opts.onProposalsChanged?.();
  // Only a successful workspace change counts toward the "all done" check below.
  const changedWorkspace = result.effect === 'workspace' && !/\b(?:ERROR|Denied):/i.test(result.observation);
  if (changedWorkspace) opts.workspaceMutations.push(describeWorkspaceMutation(action));
  if (action.type === 'todo_write') opts.onTodosChanged?.(services.todos.list());
  return changedWorkspace;
}

/** Waits for the user's decision on a pending plan. Returns false when no plan is waiting. */
async function waitForPendingPlan(services: AgentServices, opts: RunLoopOptions, observations: string[]): Promise<boolean> {
  const activePlan = services.plans.get();
  if (!activePlan || activePlan.status !== 'pending') return false;
  opts.onPlanChanged?.(activePlan);
  opts.onProgress?.('Waiting for you to approve the plan…');
  const decision = await services.plans.waitForDecision(activePlan.id, opts.signal);
  if (decision === 'approved') {
    services.todos.set(activePlan.steps.map((planStep) => ({ id: planStep.id, content: planStep.text, status: 'pending' as const })));
    opts.onTodosChanged?.(services.todos.list());
    observations.push('PLAN APPROVED: proceed to execute it now, step by step, using real tools.');
  } else {
    observations.push(
      'PLAN REJECTED: ask what to change, or propose a revised plan with propose_plan before attempting any write/execution action.'
    );
  }
  return true;
}

/** Framing prepended to a delegated task: the sub-agent has no memory of the parent conversation and a hard-restricted tool set. */
function buildSubagentTask(task: string): string {
  return 'You are a bounded, read-only sub-agent helping with one focused exploration task delegated by the main agent. ' +
    'You have no memory of the main conversation — the task below is everything you know. ' +
    'You cannot write files, run commands, propose a plan, edit the todo list, or delegate further; investigate and report back precisely.\n\n' +
    `TASK\n${task}`;
}
