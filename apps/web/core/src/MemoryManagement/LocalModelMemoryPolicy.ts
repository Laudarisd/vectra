export interface LocalMemoryHardware {
  maxVramMiB?: number;
  cpuCores: number;
  performanceCores?: number;
  totalRamMiB: number;
}

/** The memory-safe settings chosen for running one local model. */
export interface LocalModelMemoryPlan {
  usableMemoryMiB: number;
  contextSize: number;
  threads: number;
  batchSize: number;
  microBatchSize: number;
  cacheType: 'q8_0';
  pressure: 'low' | 'balanced' | 'high';
}

/** Number of bytes in one mebibyte. */
const MIB = 1024 * 1024;

/** Picks context size, thread count, and batch sizes that fit the model into this machine's memory. */
export function planLocalModelMemory(input: {
  hardware: LocalMemoryHardware;
  modelBytes: number;
  requestedContextSize: number;
  residentOnGpu: boolean;
  explicitThreads?: number;
  threadProfile?: 'auto' | 'performance' | 'efficiency';
}): LocalModelMemoryPlan {
  const { hardware } = input;
  // Work out how much memory the model may use after leaving a reserve for the OS.
  const modelMiB = input.modelBytes / MIB;
  const osReserveMiB = Math.max(4096, Math.round(hardware.totalRamMiB * 0.4));
  const ramUsableMiB = Math.max(1024, hardware.totalRamMiB - osReserveMiB);
  const gpuUsableMiB = hardware.maxVramMiB ? Math.round(hardware.maxVramMiB * 0.78) : ramUsableMiB;
  const usableMemoryMiB = input.residentOnGpu ? Math.min(ramUsableMiB, gpuUsableMiB) : ramUsableMiB;
  // The fuller the memory, the higher the pressure and the smaller the allowed context.
  const weightRatio = modelMiB / usableMemoryMiB;
  const pressure = weightRatio > 0.68 ? 'high' : weightRatio > 0.38 ? 'balanced' : 'low';
  const contextCeiling = pressure === 'high' ? 2048 : pressure === 'balanced' ? 4096 : 8192;
  const contextSize = Math.max(2048, Math.min(input.requestedContextSize, contextCeiling));
  // Choose a thread count: half the cores under high pressure, about two thirds otherwise.
  const baseCores = hardware.performanceCores ?? hardware.cpuCores;
  const cpuShare = pressure === 'high' ? Math.ceil(baseCores / 2) : Math.ceil(baseCores * 2 / 3);
  // A model that fits in VRAM generates on the GPU; extra CPU threads only spin and add heat.
  const automaticThreads = input.residentOnGpu ? Math.min(4, cpuShare) : cpuShare;
  // An explicit user setting wins, then the chosen thread profile, then the automatic value.
  const threads = input.explicitThreads && input.explicitThreads > 0
    ? input.explicitThreads
    : input.threadProfile === 'performance'
      ? hardware.cpuCores
      : input.threadProfile === 'efficiency'
        ? Math.max(1, Math.ceil(baseCores / 2))
        : Math.max(1, automaticThreads);
  const batchSize = pressure === 'high' ? 128 : 256;
  return { usableMemoryMiB, contextSize, threads, batchSize, microBatchSize: Math.floor(batchSize / 2), cacheType: 'q8_0', pressure };
}

/** Suggests the largest model size, in billions of parameters, that this machine can run comfortably. */
export function recommendedModelParametersB(hardware: LocalMemoryHardware): number {
  const budgetMiB = hardware.maxVramMiB
    ? Math.min(hardware.maxVramMiB * 0.65, hardware.totalRamMiB * 0.45)
    : hardware.totalRamMiB * 0.4;
  if (budgetMiB < 3072) return 1;
  if (budgetMiB < 7168) return 4;
  if (budgetMiB < 11264) return 7;
  return 8;
}
