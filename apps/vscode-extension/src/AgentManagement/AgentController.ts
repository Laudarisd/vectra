import * as vscode from 'vscode';
import { AgentRunRequest, AgentRunResult, Attachment, RunUsage, TextProvider } from '../SharedUtilities/types';
import { ProviderManager } from '../ModelProviders/ProviderManager';
import { AgentConfiguration, getConfig } from '../Settings/config';
import { ContextCollector } from '../WorkspaceAccess/ContextCollector';
import { EditProposalManager } from '../ChangeReview/EditProposalManager';
import { PlanManager } from '../PlansAndTodos/PlanManager';
import { WorkspacePathOperations } from '../WorkspaceAccess/WorkspacePathOperations';
import { TodoManager } from '../PlansAndTodos/TodoManager';
import { WebTools } from '../ToolCollections/WebTools';
import { WorkspaceTools } from '../WorkspaceAccess/WorkspaceTools';
import { CommandRunner } from '../WorkspaceAccess/CommandRunner';
import { GitTools } from '../WorkspaceAccess/GitTools';
import { AgentWorktrees } from '../AgentWorktrees/AgentWorktrees';
import { ExtensionToolExecutor } from '../ToolCollections/ExtensionToolExecutor';
import { classifyTurn } from './ConversationContext';
import { PlannedTurn } from './DeepAgentRuntime';
import { delegationRole, planDelegation } from './AutoDelegation';
import { meterProvider } from '../ContextAndTokens/ModelMeter';
import { pathOperationRequest, requestedWebQuery } from './TaskIntent';
import { VECTRA_AGENT_MIN_CONTEXT_TOKENS, isContextOverflow, knownContextTokens, learnContextLimit, probeContextLimit, promptCharBudget, tooSmallForTools, tooSmallForVectraAgent } from '../ContextAndTokens/ContextLimits';
import { AgentServices, RunLoopOptions, resolveProposals } from './RunContext';
import { describeProposalLines } from './RunLogText';
import { addLocalVisionPdfPages } from './MediaAttachments';
import { collectWebEvidence, performPathOperation, reportWorkspaceContext, resolveRunMode } from './RunPreparation';
import { runDeepAgent } from './DeepAgentRun';
import { runLoop } from './CompactLoop';
import { answerWithoutTools, converse } from './DirectAnswer';

// Tests and other modules reach these through the controller, where they used to live.
export { isChangeInstruction, selectBuiltInSkill } from './TaskIntent';
export { isScratchRecoveryAllowed } from './ScratchRecovery';

/**
 * Runs the model/tool loop for one user request.
 *
 * Unlike the previous single-edit flow, a write no longer ends the request.
 * The model can inspect, prepare a complete multi-file project, read its own
 * pending files through the virtual overlay, refine them, and then return one
 * coherent batch for the user to review.
 */
export class AgentController {
  /** Separate git worktrees that subagents write into, so their changes do not collide. */
  private readonly worktrees = new AgentWorktrees();
  /** The services every step of a run works with, including the tool executor. */
  private readonly services: AgentServices;

  /** Receives the services the agent depends on and builds the tool executor from them. */
  constructor(
    private readonly providers: ProviderManager,
    private readonly contextCollector: ContextCollector,
    tools: WorkspaceTools,
    private readonly patches: EditProposalManager,
    commands: CommandRunner,
    todos: TodoManager,
    private readonly plans: PlanManager,
    git: GitTools = new GitTools(),
    web: WebTools = new WebTools(),
    pathOperations: WorkspacePathOperations = new WorkspacePathOperations()
  ) {
    const toolRegistry = new ExtensionToolExecutor(tools, patches, commands, git, todos, plans, web, pathOperations);
    this.services = { toolRegistry, tools, patches, todos, plans, worktrees: this.worktrees, toolRunSeq: 0 };
  }

  /** Handles one user request from start to finish and returns the answer plus any changes to review. */
  async run(request: AgentRunRequest): Promise<AgentRunResult> {
    // Refuse to work in a folder the user has not marked as trusted.
    if (!vscode.workspace.isTrusted) {
      throw new Error('This workspace is not trusted. Trust it before using Vectra.');
    }

    // Load the settings and make sure a model has been chosen.
    const config = getConfig();
    if (!config.model) throw new Error('No model selected. Connect ChatGPT, configure an API key, or choose a Local Model first.');

    // One wall-clock signal is inherited by the main harness, every retry,
    // research continuation, tool call, and delegated run.
    const timeoutSignal = AbortSignal.timeout(Math.max(30, config.maxAgentRunSeconds) * 1000);
    const runSignal = request.signal ? AbortSignal.any([request.signal, timeoutSignal]) : timeoutSignal;
    let runFinished = false;
    timeoutSignal.addEventListener('abort', () => {
      if (!runFinished) request.onProgress?.(`Stopped safely · ${config.maxAgentRunSeconds}s whole-run time budget reached; completed work was preserved…`);
    }, { once: true });

    // For a model file Vectra loads itself, the file is the truth; the saved model id can be stale.
    const usage: RunUsage = { provider: config.provider, model: config.provider === 'llamaCpp' && config.localModelPath ? config.localModelPath : config.model, calls: 0, inputTokens: 0, outputTokens: 0 };
    try {
      // Wrap the model connection so every call is counted in the usage totals.
      const provider = meterProvider(await this.providers.getProvider(), usage, request.onToolActivity);

      // A greeting or a question about Vectra is answered as conversation, before
      // any workspace I/O. Routing small talk through the tool loop is what made
      // it trigger a repository scan and come back as invented tasks or bare
      // status lines.
      const hasAttachments = (request.attachments ?? []).length > 0;
      const isChat = classifyTurn(request.userText, request.mode, hasAttachments) === 'chat';

      // Each pass sends a shorter request than the one before (shrink 1, then 0.5, then 0.25).
      for (let shrink = 1; ; shrink /= 2) {
        try {
          if (isChat) return { text: await converse(provider, { ...request, signal: runSignal }, config, shrink), proposals: [] };
          return await this.runTask(request, provider, config, runSignal, shrink);
        } catch (error) {
          // A "prompt too long" rejection before the model answered anything is not shown
          // to the user: Vectra notes the real limit and tries again with less text.
          if (shrink < 0.5 || usage.outputTokens > 0 || runSignal.aborted || !isContextOverflow(error)) throw error;
          const tokens = learnContextLimit(config, error);
          request.onProgress?.(`This model reads ${tokens ? `${tokens.toLocaleString('en-US')} tokens` : 'less text'} at a time than expected, so Vectra is sending a shorter request…`);
        }
      }
    } finally {
      // Report how many model calls and tokens were used, whether the run worked or failed.
      runFinished = true;
      if (usage.calls) request.onUsage?.(usage);
    }
  }

  /** Prepares a task request (mode, context, attachments, host-side steps) and runs it to a final result. */
  private async runTask(request: AgentRunRequest, provider: TextProvider, config: AgentConfiguration, runSignal: AbortSignal, shrink: number): Promise<AgentRunResult> {
    const { effectiveMode, effectiveTask } = resolveRunMode(request);

    // Find out how much text the model can take in at once, and size the request to it.
    await probeContextLimit(config);
    const contextCharBudget = Math.floor(promptCharBudget(config) * shrink);

    // A plan approved for a previous task must not silently authorize writes
    // for an unrelated new one — each agent-mode run starts needing its own.
    if (effectiveMode === 'agent') this.plans.reset();

    // Collect what the editor already knows: open files, the selection, and reported problems.
    const workspaceContext = await this.contextCollector.collect(effectiveMode);
    reportWorkspaceContext(workspaceContext, request.onToolActivity);
    // For a local model with vision support, PDF pages are also added as images it can look at.
    const mediaAttachments: Attachment[] = [...(request.attachments ?? [])];
    if (config.provider === 'llamaCpp' && config.llamaCppMmprojPath) {
      await addLocalVisionPdfPages(mediaAttachments);
    }

    // Proposals from an earlier turn stay pending (unwritten) until the user
    // accepts or rejects them in the review panel. Seeding with them here is
    // what lets this run's prompt and final summary stay honest about that
    // state instead of the model guessing from its own past chat claims.
    const proposalIds = new Set<string>(
      this.patches.list().filter((proposal) => proposal.status === 'pending').map((proposal) => proposal.id)
    );

    // Folder/path operations apply immediately (no review step), so the only
    // honest record of them is collected as they succeed and replayed in the
    // final summary — the model's own prose is not trusted for this.
    const workspaceMutations: string[] = [];
    const observations: string[] = [];
    const permissionMode = request.permissionMode ?? config.permissionMode;

    // A request that is nothing but one rename, move or copy is carried out by
    // Vectra itself. Small models tend to announce these without calling the
    // tool. It still asks for confirmation unless permission is Full.
    const pathOperation = effectiveMode === 'agent' ? pathOperationRequest(request.userText, workspaceContext.activeFile) : undefined;
    if (pathOperation) {
      const outcome = await performPathOperation(this.services, pathOperation, {
        permissionMode,
        signal: runSignal,
        onToolActivity: request.onToolActivity,
        onProgress: request.onProgress
      }, workspaceMutations);
      return this.finish(outcome, [...proposalIds], workspaceMutations);
    }

    // Do not leave an explicit web-search request to model judgment. Small
    // local models sometimes select an unrelated query—or narrate a search
    // without calling the tool. The host performs the requested first search
    // with the user's exact topic and gives its evidence to either harness.
    const mandatoryWebQuery = requestedWebQuery(request.userText, request.history);
    if (mandatoryWebQuery) {
      const webContext = { mode: effectiveMode, permissionMode, mediaAttachments, signal: runSignal };
      await collectWebEvidence(this.services, mandatoryWebQuery, webContext, contextCharBudget, observations, request.onProgress);
    }

    // What both harnesses receive; runHarness adds a few callbacks for the Vectra Agent.
    const runOptions: RunLoopOptions = {
      task: effectiveTask,
      mode: effectiveMode,
      permissionMode,
      history: request.history,
      workspaceContext,
      observations,
      mediaAttachments,
      proposalIds,
      maxSteps: config.maxAgentSteps,
      subagent: false,
      workspaceMutations,
      preload: effectiveMode !== 'selection',
      provider,
      config,
      contextCharBudget,
      signal: runSignal,
      onProgress: request.onProgress,
      onTodosChanged: request.onTodosChanged,
      onPlanChanged: request.onPlanChanged,
      onProposalsChanged: request.onProposalsChanged,
      onToolActivity: request.onToolActivity
    };

    const message = await this.runHarness(request, runOptions, shrink);
    return this.finish(message, [...proposalIds], workspaceMutations);
  }

  /** Picks the harness that fits the model: the Vectra Agent, the compact loop, or a plain answer for a very small model. */
  private async runHarness(request: AgentRunRequest, runOptions: RunLoopOptions, shrink: number): Promise<string> {
    const config = runOptions.config;
    // A window too small for any tool instructions still gets an answer, just without tools.
    if (tooSmallForTools(config)) return answerWithoutTools(this.services, request, runOptions, shrink);
    // A model whose context cannot hold the Vectra Agent's own prompt would only
    // fail its first call, so it goes straight to the compact loop.
    const smallContext = tooSmallForVectraAgent(config);
    if (smallContext && config.agentHarness === 'deepagents') {
      request.onProgress?.(`This model has a ${knownContextTokens(config)}-token context, below the ${VECTRA_AGENT_MIN_CONTEXT_TOKENS} the Vectra Agent needs; using the compact loop…`);
    }
    if (config.agentHarness === 'deepagents' && !smallContext) {
      return runDeepAgent(this.services, {
        ...runOptions,
        onThinking: request.onThinking,
        onSubagentEvent: request.onSubagentEvent,
        delegation: config.autoDelegate && runOptions.mode !== 'selection' ? await this.planAutoDelegation(request.userText, config.excludeGlob) : undefined
      });
    }

    // Otherwise the compact step loop handles the request.
    return runLoop(this.services, runOptions);
  }

  /** Vectra's own decision to split a whole-project request across subagents, from the request and the folder layout. */
  private async planAutoDelegation(userText: string, excludeGlob: string): Promise<PlannedTurn | undefined> {
    const folders = vscode.workspace.workspaceFolders;
    if (folders?.length !== 1 || !delegationRole(userText)) return undefined;
    try {
      const files = await vscode.workspace.findFiles('**/*', excludeGlob, 5_000);
      return planDelegation(userText, files.map((uri) => vscode.workspace.asRelativePath(uri, false).split('\\').join('/')));
    } catch {
      return undefined;
    }
  }

  /**
   * The model's `message` is free text it writes about its own turn, and a
   * weak or local model will sometimes narrate file/folder creation it never
   * actually attempted through a tool call. When there ARE pending proposals,
   * EditProposalManager — the one source of truth for what is written vs. pending —
   * still gets the final word, appended as a plain, useful next step. When
   * there is nothing pending, the model's own natural reply is left alone: a
   * conversational answer (e.g. "I can't generate images, but I could write
   * a script for that") does not need a disk-write disclaimer bolted onto it.
   */
  private finish(message: string, ids: string[], workspaceMutations: string[] = []): AgentRunResult {
    const proposals = resolveProposals(this.patches, ids);
    // The duplicate-action guard already suppresses most repeats, but a run
    // that retried a path operation must still report it exactly once.
    const applied = [...new Set(workspaceMutations)];
    const appliedLog = applied.length
      ? `\n\nModified in your workspace this run:\n${applied.map((entry) => `- ${entry}`).join('\n')}`
      : '';
    if (proposals.length) {
      const noun = proposals.length === 1 ? 'change' : 'changes';
      const paths = proposals.map((proposal) => `- ${proposal.kind}: ${proposal.path}${describeProposalLines(proposal)}`).join('\n');
      return {
        text: `Prepared ${proposals.length} proposed ${noun} for review. Nothing in this batch has been written to disk yet.\n\n${paths}\n\nUse Accept or Accept all below to apply ${proposals.length === 1 ? 'it' : 'them'}.${appliedLog}`,
        proposals
      };
    }

    return { text: `${message}${appliedLog}`, proposals };
  }
}
