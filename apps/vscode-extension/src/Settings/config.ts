import * as vscode from 'vscode';
import * as path from 'node:path';
import { PermissionMode, ProviderId } from '../SharedUtilities/types';

/** Prefix of every Vectra setting in VS Code, e.g. "vectra.model". */
const SECTION = 'vectra';

/** Where a local model runs: let Vectra decide, force the graphics card, or force the processor. */
export type DeviceMode = 'auto' | 'gpu' | 'cpu';
/** Colour scheme of the chat view: follow VS Code, or a fixed gray-and-white look. */
export type ThemeMode = 'auto' | 'grayWhite';
/** Which agent engine runs tasks: the full one ("deepagents") or the compact one ("vectra"). */
export type AgentHarness = 'deepagents' | 'vectra';

/** All of Vectra's settings, read once into a single object with defaults filled in. */
export interface AgentConfiguration {
  // Which model to use and how much the agent may do without asking.
  permissionMode: PermissionMode;
  provider: ProviderId;
  model: string;
  agentHarness: AgentHarness;
  // Where local model files live on disk.
  localModelPath: string;
  localModelDirectory: string;
  modelsDirectory: string;
  // How the local llama.cpp server is started and tuned.
  llamaCppServerPath: string;
  llamaCppPort: number;
  llamaCppContextSize: number;
  llamaCppLoadTimeoutSeconds: number;
  /** Minutes without a request before the local model is unloaded; 0 keeps it loaded. */
  llamaCppIdleUnloadMinutes: number;
  /** How much of the model to place on the graphics card: "auto" or a number of layers. */
  llamaCppGpuLayers: string;
  /** Processor threads to use; 0 lets llama.cpp choose. */
  llamaCppThreads: number;
  llamaCppThreadProfile: 'auto' | 'performance' | 'efficiency';
  /** How a model is divided when more than one graphics card is used. */
  llamaCppSplitMode: 'none' | 'layer' | 'row' | 'tensor';
  llamaCppCpuMoe: boolean;
  /** Load the whole model into memory instead of reading it from disk as needed. */
  llamaCppNoMmap: boolean;
  /** Path to the extra file that lets a local model understand images. */
  llamaCppMmprojPath: string;
  llamaCppExtraArgs: string[];
  deviceMode: DeviceMode;
  theme: ThemeMode;
  // Server addresses for the other providers.
  ollamaBaseUrl: string;
  ollamaContextSize: number;
  openaiCompatibleBaseUrl: string;
  /** Accept HTTPS servers whose security certificate cannot be verified (self-signed). */
  openaiCompatibleAllowInsecureTls: boolean;
  openaiBaseUrl: string;
  anthropicBaseUrl: string;
  geminiBaseUrl: string;
  // Limits and switches for how the agent works.
  maxAgentSteps: number;
  /** Whole-request wall-clock budget shared by orchestration, retries, and delegation. */
  maxAgentRunSeconds: number;
  /** 0 keeps the harness default, derived from maxAgentSteps. */
  deepAgentRecursionLimit: number;
  maxSubagentSteps: number;
  maxConcurrentSubagents: number;
  /** Give each helper agent its own copy of the project (a git worktree) to work in. */
  agentWorktrees: boolean;
  /** Let the agent hand parts of a task to helper agents without being asked. */
  autoDelegate: boolean;
  validateWork: boolean;
  /** Show proposed changes inside the file itself for review. */
  inlineReview: boolean;
  /** Offer code suggestions while the user types. */
  inlineSuggestions: boolean;
  inlineSuggestionModel: string;
  /** How much text may be sent per request, in tokens: the user's ceiling. */
  contextTokens: number;
  /** Largest attachment, in megabytes. */
  maxUploadMegabytes: number;
  maxFileBytes: number;
  maxContextCharacters: number;
  /** How long to wait for a reply from a model running on this computer. */
  localRequestTimeoutSeconds: number;
  /** File pattern for folders the agent skips, such as node_modules and build output. */
  excludeGlob: string;
  supportDeveloperUrl: string;
  /** Include the editor's reported errors and warnings in what the model sees. */
  showDiagnosticsInContext: boolean;
  allowSensitiveFiles: boolean;
}

/** Reads every Vectra setting from VS Code, applying defaults and tidying values (trimming, limits). */
export function getConfig(): AgentConfiguration {
  const c = vscode.workspace.getConfiguration(SECTION);
  return {
    permissionMode: c.get<PermissionMode>('permissionMode', 'ask'),
    provider: c.get<ProviderId>('provider', 'llamaCpp'),
    model: c.get<string>('model', '').trim(),
    // The setting reads "agent" / "compact"; the older "deepagents" / "vectra" values still work.
    agentHarness: ['compact', 'vectra'].includes(c.get<string>('agentHarness', 'agent')) ? 'vectra' : 'deepagents',
    localModelPath: c.get<string>('localModelPath', '').trim(),
    localModelDirectory: c.get<string>('localModelDirectory', '').trim(),
    modelsDirectory: c.get<string>('modelsDirectory', '').trim(),
    llamaCppServerPath: c.get<string>('llamaCppServerPath', '').trim(),
    llamaCppPort: c.get<number>('llamaCppPort', 8080),
    llamaCppContextSize: c.get<number>('llamaCppContextSize', 8192),
    llamaCppLoadTimeoutSeconds: c.get<number>('llamaCppLoadTimeoutSeconds', 3600),
    llamaCppIdleUnloadMinutes: c.get<number>('llamaCppIdleUnloadMinutes', 0),
    llamaCppGpuLayers: c.get<string>('llamaCppGpuLayers', 'auto').trim() || 'auto',
    llamaCppThreads: c.get<number>('llamaCppThreads', 0),
    llamaCppThreadProfile: c.get<AgentConfiguration['llamaCppThreadProfile']>('llamaCppThreadProfile', 'auto'),
    llamaCppSplitMode: c.get<AgentConfiguration['llamaCppSplitMode']>('llamaCppSplitMode', 'layer'),
    llamaCppCpuMoe: c.get<boolean>('llamaCppCpuMoe', false),
    llamaCppNoMmap: c.get<boolean>('llamaCppNoMmap', false),
    llamaCppMmprojPath: c.get<string>('llamaCppMmprojPath', '').trim(),
    llamaCppExtraArgs: c.get<string[]>('llamaCppExtraArgs', []),
    deviceMode: c.get<DeviceMode>('deviceMode', 'auto'),
    theme: c.get<ThemeMode>('theme', 'auto'),
    // Server addresses have any trailing slash removed so paths can be added safely.
    ollamaBaseUrl: trim(c.get<string>('ollamaBaseUrl', 'http://localhost:11434')),
    ollamaContextSize: c.get<number>('ollamaContextSize', 8192),
    openaiCompatibleBaseUrl: trim(c.get<string>('openaiCompatibleBaseUrl', 'http://localhost:1234/v1')),
    openaiCompatibleAllowInsecureTls: c.get<boolean>('openaiCompatibleAllowInsecureTls', false),
    openaiBaseUrl: trim(c.get<string>('openaiBaseUrl', 'https://api.openai.com/v1')),
    anthropicBaseUrl: trim(c.get<string>('anthropicBaseUrl', 'https://api.anthropic.com/v1')),
    geminiBaseUrl: trim(c.get<string>('geminiBaseUrl', 'https://generativelanguage.googleapis.com/v1beta')),
    maxAgentSteps: c.get<number>('maxAgentSteps', 12),
    maxAgentRunSeconds: c.get<number>('maxAgentRunSeconds', 300),
    deepAgentRecursionLimit: c.get<number>('deepAgentRecursionLimit', 120),
    maxSubagentSteps: c.get<number>('maxSubagentSteps', 6),
    maxConcurrentSubagents: c.get<number>('maxConcurrentSubagents', 2),
    agentWorktrees: c.get<boolean>('agentWorktrees', true),
    autoDelegate: c.get<boolean>('autoDelegate', true),
    validateWork: c.get<boolean>('validateWork', true),
    inlineReview: c.get<boolean>('inlineReview', true),
    inlineSuggestions: c.get<boolean>('inlineSuggestions', true),
    inlineSuggestionModel: c.get<string>('inlineSuggestionModel', '').trim(),
    // These two are rounded down and kept inside a safe range; an invalid value falls back to the default.
    contextTokens: Math.min(2_000_000, Math.max(2_000, Math.floor(c.get<number>('contextTokens', 200_000)) || 200_000)),
    maxUploadMegabytes: Math.min(150, Math.max(1, Math.floor(c.get<number>('maxUploadMegabytes', 30)) || 30)),
    maxFileBytes: c.get<number>('maxFileBytes', 1_000_000),
    maxContextCharacters: c.get<number>('maxContextCharacters', 180_000),
    localRequestTimeoutSeconds: c.get<number>('localRequestTimeoutSeconds', 3600),
    excludeGlob: c.get<string>('excludeGlob', '**/{node_modules,.git,dist,build,out,.next,.venv,venv,__pycache__,coverage}/**'),
    supportDeveloperUrl: c.get<string>('supportDeveloperUrl', 'https://github.com/Laudarisd/vectra'),
    showDiagnosticsInContext: c.get<boolean>('showDiagnosticsInContext', true),
    allowSensitiveFiles: c.get<boolean>('allowSensitiveFiles', false)
  };
}

/** Saves the chosen provider for all projects. The `update...` functions below each save one setting. */
export async function updateProvider(value: ProviderId): Promise<void> {
  await vscode.workspace.getConfiguration(SECTION).update('provider', value, vscode.ConfigurationTarget.Global);
}
/** Saves whether the agent must ask before changing things, for this project only when one is open. */
export async function updatePermissionMode(value: PermissionMode): Promise<void> {
  // Keep elevated permission scoped to this workspace instead of silently
  // carrying it into unrelated projects.
  // With no folder open there is no workspace settings file to write to.
  const target = vscode.workspace.workspaceFolders?.length
    ? vscode.ConfigurationTarget.Workspace
    : vscode.ConfigurationTarget.Global;
  await vscode.workspace.getConfiguration(SECTION).update('permissionMode', value, target);
}
/** Saves the CPU/GPU choice for local models. */
export async function updateDeviceMode(value: DeviceMode): Promise<void> {
  await vscode.workspace.getConfiguration(SECTION).update('deviceMode', value, vscode.ConfigurationTarget.Global);
}
/** Saves the chat view's colour scheme. */
export async function updateTheme(value: ThemeMode): Promise<void> {
  await vscode.workspace.getConfiguration(SECTION).update('theme', value, vscode.ConfigurationTarget.Global);
}
/** Saves which model to use. */
export async function updateModel(value: string): Promise<void> {
  await vscode.workspace.getConfiguration(SECTION).update('model', value, vscode.ConfigurationTarget.Global);
}
/**
 * Selecting a model must not silently narrow the folder Vectra scans. Picking
 * D:\models\org\repo\x.gguf while D:\models is the saved scan root would otherwise
 * leave detection looking at one leaf directory forever, so an existing root that
 * still contains the model is kept as-is.
 */
export async function updateLocalModel(value: string): Promise<void> {
  const config = vscode.workspace.getConfiguration(SECTION);
  await config.update('localModelPath', value, vscode.ConfigurationTarget.Global);
  const saved = config.get<string>('localModelDirectory', '').trim();
  if (!saved || !containsPath(saved, value)) {
    await config.update('localModelDirectory', path.dirname(value), vscode.ConfigurationTarget.Global);
  }
}

/** True when `directory` is `filePath`'s own folder or one of its ancestors. */
function containsPath(directory: string, filePath: string): boolean {
  const relative = path.relative(path.resolve(directory), path.resolve(path.dirname(filePath)));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}
/** Saves the folder that is scanned for local model files. */
export async function updateLocalModelDirectory(value: string): Promise<void> {
  await vscode.workspace.getConfiguration(SECTION).update('localModelDirectory', value, vscode.ConfigurationTarget.Global);
}
/** Saves the `modelsDirectory` setting (a second folder setting for model files). */
export async function updateModelsDirectory(value: string): Promise<void> {
  await vscode.workspace.getConfiguration(SECTION).update('modelsDirectory', value, vscode.ConfigurationTarget.Global);
}
/** Saves the address of the OpenAI-compatible server. */
export async function updateOpenAICompatibleBaseUrl(value: string): Promise<void> {
  await vscode.workspace.getConfiguration(SECTION).update('openaiCompatibleBaseUrl', value, vscode.ConfigurationTarget.Global);
}
/** Saves whether that server may use a certificate that cannot be verified. */
export async function updateOpenAICompatibleAllowInsecureTls(value: boolean): Promise<void> {
  await vscode.workspace.getConfiguration(SECTION).update('openaiCompatibleAllowInsecureTls', value, vscode.ConfigurationTarget.Global);
}
/** Saves the limit on how much text may be sent per request. */
export async function updateContextTokens(value: number): Promise<void> {
  await vscode.workspace.getConfiguration(SECTION).update('contextTokens', value, vscode.ConfigurationTarget.Global);
}
/** Saves the largest attachment size allowed. */
export async function updateMaxUploadMegabytes(value: number): Promise<void> {
  await vscode.workspace.getConfiguration(SECTION).update('maxUploadMegabytes', value, vscode.ConfigurationTarget.Global);
}
/** Saves the network port the local llama.cpp server listens on. */
export async function updateLlamaPort(value: number): Promise<void> {
  await vscode.workspace.getConfiguration(SECTION).update('llamaCppPort', value, vscode.ConfigurationTarget.Global);
}
/** Saves where the llama.cpp server program is installed. */
export async function updateLlamaServerPath(value: string): Promise<void> {
  await vscode.workspace.getConfiguration(SECTION).update('llamaCppServerPath', value, vscode.ConfigurationTarget.Global);
}
/** Saves the path to the extra file that lets a local model understand images. */
export async function updateLlamaMmprojPath(value: string): Promise<void> {
  await vscode.workspace.getConfiguration(SECTION).update('llamaCppMmprojPath', value, vscode.ConfigurationTarget.Global);
}

/** Removes trailing slashes from a server address. */
function trim(value: string): string { return value.replace(/\/+$/, ''); }
