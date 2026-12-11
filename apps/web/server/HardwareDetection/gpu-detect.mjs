import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

// Promise version of execFile, so system commands can be awaited.
const execFileAsync = promisify(execFile);
// Stop waiting for a detection command after four seconds.
const PROBE_TIMEOUT_MS = 4_000;
// A detection result is reused for one minute before the machine is asked again.
const CACHE_TTL_MS = 60_000;

// The last detection result and the time it was taken.
let cache;

/**
 * Best-effort, dependency-free GPU inventory for the device-mode picker.
 * nvidia-smi gives authoritative name+VRAM for the common CUDA case; the
 * platform-native fallback only surfaces names (AMD/Apple/integrated) so the
 * UI can still say something useful even though llama.cpp only offloads to
 * CUDA devices today.
 */
export async function detectGpus() {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.gpus;
  const gpus = (await detectViaNvidiaSmi()) ?? (await detectViaPlatform());
  cache = { at: Date.now(), gpus };
  return gpus;
}

/** Asks NVIDIA's nvidia-smi tool for each GPU's name and memory; undefined when it is unavailable. */
async function detectViaNvidiaSmi() {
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
        return { name, vramMiB: Number.isFinite(vram) ? vram : undefined, vendor: 'nvidia' };
      });
    return gpus.length ? gpus : undefined;
  } catch {
    return undefined;
  }
}

/** Fallback: asks the operating system (Windows, macOS or Linux) for graphics card names only. */
async function detectViaPlatform() {
  try {
    if (process.platform === 'win32') {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', '(Get-CimInstance Win32_VideoController).Name'],
        { timeout: PROBE_TIMEOUT_MS }
      );
      return namesToGpus(stdout.split(/\r?\n/));
    }
    if (process.platform === 'darwin') {
      const { stdout } = await execFileAsync('system_profiler', ['SPDisplaysDataType'], { timeout: PROBE_TIMEOUT_MS });
      const names = stdout
        .split(/\r?\n/)
        .map((line) => /^\s*Chipset Model:\s*(.+)$/.exec(line)?.[1])
        .filter(Boolean);
      return namesToGpus(names);
    }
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

/** Turns a list of name lines into GPU entries, dropping blank lines. */
function namesToGpus(lines) {
  return lines.map((line) => line.trim()).filter(Boolean).map((name) => ({ name }));
}

/** True when at least one detected GPU is NVIDIA/CUDA-capable (the only backend llama.cpp offloads to today). */
export function hasNvidiaGpu(gpus) {
  return gpus.some((gpu) => gpu.vendor === 'nvidia');
}
