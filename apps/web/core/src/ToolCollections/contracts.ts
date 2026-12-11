import type { z } from 'zod';

/** What a tool can affect: read data, change files, run commands, use the network, or coordinate work. */
export type VectraToolRisk = 'read' | 'write' | 'execute' | 'network' | 'coordination';
/** Which host offers a tool: the VS Code extension, the web app, or both. */
export type VectraToolSurface = 'extension' | 'web' | 'all';

/** The catalog description of one tool: its name, labels, risk level, and where it is available. */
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

/** A runnable tool the agent can call: a name, a description, an input schema, and the code to run. */
export interface VectraDeepTool<TContext = unknown> {
  name: string;
  description: string;
  schema?: z.ZodType<Record<string, unknown>>;
  execute(input: Record<string, unknown>, context: TContext): Promise<unknown> | unknown;
}

/** The host function that actually carries out a named tool with the given input. */
export type VectraHostToolExecutor<TContext> = (
  toolName: string,
  input: Record<string, unknown>,
  context: TContext
) => Promise<unknown> | unknown;
