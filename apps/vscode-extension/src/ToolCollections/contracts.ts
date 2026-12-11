import type { z } from 'zod';

/** What kind of effect a tool can have, used to decide which checks and approvals it needs. */
export type VectraToolRisk = 'read' | 'write' | 'execute' | 'network' | 'coordination';
/** Where a tool is offered: the VS Code extension, the web app, or both. */
export type VectraToolSurface = 'extension' | 'web' | 'all';

/** Descriptive metadata for one tool: its name, label, description, risk and surface. */
export interface VectraToolDefinition<TName extends string = string> {
  name: TName;
  /** Human vocabulary indexed by model-driven discovery; aliases do not create duplicate tools. */
  aliases?: readonly string[];
  /** Friendly label for settings, logs, capability lists, and review UI. */
  displayName: string;
  description: string;
  risk: VectraToolRisk;
  surface: VectraToolSurface;
}

/** A runnable tool: its name, description, optional input schema and the function to call. */
export interface VectraDeepTool<TContext = unknown> {
  name: string;
  description: string;
  schema?: z.ZodType<Record<string, unknown>>;
  execute(input: Record<string, unknown>, context: TContext): Promise<unknown> | unknown;
}

/** A host function that runs any tool by its name with the given input. */
export type VectraHostToolExecutor<TContext> = (
  toolName: string,
  input: Record<string, unknown>,
  context: TContext
) => Promise<unknown> | unknown;
