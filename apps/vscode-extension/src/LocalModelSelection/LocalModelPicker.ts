import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { getHardwareSnapshot, HardwareSnapshot } from '../HardwareDetection/hardware';
import {
  getConfig,
  updateLocalModelDirectory,
  updateModel,
  updateOpenAICompatibleBaseUrl,
  updateProvider
} from '../Settings/config';
import { messageOf } from '../LocalModelRuntime/progress';
import { pickBestInstalledModel } from './InstalledModelScore';
import {
  appModelDirectories,
  broadModelDirectories,
  DiscoveredLocalModel,
  discoverGgufModels,
  discoverOllamaModels,
  discoverOpenAICompatibleModels,
  FIRST_RUN_TIME_BUDGET_MS,
  FULL_SCAN_MAX_DIRECTORIES,
  FULL_SCAN_TIME_BUDGET_MS,
  SCOPED_TIME_BUDGET_MS,
  storageModelDirectories
} from './LocalModelDiscovery';

/** One row in the local-model picker: either a detected model or an action such as "choose folder". */
interface DetectedModelItem extends vscode.QuickPickItem {
  model?: DiscoveredLocalModel;
  action?: 'browseFile' | 'chooseFolder' | 'scanEverywhere';
}

/** What the picker tells one background search: where to look and when to stop. */
interface ScanContext {
  savedFolder: string;
  scoped: boolean;
  signal: AbortSignal;
  isStale: () => boolean;
}

/** The two things the picker needs from the llama.cpp runtime: stop it, or load a model file with it. */
export interface LocalModelLoader {
  stop(): Promise<void>;
  configureAndStartModel(modelPath: string): Promise<string>;
}

/** The "Vectra: Local Model" picker that lists the models found on this computer. */
export class LocalModelPicker {
  /** The local-model picker that is currently open, if any, and the promise for its result. */
  private activePick?: { pick: vscode.QuickPick<DetectedModelItem>; promise: Promise<string | undefined> };

  /** Keeps the runtime that will stop or load a model once a row is chosen. */
  constructor(private readonly runtime: LocalModelLoader) {}

  /**
   * One live picker for every local workflow. It is shown before any filesystem
   * work starts, so it appears instantly and stays useful while models stream in
   * underneath. `ignoreFocusOut` matters more than it looks: this is launched from
   * a webview button, so without it the picker silently vanishes the moment the
   * user clicks back into the sidebar and the whole flow looks dead.
   */
  async chooseLocalModel(options: { scanEverywhere?: boolean; savedFolderOverride?: string } = {}): Promise<string | undefined> {
    // A second click means "I cannot see it", so re-reveal the picker that is
    // already scanning rather than discarding its partial results.
    if (this.activePick) {
      this.activePick.pick.show();
      return this.activePick.promise;
    }

    // Folder selection reopens this picker before VS Code finishes flushing
    // the setting to disk. Carry the chosen value into that replacement so it
    // appears immediately and never races a slow configuration update.
    const savedFolder = options.savedFolderOverride ?? getConfig().localModelDirectory;
    const scoped = Boolean(savedFolder) && !options.scanEverywhere;
    // Create the picker and show it at once with only the action rows; models are added as they are found.
    const pick = vscode.window.createQuickPick<DetectedModelItem>();
    pick.title = 'Vectra: Local Model';
    pick.placeholder = 'Searching for local models…';
    pick.matchOnDescription = true;
    pick.matchOnDetail = true;
    pick.ignoreFocusOut = true;
    pick.busy = true;
    pick.items = actionItems(savedFolder);
    pick.show();

    // This promise finishes with the chosen model id, or undefined when the picker is closed.
    const promise = new Promise<string | undefined>((resolve) => {
      let settled = false;
      let accepted = false;
      const controller = new AbortController();
      const disposables: vscode.Disposable[] = [];

      // Only ever clears our own registration: a sub-flow may already have opened
      // a replacement picker by the time this one settles.
      const release = () => { if (this.activePick?.pick === pick) this.activePick = undefined; };

      // Finish exactly once: stop the scan, clean up the picker, and hand back the result.
      const settle = (value?: string) => {
        if (settled) return;
        settled = true;
        controller.abort();
        release();
        disposables.forEach((item) => item.dispose());
        pick.dispose();
        resolve(value);
      };

      // Closing the picker without choosing a row cancels the whole flow.
      disposables.push(pick.onDidHide(() => { if (!accepted) settle(undefined); }));
      // Choosing a row stops the scan and runs that row's action.
      disposables.push(pick.onDidAccept(() => {
        const item = pick.selectedItems[0];
        if (!item) return;
        accepted = true;
        controller.abort();
        pick.hide();
        // Ownership is released *before* the sub-flow runs, otherwise
        // "Change model folder…" re-enters chooseLocalModel(), hits the
        // re-entrancy guard, and deadlocks awaiting its own promise.
        release();
        void this.runSelection(item, savedFolder).then(settle, (error) => {
          void vscode.window.showErrorMessage(`Vectra local model failed: ${messageOf(error)}`);
          settle(undefined);
        });
      }));

      // Start searching in the background; results are added to the picker as they arrive.
      void streamLocalModels(pick, {
        savedFolder,
        scoped,
        signal: controller.signal,
        isStale: () => settled
      }).catch(() => undefined);
    });

    // Remember the open picker so a second click can bring it back instead of starting over.
    this.activePick = { pick, promise };
    return promise;
  }

  /** Shared activation path for every row the picker can offer. */
  private async runSelection(item: DetectedModelItem, savedFolder: string): Promise<string | undefined> {
    if (item.action === 'browseFile') return this.selectAndStartModel();
    if (item.action === 'scanEverywhere') return this.chooseLocalModel({ scanEverywhere: true });
    // "Change model folder": save the new folder and reopen the picker scanning it.
    if (item.action === 'chooseFolder') {
      const directory = await pickModelFolder(savedFolder);
      if (!directory) return undefined;
      const saved = updateLocalModelDirectory(directory);
      const reopened = this.chooseLocalModel({ savedFolderOverride: directory });
      await saved;
      return reopened;
    }
    if (!item.model) return undefined;
    // An Ollama model: stop our own server and point Vectra at Ollama.
    if (item.model.kind === 'ollama') {
      await this.runtime.stop();
      await updateProvider('ollama');
      await updateModel(item.model.id);
      return item.model.id;
    }
    // A model on another running local server: stop ours and point Vectra at that server.
    if (item.model.kind === 'runtime') {
      await this.runtime.stop();
      await updateOpenAICompatibleBaseUrl(item.model.baseUrl);
      await updateProvider('openaiCompatible');
      await updateModel(item.model.id);
      return item.model.id;
    }
    // A .gguf file: load it with our own llama.cpp server.
    return this.loadModelWithProgress(item.model.id);
  }

  /** Use VS Code's native searchable file dialog to select a GGUF model. */
  private async selectAndStartModel(): Promise<string | undefined> {
    const config = getConfig();
    // Open the dialog in the saved model folder when that folder still exists.
    let defaultUri: vscode.Uri | undefined;
    const candidate = config.localModelDirectory || path.dirname(config.localModelPath || '') || os.homedir();
    if (candidate && candidate !== '.') {
      try {
        await fs.access(candidate);
        defaultUri = vscode.Uri.file(candidate);
      } catch {
        // Let VS Code choose the platform default location.
      }
    }

    const picked = await vscode.window.showOpenDialog({
      title: 'Vectra: Search or select local GGUF model',
      defaultUri,
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: false,
      filters: { 'GGUF models': ['gguf'] },
      openLabel: 'Load this model'
    });
    if (!picked?.[0]) return undefined;
    return this.loadModelWithProgress(picked[0].fsPath);
  }

  /** Loads the model while showing a "loading…" notification. */
  private async loadModelWithProgress(modelPath: string): Promise<string> {
    return vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Vectra: loading ${path.basename(modelPath)}…`
      },
      () => this.runtime.configureAndStartModel(modelPath)
    );
  }
}

/**
 * Feed the picker as results arrive. Detected models are appended below the
 * actions so no already-rendered row ever shifts under the user's cursor, and
 * the network probes are not gated behind the filesystem walk.
 */
async function streamLocalModels(pick: vscode.QuickPick<DetectedModelItem>, context: ScanContext): Promise<void> {
  const config = getConfig();
  const found = new Map<string, DiscoveredLocalModel>();
  let hardware: HardwareSnapshot | undefined;
  let pending = 2;

  // Redraw the picker rows from everything found so far, with the recommended model first.
  const publish = () => {
    if (context.isStale()) return;
    showDetectedModels(pick, context.savedFolder, [...found.values()], hardware);
  };

  // Record newly found models (the same model found twice is kept once), then redraw.
  const add = (models: DiscoveredLocalModel[]) => {
    for (const model of models) found.set(`${model.kind}:${model.id}`, model);
    publish();
  };

  // Read the hardware in the background; once known, the best-fitting model can be starred.
  void getHardwareSnapshot().then((value) => { hardware = value; publish(); }).catch(() => undefined);

  // Called when each of the two searches ends; the spinner stops after the last one.
  const finish = () => {
    if (--pending > 0 || context.isStale()) return;
    pick.busy = false;
    pick.placeholder = found.size
      ? 'Select a local model, or choose a folder to scan'
      : 'No local models found — choose a folder or a GGUF file';
    publish();
  };

  // Network probes run alongside the disk walk instead of behind it.
  void Promise.all([
    discoverOllamaModels(config.ollamaBaseUrl).catch(() => []),
    discoverOpenAICompatibleModels().catch(() => [])
  ]).then(([ollama, runtimes]) => add([...ollama, ...runtimes])).finally(finish);

  // The disk search for .gguf files.
  const roots = [config.localModelDirectory, config.localModelPath ? path.dirname(config.localModelPath) : '']
    .filter(Boolean);
  void scanDiskForModels(roots, context, add).finally(finish);
}

/** Redraws the picker rows from the models found so far, keeping the cursor on the row it was on. */
function showDetectedModels(
  pick: vscode.QuickPick<DetectedModelItem>,
  savedFolder: string,
  models: DiscoveredLocalModel[],
  hardware: HardwareSnapshot | undefined
): void {
  const best = hardware ? pickBestInstalledModel(models, hardware) : undefined;
  models.sort((a, b) => a === best ? -1 : b === best ? 1 : a.label.localeCompare(b.label, undefined, { numeric: true, sensitivity: 'base' }));
  const next = [...actionItems(savedFolder), ...detectedItems(models, best)];
  // Assigning items resets activeItems to the first row; restore the highlight
  // so streaming never yanks the cursor back to the top.
  const keep = pick.activeItems[0];
  const index = keep ? next.findIndex((item) => sameRow(item, keep)) : -1;
  pick.items = next;
  if (index >= 0) pick.activeItems = [next[index]];
  else if (best) {
    const recommended = next.find((item) => item.model === best);
    if (recommended) pick.activeItems = [recommended];
  }
  pick.title = models.length
    ? `Vectra: Local Model — ${models.length} found${pick.busy ? '…' : ''}`
    : 'Vectra: Local Model';
}

/** Searches the disk for .gguf files and hands each batch of results to `add`. */
async function scanDiskForModels(
  roots: string[],
  context: ScanContext,
  add: (models: DiscoveredLocalModel[]) => void
): Promise<void> {
  const visited = new Set<string>();
  // With a saved folder, look only there (and beside the current model) and stop.
  if (context.scoped) {
    add(await discoverGgufModels({
      roots,
      includeDefaults: false,
      visited,
      timeBudgetMs: SCOPED_TIME_BUDGET_MS,
      signal: context.signal
    }));
    return;
  }
  // Walk the tiers separately so each one's results appear as it completes.
  const everywhere = !context.savedFolder ? FIRST_RUN_TIME_BUDGET_MS : FULL_SCAN_TIME_BUDGET_MS;
  const budget = Math.floor(everywhere / 4);
  const tiers: Array<{ roots: string[]; depth: number }> = [
    { roots, depth: 8 },
    { roots: appModelDirectories(), depth: 6 },
    { roots: broadModelDirectories(), depth: 4 },
    { roots: storageModelDirectories(), depth: 4 }
  ];
  for (const entry of tiers) {
    if (context.signal.aborted || context.isStale() || !entry.roots.length) continue;
    add(await discoverGgufModels({
      roots: entry.roots,
      includeDefaults: false,
      maxDepth: entry.depth,
      maxDirectories: FULL_SCAN_MAX_DIRECTORIES,
      visited,
      timeBudgetMs: budget,
      signal: context.signal
    }));
  }
}

/** Opens a folder dialog so the user can choose where their models are kept. */
async function pickModelFolder(savedFolder: string): Promise<string | undefined> {
  const picked = await vscode.window.showOpenDialog({
    title: 'Vectra: Choose the folder that holds your local models',
    defaultUri: vscode.Uri.file(savedFolder || os.homedir()),
    canSelectFiles: false,
    canSelectFolders: true,
    canSelectMany: false,
    openLabel: 'Scan this folder'
  });
  return picked?.[0]?.fsPath;
}

/** Actions sit above the results so appended models never shift a rendered row. */
function actionItems(savedFolder: string): DetectedModelItem[] {
  return [
    {
      label: '$(search) Choose a GGUF file…',
      description: 'Browse this computer for a .gguf model',
      action: 'browseFile'
    },
    {
      label: '$(folder-opened) Change model folder…',
      description: savedFolder || 'No folder saved yet',
      detail: savedFolder ? `Vectra scans ${savedFolder}` : 'Pick a folder and Vectra will scan only that from now on',
      action: 'chooseFolder'
    },
    {
      label: '$(globe) Scan whole computer…',
      description: 'Slower — ignores the saved folder',
      action: 'scanEverywhere'
    }
  ];
}

/** Turns detected models into picker rows under a "Detected models" heading, starring the best one. */
function detectedItems(models: DiscoveredLocalModel[], best?: DiscoveredLocalModel): DetectedModelItem[] {
  if (!models.length) return [];
  return [
    { label: 'Detected models', kind: vscode.QuickPickItemKind.Separator },
    ...models.map((model) => ({
      label: `${model.kind === 'gguf' ? '$(file-binary)' : '$(server-process)'} ${model.label}`,
      description: `${model === best ? '$(star-full) Best available · ' : ''}${model.kind === 'gguf' ? 'GGUF · llama.cpp' : model.kind === 'ollama' ? 'Ollama' : model.detail.split(' · ')[0]}`,
      detail: model === best ? `${model.detail} · Recommended for this computer` : model.detail,
      model
    }))
  ];
}

/** True when two picker rows stand for the same model or the same action. */
function sameRow(a: DetectedModelItem, b: DetectedModelItem): boolean {
  return a.model && b.model ? a.model.kind === b.model.kind && a.model.id === b.model.id : a.action === b.action && a.label === b.label;
}
