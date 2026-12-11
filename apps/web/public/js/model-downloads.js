import { els, state, saveLocalConfig } from './state.js';
import { formatSize, progressText } from './format.js';
import { api, streamProgressRequest } from './server-requests.js';
import { updateSettingsProviderUi } from './settings-dialog.js';
import { runLocalAction, syncLocalFormFromState, autoDiscoverLocalModels } from './local-models.js';
export { loadDownloadCatalog };

// Download section: choose the folder, stop a running download, search Hugging Face.
els.chooseDownloadDirectory.addEventListener('click', () => void chooseDownloadFolder());
els.stopDownloadModel.addEventListener('click', () => activeDownloadController?.abort());
els.searchDownloadModels.addEventListener('click', async () => {
  await runLocalAction(els.searchDownloadModels, 'Searching…', async () => {
    const query = els.downloadModelSearch.value.trim();
    if (!query) { renderDownloadCandidates([], 'Type something to search Hugging Face for.'); return; }
    const data = await api('/api/local/models/search', { query });
    renderHfSearchResults(data.results || []);
  });
});

/** Hardware-aware shortlist first (same catalog/recommend logic as the VS Code extension's Download Model flow), Hugging Face search as a fallback. Loaded once per settings-dialog open — cheap and cached server-side. */
let downloadCatalogLoaded = false;
// The download in progress, kept so the Stop button can cancel it.
let activeDownloadController = null;
/** Loads the models recommended for this computer's hardware, once. */
async function loadDownloadCatalog() {
  if (downloadCatalogLoaded) return;
  els.downloadModelHint.textContent = 'Loading recommendations for your hardware…';
  try {
    const data = await api('/api/local/models/catalog', {});
    const recommended = data.recommended || [];
    els.downloadModelHint.textContent = recommended.length
      ? 'Recommended for your hardware:'
      : 'No curated model fits your detected hardware — search Hugging Face instead.';
    renderDownloadCandidates(recommended);
    downloadCatalogLoaded = true;
  } catch (error) {
    els.downloadModelHint.textContent = error.message;
  }
}

/** Lists downloadable models as buttons showing their size; clicking one starts its download. */
function renderDownloadCandidates(entries, emptyText) {
  els.downloadModelList.replaceChildren();
  els.downloadModelList.hidden = false;
  if (!entries.length) {
    els.downloadModelList.textContent = emptyText || 'Nothing to show yet.';
    return;
  }
  for (const entry of entries) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'model-result';
    const sizeText = entry.sizeBytes ? formatSize(entry.sizeBytes) : 'unknown size';
    const kindText = entry.kind === 'vlm' ? ' · vision' : '';
    button.textContent = `${entry.label}  —  ${sizeText}${kindText}`;
    button.title = entry.label;
    button.addEventListener('click', () => void downloadModel(entry));
    els.downloadModelList.appendChild(button);
  }
}

/** Lists Hugging Face search results; clicking one finds its GGUF file and downloads it. */
function renderHfSearchResults(results) {
  els.downloadModelList.replaceChildren();
  els.downloadModelList.hidden = false;
  if (!results.length) {
    els.downloadModelList.textContent = 'No Hugging Face GGUF results found.';
    return;
  }
  for (const result of results) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'model-result';
    button.textContent = `${result.label}  —  ${result.downloads.toLocaleString()} downloads`;
    button.title = result.id;
    button.addEventListener('click', async () => {
      els.downloadModelProgress.hidden = false;
      els.downloadModelProgress.textContent = `Resolving ${result.id}…`;
      try {
        const resolved = await api('/api/local/models/resolve', { repoId: result.id });
        await downloadModel({ id: result.id, label: `${result.id} (${resolved.filename})`, ...resolved });
      } catch (error) {
        els.downloadModelProgress.textContent = `${error.message} Opening the Hugging Face page instead…`;
        window.open(`https://huggingface.co/${result.id}`, '_blank', 'noopener');
      }
    });
    els.downloadModelList.appendChild(button);
  }
}

/** Downloads a model after the user confirms, shows progress, then selects it for llama.cpp. */
async function downloadModel(entry) {
  // A download folder and a clear yes from the user are both needed first.
  if (!state.downloadDirectory && !(await chooseDownloadFolder())) return;
  const sizeText = entry.sizeBytes ? ` (${formatSize(entry.sizeBytes)})` : '';
  if (!confirm(`Download ${entry.label}${sizeText}?\n\nFolder: ${state.downloadDirectory}\n\nThe download will only begin after you confirm.`)) return;
  // Show progress, lock the list of models and offer the Stop button.
  els.downloadModelProgress.hidden = false;
  els.downloadModelProgress.textContent = `Downloading ${entry.label}… this can take a while for multi-GB models.`;
  els.downloadModelList.querySelectorAll('button').forEach((button) => { button.disabled = true; });
  const controller = new AbortController();
  activeDownloadController = controller;
  els.stopDownloadModel.hidden = false;
  els.stopDownloadModel.disabled = false;
  try {
    const data = await streamProgressRequest('/api/local/models/download', {
      downloadUrl: entry.downloadUrl,
      filename: entry.filename,
      mmprojUrl: entry.mmprojUrl,
      mmprojFilename: entry.mmprojFilename
    }, (event) => {
      if (typeof event.bytesDone !== 'number') return;
      const part = event.phase === 'mmproj' ? 'vision projector' : 'model';
      els.downloadModelProgress.textContent = `Downloading ${entry.label} — ${part}: ${progressText(event.bytesDone, event.totalBytes)}`;
    }, controller.signal);
    // Done: select the new model and switch Settings to the llama.cpp section.
    state.local.modelPath = data.modelPath;
    state.local.mmprojPath = data.mmprojPath || '';
    saveLocalConfig();
    syncLocalFormFromState();
    els.downloadModelProgress.textContent = 'Download complete. The model is selected and ready to start.';
    els.settingsProvider.value = 'llamaCpp';
    updateSettingsProviderUi();
    void autoDiscoverLocalModels();
  } catch (error) {
    els.downloadModelProgress.textContent = error.name === 'AbortError' ? 'Download stopped.' : `Download failed: ${error.message}`;
  } finally {
    els.downloadModelList.querySelectorAll('button').forEach((button) => { button.disabled = false; });
    els.stopDownloadModel.hidden = true;
    activeDownloadController = null;
  }
}

/** Asks the user to pick the download folder; resolves to true once a folder is set. */
async function chooseDownloadFolder() {
  const previous = els.chooseDownloadDirectory.textContent;
  els.chooseDownloadDirectory.disabled = true;
  els.chooseDownloadDirectory.textContent = 'Choosing…';
  try {
    const data = await api('/api/local/choose-download-directory', {});
    if (data.cancelled) return false;
    state.downloadDirectory = data.directory || '';
    els.downloadDirectory.value = state.downloadDirectory;
    return Boolean(state.downloadDirectory);
  } catch (error) {
    alert(error.message);
    return false;
  } finally {
    els.chooseDownloadDirectory.disabled = false;
    els.chooseDownloadDirectory.textContent = previous;
  }
}
