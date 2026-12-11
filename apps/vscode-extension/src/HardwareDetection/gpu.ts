import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

/** Promise version of execFile, so external commands can be awaited. */
const execFileAsync = promisify(execFile);
/** Give up on a GPU probe command that has not answered after this long. */
const PROBE_TIMEOUT_MS = 4_000;
/** Reuse the last GPU list for a minute instead of running the probes again. */
const CACHE_TTL_MS = 60_000;

/** One graphics card found on this computer; memory size is known only for NVIDIA cards. */
export interface DetectedGpu {
  name: string;
  vramMiB?: number;
  vendor?: 'nvidia';
}

/** True when at least one detected GPU is NVIDIA/CUDA-capable (the only backend llama.cpp/Ollama offload to today). */
export function hasNvidiaGpu(gpus: DetectedGpu[]): boolean {
  return gpus.some((gpu) => gpu.vendor === 'nvidia');
}

/** The most recent GPU list and the time it was read. */
let cache: { at: number; gpus: DetectedGpu[] } | undefined;

/**
 * Best-effort, dependency-free GPU inventory for the device-mode picker.
 * nvidia-smi gives authoritative name+VRAM for the common CUDA case; the
 * platform-native fallback only surfaces names (AMD/Apple/integrated) so the
 * UI can still say something useful even though llama.cpp/Ollama only offload
 * to CUDA devices today.
 */
export async function detectGpus(): Promise<DetectedGpu[]> {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.gpus;
  const gpus = await detectViaNvidiaSmi() ?? await detectViaPlatform();
  cache = { at: Date.now(), gpus };
  return gpus;
}

/** Asks NVIDIA's nvidia-smi tool for card names and memory; undefined when it is missing or finds nothing. */
async function detectViaNvidiaSmi(): Promise<DetectedGpu[] | undefined> {
  try {
    const { stdout } = await execFileAsync(
      'nvidia-smi',
      ['--query-gpu=name,memory.total', '--format=csv,noheader'],
      { timeout: PROBE_TIMEOUT_MS }
    );
    const gpus = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const [name, mem] = line.split(',').map((part) => part.trim());
        const vram = parseInt(mem, 10);
        return { name, vramMiB: Number.isFinite(vram) ? vram : undefined, vendor: 'nvidia' as const };
      });
    return gpus.length ? gpus : undefined;
  } catch {
    return undefined;
  }
}

/** Fallback for non-NVIDIA machines: asks the operating system for GPU names only (no memory size). */
async function detectViaPlatform(): Promise<DetectedGpu[]> {
  try {
    // Windows: PowerShell lists the video controller names.
    if (process.platform === 'win32') {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', '(Get-CimInstance Win32_VideoController).Name'],
        { timeout: PROBE_TIMEOUT_MS }
      );
      return namesToGpus(stdout.split(/\r?\n/));
    }
    // macOS: system_profiler prints a "Chipset Model" line per GPU.
    if (process.platform === 'darwin') {
      const { stdout } = await execFileAsync(
        'system_profiler',
        ['SPDisplaysDataType'],
        { timeout: PROBE_TIMEOUT_MS }
      );
      const names = stdout
        .split(/\r?\n/)
        .map((line) => /^\s*Chipset Model:\s*(.+)$/.exec(line)?.[1])
        .filter((value): value is string => Boolean(value));
      return namesToGpus(names);
    }
    // Linux: lspci lists every device, so keep only the graphics controllers.
    const { stdout } = await execFileAsync('lspci', [], { timeout: PROBE_TIMEOUT_MS });
    const names = stdout
      .split(/\r?\n/)
      .filter((line) => /VGA compatible controller|3D controller/i.test(line))
      .map((line) => line.replace(/^.*controller:\s*/i, '').trim());
    return namesToGpus(names);
  } catch {
    return [];
  }
}

/** Turns a list of GPU name lines into GPU records, dropping blank lines. */
function namesToGpus(lines: string[]): DetectedGpu[] {
  return lines.map((line) => line.trim()).filter(Boolean).map((name) => ({ name }));
}
