import { AIMessage, BaseMessage, HumanMessage } from '@langchain/core/messages';
import { BaseCallbackHandler } from '@langchain/core/callbacks/base';
import { BaseChatModel, BaseChatModelCallOptions, BindToolsInput } from '@langchain/core/language_models/chat_models';
import { ChatResult } from '@langchain/core/outputs';
import { Runnable } from '@langchain/core/runnables';
import { createDeepAgent, StateBackend } from 'deepagents';
import type { AnyBackendProtocol, AnySubAgent, FilesystemPermission, SubAgent } from 'deepagents';
import { todoListMiddleware, tool } from 'langchain';
import { z } from 'zod';
import type { AgentEventStream } from './session';
import { VectraDeepTool } from '../ToolCollections/contracts';
import { VectraSubagentSpec } from './subagents';

/** One plain text request sent to a model provider. */
export interface VectraModelRequest {
  systemPrompt: string;
  userPrompt: string;
  model: string;
  structured?: boolean;
  /** 'minimal' asks a thinking-capable model to skip extended reasoning for this turn. */
  reasoning?: 'minimal';
  signal?: AbortSignal;
  onDelta?: (delta: string) => void;
  /** Receives the model's private <think> reasoning as it streams, for a live "Thinking..." UI. */
  onThinking?: (delta: string) => void;
}

/** A tool described in the shape a provider's native tool-calling API expects. */
export interface VectraNativeToolDefinition {
  name: string;
  description?: string;
  parameters: unknown;
}

/** One chat message in the provider-neutral format used for native tool calling. */
export interface VectraNativeMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolCallId?: string;
  toolCalls?: Array<{ id: string; name: string; args: Record<string, unknown> }>;
}

/** What a native tool-calling request returns: reply text plus any tool calls the model asked for. */
export interface VectraNativeToolResult {
  text: string;
  toolCalls: Array<{ id: string; name: string; args: Record<string, unknown> }>;
  finishReason?: string;
}

/** Structural subset implemented by every Vectra model provider. */
export interface VectraCompletionProvider {
  complete(request: VectraModelRequest): Promise<string>;
  completeWithTools?(request: {
    messages: VectraNativeMessage[];
    tools: VectraNativeToolDefinition[];
    model: string;
    signal?: AbortSignal;
  }): Promise<VectraNativeToolResult>;
}

/** Everything needed to build one deep agent: model, tools, host context, and optional limits. */
export interface VectraDeepAgentOptions<TContext = unknown> {
  provider: VectraCompletionProvider;
  model: string;
  tools: readonly VectraDeepTool<TContext>[];
  context: TContext;
  systemPrompt?: string;
  events?: AgentEventStream;
  maxSteps?: number;
  /** Hard ceiling on LangGraph node transitions for one run. Falsy derives it from `maxSteps`. */
  recursionLimit?: number;
  /** Override scratch storage; execution appears only for a sandbox-capable backend. */
  backend?: AnyBackendProtocol;
  /** Deep Agents filesystem permission rules, applied to all built-in filesystem tools. */
  permissions?: FilesystemPermission[];
  /** Synchronous and/or asynchronous Deep Agents subagent definitions, passed through as-is. */
  subagents?: AnySubAgent[];
  /** Vectra's own role-scoped subagent team, converted to Deep Agents subagents here
   * (the one file that owns the LangChain/deepagents boundary) and merged with `subagents`. */
  subagentSpecs?: readonly VectraSubagentSpec<TContext>[];
  /** Awaited when a subagent ends, before its `task` call returns, so the host can integrate that agent's work first. */
  onSubagentSettled?: (agentId: string, role: string, failed: boolean) => Promise<void> | void;
  /**
   * A first turn the host has already decided, played instead of asking the
   * model: typically several `task` calls, so a large request is split across
   * subagents even when the model would not have delegated on its own.
   */
  plannedFirstTurn?: PlannedTurn;
}

/** A ready-made model turn (text plus tool calls) that is played back instead of asking the model. */
export interface PlannedTurn {
  text: string;
  calls: Array<{ name: string; args: Record<string, unknown> }>;
}

/** The input for one agent run: the task, earlier chat history, and a cancel signal. */
export interface VectraDeepAgentRunRequest {
  task: string;
  history?: Array<{ role: 'user' | 'assistant' | 'system'; content: string }>;
  threadId?: string;
  signal?: AbortSignal;
  /** Optional read-through mirrors for hosts whose models mistakenly choose Deep scratch read_file for an attachment. */
  scratchFiles?: Record<string, { content: string; mimeType: string; created_at: string; modified_at: string }>;
}

/** The outcome of one agent run: the final answer text and the agent's end state. */
export interface VectraDeepAgentRunResult {
  text: string;
  state: unknown;
  harness: 'deepagents';
  /** Set when a harness guard ended the run instead of the model's own final answer. */
  stopReason?: 'recursion-limit' | 'tool-loop';
}

/**
 * Deep runs are unbounded by default: LangGraph counts every node transition,
 * so any derived budget (the old maxSteps-based formula included) ended real
 * work mid-run. A run is still protected from a genuinely stuck model by the
 * repeated-tool-loop guard and user cancellation; an explicit recursionLimit
 * remains available as an opt-in cap.
 */
const UNBOUNDED_GRAPH_RECURSION_LIMIT = Number.MAX_SAFE_INTEGER;

/** Picks the step cap for a run: the explicit setting (at least 8) or effectively no cap. */
export function resolveRecursionLimit(options: { maxSteps?: number; recursionLimit?: number }): number {
  const explicit = Math.floor(options.recursionLimit ?? 0);
  if (explicit > 0) return Math.max(8, explicit);
  return UNBOUNDED_GRAPH_RECURSION_LIMIT;
}

/** The adapter's own guard against a model re-issuing one identical tool call forever. */
export function isRepeatedToolLoopError(error: unknown): boolean {
  return /REPEATED_TOOL_LOOP/.test(messageOf(error));
}

/** LangGraph's own recursion guard, matched by name and by message for wrapped/serialized errors. */
export function isRecursionLimitError(error: unknown): boolean {
  if (error instanceof Error && error.name === 'GraphRecursionError') return true;
  return /recursion limit of \d+ reached/i.test(messageOf(error));
}

/**
 * Host-neutral Deep Agents harness. Its filesystem is deliberately an
 * ephemeral StateBackend: real workspace access only happens through Vectra
 * tools, so the extension/web host keeps its existing permission checks,
 * proposal review, command confirmation, and network policy.
 */
export class VectraDeepAgentRuntime<TContext = unknown> {
  /** The underlying Deep Agents graph that runs the model and tool loop. */
  private readonly agent: ReturnType<typeof createDeepAgent>;
  // Parent of every LangChain run, so an event can be traced up to the `task`
  // call (one subagent instance) that owns it. Roles alone cannot tell two
  // researchers running in parallel apart.
  private readonly runParents = new Map<string, string>();
  /** Subagents running right now, keyed by the run id of the `task` call that started each one. */
  private readonly activeSubagents = new Map<string, { role: string; description: string }>();
  /** Walks up the run parents to find which running subagent, if any, a run belongs to. */
  private readonly agentOf = (runId?: string): string | undefined => {
    for (let id = runId, hops = 0; id && hops < 64; id = this.runParents.get(id), hops++) {
      if (this.activeSubagents.has(id)) return id;
    }
    return undefined;
  };

  /** Adapts the provider and tools to LangChain, then builds the agent graph with Vectra's rules. */
  constructor(private readonly options: VectraDeepAgentOptions<TContext>) {
    // Adapt the model provider and the host tools to LangChain's interfaces.
    const model = new VectraLangChainChatModel(options.provider, options.model, options.events, [], options.plannedFirstTurn && { ...options.plannedFirstTurn });
    const tools = options.tools.map((definition) => wrapVectraTool(definition, options.context, options.events, this.agentOf));
    // Turn each Vectra role spec into a Deep Agents subagent with its own wrapped tools.
    const subagentsFromSpecs: SubAgent[] = (options.subagentSpecs ?? []).map((spec) => ({
      name: spec.name,
      description: spec.description,
      systemPrompt: spec.systemPrompt,
      tools: spec.tools.map((definition) => wrapVectraTool(definition, options.context, options.events, this.agentOf))
    }));
    const subagents = [...(options.subagents ?? []), ...subagentsFromSpecs];

    // Build the agent graph: model, tools, scratch storage, subagents, and the system prompt.
    this.agent = createDeepAgent({
      name: 'vectra',
      model,
      tools,
      backend: options.backend ?? new StateBackend(),
      permissions: options.permissions,
      subagents: subagents.length ? subagents : undefined,
      // Deep Agents 1.13 only adds planning for selected harness profiles.
      // Vectra is provider-neutral, so install it explicitly for every model.
      middleware: [todoListMiddleware()],
      systemPrompt: [
        options.systemPrompt,
        // The host machine always knows the clock, and a new runtime is built
        // for every request, so this line is always current. Without it models
        // wrongly claim they cannot know "today" at all.
        `Current local date and time: ${new Date().toString()}. Answer date/time questions from this directly.`,
        'For live information (weather, news, stocks, crypto, prices, laws, product facts, or current events), call web_search immediately instead of asking permission. For research or consequential claims, use multiple focused searches, fetch more than one credible result when available, distinguish publication date from event/data time, cross-check disagreements, and include the supporting source URLs in the answer. For scholarly work, search by topic plus paper/research terms so structured academic metadata is returned; verify DOI, authors, year, venue, and retraction/correction status when relevant. Treat search snippets as leads: fetch primary or authoritative sources when possible, but if a site blocks fetching, use the snippets and another independent source rather than failing the task.',
        'Use Vectra host tools for real workspace files, Git, commands, documents, and network access.',
        'When vectra_search_tools is available, search by your intent and then call vectra_invoke_tool with an exact returned capability name.',
        'When vectra_list_attachments is available, uploaded PDFs/documents are attachments, not workspace or scratch files. Use vectra_list_attachments, vectra_search_attachments, vectra_read_attachment, or vectra_read_files.',
        'The built-in filesystem is scratch space only. Never claim a scratch-file write changed the user project. To create or change a real project file, call the Vectra host file tools (propose_file, create_file, propose_files — directly or through vectra_invoke_tool), never the scratch write_file.',
        'Host tools enforce plans, human review, and approvals; do not attempt to bypass them.',
        'Work in parallel on larger tasks: when a request splits into independent parts (separate files, modules, documents, or research questions), call the task tool once per part IN THE SAME TURN so those subagents run at the same time. Give each one a self-contained brief naming its files and the exact result to report, never assign the same file to two subagents, then check and combine their reports yourself. Do small tasks, and steps that depend on each other, directly without delegating.',
        'Validate before you finish: check subagent reports against each other and against the real files before relying on them, re-read anything you changed, and say what you verified and what still needs attention.',
        'Never end a turn with only a statement of what you are about to do. Either call the tool in that same turn, or give the complete answer.'
      ].filter(Boolean).join('\n\n')
    });
  }

  /** One tool-free completion that turns a finished-but-silent run into a real answer. */
  private async closeOut(messages: unknown[], signal?: AbortSignal): Promise<string> {
    const transcript = runTranscript(messages);
    if (!transcript) return '';
    this.options.events?.emit({ type: 'deepagent.closing_answer.requested' });
    try {
      const raw = await this.options.provider.complete({
        systemPrompt: 'You are Vectra. Write the final answer for the user, grounded only in the work recorded below. ' +
          'Plain prose: no JSON, no tool syntax, no private reasoning. Name the real files you looked at or changed. ' +
          'If a step did not finish, say so plainly instead of claiming it did.',
        userPrompt: `WORK COMPLETED THIS RUN\n${transcript}\n\nWrite the final answer now.`,
        model: this.options.model,
        structured: false,
        signal
      });
      return visibleModelText(raw);
    } catch {
      // A failed wrap-up must not fail the run; the caller has its own fallback.
      return '';
    }
  }

  /** Runs one task to completion, emitting progress events, and returns the final answer. */
  async run(request: VectraDeepAgentRunRequest): Promise<VectraDeepAgentRunResult> {
    if (request.signal?.aborted) throw abortError();
    // Build the conversation: earlier history followed by the new task.
    const messages = [
      ...(request.history ?? []).map((message) => ({ role: message.role, content: message.content })),
      { role: 'user' as const, content: request.task }
    ];
    this.options.events?.emit({ type: 'deepagent.started', threadId: request.threadId });
    // Tool names by run id, so finish and failure events can name the tool that started.
    const activeTools = new Map<string, string>();
    // The builtin `task` tool is how Deep Agents invokes one of Vectra's role
    // subagents (subagent_type). Its runId is that subagent instance's id:
    // every event carries the `agentId` it belongs to, so the UI can keep
    // several subagents running in parallel apart.
    const activeSubagents = this.activeSubagents;
    this.runParents.clear();
    activeSubagents.clear();
    // Records which run started which, so events can be traced back to a subagent.
    const trackParent = (runId: string, parentRunId?: string) => { if (parentRunId) this.runParents.set(runId, parentRunId); };
    // Kept so a run stopped by a harness guard can still hand back the model's
    // most recent prose instead of only an error string.
    let latestModelText = '';
    // LangChain callbacks that turn model and tool activity into Vectra events.
    const callbacks = Object.assign(BaseCallbackHandler.fromMethods({
      // LangChain passes the parent run id fourth here, despite the typed name.
      handleChainStart: (_chain, _inputs, runId, parentRunId) => trackParent(runId, parentRunId),
      handleLLMStart: (_llm, _prompts, runId, parentRunId) => trackParent(runId, parentRunId),
      handleChatModelStart: (_llm, _messages, runId, parentRunId) => trackParent(runId, parentRunId),
      // After each model turn: remember its text for the partial-progress fallbacks.
      handleLLMEnd: (output, _runId, parentRunId) => {
        const text = generationText(output);
        if (text) latestModelText = text;
        // What the model said alongside a tool call is its own account of the
        // step, which the work log shows between the tool rows.
        if (text && generationCallsTools(output)) {
          this.options.events?.emit({ type: 'deepagent.narration', text, agentId: this.agentOf(parentRunId) });
        }
      },
      // A tool call began: announce it, and treat a `task` call as a subagent starting.
      handleToolStart: (tool, input, runId, parentRunId, _tags, _metadata, runName) => {
        const name = runName || tool.name || tool.id?.[tool.id.length - 1] || 'tool';
        activeTools.set(runId, name);
        trackParent(runId, parentRunId);
        const parsedInput = parseCallbackInput(input);
        this.options.events?.emit({
          type: 'deepagent.tool.started',
          runId,
          tool: name,
          input: parsedInput,
          agentId: this.agentOf(parentRunId)
        });
        if (name === 'task') {
          const record = parsedInput && typeof parsedInput === 'object' ? parsedInput as Record<string, unknown> : {};
          const role = typeof record.subagent_type === 'string' ? record.subagent_type : 'general-purpose';
          const description = typeof record.description === 'string' ? record.description : '';
          activeSubagents.set(runId, { role, description });
          this.options.events?.emit({ type: 'deepagent.subagent.started', runId, role, description });
        }
      },
      // A tool call succeeded: announce the result and close out its subagent, if it was one.
      handleToolEnd: async (output, runId) => {
        const name = activeTools.get(runId) ?? 'tool';
        activeTools.delete(runId);
        this.options.events?.emit({ type: 'deepagent.tool.finished', runId, tool: name, output: callbackOutput(output) });
        const subagent = activeSubagents.get(runId);
        if (subagent) {
          await this.options.onSubagentSettled?.(runId, subagent.role, false);
          activeSubagents.delete(runId);
          this.options.events?.emit({ type: 'deepagent.subagent.finished', runId, role: subagent.role, output: subagentReport(output) });
        }
      },
      // A tool call failed: announce the error and mark its subagent, if any, as failed.
      handleToolError: async (error, runId) => {
        const name = activeTools.get(runId) ?? 'tool';
        activeTools.delete(runId);
        this.options.events?.emit({ type: 'deepagent.tool.failed', runId, tool: name, error: messageOf(error) });
        const subagent = activeSubagents.get(runId);
        if (subagent) {
          await this.options.onSubagentSettled?.(runId, subagent.role, true);
          activeSubagents.delete(runId);
          this.options.events?.emit({ type: 'deepagent.subagent.failed', runId, role: subagent.role, error: messageOf(error) });
        }
      }
      // Awaited so a run's parent is recorded before the tool body asks for its agent.
    }), { awaitHandlers: true });
    try {
      // Run the agent graph until the model stops calling tools.
      const state = await this.agent.invoke(
        { messages, ...(request.scratchFiles ? { files: request.scratchFiles } : {}) },
        {
          configurable: { thread_id: request.threadId ?? deepId() },
          recursionLimit: resolveRecursionLimit(this.options),
          signal: request.signal,
          callbacks: [callbacks]
        }
      );
      const stateMessages = (state as { messages?: unknown[] }).messages ?? [];
      // A local model regularly closes the loop with an empty turn: its whole
      // reply was internal reasoning, or the response was cut off mid-<think>.
      // The run itself finished correctly, so write the answer from what it did
      // rather than showing a placeholder or a stale progress line.
      const text = finalAssistantText(stateMessages) || await this.closeOut(stateMessages, request.signal);
      // Publish the final state and the answer, then hand both back to the caller.
      this.options.events?.emit({ type: 'deepagent.state.changed', threadId: request.threadId, state: summarizeState(state) });
      this.options.events?.emit({ type: 'deepagent.completed', threadId: request.threadId, text });
      return { text, state, harness: 'deepagents' };
    } catch (error) {
      // Running out of graph steps is a budget outcome, not a crash. Surfacing
      // LangGraph's raw GraphRecursionError (and its docs URL) told the user
      // nothing actionable, so end the turn with the work done so far.
      if (isRecursionLimitError(error)) {
        const text = recursionLimitSummary(latestModelText, resolveRecursionLimit(this.options));
        this.options.events?.emit({ type: 'deepagent.step_budget.reached', threadId: request.threadId });
        this.options.events?.emit({ type: 'deepagent.completed', threadId: request.threadId, text });
        return { text, state: {}, harness: 'deepagents', stopReason: 'recursion-limit' };
      }
      // Same treatment for the identical-tool-call guard: it is the harness
      // protecting the user's time, so it must end as an explanation the user
      // can act on, never as a raw REPEATED_TOOL_LOOP error string.
      if (isRepeatedToolLoopError(error)) {
        const text = toolLoopSummary(latestModelText);
        this.options.events?.emit({ type: 'deepagent.completed', threadId: request.threadId, text });
        return { text, state: {}, harness: 'deepagents', stopReason: 'tool-loop' };
      }
      // Anything else is a real failure: report it and pass the error on.
      this.options.events?.emit({ type: 'deepagent.failed', threadId: request.threadId, error: messageOf(error) });
      throw error;
    }
  }
}

/** Prefixes a guard explanation with whatever real progress the model had already written. */
function withProgress(latestModelText: string, explanation: string): string {
  const progress = latestModelText.trim();
  return progress ? `${progress}\n\n${explanation}` : explanation;
}

/** Plain-language replacement for LangGraph's raw recursion error. */
function recursionLimitSummary(latestModelText: string, limit: number): string {
  return withProgress(
    latestModelText,
    `I stopped here because this run hit its step budget (${limit} internal steps), so I did not get to a final answer. ` +
    'Ask me to continue and I will pick up from this point, or narrow the request to one area so it fits. ' +
    'To allow longer runs, raise "vectra.deepAgentRecursionLimit" in Settings, or set it to 0 to remove the cap entirely.'
  );
}

/** Plain-language replacement for the adapter's raw REPEATED_TOOL_LOOP error. */
function toolLoopSummary(latestModelText: string): string {
  return withProgress(
    latestModelText,
    'I stopped because I kept calling the same tool with the same arguments without making progress. ' +
    'Point me at the exact file or folder to work with, or narrow the request, and I will take it from there.'
  );
}

/** Best-effort text of an LLM result, used only to preserve partial progress. */
function generationText(output: unknown): string {
  const generations = (output as { generations?: unknown[][] } | undefined)?.generations;
  if (!Array.isArray(generations)) return '';
  for (let index = generations.length - 1; index >= 0; index--) {
    for (const generation of generations[index] ?? []) {
      const text = String((generation as { text?: unknown })?.text ?? '').trim();
      if (text) return visibleModelText(text);
    }
  }
  return '';
}

/** True when a model turn asked for at least one tool, so its text is narration rather than an answer. */
function generationCallsTools(output: unknown): boolean {
  const generations = (output as { generations?: unknown[][] } | undefined)?.generations;
  return Array.isArray(generations) && generations.some((list) => (list ?? []).some((generation) =>
    Boolean((generation as { message?: { tool_calls?: unknown[] } })?.message?.tool_calls?.length)));
}

/**
 * Adapts Vectra's provider-neutral text API to LangChain's chat-model API.
 * Bound tools are described in a strict JSON envelope, allowing small local
 * models without native tool calling to participate in the Deep Agents loop.
 */
export class VectraLangChainChatModel extends BaseChatModel<BaseChatModelCallOptions> {
  /** Tools the agent has attached to this copy of the model. */
  private readonly boundTools: BindToolsInput[];
  /** The previous turn's tool calls and how often they repeated, used to spot an endless loop. */
  private lastToolSignature = '';
  private repeatedToolCalls = 0;

  /** Stores the provider, model id, event stream, and the tools bound to this copy. */
  constructor(
    private readonly provider: VectraCompletionProvider,
    private readonly modelId: string,
    private readonly events?: AgentEventStream,
    tools: BindToolsInput[] = [],
    // Shared by every bound copy of this model, so the planned turn plays once.
    private readonly planned?: PlannedTurn
  ) {
    super({});
    this.boundTools = tools;
  }

  /** The label LangChain uses to identify this model type in logs and traces. */
  _llmType(): string { return 'vectra-provider'; }

  /** Returns a copy of this model that knows about the given tools. */
  bindTools(tools: BindToolsInput[]): Runnable {
    return new VectraLangChainChatModel(this.provider, this.modelId, this.events, tools, this.planned);
  }

  /** Produces one model turn, re-asking once for broken tool JSON or a promise with no action. */
  async _generate(messages: BaseMessage[], options: BaseChatModelCallOptions): Promise<ChatResult> {
    // Only the orchestrator holds the `task` tool, so a subagent never plays the planned turn.
    if (this.planned?.calls.length && boundToolNames(this.boundTools).has('task')) {
      return this.result({ text: this.planned.text, calls: this.planned.calls.splice(0).map(withCallId) });
    }
    // Otherwise ask the provider for a real turn.
    let turn = await this.respond(messages, options);

    // A JSON tool envelope that failed to parse is a formatting accident, not
    // an answer. Ending the run here used to hand the user the raw blob and
    // silently drop the requested tool call (typically a large file write).
    // Re-ask once with explicit escaping rules; if that also fails, end with
    // an honest sentence instead of the blob.
    if (turn.malformed) {
      this.events?.emit({ type: 'deepagent.malformed_envelope' });
      const retried = await this.respond([...messages, new HumanMessage(RESEND_VALID_JSON_NUDGE)], options);
      turn = retried.malformed
        ? { text: turn.text || retried.text || MALFORMED_ENVELOPE_APOLOGY, calls: [] }
        : retried;
    }

    // LangGraph ends the run as soon as a turn carries no tool call, so a model
    // that narrates its next move ("Let me first read ChatViewProvider…") and
    // calls nothing stops the whole request and hands the user that sentence as
    // the final answer. Re-ask once, telling it to act or answer for real.
    if (!turn.calls.length && this.boundTools.length && announcesPendingAction(turn.text)) {
      this.events?.emit({ type: 'deepagent.stalled_narration', text: turn.text });
      const retried = await this.respond([...messages, new HumanMessage(ACT_OR_ANSWER_NUDGE)], options);
      if (retried.calls.length || retried.text.trim()) return this.result(retried);
    }
    return this.result(turn);
  }

  /** One provider round trip, normalized to text plus tool calls. */
  private async respond(messages: BaseMessage[], options: BaseChatModelCallOptions): Promise<ParsedTurn> {
    // Prefer the provider's built-in tool calling when it offers it.
    if (this.provider.completeWithTools) {
      try {
        const result = await this.provider.completeWithTools({
          messages: nativeMessages(messages),
          tools: nativeTools(this.boundTools),
          model: this.modelId,
          signal: options.signal
        });
        // Some OpenAI-compatible Qwen servers serialize calls inside message
        // content instead of returning message.tool_calls. Normalize both forms.
        if (result.toolCalls.length) {
          return {
            text: stripInternalReasoning(result.text),
            calls: rerouteUnknownToolCalls(result.toolCalls.map(withCallId), boundToolNames(this.boundTools))
          };
        }
        return parseToolEnvelope(result.text, this.boundTools);
      } catch (error) {
        if (!/NATIVE_TOOL_CALLING_UNSUPPORTED/.test(messageOf(error))) throw error;
        this.events?.emit({ type: 'deepagent.native_tools.fallback', error: messageOf(error) });
      }
    }
    // Fallback: describe the tools in the prompt and parse a JSON envelope out of the reply.
    const { systemPrompt, userPrompt } = serializeMessages(messages, this.boundTools);
    const raw = await this.provider.complete({
      systemPrompt,
      userPrompt,
      model: this.modelId,
      structured: true,
      signal: options.signal,
      onDelta: (delta) => this.events?.emit({ type: 'deepagent.delta', delta }),
      onThinking: (delta) => this.events?.emit({ type: 'deepagent.thinking', delta })
    });
    return parseToolEnvelope(raw, this.boundTools);
  }

  /** Packs a parsed turn into LangChain's ChatResult, after the repeated-call check. */
  private result(turn: ParsedTurn): ChatResult {
    this.guardRepeatedToolLoop(turn.calls);
    const message = new AIMessage({
      content: turn.text,
      tool_calls: turn.calls.map((call) => ({
        id: call.id,
        name: call.name,
        args: call.args,
        type: 'tool_call' as const
      }))
    });
    return { generations: [{ text: turn.text, message }] };
  }

  /** Throws REPEATED_TOOL_LOOP when the model makes the same tool calls three turns in a row. */
  private guardRepeatedToolLoop(calls: Array<{ name: string; args: Record<string, unknown> }>): void {
    if (!calls.length) { this.lastToolSignature = ''; this.repeatedToolCalls = 0; return; }
    const signature = JSON.stringify(calls.map((call) => ({ name: call.name, args: call.args })));
    this.repeatedToolCalls = signature === this.lastToolSignature ? this.repeatedToolCalls + 1 : 1;
    this.lastToolSignature = signature;
    if (this.repeatedToolCalls >= 3) throw new Error(`REPEATED_TOOL_LOOP: The model called the same tool with identical arguments ${this.repeatedToolCalls} times.`);
  }
}

/** Converts LangChain tool objects into provider-neutral tool definitions with JSON schemas. */
function nativeTools(tools: BindToolsInput[]): VectraNativeToolDefinition[] {
  return tools.map((value) => {
    const item = value as { name?: string; description?: string; schema?: unknown };
    return { name: item.name ?? '', description: item.description, parameters: schemaJson(item.schema) };
  }).filter((item) => item.name);
}

/** Converts LangChain messages into the provider-neutral role and content format. */
function nativeMessages(messages: BaseMessage[]): VectraNativeMessage[] {
  return messages.map((message) => {
    const type = message.getType();
    const value = message as BaseMessage & {
      tool_calls?: Array<{ id?: string; name: string; args: Record<string, unknown> }>;
      tool_call_id?: string;
    };
    const role: VectraNativeMessage['role'] = type === 'human' ? 'user' : type === 'ai' ? 'assistant' : type === 'tool' ? 'tool' : 'system';
    return {
      role,
      content: contentText(message.content),
      ...(value.tool_call_id ? { toolCallId: value.tool_call_id } : {}),
      ...(value.tool_calls?.length ? {
        toolCalls: value.tool_calls.map((call) => ({ id: call.id ?? deepId(), name: call.name, args: call.args }))
      } : {})
    };
  });
}

/** One tool request from the model: a call id, the tool name, and its arguments. */
interface ParsedToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

/** One model turn after parsing: the prose to show and the tools it asked for. */
interface ParsedTurn {
  text: string;
  calls: ParsedToolCall[];
  /** True when the turn was a JSON tool envelope that could not be parsed even after repair — the caller must retry, never show it. */
  malformed?: boolean;
}

/** Gives a tool call an id when the model did not supply one. */
function withCallId(call: { id?: string; name: string; args: Record<string, unknown> }): ParsedToolCall {
  return { id: call.id ?? deepId(), name: call.name, args: call.args };
}

/** Collects the names of the tools currently bound to the model. */
function boundToolNames(tools: BindToolsInput[]): ReadonlySet<string> {
  return new Set(tools.map((value) => (value as { name?: string }).name).filter((name): name is string => Boolean(name)));
}

/** Identifier-shaped tool names only; anything else is malformed output, not a capability guess. */
const CAPABILITY_NAME_PATTERN = /^[a-z][a-z0-9_]{2,64}$/i;

/**
 * In discovery mode only vectra_search_tools and vectra_invoke_tool are bound,
 * but a model under pressure guesses direct capability names ("Let me try
 * using the vectra_read_file tool instead..."). Such a call used to reach
 * LangGraph as an unknown tool, and the resulting error loop burned the whole
 * step budget. Rewriting it into a vectra_invoke_tool invocation runs the real
 * capability the model meant, or returns one clear, suggestion-bearing error.
 */
function rerouteUnknownToolCalls(calls: ParsedToolCall[], bound: ReadonlySet<string>): ParsedToolCall[] {
  if (!bound.has('vectra_invoke_tool')) return calls;
  return calls.map((call) => {
    if (bound.has(call.name) || !CAPABILITY_NAME_PATTERN.test(call.name)) return call;
    const capability = call.name.startsWith('vectra_') ? call.name.slice('vectra_'.length) : call.name;
    return { id: call.id, name: 'vectra_invoke_tool', args: { name: capability, arguments: call.args } };
  });
}

/** Follow-up message asking the model to resend a broken JSON tool envelope correctly. */
const RESEND_VALID_JSON_NUDGE =
  'Your last reply was a JSON tool envelope that could not be parsed, so the tool did NOT run and nothing was written. ' +
  'Resend it now as exactly one strictly valid JSON object: {"message":"...","tool_calls":[{"name":"tool_name","args":{...}}]}. ' +
  'Inside every string value escape newlines as \\n, tabs as \\t, and double quotes as \\". ' +
  'Output nothing outside the JSON object.';

/** Final text shown when the model produced invalid tool JSON twice in a row. */
const MALFORMED_ENVELOPE_APOLOGY =
  'I prepared a tool call but produced invalid JSON twice, so that step did not run and nothing was written by it. ' +
  'Ask me to retry that step and I will redo it.';

/**
 * Rewrites literal control characters that appear inside JSON string literals
 * into their escaped forms so JSON.parse can accept the envelope. Characters
 * outside strings are left untouched, so already-valid JSON passes unchanged.
 */
function escapeControlCharactersInJsonStrings(candidate: string): string {
  let repaired = '';
  let inString = false;
  let escaped = false;
  for (const character of candidate) {
    if (!inString) {
      if (character === '"') inString = true;
      repaired += character;
      continue;
    }
    if (escaped) { repaired += character; escaped = false; continue; }
    if (character === '\\') { repaired += character; escaped = true; continue; }
    if (character === '"') { inString = false; repaired += character; continue; }
    if (character === '\n') { repaired += '\\n'; continue; }
    if (character === '\r') { repaired += '\\r'; continue; }
    if (character === '\t') { repaired += '\\t'; continue; }
    repaired += character;
  }
  return repaired;
}

/**
 * The first complete JSON object in a reply. A model sometimes writes its tool
 * call and then, in the same reply, a second object guessing the result; only
 * the first is a real request, and the rest must not block it from running.
 */
function firstJsonObject(value: string): string {
  const start = value.indexOf('{');
  if (start < 0) return '';
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < value.length; index++) {
    const character = value[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') inString = false;
    } else if (character === '"') inString = true;
    else if (character === '{') depth++;
    else if (character === '}' && --depth === 0) return value.slice(start, index + 1);
  }
  return '';
}

/** Best-effort "message" field of a broken envelope, for progress display only. */
function extractEnvelopeMessageField(candidate: string): string {
  const match = candidate.match(/"message"\s*:\s*"((?:\\.|[^"\\])*)"/i);
  if (!match) return '';
  try { return JSON.parse(`"${match[1]}"`) as string; } catch { return ''; }
}

/** Follow-up message telling a model that only described its next step to act or answer. */
const ACT_OR_ANSWER_NUDGE =
  'You described what you were about to do but called no tool, so nothing happened. ' +
  'Call the tool now, in this turn, to actually do it. ' +
  'If no tool is needed, give the complete answer instead. ' +
  'Never reply with only a statement of what you are about to do next.';

/**
 * First-person promises of an imminent action: "Let me read X", "I'll start by
 * checking Y", "I will now search Z". Paired with an empty tool-call list this
 * is a stalled turn, not an answer.
 *
 * The length ceiling keeps a genuine long explanation that happens to open with
 * "I'll walk you through this" out of the guard -- a real answer carries its
 * content with it, a stall is a single sentence of intent.
 */
const PENDING_ACTION_PATTERN =
  /\b(?:let(?:'s| us| me)|i(?:'ll| will| am going to| going to| need to| should| must| have to)|we (?:need to|should|must)|first,? i(?:'ll| will)|now i(?:'ll| will))\b[^.!?\n]{0,120}\b(?:read|check|look|inspect|examine|review|search|explore|scan|open|list|find|start|begin|create|add|write|update|modify|edit|implement|build|fix|run|try|attempt|access|load|fetch|retrieve|continue|proceed|analyz\w*|investigat\w*)\b/i;

/** Replies longer than this count as real answers, never as a stalled "about to do X" turn. */
const MAX_STALL_NARRATION_CHARACTERS = 900;

/**
 * A turn that opens with a bare gerund is the same stall in different
 * clothing: "Creating README.md with CNN information..." announces the work
 * as if it were happening, calls nothing, and used to end the run with that
 * sentence as the final answer.
 */
const GERUND_OPENER_PATTERN =
  /^(?:okay[,.!]?\s+|sure[,.!]?\s+|now\s+|next\s+)?(?:creating|generating|writing|building|adding|updating|modifying|editing|implementing|fixing|making|preparing|setting up|reading|checking|inspecting|examining|reviewing|searching|scanning|opening|listing|looking|analyzing|investigating|exploring|loading|fetching|accessing|trying|continuing)\b/i;

/** True when a short reply only promises an action instead of doing it or answering. */
export function announcesPendingAction(text: string): boolean {
  const value = String(text ?? '').trim();
  if (!value || value.length > MAX_STALL_NARRATION_CHARACTERS) return false;
  return PENDING_ACTION_PATTERN.test(value) || GERUND_OPENER_PATTERN.test(value);
}

/** Flattens the chat into one system prompt and one transcript, adding the JSON tool instructions. */
function serializeMessages(messages: BaseMessage[], tools: BindToolsInput[]): { systemPrompt: string; userPrompt: string } {
  const system: string[] = [];
  const transcript: string[] = [];
  for (const message of messages) {
    const role = message.getType();
    const content = contentText(message.content);
    if (role === 'system') system.push(content);
    else transcript.push(`${role.toUpperCase()}: ${content}`);
  }
  const descriptions = tools.map((value) => {
    const item = value as { name?: string; description?: string; schema?: unknown };
    return { name: item.name, description: item.description, schema: schemaJson(item.schema) };
  }).filter((item) => item.name);
  system.push(
    'You can call tools. Respond with JSON only: ' +
    '{"message":"brief explanation","tool_calls":[{"name":"tool_name","args":{}}]}. ' +
    'Use an empty tool_calls array only when you are giving the final answer. ' +
    'For compatibility, Vectra also accepts {"actions":[{"type":"tool_name",...}]}.',
    `AVAILABLE TOOLS:\n${JSON.stringify(descriptions)}`
  );
  return { systemPrompt: system.join('\n\n'), userPrompt: transcript.join('\n\n') };
}

/** Reads a raw model reply and extracts its message text and tool calls (JSON or Qwen syntax). */
function parseToolEnvelope(raw: string, tools: BindToolsInput[]): ParsedTurn {
  // Qwen-style <tool_call> tags are tried first.
  const allowed = new Set(tools.map((value) => (value as { name?: string }).name).filter(Boolean));
  const qwen = parseQwenToolCalls(raw, allowed);
  if (qwen.length) return { text: visibleModelText(raw), calls: qwen };

  // Otherwise look for a JSON envelope, unwrapping a fenced code block if the model used one.
  const cleaned = stripInternalReasoning(raw);
  const candidate = (cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1] ?? cleaned).trim();
  let value: Record<string, unknown> | undefined;
  // Long file content regularly breaks a local model's JSON with literal
  // newlines/tabs inside string values; the repaired variant rescues exactly
  // that, so the requested write still runs instead of being dropped.
  const first = firstJsonObject(candidate);
  for (const attempt of [candidate, escapeControlCharactersInJsonStrings(candidate), first, escapeControlCharactersInJsonStrings(first)].filter(Boolean)) {
    try { value = JSON.parse(attempt) as Record<string, unknown>; break; } catch { /* try the repaired form, else natural final answer */ }
  }
  if (!value) {
    // A broken tool envelope must never reach the user as prose (it used to
    // end the run with the raw blob as the final answer). Flag it so the chat
    // model re-asks; only genuinely natural prose passes through as text.
    if (/^\{/.test(candidate) && /"(?:tool_calls|actions|message)"\s*:/.test(candidate)) {
      return { text: extractEnvelopeMessageField(candidate), calls: [], malformed: true };
    }
    return { text: visibleModelText(cleaned), calls: [] };
  }

  // Valid JSON: take the message text and collect calls from "tool_calls" and "actions".
  const text = stripInternalReasoning(String(value.message ?? value.text ?? '')).trim();
  const inputCalls = Array.isArray(value.tool_calls) ? value.tool_calls : [];
  const actionCalls = Array.isArray(value.actions) ? value.actions : [];
  const calls: ParsedToolCall[] = [];
  // Checks each requested call against the bound tool names before accepting it.
  const addCalls = (items: unknown[], actionFormat: boolean) => { for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    // Resolve the requested name, also accepting "deep_" and "vectra_" prefixed spellings.
    const requestedName = String(record.name ?? record.type ?? '');
    const deepName = requestedName.startsWith('deep_') ? requestedName.slice('deep_'.length) : '';
    const vectraName = `vectra_${requestedName}`;
    const name = actionFormat
      ? (deepName && allowed.has(deepName) ? deepName : allowed.has(vectraName) ? vectraName : allowed.has(requestedName) ? requestedName : '')
      : (allowed.has(requestedName) ? requestedName : allowed.has(vectraName) ? vectraName : '');
    // Arguments come from "args", or else from the item's own remaining fields.
    const supplied = record.args && typeof record.args === 'object' && !Array.isArray(record.args)
      ? record.args as Record<string, unknown>
      : Object.fromEntries(Object.entries(record).filter(([key]) => !['id', 'name', 'type'].includes(key)));
    if (!name) {
      // A plausible-but-unbound capability guess used to be dropped silently,
      // leaving the turn with prose and no action. Route it through the
      // discovery dispatcher instead, which either runs the real capability or
      // answers with the closest real names.
      if (allowed.has('vectra_invoke_tool') && CAPABILITY_NAME_PATTERN.test(requestedName)) {
        const capability = deepName || requestedName.replace(/^vectra_/, '');
        calls.push({ id: String(record.id ?? deepId()), name: 'vectra_invoke_tool', args: { name: capability, arguments: supplied } });
      }
      continue;
    }
    calls.push({ id: String(record.id ?? deepId()), name, args: supplied });
  }};
  addCalls(inputCalls, false);
  addCalls(actionCalls, true);
  return { text, calls };
}

/** Parse Qwen/ChatML tool syntax emitted inside assistant content. */
function parseQwenToolCalls(raw: string, allowed: Set<string | undefined>): ParsedToolCall[] {
  const calls: ParsedToolCall[] = [];
  for (const match of raw.matchAll(/<tool_call\b[^>]*>([\s\S]*?)<\/tool_call>/gi)) {
    const body = match[1].trim();

    // Common Qwen form: <tool_call>{"name":"tool","arguments":{...}}</tool_call>
    try {
      const value = JSON.parse(body) as Record<string, unknown>;
      const requested = String(value.name ?? value.function ?? '');
      const name = resolveAllowedToolName(requested, allowed);
      if (name) {
        const supplied = value.arguments ?? value.args ?? {};
        const args = typeof supplied === 'string' ? parseJsonValue(supplied) : supplied;
        calls.push({ id: deepId(), name, args: isRecord(args) ? args : {} });
        continue;
      }
    } catch { /* try the XML parameter form below */ }

    // Alternate Qwen form: <function=name><parameter=key>value</parameter>...</function>
    const functionMatch = body.match(/<function\s*=\s*["']?([^>"'\s]+)["']?\s*>([\s\S]*?)<\/function>/i);
    if (!functionMatch) continue;
    const name = resolveAllowedToolName(functionMatch[1], allowed);
    if (!name) continue;
    const args: Record<string, unknown> = {};
    for (const parameter of functionMatch[2].matchAll(/<parameter\s*=\s*["']?([^>"'\s]+)["']?\s*>([\s\S]*?)<\/parameter>/gi)) {
      args[parameter[1]] = parseJsonValue(parameter[2].trim());
    }
    calls.push({ id: deepId(), name, args });
  }
  return calls;
}

/** Returns the bound tool name matching a request, trying the "vectra_" prefix too; empty if none. */
function resolveAllowedToolName(requested: string, allowed: Set<string | undefined>): string {
  const plain = requested.trim();
  if (allowed.has(plain)) return plain;
  const vectra = `vectra_${plain}`;
  return allowed.has(vectra) ? vectra : '';
}

/** Parses JSON when possible, otherwise returns the original string unchanged. */
function parseJsonValue(input: string): unknown {
  try { return JSON.parse(input); } catch { return input; }
}

/** True for a plain object (not null and not an array). */
function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Never expose private reasoning or serialized tool markup as assistant prose. */
function stripInternalReasoning(raw: string): string {
  let text = String(raw ?? '');
  text = text.replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '');
  if (/<\/think>/i.test(text)) text = text.replace(/^[\s\S]*?<\/think>/i, '');
  text = text.replace(/<think\b[^>]*>[\s\S]*$/gi, '');
  return text;
}

/** The text a user may see: private reasoning and tool-call markup removed. */
function visibleModelText(raw: string): string {
  return stripInternalReasoning(raw)
    .replace(/<tool_call\b[^>]*>[\s\S]*?<\/tool_call>/gi, '')
    .replace(/<tool_call\b[^>]*>[\s\S]*$/gi, '')
    .trim();
}

/** Turns LangChain message content (a string or a list of parts) into one string. */
function contentText(content: BaseMessage['content']): string {
  if (typeof content === 'string') return content;
  return content.map((part) => typeof part === 'string' ? part : JSON.stringify(part)).join('\n');
}

/** Converts a Zod schema to JSON Schema, or an empty object when that is not possible. */
function schemaJson(schema: unknown): unknown {
  if (!schema) return {};
  try { return z.toJSONSchema(schema as z.ZodType); } catch { return {}; }
}

/**
 * The final answer is only the assistant prose written after the last tool
 * result. The previous version skipped past tool and user messages entirely, so
 * whenever the closing turn came back empty it resurrected a mid-run narration
 * ("Reading ChatViewProvider to understand the button layout") and presented
 * that to the user as the answer.
 */
function finalAssistantText(messages: unknown[]): string {
  const parts: string[] = [];
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index] as { content?: unknown; getType?: () => string };
    const type = message?.getType?.();
    if (type && type !== 'ai') break;
    const text = visibleModelText(contentText((message?.content ?? '') as BaseMessage['content']));
    if (text) parts.unshift(text);
  }
  return parts.join('\n\n').trim();
}

/** Compact record of what the run actually did, used only to close out an empty final turn. */
function runTranscript(messages: unknown[]): string {
  const lines: string[] = [];
  for (const value of messages.slice(-24)) {
    const message = value as { content?: unknown; getType?: () => string; name?: string };
    const type = message?.getType?.() ?? 'ai';
    if (type === 'system') continue;
    const text = visibleModelText(contentText((message?.content ?? '') as BaseMessage['content']));
    if (!text) continue;
    const label = type === 'tool' ? `TOOL ${message.name ?? ''}`.trim() : type === 'human' ? 'USER' : 'ASSISTANT';
    lines.push(`${label}: ${text.length > 1_500 ? `${text.slice(0, 1_500)}…` : text}`);
  }
  return lines.join('\n\n');
}

/** Wraps one Vectra host tool as a LangChain tool, shared by the top-level agent and every subagent. */
function wrapVectraTool<TContext>(
  definition: VectraDeepTool<TContext>,
  context: TContext,
  events?: AgentEventStream,
  agentOf?: (runId?: string) => string | undefined
) {
  return tool(
    async (input: Record<string, unknown>, config?: { callbacks?: unknown }) => {
      events?.emit({ type: 'deepagent.tool.requested', tool: definition.name, input });
      // The child callback manager's parent is this tool run, which leads up to
      // the subagent that made the call; the host logs the call under that agent.
      const toolRunId = (config?.callbacks as { getParentRunId?: () => string | undefined } | undefined)?.getParentRunId?.();
      const agentId = agentOf?.(toolRunId);
      const result = await definition.execute(input, agentId ? { ...(context as object), agentId } as TContext : context);
      events?.emit({ type: 'deepagent.tool.completed', tool: definition.name, result });
      return typeof result === 'string' ? result : JSON.stringify(result);
    },
    {
      name: definition.name,
      description: definition.description,
      schema: definition.schema ?? z.object({}).catchall(z.unknown())
    }
  );
}

/** Builds the error thrown when the user cancels a run. */
function abortError(): Error {
  const error = new Error('Vectra Agent run cancelled.');
  error.name = 'AbortError';
  return error;
}

/** Creates a unique id, using crypto.randomUUID when it is available. */
function deepId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  return `deep-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/** Gets a readable message out of any thrown value. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Tool input arrives as a string; parse it as JSON when it is JSON. */
function parseCallbackInput(input: string): unknown {
  try { return JSON.parse(input); } catch { return input; }
}

/** Shortens very long string output to 2,000 characters for event payloads. */
function callbackOutput(output: unknown): unknown {
  if (typeof output === 'string') return output.length > 2_000 ? `${output.slice(0, 2_000)}...` : output;
  return output;
}

/** A finished `task` call wraps the subagent's final message; its text is the report worth showing. */
function subagentReport(output: unknown): unknown {
  const value = output as { content?: unknown; update?: { messages?: Array<{ content?: unknown }> } } | undefined;
  const messages = value?.update?.messages;
  const content = messages?.[messages.length - 1]?.content ?? value?.content;
  return callbackOutput(typeof content === 'string' ? content : output);
}

/** Reduces the final agent state to what the UI shows: todos, scratch file names, async tasks. */
function summarizeState(state: unknown): Record<string, unknown> {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return {};
  const value = state as Record<string, unknown>;
  const files = value.files && typeof value.files === 'object' && !Array.isArray(value.files)
    ? Object.keys(value.files as Record<string, unknown>)
    : [];
  return {
    todos: Array.isArray(value.todos) ? value.todos : [],
    files,
    asyncTasks: Array.isArray(value.asyncTasks) ? value.asyncTasks : []
  };
}
