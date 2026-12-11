import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import { cpus } from 'node:os';

/** Promise version of execFile, so external commands can be awaited. */
const execFileAsync = promisify(execFile);
/** Give up on the macOS sysctl probe after this long. */
const PROBE_TIMEOUT_MS = 3_000;
/** Reuse the last result for a minute instead of probing the CPU again. */
const CACHE_TTL_MS = 60_000;

/** How many fast and slow CPU cores this computer has, when that can be found out. */
export interface CpuTopology {
  /** Cores dedicated to sustained heavy compute (Apple Silicon "perflevel0"). Undefined on non-hybrid CPUs. */
  performanceCores?: number;
  /** Slower, cooler cores meant for background/OS work. Undefined on non-hybrid CPUs. */
  efficiencyCores?: number;
}

/** The most recent core counts and the time they were read. */
let cache: { at: number; topology: CpuTopology } | undefined;

/**
 * Best-effort detection of performance/efficiency core counts, used to keep
 * llama-server threads on the fast cores and off the ones the OS needs for
 * everything else. Only Apple Silicon exposes this cheaply via sysctl; other
 * platforms fall back to treating all logical cores as equivalent.
 */
export async function detectCpuTopology(): Promise<CpuTopology> {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.topology;
  const topology = process.platform === 'darwin' ? await detectViaSysctl() : await detectPhysicalCores();
  cache = { at: Date.now(), topology };
  return topology;
}

/**
 * Windows/Linux: os.cpus() counts hyper-threads, and running llama.cpp on more
 * threads than physical cores adds heat without adding speed. Report the
 * physical-core count as the performance cores so thread planning starts there.
 */
async function detectPhysicalCores(): Promise<CpuTopology> {
  try {
    let physical = 0;
    if (process.platform === 'win32') {
      const { stdout } = await execFileAsync(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', '(Get-CimInstance Win32_Processor | Measure-Object NumberOfCores -Sum).Sum'],
        { timeout: 8_000, windowsHide: true }
      );
      physical = parseInt(stdout.trim(), 10);
    } else if (process.platform === 'linux') {
      const info = await readFile('/proc/cpuinfo', 'utf8');
      const cores = new Set(info.split(/\n\s*\n/).map((block) => `${block.match(/^physical id\s*:\s*(\d+)/m)?.[1]}:${block.match(/^core id\s*:\s*(\d+)/m)?.[1]}`));
      cores.delete('undefined:undefined');
      physical = cores.size;
    }
    return physical > 0 && physical < cpus().length ? { performanceCores: physical } : {};
  } catch {
    return {};
  }
}

/** macOS: reads the performance and efficiency core counts from sysctl (Apple Silicon only). */
async function detectViaSysctl(): Promise<CpuTopology> {
  try {
    const { stdout } = await execFileAsync(
      'sysctl',
      ['-n', 'hw.perflevel0.physicalcpu', 'hw.perflevel1.physicalcpu'],
      { timeout: PROBE_TIMEOUT_MS }
    );
    const [performance, efficiency] = stdout.trim().split('\n').map((line) => parseInt(line.trim(), 10));
    if (!Number.isFinite(performance) || performance <= 0) return {};
    return { performanceCores: performance, efficiencyCores: Number.isFinite(efficiency) ? efficiency : undefined };
  } catch {
    // Intel Macs and older machines have no perflevel split -- sysctl exits non-zero.
    return {};
  }
}
