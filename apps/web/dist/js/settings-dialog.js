import { els, state, $, persistSession, saveLocalConfig } from './state.js';
import { fileName } from './format.js';
import { api } from './server-requests.js';
import { setSettingsConnectionResult, syncModelSelect, loadModels } from './model-connection.js';
import { adoptActiveModelAsLocalPathIfNeeded, syncLocalFormFromState, refreshLocalStatus, refreshGpuInfo, autoDiscoverLocalModels, runLocalAction, syncLocalStateFromForm, updateProviderUi, setLocalInlineError, renderLocalStatus, startLocalModel } from './local-models.js';
import { loadDownloadCatalog } from './model-downloads.js';
export { openSettings, updateSettingsProviderUi };

// The top-bar Settings button opens the dialog.
els.settings.addEventListener('click', openSettings);

// Switching the model source in Settings shows that source's fields and loads its data.
els.settingsProvider.addEventListener('change', () => {
  const value = els.settingsProvider.value;
  updateSettingsProviderUi();
  if (value === 'llamaCpp') {
    adoptActiveModelAsLocalPathIfNeeded();
    syncLocalFormFromState();
    void refreshLocalStatus().catch(() => {});
    void refreshGpuInfo().catch(() => {});
    void autoDiscoverLocalModels();
  } else if (value === 'localAuto') {
    void loadDetectedModelsForSettings();
  } else if (value === 'download') {
    void loadDownloadCatalog();
  } else {
    // state.apiKey/baseUrl/model are one flat slot shared across every
    // cloud/local provider (pre-existing app design) — previewing a
    // provider the session isn't actually using must not show whatever
    // another provider (often a local GGUF path/URL) left in there.
    els.apiKey.value = state.provider === value ? state.apiKey : '';
    els.localApiBaseUrl.value = state.provider === value ? state.baseUrl : '';
    els.localApiAllowInsecureTls.checked = state.provider === value && state.allowInsecureTls;
  }
});
// Auto-detect section: scan again for local models, or add another folder to scan.
els.refreshDetectedModels.addEventListener('click', () => void loadDetectedModelsForSettings());
els.addDetectedModelFolder.addEventListener('click', async () => {
  await runLocalAction(els.addDetectedModelFolder, 'Choosing…', async () => {
    const selected = await api('/api/local/choose-model-directory', {});
    if (!selected.cancelled) await loadDetectedModelsForSettings();
  });
});

// Limits settings (limits-settings.js): context size and largest upload, shown with what the model supports.
const limits = window.VectraLimits.bind(
  { context: $('contextTokens'), upload: $('uploadMegabytes'), support: $('contextSupport') },
  () => api('/api/model-limits', { provider: state.provider, apiKey: state.apiKey, baseUrl: state.baseUrl, model: state.model })
);
// Pressing Save stores the two limits.
els.saveSettings.addEventListener('click', () => limits.save());

// Pressing Save also checks the form, copies it into state and reloads the model list.
els.saveSettings.addEventListener('click', () => {
  const selectedSource = els.settingsProvider.value;
  // The download section has nothing to save.
  if (selectedSource === 'download') { els.dialog.close(); return; }
  // Cloud providers need an API key.
  if (['openai', 'anthropic', 'gemini', 'openaiCompatible'].includes(selectedSource) && !els.apiKey.value.trim()) {
    setSettingsConnectionResult('error', 'Not saved', 'Enter an API key.');
    els.apiKey.focus();
    return;
  }
  // A custom endpoint needs a valid web address; skipping certificate checks needs a clear yes.
  if (selectedSource === 'openaiCompatible') {
    try {
      const url = new URL(els.localApiBaseUrl.value.trim());
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error();
    } catch {
      setSettingsConnectionResult('error', 'Not saved', 'Enter a valid http:// or https:// remote host.');
      els.localApiBaseUrl.focus();
      return;
    }
    if (els.localApiAllowInsecureTls.checked && !confirm('Allowing a self-signed certificate disables TLS certificate verification for this Local API. Your API key could be intercepted. Continue?')) return;
  }
  // Copy the form into state; each kind of source keeps different fields.
  const providerChanged = state.provider !== selectedSource;
  const previousBaseUrl = state.baseUrl;
  state.provider = selectedSource;
  if (!['llamaCpp', 'localAuto'].includes(state.provider)) {
    state.apiKey = els.apiKey.value.trim();
    state.baseUrl = state.provider === 'openaiCompatible' ? els.localApiBaseUrl.value.trim().replace(/\/+$/, '') : '';
    state.allowInsecureTls = state.provider === 'openaiCompatible' && els.localApiAllowInsecureTls.checked;
    // A model ID belongs to its endpoint; never carry it into a different API.
    const endpointChanged = state.provider === 'openaiCompatible' && previousBaseUrl !== state.baseUrl;
    if (providerChanged || endpointChanged) state.model = '';
  } else if (state.provider === 'localAuto') {
    state.apiKey = '';
    state.model = state.pendingDetectedModel || state.model;
    state.baseUrl = state.pendingDetectedBaseUrl || state.baseUrl;
  } else if (state.provider === 'llamaCpp') {
    syncLocalStateFromForm();
  }
  // Remember the choice, refresh the page to match and close the dialog.
  persistSession();
  updateProviderUi();
  syncModelSelect();
  if (state.provider === 'llamaCpp') {
    void refreshLocalStatus().catch((error) => setLocalInlineError(error.message));
  }
  els.dialog.close();
  // Populates the model dropdown from the newly saved key/endpoint right
  // away, since the topbar no longer has a separate "Model" button to
  // trigger this manually (that slot is now Test Connection).
  if (state.provider !== 'llamaCpp') void loadModels().catch(() => {});
});

/** Opens the Settings dialog, filled in from the current state. */
function openSettings() {
  syncSettingsFromState();
  limits.show();
  updateSettingsProviderUi();
  if (!els.dialog.open) els.dialog.showModal();
  if (state.provider === 'localAuto') void loadDetectedModelsForSettings();
  if (state.provider === 'llamaCpp') void autoDiscoverLocalModels();
}

/** Copies the provider, API key and endpoint from state into the Settings form. */
function syncSettingsFromState() {
  els.settingsProvider.value = state.provider;
  els.apiKey.value = state.apiKey;
  els.localApiBaseUrl.value = state.provider === 'openaiCompatible' ? state.baseUrl : '';
  els.localApiAllowInsecureTls.checked = state.provider === 'openaiCompatible' && state.allowInsecureTls;
}
/** Shows only the Settings fields that belong to the selected model source. */
function updateSettingsProviderUi() {
  const value = els.settingsProvider.value;
  const apiProvider = ['openai', 'anthropic', 'gemini', 'openaiCompatible'].includes(value);
  els.apiFields.hidden = !apiProvider;
  // Claude consumer subscriptions cannot be used as third-party API login.
  // Show the official Console route only while Anthropic is selected.
  els.claudeConnectHelp.hidden = value !== 'anthropic';
  els.localApiFields.hidden = value !== 'openaiCompatible';
  els.autoDetectFields.hidden = value !== 'localAuto';
  els.localRuntimeFields.hidden = value !== 'llamaCpp';
  els.downloadFields.hidden = value !== 'download';
  els.saveSettings.hidden = false;
  if (value === 'llamaCpp') renderLocalStatus();
  else setSettingsConnectionResult('stopped', 'Not tested');
}

/** Scans for local runtimes and model files and lists them as choices in Settings. */
async function loadDetectedModelsForSettings() {
  els.detectedModelList.hidden = false;
  els.detectedModelList.textContent = 'Scanning local runtimes and GGUF model folders…';
  els.refreshDetectedModels.disabled = true;
  try {
    // Ask the server what is running or installed on this computer.
    const data = await api('/api/local/discover', {}).catch(() => ({ runtimes: [], gguf: [], ollama: [] }));
    state.detectedRuntimes = data.runtimes || [];
    els.detectedModelList.replaceChildren();
    // Sort the findings: models on running servers, GGUF files, and Ollama models whose server is off.
    const runtimeChoices = state.detectedRuntimes.flatMap((runtime) =>
      (runtime.models || []).map((model) => ({ model, runtime }))
    );
    const fileChoices = (data.gguf || []).map((item) => item.id);
    const runningNames = new Set(runtimeChoices.map((item) => item.model));
    const offlineOllama = (data.ollama || []).filter((item) => !runningNames.has(item.id));
    // Nothing found: say so and stop.
    if (!runtimeChoices.length && !fileChoices.length && !offlineOllama.length) {
      els.detectedModelList.textContent = 'No local models found. Start a local runtime, add a model folder under llama.cpp, or download a model.';
      return;
    }
    // A running server's model is only marked as chosen; it takes effect on Save.
    for (const { model, runtime } of runtimeChoices) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `model-result${model === (state.pendingDetectedModel || state.model) ? ' selected' : ''}`;
      button.textContent = `${model} — ${runtime.name}`;
      button.addEventListener('click', () => {
        state.pendingDetectedModel = model;
        state.pendingDetectedBaseUrl = runtime.baseUrl;
        els.detectedModelList.querySelectorAll('button').forEach((item) => item.classList.toggle('selected', item === button));
      });
      els.detectedModelList.appendChild(button);
    }
    // Clicking a GGUF file switches to the llama.cpp section and starts loading it straight away.
    for (const modelPath of fileChoices) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `model-result${state.local.modelPath === modelPath ? ' selected' : ''}`;
      button.textContent = `${fileName(modelPath)} — GGUF on this PC`;
      button.title = modelPath;
      button.addEventListener('click', () => {
        state.local.modelPath = modelPath;
        state.local.mmprojPath = '';
        saveLocalConfig();
        syncLocalFormFromState();
        els.settingsProvider.value = 'llamaCpp';
        updateSettingsProviderUi();
        void autoDiscoverLocalModels();
        void startLocalModel();
      });
      els.detectedModelList.appendChild(button);
    }
    // Installed Ollama models are listed but cannot be clicked until Ollama is running.
    for (const model of offlineOllama) {
      const item = document.createElement('div');
      item.className = 'model-result disabled';
      item.textContent = `${model.label} — Ollama installed (server not running)`;
      item.title = 'Start Ollama to use this installed model.';
      els.detectedModelList.appendChild(item);
    }
  } catch (error) {
    els.detectedModelList.textContent = error.message;
  } finally {
    els.refreshDetectedModels.disabled = false;
  }
}
