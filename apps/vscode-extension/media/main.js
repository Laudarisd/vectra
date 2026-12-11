const vscode = acquireVsCodeApi();
const saved = vscode.getState() || {};
let mode = saved.mode || 'ask';
let editingMessageId = saved.editingMessageId || '';
// A running log of step entries for the current request, oldest first. The
// last entry is "in progress" (spinner); everything before it is "done"
// (checkmark) — this is what makes file-by-file progress visible instead
// of one line that keeps getting silently overwritten. Each entry is
// { text, role? } -- role is set while a Deep Agents role subagent
// (planner/researcher/coder/tester/reviewer/security/documentation) is
// active, so consecutive same-role entries can render nested under one
// collapsible group instead of a flat line.
let activitySteps = [];
let streamId = '';
let streamText = '';
// Live model reasoning (<think> text) for the current request, plus when it started.
let thinkingText = '';
let thinkingStartedAt = 0;
let runStartedAt = 0;
let runUsage = null;
// Attach finished work logs to their response without rerunning any task.
const executionHistory = new Map();
let resolvedPlans = [];
const collapsedPlanIds = new Set();
const dismissedPlanIds = new Set();
const reviewedPlanSteps = new Map();
// Signature of the checklist the user closed. The panel stays hidden until
// the agent actually changes the list, so dismissing it once does not hide
// real progress on the next step.
let dismissedTodoSignature = '';
// The latest state sent by the extension. Every media/*.js file reads these
// top-level variables directly: the files are plain scripts sharing one page.
let state = {
  messages: [], history: [], proposals: [], todos: [], plan: null, attachments: [], busy: false,
  provider: 'llamaCpp', model: '', localModelName: '', localModelRunning: false,
  visionEnabled: false, hasKey: true, chatgptConnected: false, chatgptAccount: '', isLocal: true, workspaceTrusted: true,
  deviceMode: 'auto', permissionMode: 'ask', gpuInfo: '', theme: 'auto', activeFile: ''
};

const $ = (id) => document.getElementById(id);
const els = {
  messages: $('messages'), history: $('chatHistory'), historyPanel: $('historyPanel'), attachments: $('attachments'), suggestions: $('suggestions'), suggestionChip: $('suggestionChip'),
  prompt: $('prompt'), send: $('sendButton'), stop: $('stopButton'), attach: $('attachButton'),
  clear: $('clearButton'), historyToggle: $('historyButton'), permission: $('permissionButton'), cloud: $('cloudConnectionButton'), api: $('apiKeyButton'), local: $('localModelButton'), test: $('testButton'),
  download: $('downloadModelButton'),
  settings: $('settingsButton'), dialog: $('settingsDialog'), runtime: $('runtimeInfo'),
  capability: $('capabilityInfo'), advanced: $('advancedSettingsButton'), support: $('supportButton'),
  deviceMode: $('deviceMode'), gpuInfo: $('gpuInfo'), themeMode: $('themeMode'),
  contextTokens: $('contextTokens'), contextSupport: $('contextSupport'), maxUpload: $('maxUploadMegabytes'),
  runTimer: $('runTimer'), agents: $('agentsButton'), agentsCount: $('agentsCount'), activeFile: $('activeFile'),
  agentDialog: $('agentDialog'), agentSummary: $('agentSummary'), agentMap: $('agentMap')
};

document.querySelectorAll('.mode').forEach((control) => control.addEventListener('click', () => {
  mode = control.dataset.mode;
  persistComposerState();
  // The extension needs the mode too: typing suggestions are offered in Agent mode only.
  vscode.postMessage({ type: 'modeChanged', mode });
  renderModes();
  updatePlaceholder();
}));
els.send.addEventListener('click', send);
els.stop.addEventListener('click', () => vscode.postMessage({ type: 'stop' }));
els.attach.addEventListener('click', () => vscode.postMessage({ type: 'attachFiles' }));
els.clear.addEventListener('click', () => {
  cancelEditing(true);
  vscode.postMessage({ type: 'clearChat' });
});
els.historyToggle.addEventListener('click', () => setHistoryOpen(els.historyPanel.classList.contains('hidden')));
els.permission.addEventListener('click', () => vscode.postMessage({ type: 'selectPermissionMode' }));
els.api.addEventListener('click', () => vscode.postMessage({ type: 'setApiKey' }));
els.cloud.addEventListener('click', () => vscode.postMessage({ type: 'selectCloudConnection' }));
els.local.addEventListener('click', () => vscode.postMessage({ type: 'selectLocalModel' }));
els.test.addEventListener('click', () => vscode.postMessage({ type: 'testConnection' }));
els.download.addEventListener('click', () => vscode.postMessage({ type: 'downloadModel' }));
els.settings.addEventListener('click', () => {
  renderSettings();
  els.dialog.showModal();
});
els.advanced.addEventListener('click', () => vscode.postMessage({ type: 'openSettings' }));
els.deviceMode.addEventListener('change', () => vscode.postMessage({ type: 'setDeviceMode', value: els.deviceMode.value }));
// Limits: the extension saves each value as soon as it is changed, then reports what the model supports.
els.contextTokens.addEventListener('change', () => vscode.postMessage({ type: 'setContextTokens', value: els.contextTokens.value }));
els.maxUpload.addEventListener('change', () => vscode.postMessage({ type: 'setMaxUpload', value: els.maxUpload.value }));
els.themeMode.addEventListener('change', () => vscode.postMessage({ type: 'setTheme', value: els.themeMode.value }));
els.support.addEventListener('click', () => vscode.postMessage({ type: 'supportDeveloper' }));
els.agents.addEventListener('click', () => {
  renderAgentMap();
  els.agentDialog.showModal();
});
// Suggestions step aside as soon as the user starts typing their own prompt.
els.prompt.addEventListener('input', () => renderSuggestions());
els.prompt.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && editingMessageId) {
    event.preventDefault();
    cancelEditing(false);
    return;
  }
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    send();
  }
});

// Everything the extension sends to this panel goes through one function (hostMessages.js).
window.addEventListener('message', handleHostMessage);

renderModes();
updatePlaceholder();
vscode.postMessage({ type: 'ready' });
vscode.postMessage({ type: 'modeChanged', mode });
