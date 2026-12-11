import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import * as vscode from 'vscode';
import { detectGpus, hasNvidiaGpu } from '../HardwareDetection/gpu';
import { getConfig, updateLlamaServerPath } from '../Settings/config';
import { formatBytes } from '../LocalModelSelection/LocalModelDiscovery';
import { findLatestAsset, findServerExecutable, installDirFor, installLatestLlamaCpp, LlamaCppAsset } from './LlamaCppInstaller';
import { messageOf, phaseProgress } from './progress';

/** Promise version of execFile, so external commands can be awaited. */
const execFileAsync = promisify(execFile);

/** Finds llama-server by trying several places in turn, and offers to install it when none works. */
export async function resolveServerExecutable(modelPath: string): Promise<string> {
  // 1. The path saved in settings, if it still works.
  const configured = await findConfiguredServer();
  if (configured) return configured;

  // 2. A llama-server that can be run by name from the system PATH.
  const command = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
  if (await commandExists(command)) return command;

  // 3. The model's own folder and the usual install locations for this operating system.
  const common = await findInCommonLocations(path.dirname(modelPath), command);
  if (common) return common;

  // 4. Folders where Vectra or WinGet may have installed llama.cpp earlier.
  const installed = await findInInstallFolders();
  if (installed) return installed;

  // 5. Nothing found: ask the user to install it, select it, or open the llama.cpp page.
  return askHowToGetServer();
}

/** Lets the user point Vectra at a llama-server program by hand and saves that path. */
export async function chooseServerExecutable(): Promise<string | undefined> {
  const picked = await vscode.window.showOpenDialog({
    title: 'Vectra: Select llama-server executable',
    canSelectFiles: true,
    canSelectFolders: false,
    canSelectMany: false,
    openLabel: 'Use llama-server'
  });
  if (!picked?.[0]) return undefined;
  await updateLlamaServerPath(picked[0].fsPath);
  return picked[0].fsPath;
}

/** Returns the llama-server saved in settings when it can still be found. */
async function findConfiguredServer(): Promise<string | undefined> {
  const configured = getConfig().llamaCppServerPath;
  if (!configured) return undefined;
  if (path.isAbsolute(configured)) {
    try {
      await fs.access(configured);
      return configured;
    } catch {
      // Continue with PATH and common-location detection.
      return undefined;
    }
  }
  return await commandExists(configured) ? configured : undefined;
}

/** Lists the usual places llama-server is installed on this operating system. */
function commonServerLocations(modelDirectory: string, command: string): string[] {
  if (process.platform === 'darwin') {
    return [path.join(modelDirectory, command), '/opt/homebrew/bin/llama-server', '/usr/local/bin/llama-server'];
  }
  if (process.platform === 'win32') {
    return [
      path.join(modelDirectory, command),
      path.join(process.env.LOCALAPPDATA ?? '', 'Microsoft', 'WinGet', 'Links', command),
      path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'llama.cpp', 'llama-server.exe'),
      path.join(os.homedir(), 'llama.cpp', 'build', 'bin', 'Release', 'llama-server.exe')
    ];
  }
  return [
    path.join(modelDirectory, command),
    '/usr/local/bin/llama-server',
    '/usr/bin/llama-server',
    path.join(os.homedir(), '.local', 'bin', 'llama-server')
  ];
}

/** Returns the first usual location that really holds a llama-server file, and saves it in settings. */
async function findInCommonLocations(modelDirectory: string, command: string): Promise<string | undefined> {
  for (const candidate of commonServerLocations(modelDirectory, command)) {
    if (!candidate) continue;
    try {
      await fs.access(candidate);
      await updateLlamaServerPath(candidate);
      return candidate;
    } catch {
      // Try the next platform-specific location.
    }
  }
  return undefined;
}

/** Searches the folders where Vectra or WinGet install llama.cpp, and saves the program it finds in settings. */
async function findInInstallFolders(): Promise<string | undefined> {
  const installRoots = [
    path.join(os.homedir(), '.vectra', 'llama.cpp'),
    ...(process.platform === 'win32' && process.env.LOCALAPPDATA
      ? [path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Packages')]
      : [])
  ];
  for (const root of installRoots) {
    const candidate = await findServerExecutable(root, 5);
    if (!candidate) continue;
    await updateLlamaServerPath(candidate);
    return candidate;
  }
  return undefined;
}

/** Asks the user to install llama.cpp, select it, or open its page; throws when none of those gives a program. */
async function askHowToGetServer(): Promise<string> {
  const choice = await vscode.window.showWarningMessage(
    'Vectra found your GGUF model, but llama-server could not be found.',
    'Install llama.cpp automatically',
    'Select llama-server',
    'Open llama.cpp'
  );
  if (choice === 'Install llama.cpp automatically') {
    const installed = await installLlamaCpp();
    if (installed) return installed;
  }
  if (choice === 'Open llama.cpp') {
    await vscode.env.openExternal(vscode.Uri.parse('https://github.com/ggml-org/llama.cpp'));
    throw new Error('Install llama.cpp, then select the local model again.');
  }
  if (choice === 'Select llama-server') {
    const selected = await chooseServerExecutable();
    if (selected) return selected;
  }
  throw new Error('A GGUF model file needs llama-server, the llama.cpp program that runs it, and none was found on this computer. Choose "Install llama.cpp automatically" when asked, or set vectra.llamaCppServerPath to an existing llama-server.');
}

/**
 * Downloads and installs the llama.cpp build matching this machine (CPU or
 * CUDA), so a missing llama-server is fixed inline the first time a local
 * model needs it instead of sending the user to install it by hand. The
 * resolved path is cached via updateLlamaServerPath(), so this only runs
 * once per machine — every later start finds it immediately.
 */
async function installLlamaCpp(): Promise<string | undefined> {
  // Check for an NVIDIA GPU and look up the matching llama.cpp build.
  let asset: LlamaCppAsset | undefined;
  let hasCuda = false;
  try {
    const gpus = await detectGpus();
    hasCuda = hasNvidiaGpu(gpus);
    asset = await findLatestAsset(hasCuda);
  } catch (error) {
    void vscode.window.showErrorMessage(`Vectra could not check for a llama.cpp release: ${messageOf(error)}`);
    return undefined;
  }
  if (!asset) {
    void vscode.window.showWarningMessage('Vectra could not find a matching llama.cpp build to install automatically for this platform.');
    return undefined;
  }

  // Show the size and destination, and ask before installing.
  const confirm = await vscode.window.showWarningMessage(
    `Install llama.cpp (${asset.name})?`,
    {
      modal: true,
      detail: `Size: ${asset.sizeBytes ? formatBytes(asset.sizeBytes) : 'unknown'}\nSaves to: ${installDirFor(asset.version)}`
    },
    'Install'
  );
  if (confirm !== 'Install') return undefined;

  // Download and install with a cancellable progress notification, then save the program's path.
  try {
    return await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Vectra: installing llama.cpp (${asset.name})…`,
        cancellable: true
      },
      async (progress, token) => {
        const controller = new AbortController();
        token.onCancellationRequested(() => controller.abort());
        const result = await installLatestLlamaCpp({
          hasCuda,
          asset: asset!,
          onProgress: phaseProgress(progress, 'llama.cpp'),
          signal: controller.signal
        });
        await updateLlamaServerPath(result.execPath);
        if (result.fellBackToCpu) {
          void vscode.window.showInformationMessage(
            `Vectra installed the CPU llama.cpp build because the CUDA build could not run on this computer.`
          );
        }
        return result.execPath;
      }
    );
  } catch (error) {
    void vscode.window.showErrorMessage(`Vectra could not install llama.cpp: ${messageOf(error)}`);
    return undefined;
  }
}

/** True when the operating system can find a program with this name (`where` on Windows, `which` elsewhere). */
async function commandExists(command: string): Promise<boolean> {
  try {
    if (process.platform === 'win32') await execFileAsync('where', [command], { timeout: 3_000, windowsHide: true });
    else await execFileAsync('which', [command], { timeout: 3_000 });
    return true;
  } catch {
    return false;
  }
}
