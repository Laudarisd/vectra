import type { AgentEventStream } from '../AgentManagement/AgentSession';

/** A function that runs one tool action and returns its result. */
export type ToolHandler<TAction, TContext, TResult> = (action: TAction, context: TContext) => Promise<TResult> | TResult;

/** Sends each action to the handler registered for its type and reports what happened as events. */
export class AgentToolRouter<TAction, TContext, TResult> {
  /** Handlers stored by the action type they run. */
  private readonly handlers = new Map<string, ToolHandler<TAction, TContext, TResult>>();
  /** Used when no handler is registered for an action's type. */
  private fallback?: ToolHandler<TAction, TContext, TResult>;

  /** Takes a function that reads an action's type, and an optional event stream to report to. */
  constructor(
    private readonly typeOf: (action: TAction) => string,
    private readonly events?: AgentEventStream
  ) {}

  /** Adds the handler for one action type; each type can be registered only once. */
  register(type: string, handler: ToolHandler<TAction, TContext, TResult>): this {
    if (!type.trim()) throw new Error('Tool type cannot be empty.');
    if (this.handlers.has(type)) throw new Error(`Tool already registered: ${type}`);
    this.handlers.set(type, handler);
    return this;
  }

  /** Sets the handler used for any type that has no handler of its own. */
  registerFallback(handler: ToolHandler<TAction, TContext, TResult>): this {
    this.fallback = handler;
    return this;
  }

  /** Returns the registered action types in alphabetical order. */
  list(): string[] { return [...this.handlers.keys()].sort(); }

  /** Runs the matching handler and emits started, completed or failed events around it. */
  async execute(action: TAction, context: TContext, runId?: string): Promise<TResult> {
    const type = this.typeOf(action);
    const handler = this.handlers.get(type) ?? this.fallback;
    if (!handler) throw new Error(`Unknown agent tool: ${type}`);
    this.events?.emit({ type: 'tool.started', runId, tool: type, action });
    try {
      const result = await handler(action, context);
      this.events?.emit({ type: 'tool.completed', runId, tool: type, result });
      return result;
    } catch (error) {
      this.events?.emit({ type: 'tool.failed', runId, tool: type, error: messageOf(error) });
      throw error;
    }
  }
}

/** Returns an error's message, or the value as text when it is not an Error. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
