import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { getHardwareSnapshot } from '../HardwareDetection/hardware';
import { getConfig, updateModelsDirectory } from '../Settings/config';
import { HfSearchResult, resolveDownloadableFile, searchHuggingFace } from '../DownloadModels/HuggingFaceSearch';
import { CatalogEntry, CURATED_MODELS } from '../DownloadModels/ModelCatalog';
import { downloadFile } from '../DownloadModels/ModelDownloader';
import { describeHardwareBudget, pickBestCatalogEntry, recommendCatalogTiers } from '../DownloadModels/ModelRecommender';
import { messageOf, phaseProgress } from '../LocalModelRuntime/progress';
import { formatBytes } from './LocalModelDiscovery';

/** One row in the download picker: a catalog model, or the "search Hugging Face" action. */
type CatalogQuickPickItem = vscode.QuickPickItem & { entry?: CatalogEntry; action?: 'search' };
/** One row in the Hugging Face results list: a search result, or the "back" action. */
type SearchQuickPickItem = vscode.QuickPickItem & { result?: HfSearchResult; action?: 'back' };

/** The "Vectra: Download Model" picker: recommends models for this computer and downloads the chosen one. */
export class ModelDownloadPicker {
  /** Top pick + hardware summary for the download picker; kept so Back-navigation from search re-renders the same highlight. */
  private catalogHighlight: { best?: CatalogEntry; hardware?: string } = {};

  /** Keeps the function that loads a model file once its download has finished. */
  constructor(private readonly startModel: (modelPath: string) => Promise<string>) {}

  /**
   * Hardware-aware model discovery: recommend from a curated list, or search
   * Hugging Face for more, confirm size/destination, download with progress,
   * then hand off to configureAndStartModel() — the exact same activation
   * path manual selection already uses, so VLM vision auto-wiring (which
   * keys off "a mmproj*.gguf file next to the model") comes for free once
   * both files land in the same directory.
   */
  async downloadAndSelectModel(): Promise<string | undefined> {
    // Step 1: let the user pick a model to download.
    const entry = await this.pickCatalogEntry();
    if (!entry) return undefined;

    // Step 2: choose the folder to save it in.
    const destDir = await chooseDownloadDirectory();
    if (!destDir) return undefined;
    await fs.mkdir(destDir, { recursive: true });
    const modelPath = path.join(destDir, entry.filename);
    const sizeText = entry.sizeBytes ? formatBytes(entry.sizeBytes) : 'unknown';

    // Step 3: show the size and destination, and ask before downloading.
    const choice = await vscode.window.showWarningMessage(
      `Download ${entry.label}?`,
      { modal: true, detail: `Size: ${sizeText}\nSaves to: ${modelPath}` },
      'Download'
    );
    if (choice !== 'Download') return undefined;

    // Step 4: download with a progress notification that the user can cancel.
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Vectra: downloading ${entry.label}…`,
        cancellable: true
      },
      async (progress, token) => {
        const controller = new AbortController();
        token.onCancellationRequested(() => controller.abort());
        const isVlm = entry.kind === 'vlm' && entry.mmprojUrl && entry.mmprojFilename;

        await downloadFile(entry.downloadUrl, modelPath, {
          signal: controller.signal,
          onProgress: phaseProgress(progress, isVlm ? 'Model (1/2)' : 'Model')
        });

        // A vision model also needs its projector file, saved next to the model.
        if (isVlm) {
          const mmprojPath = path.join(destDir, entry.mmprojFilename!);
          await downloadFile(entry.mmprojUrl!, mmprojPath, {
            signal: controller.signal,
            onProgress: phaseProgress(progress, 'Vision projector (2/2)')
          });
        }
      }
    );

    // Step 5: load the downloaded model the same way a hand-picked file is loaded.
    return this.startModel(modelPath);
  }

  /** Works out which catalog models suit this computer, then shows the download picker. */
  private async pickCatalogEntry(): Promise<CatalogEntry | undefined> {
    const hw = await getHardwareSnapshot();
    const recommendations = recommendCatalogTiers(hw, CURATED_MODELS);
    this.catalogHighlight = { best: pickBestCatalogEntry(recommendations), hardware: describeHardwareBudget(hw) };
    return this.showCatalogPicker(recommendations.fast, recommendations.hybrid);
  }

  /** Shows the recommended models in groups, with a last row that searches Hugging Face. */
  private async showCatalogPicker(recommended: CatalogEntry[], hybrid: CatalogEntry[] = []): Promise<CatalogEntry | undefined> {
    const { best, hardware } = this.catalogHighlight;
    // Split the remaining recommendations into text models and vision models.
    const llmEntries = recommended.filter((entry) => entry.kind === 'llm' && entry.id !== best?.id);
    const vlmEntries = recommended.filter((entry) => entry.kind === 'vlm' && entry.id !== best?.id);

    // Build the rows group by group; a Separator row is a heading, not a choice.
    const items: CatalogQuickPickItem[] = [];
    if (best) {
      // First item is the active (highlighted) row when the picker opens, so
      // pressing Enter downloads the best match for this machine.
      items.push({ label: 'Best match for your PC', kind: vscode.QuickPickItemKind.Separator });
      items.push({
        label: `$(star-full) ${best.label}`,
        description: `Recommended · ${best.family} · ${best.paramCount}B · ${formatBytes(best.sizeBytes)}`,
        detail: `Balanced for speed, memory use, and laptop temperature${hardware ? ` (${hardware})` : ''}`,
        entry: best
      });
    }
    if (llmEntries.length) {
      items.push({ label: best ? 'Also fits your hardware' : 'Recommended for your hardware', kind: vscode.QuickPickItemKind.Separator });
      items.push(...llmEntries.map(toCatalogPickItem));
    }
    if (vlmEntries.length) {
      items.push({ label: 'Vision models', kind: vscode.QuickPickItemKind.Separator });
      items.push(...vlmEntries.map(toCatalogPickItem));
    }
    if (hybrid.length) {
      items.push({ label: 'Quality-first models (more memory, heat, and power)', kind: vscode.QuickPickItemKind.Separator });
      items.push(...hybrid.map(toCatalogPickItem));
    }
    items.push({ label: '', kind: vscode.QuickPickItemKind.Separator });
    items.push({ label: '$(search) Search Hugging Face for more…', action: 'search' });

    // Show the list and act on the row the user chose.
    const picked = await vscode.window.showQuickPick(items, {
      title: hardware ? `Vectra: Download Model — ${hardware}` : 'Vectra: Download Model',
      placeHolder: best
        ? `★ ${best.label} is the best match for your PC — press Enter, or pick another`
        : recommended.length
        ? 'Choose a recommended model, or search for more'
        : 'No curated model fits your detected hardware — search Hugging Face instead',
      matchOnDescription: true,
      matchOnDetail: true
    });
    if (!picked) return undefined;
    if (picked.entry) return picked.entry;
    if (picked.action === 'search') return this.showSearchFlow([...recommended, ...hybrid]);
    return undefined;
  }

  /** Lets the user search Hugging Face, pick a result, and turns it into a downloadable entry. */
  private async showSearchFlow(recommended: CatalogEntry[]): Promise<CatalogEntry | undefined> {
    // Ask what to search for; an empty answer goes back to the recommended list.
    const query = await vscode.window.showInputBox({
      title: 'Vectra: Search Hugging Face for a GGUF model',
      prompt: 'e.g. "llama 3 8b", "qwen coder", "phi mini"',
      ignoreFocusOut: true
    });
    if (!query?.trim()) return this.showCatalogPicker(recommended);

    // Run the search while showing a progress notification.
    let results: HfSearchResult[];
    try {
      results = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Vectra: searching Hugging Face for "${query}"…` },
        () => searchHuggingFace(query.trim())
      );
    } catch (error) {
      void vscode.window.showErrorMessage(`Vectra Hugging Face search failed: ${messageOf(error)}`);
      return undefined;
    }

    // Nothing found: offer to search again or go back.
    if (!results.length) {
      const retry = await vscode.window.showWarningMessage(`No Hugging Face GGUF results for "${query}".`, 'Search again', 'Back');
      if (retry === 'Search again') return this.showSearchFlow(recommended);
      if (retry === 'Back') return this.showCatalogPicker(recommended);
      return undefined;
    }

    // Show the results, with a "Back" row at the top.
    const items: SearchQuickPickItem[] = [
      { label: '$(arrow-left) Back to recommended models', action: 'back' },
      ...results.map((result) => ({
        label: `$(repo) ${result.label}`,
        description: `${result.downloads.toLocaleString()} downloads`,
        result
      }))
    ];
    const picked = await vscode.window.showQuickPick(items, {
      title: `Vectra: ${results.length} Hugging Face result${results.length === 1 ? '' : 's'}`,
      placeHolder: 'Type to filter results',
      matchOnDescription: true
    });
    if (!picked) return undefined;
    if (picked.action === 'back') return this.showCatalogPicker(recommended);
    if (!picked.result) return undefined;

    // Find the one model file to download from the chosen repository.
    const resolved = await resolveDownloadableFile(picked.result.id);
    if (!resolved) {
      const openInBrowser = await vscode.window.showWarningMessage(
        `Vectra could not determine a single downloadable GGUF file for ${picked.result.id}. Open its Hugging Face page instead?`,
        'Open in Browser'
      );
      if (openInBrowser === 'Open in Browser') {
        await vscode.env.openExternal(vscode.Uri.parse(`https://huggingface.co/${picked.result.id}`));
      }
      return undefined;
    }

    // Wrap it as a catalog entry; hardware needs are unknown here, so they are left at 0.
    return {
      id: `hf:${picked.result.id}:${resolved.filename}`,
      label: `${picked.result.id} (${resolved.filename})`,
      family: 'other',
      paramCount: 0,
      quant: '',
      kind: 'llm',
      sizeBytes: resolved.sizeBytes ?? 0,
      minVramMiB: 0,
      minRamMiB: 0,
      downloadUrl: resolved.downloadUrl,
      filename: resolved.filename
    };
  }
}

/** The folder downloads go to: the one in settings, or .vectra/models in the home folder. */
function resolveModelsDirectory(): string {
  return getConfig().modelsDirectory || path.join(os.homedir(), '.vectra', 'models');
}

/** Asks where to save the download and remembers that folder for next time. */
async function chooseDownloadDirectory(): Promise<string | undefined> {
  const preferred = resolveModelsDirectory();
  let defaultDirectory = preferred;
  try { await fs.access(defaultDirectory); } catch { defaultDirectory = os.homedir(); }
  const picked = await vscode.window.showOpenDialog({
    title: 'Vectra: Choose where to download the model',
    defaultUri: vscode.Uri.file(defaultDirectory),
    canSelectFiles: false,
    canSelectFolders: true,
    canSelectMany: false,
    openLabel: 'Download here'
  });
  if (!picked?.[0]) return undefined;
  const directory = picked[0].fsPath;
  await updateModelsDirectory(directory);
  return directory;
}

/** Turns a catalog model into a download-picker row showing its family, size, and vision support. */
function toCatalogPickItem(entry: CatalogEntry): CatalogQuickPickItem {
  return {
    label: `$(file-binary) ${entry.label}`,
    description: `${entry.family} · ${entry.paramCount}B · ${formatBytes(entry.sizeBytes)}`,
    detail: entry.kind === 'vlm' ? 'Vision-language model — includes a vision projector' : undefined,
    entry
  };
}
