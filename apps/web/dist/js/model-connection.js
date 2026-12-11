import { els, state, persistSession } from './state.js';
import { fileName } from './format.js';
import { api } from './server-requests.js';
import { openSettings } from './settings-dialog.js';
import { openLocalDialog, startLocalModel, syncLocalStateFromForm } from './local-models.js';
export { setSettingsConnectionResult, loadModels, syncModelSelect };

// The two Test buttons: one in the top bar, one inside Settings.
els.testConnection.addEventListener('click', testConnection);
els.startLocalModel.addEventListener('click', testSettingsConnection);
// For llamaCpp there is nothing to pick from a dropdown — the model comes
// from the Local Model dialog. Intercept the open attempt (mousedown fires
// before the native option list appears; Enter/Space open it from the
// keyboard) and send the user there instead of showing an empty picker.
els.model.addEventListener('mousedown', (event) => {
  if (state.provider !== 'llamaCpp') return;
  event.preventDefault();
  void openLocalDialog();
});
els.model.addEventListener('keydown', (event) => {
  if (state.provider !== 'llamaCpp') return;
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    void openLocalDialog();
  }
});
// Picking a model remembers it and, for an auto-detected model, the server that hosts it.
els.model.addEventListener('change', () => {
  state.model = els.model.value;
  if (state.provider === 'localAuto') {
    const runtime = state.detectedRuntimes.find((item) => item.models?.includes(state.model));
    if (runtime) state.baseUrl = runtime.baseUrl;
  }
  persistSession();
});

/** Top-bar Test button: starts a stopped local model if the user agrees, then tries the connection. */
async function testConnection() {
  if (state.provider === 'llamaCpp' && !(state.localStatus.running && state.localStatus.status === 'ready') && state.local.modelPath) {
    if (!confirm(`The selected model is not running. Start ${fileName(state.local.modelPath)} now?`)) return;
    await startLocalModel();
    if (!(state.localStatus.running && state.localStatus.status === 'ready')) return;
  }
  const previous = els.testConnection.textContent;
  els.testConnection.textContent = 'Testing…';
  els.testConnection.disabled = true;
  try {
    const data = await api('/api/test-connection', {
      provider: state.provider,
      apiKey: state.apiKey,
      baseUrl: state.baseUrl,
      allowInsecureTls: state.allowInsecureTls,
      model: state.model
    });
    alert(data.message);
  } catch (error) {
    alert(error.message);
  } finally {
    els.testConnection.textContent = previous;
    els.testConnection.disabled = false;
  }
}

/** Test button inside Settings: tries the source shown in the form, before it is saved. */
async function testSettingsConnection() {
  const source = els.settingsProvider.value;
  const previous = els.startLocalModel.textContent;
  els.startLocalModel.disabled = true;
  els.startLocalModel.textContent = 'Testing…';
  setSettingsConnectionResult('testing', 'Testing…');
  try {
    // Nothing to test until a model has been downloaded.
    if (source === 'download') {
      setSettingsConnectionResult('error', 'Not connected', 'Choose and download a model first.');
      return;
    }
    // Local model: start it unless it is the one already running, then test it.
    if (source === 'llamaCpp') {
      syncLocalStateFromForm();
      const runningSelectedModel = state.localStatus.running && state.localStatus.status === 'ready' &&
        (!state.localStatus.modelPath || state.localStatus.modelPath === state.local.modelPath);
      if (!runningSelectedModel) await startLocalModel();
      if (!(state.localStatus.running && state.localStatus.status === 'ready')) {
        setSettingsConnectionResult('error', 'Not connected', state.localStatus.lastError || 'The selected local model could not be started.');
        return;
      }
      const data = await api('/api/test-connection', {
        provider: 'llamaCpp', apiKey: '', baseUrl: state.localStatus.baseUrl || '', model: state.localStatus.modelId || ''
      });
      setSettingsConnectionResult(data.ok ? 'ready' : 'error', data.ok ? 'Connected' : 'Not connected', data.message);
      return;
    }
    // Auto-detected runtime: test the model picked in the list.
    if (source === 'localAuto') {
      const data = await api('/api/test-connection', { provider: 'localAuto', apiKey: '', baseUrl: '', model: state.pendingDetectedModel || '' });
      setSettingsConnectionResult(data.ok ? 'ready' : 'error', data.ok ? 'Connected' : 'Not connected', data.message);
      return;
    }
    // Cloud provider or custom endpoint: test with what is typed in the form.
    const data = await api('/api/test-connection', {
      provider: source,
      apiKey: els.apiKey.value.trim(),
      baseUrl: source === 'openaiCompatible' ? els.localApiBaseUrl.value.trim() : '',
      allowInsecureTls: source === 'openaiCompatible' && els.localApiAllowInsecureTls.checked,
      model: ''
    });
    setSettingsConnectionResult(data.ok ? 'ready' : 'error', data.ok ? 'Connected' : 'Not connected', data.message);
  } catch (error) {
    setSettingsConnectionResult('error', 'Not connected', error.message);
  } finally {
    els.startLocalModel.disabled = false;
    els.startLocalModel.textContent = previous;
  }
}

/** Shows a connection status in the Settings dialog, with the details as a tooltip. */
function setSettingsConnectionResult(status, label, detail = '') {
  els.localDialogStatus.dataset.status = status;
  els.localDialogStatusText.dataset.status = status;
  els.localDialogStatusText.textContent = label;
  els.localDialogStatusText.title = detail || label;
}

/** Asks the server which models the current provider offers and fills the model dropdown. */
async function loadModels() {
  if (state.provider === 'llamaCpp' && !(state.localStatus.running && state.localStatus.status === 'ready')) {
    await openLocalDialog();
    return;
  }
  const previous = els.model.disabled;
  els.model.disabled = true;
  try {
    const data = await api('/api/models', { provider: state.provider, apiKey: state.apiKey, baseUrl: state.baseUrl, allowInsecureTls: state.allowInsecureTls });
    state.detectedRuntimes = data.runtimes || [];
    if (state.provider === 'localAuto' && !(data.models || []).length) throw new Error('No local model server was detected. Start Ollama, LM Studio, llama.cpp, vLLM, or another OpenAI-compatible runtime, then try again.');
    populateModels(data.models || []);
    if (state.provider === 'localAuto') {
      const runtime = state.detectedRuntimes.find((item) => item.models?.includes(state.model)) || state.detectedRuntimes[0];
      if (runtime) { state.baseUrl = runtime.baseUrl; persistSession(); }
    }
  } catch (error) {
    alert(error.message);
    if (state.provider === 'llamaCpp') await openLocalDialog();
    else if (state.provider !== 'localAuto') openSettings();
  } finally {
    els.model.disabled = previous;
  }
}

/** Fills the model dropdown with the given ids, keeping the current choice when it is still offered. */
function populateModels(models) {
  const uniqueModels = [...new Set(models.filter(Boolean))];
  // Keep the selection only when the current endpoint actually advertises it.
  if (uniqueModels.length) state.model = uniqueModels.includes(state.model) ? state.model : uniqueModels[0];
  els.model.replaceChildren(new Option('Select model', ''));
  for (const id of uniqueModels) els.model.appendChild(new Option(id, id));
  // Some compatible APIs cannot list models; preserve manual input only then.
  if (!uniqueModels.length && state.model) els.model.appendChild(new Option(state.model, state.model));
  els.model.value = state.model;
  persistSession();
}

/** Makes the model dropdown show the current model, or a prompt to choose one. */
function syncModelSelect() {
  const placeholder = state.provider === 'llamaCpp' && !state.model ? 'Configure local model…' : 'Select model';
  els.model.replaceChildren(new Option(state.model || placeholder, state.model || ''));
  els.model.value = state.model || '';
}
