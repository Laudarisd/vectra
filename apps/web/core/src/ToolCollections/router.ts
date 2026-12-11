import type { AgentEventStream } from '../index';

/** A function that carries out one kind of tool action and returns its result. */
export type ToolHandler<TAction, TContext, TResult> = (action: TAction, context: TContext) => Promise<TResult> | TResult;

/** Sends each tool action to the handler registered for its type, emitting start and finish events. */
export class AgentToolRouter<TAction, TContext, TResult> {
  private readonly handlers = new Map<string, ToolHandler<TAction, TContext, TResult>>();
  private fallback?: ToolHandler<TAction, TContext, TResult>;

  /** `typeOf` tells the router how to read the type out of an action. */
  constructor(
    private readonly typeOf: (action: TAction) => string,
    private readonly events?: AgentEventStream
  ) {}

  /** Adds the handler for one action type; registering the same type twice is an error. */
  register(type: string, handler: ToolHandler<TAction, TContext, TResult>): this {
    if (!type.trim()) throw new Error('Tool type cannot be empty.');
    if (this.handlers.has(type)) throw new Error(`Tool already registered: ${type}`);
    this.handlers.set(type, handler);
    return this;
  }

  /** Sets the handler used when no specific handler matches. */
  registerFallback(handler: ToolHandler<TAction, TContext, TResult>): this {
    this.fallback = handler;
    return this;
  }

  /** Returns the registered action types in alphabetical order. */
  list(): string[] { return [...this.handlers.keys()].sort(); }

  /** Runs the matching handler and reports whether it started, completed, or failed. */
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

/** Gets a readable message out of any thrown value. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
