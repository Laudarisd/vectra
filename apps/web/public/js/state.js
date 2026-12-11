export { state, $, els, saveLocalConfig, persistSession };

// Name under which the local llama.cpp settings are saved in the browser's localStorage.
const LOCAL_CONFIG_KEY = 'vectra.local.config.v1';
// Everything the page remembers while it is open: the chat, its attachments and the model connection.
const state = {
  messages: [],
  attachments: [],
  busy: false,
  chatAbort: null,
  currentChatId: '',
  history: [],
  editingIndex: -1,
  provider: sessionStorage.getItem('vectra.provider') || 'openai',
  apiKey: sessionStorage.getItem('vectra.apiKey') || '',
  baseUrl: sessionStorage.getItem('vectra.baseUrl') || '',
  allowInsecureTls: sessionStorage.getItem('vectra.allowInsecureTls') === 'true',
  model: sessionStorage.getItem('vectra.model') || '',
  local: loadLocalConfig(),
  localStatus: { status: 'stopped', running: false, logs: [] },
  localBusy: false,
  detectedRuntimes: [],
  pendingDetectedModel: '',
  pendingDetectedBaseUrl: '',
  downloadDirectory: ''
};

// Shorthand for finding a page element by its id.
const $ = (id) => document.getElementById(id);
// Every page element the script uses, looked up once.
const els = {
  messages: $('messages'), prompt: $('prompt'), send: $('send'), attach: $('attach'), fileInput: $('fileInput'), attachments: $('attachments'),
  viewerPanel: $('viewerPanel'), viewerTitle: $('viewerTitle'), viewerMeta: $('viewerMeta'), viewerDownload: $('viewerDownload'), viewerClose: $('viewerClose'), viewerStage: $('viewerStage'),
  model: $('model'), testConnection: $('testConnection'), localStatusPill: $('localStatusPill'),
  settings: $('settings'), dialog: $('settingsDialog'), settingsProvider: $('settingsProvider'), apiFields: $('apiFields'), localSettingsHint: $('localSettingsHint'),
  autoDetectFields: $('autoDetectFields'), detectedModelList: $('detectedModelList'), refreshDetectedModels: $('refreshDetectedModels'), addDetectedModelFolder: $('addDetectedModelFolder'),
  localRuntimeFields: $('localRuntimeFields'), downloadFields: $('downloadFields'),
  apiKey: $('apiKey'), claudeConnectHelp: $('claudeConnectHelp'), localApiFields: $('localApiFields'), localApiBaseUrl: $('localApiBaseUrl'), localApiAllowInsecureTls: $('localApiAllowInsecureTls'), saveSettings: $('saveSettings'), newChat: $('newChat'), dropZone: $('dropZone'),
  chatHistory: $('chatHistory'), refreshHistory: $('refreshHistory'),
  localDialogStatus: $('localDialogStatus'), localDialogStatusText: $('localDialogStatusText'), localDialogDetail: $('localDialogDetail'),
  localModelPath: $('localModelPath'), localMmprojPath: $('localMmprojPath'), localServerPath: $('localServerPath'), localPort: $('localPort'), localContext: $('localContext'),
  localGpuLayers: $('localGpuLayers'), localSplitMode: $('localSplitMode'), localTimeout: $('localTimeout'), localExtraArgs: $('localExtraArgs'), localCpuMoe: $('localCpuMoe'),
  localThreadProfile: $('localThreadProfile'), localThreads: $('localThreads'),
  localDevice: $('localDevice'), localGpuInfo: $('localGpuInfo'),
  localNoMmap: $('localNoMmap'), chooseLocalModel: $('chooseLocalModel'), chooseMmproj: $('chooseMmproj'), chooseLlamaServer: $('chooseLlamaServer'), startLocalModel: $('settingsTestConnection'),
  stopLocalModel: $('stopLocalModel'), localLogs: $('localLogs'), localModelSearch: $('localModelSearch'), searchLocalModels: $('searchLocalModels'), chooseModelFolder: $('chooseModelFolder'), localModelResults: $('localModelResults'),
  downloadModelHint: $('downloadModelHint'), downloadModelList: $('downloadModelList'),
  downloadModelSearch: $('downloadModelSearch'), searchDownloadModels: $('searchDownloadModels'), downloadModelProgress: $('downloadModelProgress'),
  stopDownloadModel: $('stopDownloadModel'), downloadDirectory: $('downloadDirectory'), chooseDownloadDirectory: $('chooseDownloadDirectory'),
  runTimer: $('runTimer'), agents: $('agentsButton'), agentsCount: $('agentsCount'), agentDialog: $('agentDialog'), agentSummary: $('agentSummary'), agentMap: $('agentMap')
};

/** Reads the saved local llama.cpp settings, using defaults for anything missing. */
function loadLocalConfig() {
  const defaults = { modelPath: '', mmprojPath: '', serverPath: '', port: 8080, contextSize: 8192, gpuLayers: 'auto', splitMode: 'layer', device: 'auto', timeoutSeconds: 3600, extraArgs: '', cpuMoe: false, noMmap: false };
  try { return { ...defaults, ...JSON.parse(localStorage.getItem(LOCAL_CONFIG_KEY) || '{}') }; }
  catch { return defaults; }
}
/** Saves the local llama.cpp settings in the browser. */
function saveLocalConfig() { localStorage.setItem(LOCAL_CONFIG_KEY, JSON.stringify(state.local)); }

/** Remembers the connection for this browser tab only (sessionStorage empties when the tab closes). */
function persistSession() {
  sessionStorage.setItem('vectra.provider', state.provider);
  sessionStorage.setItem('vectra.apiKey', state.apiKey);
  sessionStorage.setItem('vectra.baseUrl', state.baseUrl);
  sessionStorage.setItem('vectra.allowInsecureTls', String(state.allowInsecureTls));
  sessionStorage.setItem('vectra.model', state.model);
}
