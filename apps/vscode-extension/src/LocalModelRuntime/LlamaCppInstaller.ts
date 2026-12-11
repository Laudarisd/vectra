import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { fetchJson } from '../SharedUtilities/http';
import { downloadFile } from '../DownloadModels/ModelDownloader';

/** Promise version of execFile, so external commands can be awaited. */
const execFileAsync = promisify(execFile);
/** GitHub address that lists the published llama.cpp releases. */
const RELEASES_URL = 'https://api.github.com/repos/ggml-org/llama.cpp/releases';
/** Identifies Vectra to GitHub, which rejects requests that have no User-Agent. */
const USER_AGENT = 'Mozilla/5.0 (compatible; Vectra/1.0; +https://github.com/Laudarisd/vectra)';
/** Give up on a GitHub request that has not answered after this long. */
const API_TIMEOUT_MS = 15_000;
/** How long the installed program gets to answer `--version` before it counts as broken. */
const VERIFY_TIMEOUT_MS = 10_000;

/** One downloadable llama.cpp build: its file name, link, size, and release version. */
export interface LlamaCppAsset {
  name: string;
  downloadUrl: string;
  sizeBytes?: number;
  version: string;
}

/** The fields Vectra reads for one file attached to a GitHub release. */
interface GithubAsset { name?: string; browser_download_url?: string; size?: number; }
/** The fields Vectra reads for one GitHub release: its tag and its files. */
interface GithubRelease { tag_name?: string; assets?: GithubAsset[]; }

/**
 * Priority-ordered filename patterns for this OS/arch/GPU. llama.cpp release
 * asset names have drifted across versions, so each platform lists a few
 * plausible patterns and the first release asset matching any of them wins.
 * Only CPU and NVIDIA/CUDA builds are matched — the rest of Vectra's hardware
 * detection (utils/gpu.ts) only resolves CUDA VRAM authoritatively today, so
 * AMD/Intel GPU users still get a working CPU install rather than a guess.
 */
function candidatePatterns(hasCuda: boolean): RegExp[] {
  const arch = os.arch();
  // Windows builds are .zip files; try the CUDA build first when an NVIDIA GPU is present.
  if (process.platform === 'win32') {
    const cuda = [/^llama-.*-bin-win-cuda[\w.-]*-x64\.zip$/i];
    const cpu = [
      /^llama-.*-bin-win-cpu-x64\.zip$/i,
      /^llama-.*-bin-win-avx2-x64\.zip$/i,
      /^llama-.*-bin-win-x64\.zip$/i
    ];
    return hasCuda ? [...cuda, ...cpu] : cpu;
  }
  // macOS and Linux builds are published as .tar.gz now; older ones were .zip.
  if (process.platform === 'darwin') {
    return arch === 'arm64'
      ? [/^llama-.*-bin-macos-arm64\.(?:zip|tar\.gz)$/i]
      : [/^llama-.*-bin-macos-x64\.(?:zip|tar\.gz)$/i];
  }
  // Linux prebuilts are glibc builds (Ubuntu runner) for x64 and arm64; other
  // distros/arches find nothing here and the caller falls back to a manual-install prompt.
  if (arch === 'x64' || arch === 'arm64') {
    const cuda = [new RegExp(`^llama-.*-bin-ubuntu-cuda[\\w.-]*-${arch}\\.(?:zip|tar\\.gz)$`, 'i')];
    const cpu = [new RegExp(`^llama-.*-bin-ubuntu-${arch}\\.(?:zip|tar\\.gz)$`, 'i')];
    return hasCuda ? [...cuda, ...cpu] : cpu;
  }
  return [];
}

/** Fetches the latest llama.cpp release and picks the asset matching this OS/arch/GPU, or undefined if nothing matches. */
export async function findLatestAsset(hasCuda: boolean, signal?: AbortSignal): Promise<LlamaCppAsset | undefined> {
  // Small helper so every GitHub request sends the same headers and timeout.
  const get = <T>(url: string) => fetchJson<T>(url, { signal, headers: { 'User-Agent': USER_AGENT, Accept: 'application/vnd.github+json' } }, API_TIMEOUT_MS);
  const latest = await get<GithubRelease>(`${RELEASES_URL}/latest`);
  const direct = pickAsset(latest, hasCuda);
  if (direct) return direct;
  // llama.cpp's "latest" release is now a version marker without binaries. Its
  // nightly-tag.txt names the build (for example b12977) whose release has them.
  const marker = latest.assets?.find((asset) => asset.name === 'nightly-tag.txt')?.browser_download_url;
  if (marker) {
    try {
      const tag = (await (await fetch(marker, { signal, headers: { 'User-Agent': USER_AGENT } })).text()).trim();
      const built = /^[\w.-]+$/.test(tag) ? pickAsset(await get<GithubRelease>(`${RELEASES_URL}/tags/${tag}`), hasCuda) : undefined;
      if (built) return built;
    } catch {
      // Fall through to the most recent builds.
    }
  }
  // Last resort: look through the ten newest releases for one that has a matching file.
  for (const release of await get<GithubRelease[]>(`${RELEASES_URL}?per_page=10`)) {
    const recent = pickAsset(release, hasCuda);
    if (recent) return recent;
  }
  return undefined;
}

/** The file in one release that fits this OS, CPU and GPU, by pattern priority. */
function pickAsset(release: GithubRelease, hasCuda: boolean): LlamaCppAsset | undefined {
  const assets = release.assets ?? [];
  for (const pattern of candidatePatterns(hasCuda)) {
    const match = assets.find((asset) => asset.name && pattern.test(asset.name));
    if (match?.browser_download_url) {
      return { name: match.name!, downloadUrl: match.browser_download_url, sizeBytes: match.size, version: release.tag_name ?? 'latest' };
    }
  }
  return undefined;
}

/** The folder under the user's home directory where one llama.cpp version is installed. */
export function installDirFor(version: string): string {
  return path.join(os.homedir(), '.vectra', 'llama.cpp', version);
}

/**
 * Downloads the asset zip, extracts it with the platform's built-in tar
 * (bsdtar ships in System32 on Windows 10 1803+ and reads .zip; macOS/Linux
 * tar do too), locates llama-server inside, and makes it executable — no
 * third-party zip/unzip dependency needed.
 */
export async function installAsset(
  asset: LlamaCppAsset,
  onProgress?: (bytesDone: number, totalBytes?: number) => void,
  signal?: AbortSignal
): Promise<string> {
  const destDir = installDirFor(asset.version);
  await fs.mkdir(destDir, { recursive: true });
  const zipPath = path.join(destDir, asset.name);

  await downloadFile(asset.downloadUrl, zipPath, { onProgress, signal });

  try {
    await execFileAsync('tar', ['-xf', zipPath, '-C', destDir], { maxBuffer: 32 * 1024 * 1024 });
  } finally {
    await fs.rm(zipPath, { force: true }).catch(() => undefined);
  }

  const execPath = await findServerExecutable(destDir);
  if (!execPath) throw new Error(`Extracted ${asset.name} but could not find llama-server inside it.`);
  if (process.platform !== 'win32') await fs.chmod(execPath, 0o755);
  return execPath;
}

/** Searches a folder and its subfolders, level by level, for the llama-server program. */
export async function findServerExecutable(rootDir: string, maxDepth = 6): Promise<string | undefined> {
  const target = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
  let queue = [rootDir];
  for (let depth = 0; depth < maxDepth && queue.length; depth++) {
    const next: string[] = [];
    for (const dir of queue) {
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isFile() && entry.name.toLowerCase() === target) return full;
        if (entry.isDirectory()) next.push(full);
      }
    }
    queue = next;
  }
  return undefined;
}

/** Verify the extracted binary can actually launch on this computer. */
async function verifyExecutable(execPath: string): Promise<boolean> {
  try {
    await execFileAsync(execPath, ['--version'], { timeout: VERIFY_TIMEOUT_MS });
    return true;
  } catch {
    return false;
  }
}

/** What was installed, where it is, and whether the CPU build had to replace the CUDA build. */
export interface LlamaCppInstallResult {
  execPath: string;
  name: string;
  version: string;
  fellBackToCpu: boolean;
}

/**
 * Install and verify the best llama.cpp build for this machine. If an NVIDIA
 * GPU was detected but its CUDA build cannot launch (for example because the
 * matching CUDA runtime is unavailable), install and verify the CPU build
 * instead. Nothing is installed globally; both builds stay under ~/.vectra.
 */
export async function installLatestLlamaCpp(options: {
  hasCuda: boolean;
  asset?: LlamaCppAsset;
  onProgress?: (bytesDone: number, totalBytes?: number) => void;
  signal?: AbortSignal;
}): Promise<LlamaCppInstallResult> {
  const { hasCuda, onProgress, signal } = options;
  // Use the build the caller already picked, or look up the best one for this machine.
  const asset = options.asset ?? await findLatestAsset(hasCuda, signal);
  if (!asset) throw new Error('No matching llama.cpp build was found for this platform.');

  // Install it and check that it actually starts.
  const execPath = await installAsset(asset, onProgress, signal);
  if (await verifyExecutable(execPath)) {
    return { execPath, name: asset.name, version: asset.version, fellBackToCpu: false };
  }

  // A CPU build that cannot start has nothing left to fall back to.
  if (!hasCuda) {
    throw new Error(`Installed ${asset.name}, but llama-server could not run. It may require a system library that is unavailable on this computer.`);
  }

  // The CUDA build could not start, so install and check the CPU build instead.
  const cpuAsset = await findLatestAsset(false, signal);
  if (!cpuAsset || cpuAsset.name === asset.name) {
    throw new Error(`The CUDA build (${asset.name}) could not run, and no separate CPU build was available.`);
  }
  const cpuExecPath = await installAsset(cpuAsset, onProgress, signal);
  if (!(await verifyExecutable(cpuExecPath))) {
    throw new Error(`Neither the CUDA build (${asset.name}) nor CPU build (${cpuAsset.name}) could run on this computer.`);
  }
  return { execPath: cpuExecPath, name: cpuAsset.name, version: cpuAsset.version, fellBackToCpu: true };
}
