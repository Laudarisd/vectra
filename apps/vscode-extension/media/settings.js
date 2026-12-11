function renderConnections() {
  // Labels the connection buttons and highlights the one in use.
  const provider = providerLabel(state.provider);
  const isChatGPT = state.provider === 'chatgpt';
  const cloudLabel = isChatGPT ? `GPT · ${shortName(state.model || state.chatgptAccount || 'Connected', 13)}` : 'ChatGPT';
  // This button is the account sign-in. Providers that use a key, Claude included, live under API Key.
  els.cloud.textContent = cloudLabel;
  els.cloud.title = isChatGPT ? `ChatGPT connected as ${state.chatgptAccount || 'current account'}` : 'Sign in with your ChatGPT account';
  els.api.textContent = state.isLocal || isChatGPT ? 'API Key' : `API · ${shortName(state.model || provider, 14)}`;
  els.local.textContent = state.localModelName ? `Local · ${shortName(state.localModelName, 17)}` : 'Local Model';
  els.local.classList.toggle('active-connection', state.isLocal);
  els.cloud.classList.toggle('active-connection', isChatGPT);
  els.api.classList.toggle('active-connection', !state.isLocal && !isChatGPT);
  els.api.classList.toggle('warning', !state.isLocal && !isChatGPT && !state.hasKey);
  els.test.disabled = state.busy;
  els.download.disabled = state.busy;
}

// Fills the settings dialog from the current state.
function renderSettings() {
  if (!els.runtime) return;
  const status = state.provider === 'llamaCpp'
    ? (state.localModelRunning ? 'Ready' : 'Stopped')
    : state.provider === 'chatgpt'
      ? (state.chatgptConnected ? `Connected · ${state.chatgptAccount}` : 'Sign-in required')
      : (state.hasKey ? 'Configured' : 'API key required');
  els.runtime.replaceChildren(
    row('Status', status),
    row('Provider', providerLabel(state.provider)),
    row('Model', state.localModelName || state.model || 'Not selected'),
    row('Workspace', state.workspaceTrusted ? 'Trusted' : 'Restricted')
  );
  const vision = state.visionEnabled
    ? 'Vision enabled: images and visual PDF pages can be analyzed with the selected VLM/projector.'
    : 'Text/document mode: code, text files, extracted PDF text and Word documents are supported. Images, scans and visual PDF pages require a vision-capable GGUF with its matching mmproj.';
  els.capability.textContent = vision;
  els.deviceMode.value = state.deviceMode || 'auto';
  // A box the user is typing in is left alone, so a state update cannot overwrite a half-typed number.
  if (document.activeElement !== els.contextTokens) els.contextTokens.value = String(state.contextTokens || 200000);
  if (document.activeElement !== els.maxUpload) els.maxUpload.value = String(state.maxUploadMegabytes || 30);
  els.contextSupport.textContent = state.contextSupport || '';
  els.themeMode.value = state.theme === 'grayWhite' ? 'grayWhite' : 'auto';
  els.gpuInfo.textContent = state.gpuInfo || '';
  els.gpuInfo.classList.toggle('hidden', !state.gpuInfo);
}

// One "label, value" line in the settings dialog.
function row(key, value) {
  const element = document.createElement('div');
  element.className = 'runtime-row';
  const label = document.createElement('span');
  label.textContent = key;
  const detail = document.createElement('strong');
  detail.textContent = value;
  element.append(label, detail);
  return element;
}
