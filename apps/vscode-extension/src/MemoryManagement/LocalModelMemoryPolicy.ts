export interface LocalMemoryHardware {
  maxVramMiB?: number;
  cpuCores: number;
  performanceCores?: number;
  totalRamMiB: number;
}

/** The chosen llama.cpp settings (context, threads, batch sizes) for one model on this computer. */
export interface LocalModelMemoryPlan {
  usableMemoryMiB: number;
  contextSize: number;
  threads: number;
  batchSize: number;
  microBatchSize: number;
  cacheType: 'q8_0';
  pressure: 'low' | 'balanced' | 'high';
}

/** Bytes in one mebibyte, for converting file sizes to MiB. */
const MIB = 1024 * 1024;

/** Reserve memory for the OS/editor and adapt every expensive llama.cpp knob to the remaining headroom. */
export function planLocalModelMemory(input: {
  hardware: LocalMemoryHardware;
  modelBytes: number;
  requestedContextSize: number;
  residentOnGpu: boolean;
  explicitThreads?: number;
  threadProfile?: 'auto' | 'performance' | 'efficiency';
}): LocalModelMemoryPlan {
  const { hardware } = input;
  const modelMiB = input.modelBytes / MIB;
  // Keep 40% of RAM (at least 4 GiB) for the OS and editor; the model may use the rest.
  const osReserveMiB = Math.max(4096, Math.round(hardware.totalRamMiB * 0.4));
  const ramUsableMiB = Math.max(1024, hardware.totalRamMiB - osReserveMiB);
  const gpuUsableMiB = hardware.maxVramMiB ? Math.round(hardware.maxVramMiB * 0.78) : ramUsableMiB;
  const usableMemoryMiB = input.residentOnGpu ? Math.min(ramUsableMiB, gpuUsableMiB) : ramUsableMiB;
  // Memory pressure: how much of the usable memory the model file itself fills.
  const weightRatio = modelMiB / usableMemoryMiB;
  const pressure = weightRatio > 0.68 ? 'high' : weightRatio > 0.38 ? 'balanced' : 'low';
  // The tighter the memory, the smaller the context window allowed (never below 2048 tokens).
  const contextCeiling = pressure === 'high' ? 2048 : pressure === 'balanced' ? 4096 : 8192;
  const contextSize = Math.max(2048, Math.min(input.requestedContextSize, contextCeiling));
  // Use only part of the fast cores so the computer stays responsive and cool.
  const baseCores = hardware.performanceCores ?? hardware.cpuCores;
  const cpuShare = pressure === 'high' ? Math.ceil(baseCores / 2) : Math.ceil(baseCores * 2 / 3);
  // A model that fits in VRAM generates on the GPU; extra CPU threads only spin and add heat.
  const automaticThreads = input.residentOnGpu ? Math.min(4, cpuShare) : cpuShare;
  // A thread count set by the user wins; otherwise the chosen thread profile decides.
  const threads = input.explicitThreads && input.explicitThreads > 0
    ? input.explicitThreads
    : input.threadProfile === 'performance'
      ? hardware.cpuCores
      : input.threadProfile === 'efficiency'
        ? Math.max(1, Math.ceil(baseCores / 2))
        : Math.max(1, automaticThreads);
  // Smaller prompt batches use less memory when it is tight.
  const batchSize = pressure === 'high' ? 128 : 256;

  return {
    usableMemoryMiB,
    contextSize,
    threads,
    batchSize,
    microBatchSize: Math.floor(batchSize / 2),
    cacheType: 'q8_0',
    pressure
  };
}

/** Quality target for automatic recommendations; larger models remain opt-in. */
export function recommendedModelParametersB(hardware: LocalMemoryHardware): number {
  const budgetMiB = hardware.maxVramMiB
    ? Math.min(hardware.maxVramMiB * 0.65, hardware.totalRamMiB * 0.45)
    : hardware.totalRamMiB * 0.4;
  if (budgetMiB < 3072) return 1;
  if (budgetMiB < 7168) return 4;
  if (budgetMiB < 11264) return 7;
  return 8;
}
