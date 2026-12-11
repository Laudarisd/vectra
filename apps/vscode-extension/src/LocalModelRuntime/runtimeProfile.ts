export type LlamaRuntimeMode = 'gpu-resident' | 'hybrid' | 'cpu';
/** How many CPU threads to claim: a balanced default, as many as possible, or as few as sensible. */
export type LlamaThreadProfile = 'auto' | 'performance' | 'efficiency';

/** The hardware facts needed to choose llama-server settings. */
export interface RuntimeHardwareSnapshot {
  gpus: Array<{ name?: string; vramMiB?: number }>;
  maxVramMiB?: number;
  cpuCores: number;
  /** Performance-core count on hybrid CPUs (Apple Silicon); undefined when the split is unknown. */
  performanceCores?: number;
  efficiencyCores?: number;
  totalRamMiB: number;
  platform: string;
}

/** Everything that goes into the decision: hardware, model size, user settings, and supported flags. */
export interface LlamaRuntimeProfileInput {
  hardware: RuntimeHardwareSnapshot;
  modelBytes: number;
  requestedContextSize: number;
  deviceMode: 'auto' | 'gpu' | 'cpu';
  gpuLayers: string;
  splitMode: string;
  cpuMoe: boolean;
  noMmap: boolean;
  supportedFlags: ReadonlySet<string>;
  /** User override for CPU thread count; 0/undefined defers to threadProfile. Always wins when positive. */
  cpuThreads?: number;
  /** How aggressively to claim CPU threads when cpuThreads is not set. Defaults to 'auto'. */
  threadProfile?: LlamaThreadProfile;
}

/** The result: the run mode, context size, llama-server arguments, and a one-line summary for the log. */
export interface LlamaRuntimeProfile {
  mode: LlamaRuntimeMode;
  contextSize: number;
  args: string[];
  summary: string;
}

/** Bytes in one gibibyte, for converting file sizes to GiB. */
const GIB = 1024 * 1024 * 1024;

/** Shared adaptive policy used by the VS Code and Node.js llama.cpp hosts. */
export function buildLlamaRuntimeProfile(input: LlamaRuntimeProfileInput): LlamaRuntimeProfile {
  // Pick the mode: the model stays fully on the GPU only when it fits in about 78% of the GPU's memory.
  const modelGiB = input.modelBytes / GIB;
  const vramGiB = (input.hardware.maxVramMiB ?? 0) / 1024;
  const ramGiB = input.hardware.totalRamMiB / 1024;
  const hasGpu = input.deviceMode !== 'cpu' && input.hardware.gpus.length > 0;
  const resident = hasGpu && vramGiB > 0 && modelGiB <= vramGiB * 0.78;
  const mode: LlamaRuntimeMode = resident ? 'gpu-resident' : hasGpu ? 'hybrid' : 'cpu';
  // Ask the shared memory policy for context size, thread count and batch sizes.
  const memory = planLocalModelMemory({
    hardware: input.hardware,
    modelBytes: input.modelBytes,
    requestedContextSize: input.requestedContextSize,
    residentOnGpu: resident,
    explicitThreads: input.cpuThreads,
    threadProfile: input.threadProfile
  });
  const { contextSize, threads } = memory;
  // Build the command-line arguments; add() skips any flag this llama-server build does not support.
  const args = ['-c', String(contextSize), '-t', String(threads), '-tb', String(threads)];

  add(args, input.supportedFlags, '--fit', 'on');
  args.push('--gpu-layers', input.deviceMode === 'cpu' ? '0' : input.gpuLayers);
  args.push('--split-mode', input.splitMode);
  add(args, input.supportedFlags, '--flash-attn', 'auto');
  add(args, input.supportedFlags, '--parallel', '1');
  add(args, input.supportedFlags, '--batch-size', String(memory.batchSize));
  add(args, input.supportedFlags, '--ubatch-size', String(memory.microBatchSize));
  add(args, input.supportedFlags, '--cache-prompt');
  add(args, input.supportedFlags, '--cache-reuse', '256');
  // llama-server keeps up to 8 GiB of old prompts in RAM by default; cap it.
  add(args, input.supportedFlags, '--cache-ram', memory.pressure === 'high' ? '256' : '1024');
  // Idle worker threads sleep instead of busy-waiting, which is what keeps a laptop hot between tokens.
  add(args, input.supportedFlags, '--poll', '0');
  add(args, input.supportedFlags, '--jinja');
  add(args, input.supportedFlags, '--spec-type', 'ngram-cache');
  add(args, input.supportedFlags, '--metrics');

  // Store the conversation cache in a compact format, then apply the user's optional switches.
  add(args, input.supportedFlags, '--cache-type-k', memory.cacheType);
  add(args, input.supportedFlags, '--cache-type-v', memory.cacheType);
  if (input.cpuMoe && input.supportedFlags.has('--cpu-moe')) args.push('--cpu-moe');
  if (input.noMmap) args.push('--no-mmap');

  return {
    mode,
    contextSize,
    args,
    summary: `${mode}; ${memory.pressure} memory pressure; model ${modelGiB.toFixed(1)} GiB, usable memory ${(memory.usableMemoryMiB / 1024).toFixed(1)} GiB, VRAM ${vramGiB.toFixed(1)} GiB, RAM ${ramGiB.toFixed(1)} GiB, context ${contextSize}, threads ${threads}`
  };
}

/**
 * llama-server's own default (-1) claims every logical core for both prompt
 * processing and generation, which is what pegs CPU and heats up the machine
 * on any local run regardless of model size -- Vectra never leaves this unset.
 *
 * 'auto' uses about two thirds of the performance cores on hybrid CPUs (Apple
 * Silicon). This gives up a little peak throughput to reduce sustained power,
 * while leaving the remaining P-cores and all E-cores free for the OS/editor.
 * On non-hybrid CPUs, where that split is unknown, it falls back to leaving
 * two logical cores free. 'performance'/'efficiency' are explicit, opt-in
 * trade-offs for machines this heuristic doesn't fit well.
 */
export function parseLlamaServerFlags(help: string): Set<string> {
  return new Set(help.match(/--[a-z][a-z0-9-]*/gi) ?? []);
}

/** Appends a flag (and its value, if any) to the argument list, but only when llama-server supports it. */
function add(args: string[], supported: ReadonlySet<string>, flag: string, value?: string): void {
  if (!supported.has(flag)) return;
  args.push(flag);
  if (value !== undefined) args.push(value);
}
import { planLocalModelMemory } from '../MemoryManagement/LocalModelMemoryPolicy';
