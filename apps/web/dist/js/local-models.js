import { els, state, saveLocalConfig, persistSession } from './state.js';
import { fileName, progressText } from './format.js';
import { api, streamProgressRequest } from './server-requests.js';
import { updateSettingsProviderUi } from './settings-dialog.js';
import { loadModels, syncModelSelect, setSettingsConnectionResult } from './model-connection.js';
export { openLocalDialog, adoptActiveModelAsLocalPathIfNeeded, autoDiscoverLocalModels, refreshGpuInfo, updateProviderUi, startLocalModel, refreshLocalStatus, renderLocalStatus, setLocalInlineError, syncLocalStateFromForm, syncLocalFormFromState, runLocalAction };

// Local llama.cpp section: pick the model file (which also starts it) or its vision file.
els.chooseLocalModel.addEventListener('click', async () => {
  await runLocalAction(els.chooseLocalModel, 'Choosing…', async () => {
    const data = await api('/api/local/choose-model', {});
    if (!data.cancelled) {
      state.local.modelPath = data.modelPath || '';
      state.local.mmprojPath = data.mmprojPath || '';
      saveLocalConfig();
      syncLocalFormFromState();
      renderLocalStatus();
      await startLocalModel();
    }
  });
});
els.chooseMmproj.addEventListener('click', async () => {
  await runLocalAction(els.chooseMmproj, 'Choosing…', async () => {
    const data = await api('/api/local/choose-mmproj', {});
    if (!data.cancelled) {
      state.local.mmprojPath = data.mmprojPath || '';
      saveLocalConfig(); syncLocalFormFromState();
    }
  });
});
// Search this computer for GGUF models, optionally after adding a folder to look in.
els.searchLocalModels.addEventListener('click', async () => {
  await runLocalAction(els.searchLocalModels, 'Searching…', async () => {
    const data = await api('/api/local/search-models', { query: els.localModelSearch.value.trim(), limit: 1000 });
    renderLocalModelResults(data.models || []);
  });
});
els.chooseModelFolder.addEventListener('click', async () => {
  await runLocalAction(els.chooseModelFolder, 'Choosing…', async () => {
    const selected = await api('/api/local/choose-model-directory', {});
    if (selected.cancelled) return;
    const data = await api('/api/local/search-models', { query: els.localModelSearch.value.trim(), limit: 1000 });
    renderLocalModelResults(data.models || []);
  });
});

// Pick the llama.cpp server program by hand.
els.chooseLlamaServer.addEventListener('click', async () => {
  await runLocalAction(els.chooseLlamaServer, 'Choosing…', async () => {
    const data = await api('/api/local/choose-server', {});
    if (!data.cancelled) {
      state.local.serverPath = data.serverPath || '';
      saveLocalConfig(); syncLocalFormFromState();
    }
  });
});
// Stop the local model; any change to a local setting is copied into state straight away.
els.stopLocalModel.addEventListener('click', stopLocalModel);
for (const input of [els.localModelPath, els.localMmprojPath, els.localServerPath, els.localPort, els.localContext, els.localGpuLayers, els.localSplitMode, els.localTimeout, els.localExtraArgs, els.localCpuMoe, els.localNoMmap, els.localDevice]) {
  input.addEventListener('change', syncLocalStateFromForm);
}
// Changing the device choice re-reads the list of GPUs.
els.localDevice.addEventListener('change', () => refreshGpuInfo().catch(() => {}));

// Every 2.5 seconds, re-read the local model's status while it is in use or Settings is open.
setInterval(() => {
  if (state.provider === 'llamaCpp' || els.dialog.open || ['starting', 'ready'].includes(state.localStatus.status)) void refreshLocalStatus().catch(() => {});
}, 2500);

/** Opens the unified settings dialog pre-focused on local llama.cpp — used wherever the old separate Local Model dialog used to open. */
async function openLocalDialog() {
  els.settingsProvider.value = 'llamaCpp';
  adoptActiveModelAsLocalPathIfNeeded();
  syncLocalFormFromState();
  updateSettingsProviderUi();
  if (!els.dialog.open) els.dialog.showModal();
  void autoDiscoverLocalModels();
  await refreshLocalStatus().catch((error) => setLocalInlineError(error.message));
  await refreshGpuInfo().catch(() => {});
}

/**
 * A model can already be active as a full filesystem path in state.model
 * (e.g. reported back by an OpenAI-compatible/llama.cpp endpoint the user
 * pointed at directly, or a local server started outside this dialog's own
 * Choose GGUF/Download flow) without ever having been written into
 * state.local.modelPath. Left alone, the local section then looks blank
 * for a model that is in fact running — adopt it once so the GGUF path
 * field isn't empty for no reason.
 */
function adoptActiveModelAsLocalPathIfNeeded() {
  if (state.local.modelPath || !/[\\/]/.test(state.model || '')) return;
  state.local.modelPath = state.model;
  saveLocalConfig();
}

/** Lists every GGUF file already on this computer (with its full path) the moment the local section is shown, instead of waiting on a manual "Search computer" click — an empty query matches everything /api/local/search-models can find. */
async function autoDiscoverLocalModels() {
  try {
    const data = await api('/api/local/search-models', { query: '', limit: 1000 });
    renderLocalModelResults(data.models || []);
  } catch {
    // Non-fatal: the manual search box and Choose GGUF picker still work.
  }
}

/** Only probes hardware when the user is actually looking at the local runtime dialog. */
async function refreshGpuInfo() {
  if (els.localDevice.value === 'cpu') { els.localGpuInfo.textContent = '—'; return; }
  const response = await fetch('/api/local/gpu-info', { cache: 'no-store' });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Could not detect GPUs.');
  const gpus = data.gpus || [];
  els.localGpuInfo.textContent = gpus.length
    ? `${gpus.length} GPU${gpus.length > 1 ? 's' : ''}: ${gpus.map((gpu) => gpu.name).join(', ')}`
    : 'No GPU detected — will use CPU.';
}

/** Shows the local status pill only while the local llama.cpp provider is in use. */
function updateProviderUi() {
  const local = state.provider === 'llamaCpp';
  els.localStatusPill.hidden = !local;
  renderLocalStatus();
}

/** Starts the chosen GGUF model with llama.cpp, then switches the chat over to it. */
async function startLocalModel() {
  if (state.localBusy) return;
  syncLocalStateFromForm();
  if (!state.local.modelPath) { setLocalInlineError('Choose a .gguf model first.'); return; }
  // Show the loading state while the server starts.
  state.localBusy = true;
  state.localStatus = { ...state.localStatus, status: 'starting', lastError: '' };
  renderLocalStatus();
  els.startLocalModel.disabled = true;
  els.startLocalModel.textContent = 'Loading model…';
  try {
    // Start the server; if llama.cpp is missing, offer to install it and then try once more.
    let data;
    try {
      data = await api('/api/local/start', state.local);
    } catch (error) {
      if (error.code !== 'LLAMA_SERVER_MISSING' || !confirm(`${error.message}\n\nDownload and install llama.cpp automatically now?`)) throw error;
      await installLlamaCpp();
      els.startLocalModel.textContent = 'Loading model…';
      data = await api('/api/local/start', state.local);
    }
    // The model is up: make it the active provider and remember its address.
    state.localStatus = data;
    state.provider = 'llamaCpp';
    if (data.port) state.local.port = data.port;
    state.baseUrl = data.baseUrl || `http://127.0.0.1:${state.local.port}/v1`;
    state.model = data.modelId || state.model || fileName(state.local.modelPath);
    persistSession(); saveLocalConfig(); syncLocalFormFromState(); updateProviderUi();
    await loadModels();
  } catch (error) {
    setLocalInlineError(error.message);
    await refreshLocalStatus().catch(() => {});
  } finally {
    state.localBusy = false;
    els.startLocalModel.disabled = false;
    els.startLocalModel.textContent = 'Test';
    renderLocalStatus();
  }
}

/** Downloads the llama.cpp build matching this machine (CPU or CUDA) and verifies it runs, mirroring the VS Code extension's "Install llama.cpp automatically" prompt. Only runs once per machine: the resolved path is saved into the local config, so every later start finds it immediately. */
async function installLlamaCpp() {
  els.startLocalModel.disabled = true;
  els.startLocalModel.textContent = 'Installing llama.cpp…';
  try {
    const data = await streamProgressRequest('/api/local/llama-cpp/install', {}, (event) => {
      if (typeof event.bytesDone !== 'number') return;
      els.startLocalModel.textContent = `Installing llama.cpp: ${progressText(event.bytesDone, event.totalBytes)}`;
    });
    state.local.serverPath = data.serverPath;
    saveLocalConfig();
    syncLocalFormFromState();
    setLocalInlineError(data.fellBackToCpu
      ? `Installed llama.cpp (${data.name}). The CUDA build did not run on this machine, so the CPU build was installed instead.`
      : `Installed llama.cpp (${data.name}). Starting the model…`);
  } catch (error) {
    setLocalInlineError(`Could not install llama.cpp automatically: ${error.message}`);
    throw error;
  } finally {
    els.startLocalModel.disabled = false;
    els.startLocalModel.textContent = 'Test';
  }
}

/** Stops the local llama.cpp server and clears the model it was serving. */
async function stopLocalModel() {
  if (state.localBusy) return;
  state.localBusy = true; renderLocalStatus();
  try {
    state.localStatus = await api('/api/local/stop', {});
    if (state.provider === 'llamaCpp') { state.model = ''; syncModelSelect(); persistSession(); }
  } catch (error) { setLocalInlineError(error.message); }
  finally { state.localBusy = false; renderLocalStatus(); }
}

/** Reads the local server's status and copies what it reports (paths, port, model) into state. */
async function refreshLocalStatus() {
  const response = await fetch('/api/local/status', { cache: 'no-store' });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Could not read local runtime status.');
  state.localStatus = data;
  if (data.modelPath && !state.local.modelPath) state.local.modelPath = data.modelPath;
  if (data.mmprojPath && !state.local.mmprojPath) state.local.mmprojPath = data.mmprojPath;
  if (data.serverPath && !state.local.serverPath) state.local.serverPath = data.serverPath;
  if (data.port) state.local.port = data.port;
  if (state.provider === 'llamaCpp' && data.status === 'ready' && data.running) {
    const modelChanged = data.modelId && state.model !== data.modelId;
    state.baseUrl = data.baseUrl || state.baseUrl;
    if (data.modelId) state.model = data.modelId;
    persistSession();
    if (modelChanged) syncModelSelect();
  }
  syncLocalFormFromState(false);
  renderLocalStatus();
  return data;
}

/** Draws the local model's status: the top-bar pill, the detail line, the logs and the Stop button. */
function renderLocalStatus() {
  const status = state.localStatus.status || 'stopped';
  const labels = { ready: 'Ready', starting: 'Loading…', stopping: 'Stopping…', stopped: 'Stopped', error: 'Error' };
  const label = labels[status] || status;
  els.localStatusPill.textContent = label;
  els.localStatusPill.dataset.status = status;
  if (els.settingsProvider.value === 'llamaCpp') setSettingsConnectionResult(status, label, state.localStatus.lastError || '');
  let detail = 'Choose a GGUF model to begin.';
  if (status === 'ready') detail = `${state.localStatus.modelId || fileName(state.localStatus.modelPath)} · ${state.localStatus.baseUrl || ''}`;
  else if (status === 'starting') detail = `Loading ${fileName(state.local.modelPath) || 'local model'}… Large models can take several minutes.`;
  else if (status === 'error') detail = state.localStatus.lastError || 'llama.cpp failed to start.';
  else if (state.local.modelPath) detail = fileName(state.local.modelPath);
  els.localDialogDetail.textContent = detail;
  els.localLogs.textContent = (state.localStatus.logs || []).join('\n').trim() || 'No logs yet.';
  els.localLogs.scrollTop = els.localLogs.scrollHeight;
  els.stopLocalModel.disabled = state.localBusy || !state.localStatus.running;
}

/** Shows an error message in the local model's status area. */
function setLocalInlineError(message) {
  state.localStatus = { ...state.localStatus, status: 'error', lastError: message };
  renderLocalStatus();
}

/** Copies the local llama.cpp form into state and saves it; a new model path clears the vision file. */
function syncLocalStateFromForm() {
  const modelPath = els.localModelPath.value.trim();
  const modelChanged = modelPath !== state.local.modelPath;
  if (modelChanged) els.localMmprojPath.value = '';
  state.local = {
    ...state.local,
    modelPath,
    mmprojPath: modelChanged ? '' : els.localMmprojPath.value.trim(),
    serverPath: els.localServerPath.value.trim(),
    port: Number(els.localPort.value || 8080),
    contextSize: Number(els.localContext.value || 8192),
    gpuLayers: els.localGpuLayers.value.trim() || 'auto',
    splitMode: els.localSplitMode.value,
    device: els.localDevice.value,
    timeoutSeconds: Number(els.localTimeout.value || 3600),
    extraArgs: els.localExtraArgs.value.trim(),
    cpuMoe: els.localCpuMoe.checked,
    noMmap: els.localNoMmap.checked,
    threadProfile: els.localThreadProfile.value,
    threads: Number(els.localThreads.value || 0)
  };
  saveLocalConfig();
}

/** Fills the local llama.cpp form from state; it can leave alone the field the user is typing in. */
function syncLocalFormFromState(overwriteFocused = true) {
  // Writes a value into a field, unless the user is typing there and it must be left alone.
  const set = (element, value) => { if (overwriteFocused || document.activeElement !== element) element.value = value ?? ''; };
  set(els.localModelPath, state.local.modelPath || '');
  set(els.localMmprojPath, state.local.mmprojPath || '');
  set(els.localServerPath, state.local.serverPath || '');
  set(els.localPort, state.local.port || 8080);
  set(els.localContext, state.local.contextSize || 8192);
  set(els.localGpuLayers, state.local.gpuLayers || 'auto');
  set(els.localSplitMode, state.local.splitMode || 'layer');
  set(els.localDevice, state.local.device || 'auto');
  set(els.localTimeout, state.local.timeoutSeconds || 3600);
  set(els.localExtraArgs, state.local.extraArgs || '');
  els.localCpuMoe.checked = Boolean(state.local.cpuMoe);
  els.localNoMmap.checked = Boolean(state.local.noMmap);
  set(els.localThreadProfile, state.local.threadProfile || 'auto');
  set(els.localThreads, state.local.threads || 0);
}

/** Lists the GGUF files that were found as buttons; clicking one selects it and starts loading it. */
function renderLocalModelResults(models) {
  els.localModelResults.replaceChildren();
  els.localModelResults.hidden = false;
  if (!models.length) {
    els.localModelResults.textContent = 'No GGUF models were found in common model folders.';
    return;
  }
  for (const path of models) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'model-result';
    button.textContent = path;
    button.title = path;
    button.addEventListener('click', () => {
      state.local.modelPath = path;
      state.local.mmprojPath = '';
      saveLocalConfig();
      syncLocalFormFromState();
      els.localModelResults.hidden = true;
      void startLocalModel();
    });
    els.localModelResults.appendChild(button);
  }
}

/** Runs a button's action with the button disabled and relabelled; errors show in the local status. */
async function runLocalAction(button, label, action) {
  const old = button.textContent; button.disabled = true; button.textContent = label;
  try { await action(); } catch (error) { setLocalInlineError(error.message); }
  finally { button.disabled = false; button.textContent = old; }
}
