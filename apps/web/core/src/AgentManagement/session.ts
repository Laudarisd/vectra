export type AgentMessageRole = 'user' | 'assistant' | 'system' | 'tool';

/** One chat message kept in a session's history. */
export interface AgentMessage {
  id: string;
  role: AgentMessageRole;
  content: string;
  createdAt: number;
}

/** How far along a checklist item is. */
export type TodoStatus = 'pending' | 'in_progress' | 'completed';

/** One item on the agent's live task checklist. */
export interface AgentTodo {
  id: string;
  content: string;
  status: TodoStatus;
}

/** Whether the user has answered a proposed plan yet, and how. */
export type PlanStatus = 'pending' | 'approved' | 'rejected';

/** One numbered step of a plan. */
export interface AgentPlanStep {
  id: string;
  text: string;
}

/** A plan the agent proposes and the user must approve before risky work starts. */
export interface AgentPlan {
  id: string;
  steps: AgentPlanStep[];
  reason?: string;
  status: PlanStatus;
  revision: number;
  createdAt: number;
}

/** The possible states of a request for the user's approval. */
export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'cancelled';

/** A question waiting for the user's yes or no, with the details (payload) being asked about. */
export interface ApprovalRequest<T = unknown> {
  id: string;
  kind: string;
  payload: T;
  status: ApprovalStatus;
  createdAt: number;
  decidedAt?: number;
}

/** One thing that happened during a run, identified by `type`, with any extra fields attached. */
export interface AgentRuntimeEvent {
  type: string;
  timestamp: number;
  runId?: string;
  [key: string]: unknown;
}

/** A function that is called with every event the stream emits. */
export type AgentRuntimeEventListener = (event: AgentRuntimeEvent) => void;

/** A small publish/subscribe hub: the agent emits events and the UI listens to them. */
export class AgentEventStream {
  private readonly listeners = new Set<AgentRuntimeEventListener>();

  /** Registers a listener and returns a function that removes it again. */
  subscribe(listener: AgentRuntimeEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Stamps the event with the current time (unless it has one) and sends it to every listener. */
  emit(event: Omit<AgentRuntimeEvent, 'timestamp'> & { timestamp?: number }): AgentRuntimeEvent {
    const value = { ...event, timestamp: event.timestamp ?? Date.now() } as AgentRuntimeEvent;
    for (const listener of [...this.listeners]) listener(value);
    return value;
  }

  /** Removes every listener. */
  clear(): void {
    this.listeners.clear();
  }
}

/** Holds the agent's current checklist and announces every change to it. */
export class TodoState<T extends AgentTodo = AgentTodo> {
  private items: T[] = [];

  constructor(private readonly events?: AgentEventStream) {}

  /** Replaces the whole checklist after checking it is valid. */
  set(items: readonly T[]): void {
    validateTodos(items);
    this.items = items.map((item) => ({ ...item }));
    this.events?.emit({ type: 'todos.changed', todos: this.list() });
  }

  /** Returns a copy of the checklist, so callers cannot change the stored items. */
  list(): T[] {
    return this.items.map((item) => ({ ...item }));
  }

  /** Empties the checklist. */
  clear(): void {
    this.items = [];
    this.events?.emit({ type: 'todos.changed', todos: [] });
  }
}

/** The two answers a user can give to an approval request. */
type ApprovalDecision = 'approved' | 'rejected';

/** Tracks approval requests and lets code pause until the user approves or rejects one. */
export class ApprovalState {
  private readonly requests = new Map<string, ApprovalRequest>();
  /** Callbacks waiting for a decision on each request id. */
  private readonly waiters = new Map<string, Set<(decision: ApprovalDecision | Error) => void>>();

  constructor(private readonly events?: AgentEventStream) {}

  /** Creates a new pending approval request and announces it. */
  request<T>(kind: string, payload: T, id = createId()): ApprovalRequest<T> {
    const request: ApprovalRequest<T> = {
      id,
      kind,
      payload,
      status: 'pending',
      createdAt: Date.now()
    };
    this.requests.set(id, request as ApprovalRequest);
    this.events?.emit({ type: 'approval.requested', approval: cloneApproval(request) });
    return cloneApproval(request);
  }

  /** Looks up one request by id and returns a copy of it. */
  get<T = unknown>(id: string): ApprovalRequest<T> | undefined {
    const request = this.requests.get(id);
    return request ? cloneApproval(request as ApprovalRequest<T>) : undefined;
  }

  /** Returns copies of every request made so far. */
  list(): ApprovalRequest[] {
    return [...this.requests.values()].map(cloneApproval);
  }

  /** Marks a pending request as approved; returns false if it was not pending. */
  approve(id: string): boolean {
    return this.decide(id, 'approved');
  }

  /** Marks a pending request as rejected; returns false if it was not pending. */
  reject(id: string): boolean {
    return this.decide(id, 'rejected');
  }

  /** Cancels every pending request (or only those of one kind) and wakes anyone waiting with an error. */
  cancelPending(kind?: string): void {
    for (const request of this.requests.values()) {
      if (request.status !== 'pending' || (kind && request.kind !== kind)) continue;
      request.status = 'cancelled';
      request.decidedAt = Date.now();
      for (const waiter of this.waiters.get(request.id) ?? []) waiter(new Error('Approval request was cancelled.'));
      this.waiters.delete(request.id);
      this.events?.emit({ type: 'approval.cancelled', approval: cloneApproval(request) });
    }
  }

  /** Returns a promise that settles once the user decides, the request is cancelled, or the run is aborted. */
  waitForDecision(id: string, signal?: AbortSignal): Promise<ApprovalDecision> {
    // Answer immediately when the request is unknown, already decided, or the run was cancelled.
    const existing = this.requests.get(id);
    if (!existing) return Promise.reject(new Error(`Unknown approval request: ${id}`));
    if (existing.status === 'approved' || existing.status === 'rejected') return Promise.resolve(existing.status);
    if (existing.status === 'cancelled') return Promise.reject(new Error('Approval request was cancelled.'));
    if (signal?.aborted) return Promise.reject(abortError());

    // Otherwise park a callback that decide() or cancelPending() will call later.
    return new Promise<ApprovalDecision>((resolve, reject) => {
      let wrapped: (decision: ApprovalDecision | Error) => void;
      const onAbort = () => {
        removeWaiter(this.waiters, id, wrapped);
        reject(abortError());
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      wrapped = (decision: ApprovalDecision | Error) => {
        signal?.removeEventListener('abort', onAbort);
        if (decision instanceof Error) reject(decision);
        else resolve(decision);
      };
      const waiters = this.waiters.get(id) ?? new Set<(decision: ApprovalDecision | Error) => void>();
      waiters.add(wrapped);
      this.waiters.set(id, waiters);
    });
  }

  /** Records the decision on a pending request, wakes its waiters, and announces it. */
  private decide(id: string, decision: ApprovalDecision): boolean {
    const request = this.requests.get(id);
    if (!request || request.status !== 'pending') return false;
    request.status = decision;
    request.decidedAt = Date.now();
    const waiters = this.waiters.get(id);
    this.waiters.delete(id);
    for (const waiter of waiters ?? []) waiter(decision);
    this.events?.emit({ type: `approval.${decision}`, approval: cloneApproval(request) });
    return true;
  }
}

/** Holds the current plan and routes its approval through ApprovalState. */
export class PlanState<T extends AgentPlan = AgentPlan> {
  private current?: T;

  constructor(
    private readonly approvals = new ApprovalState(),
    private readonly events?: AgentEventStream
  ) {}

  /** Creates a new pending plan from the step texts and asks the user to approve it. */
  propose(stepTexts: readonly string[], reason?: string): T {
    const steps = stepTexts.map((text, index) => ({ id: String(index + 1), text: String(text).trim() }));
    if (!steps.length || steps.some((step) => !step.text)) throw new Error('A plan requires at least one non-empty step.');
    const plan = {
      id: createId(),
      steps,
      reason,
      status: 'pending',
      revision: (this.current?.revision ?? 0) + 1,
      createdAt: Date.now()
    } as T;
    this.current = plan;
    this.approvals.request('plan', this.snapshot(plan), plan.id);
    this.events?.emit({ type: 'plan.changed', plan: this.snapshot(plan) });
    return plan;
  }

  /** Returns the current plan, if there is one. */
  get(): T | undefined {
    return this.current;
  }

  /** Drops the current plan and cancels its pending approval. */
  reset(): void {
    this.approvals.cancelPending('plan');
    this.current = undefined;
    this.events?.emit({ type: 'plan.changed', plan: undefined });
  }

  /** Approves the current pending plan. */
  approve(): void {
    this.decide('approved');
  }

  /** Rejects the current pending plan. */
  reject(): void {
    this.decide('rejected');
  }

  /** Waits until the user approves or rejects the plan with this id. */
  waitForDecision(planId: string, signal?: AbortSignal): Promise<ApprovalDecision> {
    return this.approvals.waitForDecision(planId, signal);
  }

  /** Applies a decision to the current plan, but only while it is still pending. */
  private decide(decision: ApprovalDecision): void {
    if (!this.current || this.current.status !== 'pending') return;
    const accepted = decision === 'approved'
      ? this.approvals.approve(this.current.id)
      : this.approvals.reject(this.current.id);
    if (!accepted) return;
    this.current.status = decision;
    this.events?.emit({ type: 'plan.changed', plan: this.snapshot(this.current) });
  }

  /** Copies a plan and its steps so events never expose the stored object. */
  private snapshot(plan: T): T {
    return { ...plan, steps: plan.steps.map((step) => ({ ...step })) };
  }
}

/** Everything a single run receives: its id, cancel signal, messages, and the shared session state. */
export interface AgentRunContext<M extends AgentMessage = AgentMessage> {
  runId: string;
  signal?: AbortSignal;
  messages: M[];
  events: AgentEventStream;
  todos: TodoState;
  plans: PlanState;
  approvals: ApprovalState;
}

/** One conversation: its messages, checklist, plan, approvals, and at most one active run. */
export class AgentSession<M extends AgentMessage = AgentMessage> {
  readonly events: AgentEventStream;
  readonly approvals: ApprovalState;
  readonly todos: TodoState;
  readonly plans: PlanState;
  private messageState: M[] = [];
  private activeRunId?: string;

  /** Uses the parts passed in, or creates fresh ones that all share one event stream. */
  constructor(options: {
    events?: AgentEventStream;
    approvals?: ApprovalState;
    todos?: TodoState;
    plans?: PlanState;
    messages?: readonly M[];
  } = {}) {
    this.events = options.events ?? new AgentEventStream();
    this.approvals = options.approvals ?? new ApprovalState(this.events);
    this.todos = options.todos ?? new TodoState(this.events);
    this.plans = options.plans ?? new PlanState(this.approvals, this.events);
    this.replaceMessages(options.messages ?? []);
  }

  /** True while a run is in progress. */
  get isBusy(): boolean {
    return Boolean(this.activeRunId);
  }

  /** The session's message history. */
  get messages(): M[] {
    return this.messageState;
  }

  /** Swaps in a whole new message history (for example when loading a saved chat). */
  replaceMessages(messages: readonly M[]): void {
    this.messageState = messages.map((message) => ({ ...message }));
    this.events.emit({ type: 'messages.changed', messages: this.snapshotMessages() });
  }

  /** Appends one message to the history and announces it. */
  addMessage(message: M): void {
    this.messageState.push({ ...message });
    this.events.emit({ type: 'message.added', message: { ...message } });
  }

  /** Wipes messages, checklist, plan, and pending approvals; not allowed during a run. */
  clear(): void {
    if (this.isBusy) throw new Error('Cannot clear an agent session while a run is active.');
    this.messageState = [];
    this.todos.clear();
    this.plans.reset();
    this.approvals.cancelPending();
    this.events.emit({ type: 'session.cleared' });
  }

  /** Runs the given work as this session's single active run and reports how it ended. */
  async run<T>(executor: (context: AgentRunContext<M>) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.activeRunId) throw new Error('Agent session is already running.');
    if (signal?.aborted) throw abortError();
    const runId = createId();
    this.activeRunId = runId;
    this.events.emit({ type: 'run.started', runId });
    try {
      const result = await executor({
        runId,
        signal,
        messages: this.snapshotMessages(),
        events: this.events,
        todos: this.todos,
        plans: this.plans,
        approvals: this.approvals
      });
      this.events.emit({ type: 'run.completed', runId, result });
      return result;
    } catch (error) {
      this.events.emit({ type: signal?.aborted ? 'run.cancelled' : 'run.failed', runId, error: messageOf(error) });
      throw error;
    } finally {
      this.activeRunId = undefined;
    }
  }

  /** Copies the message list so a run cannot change the stored history. */
  private snapshotMessages(): M[] {
    return this.messageState.map((message) => ({ ...message }));
  }
}

/** Rejects a checklist that is too long, has blank or duplicate ids, or uses an unknown status. */
function validateTodos(items: readonly AgentTodo[]): void {
  if (items.length > 100) throw new Error('A todo list cannot contain more than 100 items.');
  const ids = new Set<string>();
  for (const item of items) {
    if (!item.id?.trim() || !item.content?.trim()) throw new Error('Every todo requires an id and content.');
    if (!['pending', 'in_progress', 'completed'].includes(item.status)) throw new Error(`Invalid todo status: ${item.status}`);
    if (ids.has(item.id)) throw new Error(`Duplicate todo id: ${item.id}`);
    ids.add(item.id);
  }
}

/** Makes a shallow copy of an approval request. */
function cloneApproval<T>(request: ApprovalRequest<T>): ApprovalRequest<T> {
  return { ...request };
}

/** Removes one waiting callback and deletes the id's entry when none are left. */
function removeWaiter(
  waiters: Map<string, Set<(decision: ApprovalDecision | Error) => void>>,
  id: string,
  waiter: (decision: ApprovalDecision | Error) => void
): void {
  const values = waiters.get(id);
  values?.delete(waiter);
  if (!values?.size) waiters.delete(id);
}

/** Creates a unique id, using crypto.randomUUID when it is available. */
function createId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  return `vectra-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/** Builds the error thrown when a run is cancelled. */
function abortError(): Error {
  const error = new Error('Agent run cancelled.');
  error.name = 'AbortError';
  return error;
}

/** Gets a readable message out of any thrown value. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
