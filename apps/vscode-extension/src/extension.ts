import * as vscode from 'vscode';
import { AgentController } from './AgentManagement/AgentController';
import { ProviderManager } from './ModelProviders/ProviderManager';
import { ContextCollector } from './WorkspaceAccess/ContextCollector';
import { DIFF_SCHEME, DiffContentProvider } from './ChangeReview/DiffContentProvider';
import { InlineReview } from './ChangeReview/InlineReview';
import { InlineSuggestions } from './TypingSuggestions/InlineSuggestions';
import { SUGGESTION_BLOCKED_COMMAND, SUGGESTION_STATUS_COMMAND, SUGGESTION_WORKING_COMMAND, SuggestionStatus } from './TypingSuggestions/SuggestionStatus';
import { completionModel } from './TypingSuggestions/completionText';
import { EditProposalManager } from './ChangeReview/EditProposalManager';
import { PlanManager } from './PlansAndTodos/PlanManager';
import { TodoManager } from './PlansAndTodos/TodoManager';
import { LocalCredentialStore } from './ModelProviders/LocalCredentialStore';
import { LlamaCppRuntime } from './LocalModelRuntime/LlamaCppRuntime';
import { WorkspaceTools } from './WorkspaceAccess/WorkspaceTools';
import { CommandRunner } from './WorkspaceAccess/CommandRunner';
import { AttachmentService } from './DocumentHandling/AttachmentService';
import { ChatViewProvider } from './ChatInterface/ChatViewProvider';
import { ModelInfo, ProviderId } from './SharedUtilities/types';
import { getConfig, updateModel, updateOpenAICompatibleAllowInsecureTls, updateOpenAICompatibleBaseUrl, updateProvider } from './Settings/config';
import { LocalChatHistory } from './ChatInterface/LocalChatHistory';
import { ChatGPTAuthManager } from './ChatGPTSignIn';
import { preferredChatGPTModel } from './ModelProviders/ChatGPTProvider';

/** The local llama.cpp runtime, kept here so deactivate() can stop it. */
let localLlama: LlamaCppRuntime | undefined;
/** The "Vectra" log channel shown in VS Code's Output panel. */
let extensionOutput: vscode.OutputChannel | undefined;

/** Called by VS Code when the extension starts; sets up logging and reports any startup failure. */
export function activate(context: vscode.ExtensionContext): void {
  extensionOutput = vscode.window.createOutputChannel('Vectra');
  context.subscriptions.push(extensionOutput);
  extensionOutput.appendLine(`[Vectra] Activating ${context.extension.packageJSON.version ?? ''} on VS Code ${vscode.version}`);
  extensionOutput.appendLine(`[Vectra] Workspace trusted: ${vscode.workspace.isTrusted}`);

  try {
    activateVectra(context, extensionOutput);
  } catch (error) {
    const text = messageOf(error);
    extensionOutput.appendLine(`[Vectra] Activation failed: ${text}`);
    if (error instanceof Error && error.stack) extensionOutput.appendLine(error.stack);
    void vscode.window.showErrorMessage(`Vectra failed to activate: ${text}`, 'Show Logs').then((choice) => {
      if (choice === 'Show Logs') extensionOutput?.show(true);
    });
  }
}

/** Builds every service, the chat view and the status bar button, then registers all commands. */
function activateVectra(context: vscode.ExtensionContext, output: vscode.OutputChannel): void {
  // Create the services the extension is built from and wire them together.
  const credentials = new LocalCredentialStore();
  const chatgpt = new ChatGPTAuthManager(context);
  const history = new LocalChatHistory();
  localLlama = new LlamaCppRuntime();
  const providers = new ProviderManager(credentials, chatgpt);
  const tools = new WorkspaceTools();
  const commands = new CommandRunner();
  const attachments = new AttachmentService();
  const patches = new EditProposalManager(tools);
  const todos = new TodoManager();
  const plans = new PlanManager();
  const diffs = new DiffContentProvider(patches);
  const controller = new AgentController(providers, new ContextCollector(), tools, patches, commands, todos, plans);
  const chat = new ChatViewProvider(
    context.extensionUri,
    controller,
    patches,
    todos,
    plans,
    diffs,
    credentials,
    chatgpt,
    localLlama,
    attachments,
    context.workspaceState,
    history,
    String(context.extension.packageJSON.version ?? '')
  );

  // Status bar button that opens the chat panel.
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  status.text = '$(sparkle) Vectra';
  status.tooltip = 'Open Vectra AI coding agent';
  status.command = 'vectra.open';
  status.show();

  // A change accepted or rejected in the editor must show up in the chat panel too.
  // Typing suggestions: only in Agent mode, with a model selected, and never while a request is using the model.
  // The status bar item shows which of these is in the way, so a missing suggestion is never a mystery.
  const suggestionStatus = new SuggestionStatus(() => {
    const config = getConfig();
    if (!config.inlineSuggestions) return 'they are turned off in settings (vectra.inlineSuggestions)';
    if (chat.mode !== 'agent') return 'Vectra is not in Agent mode';
    if (!completionModel(config)) return 'no model is selected';
    if (!vscode.workspace.isTrusted) return 'this workspace is not trusted';
    if (chat.isBusy) return 'Vectra is busy with a request';
    return undefined;
  }, (state, detail) => chat.showSuggestionState(state, detail));
  chat.onModeChanged = () => suggestionStatus.refresh();
  // Register the typing-suggestion provider, its toolbar commands, and the events that refresh its status.
  context.subscriptions.push(
    suggestionStatus,
    vscode.workspace.onDidChangeConfiguration((event) => { if (event.affectsConfiguration('vectra')) suggestionStatus.refresh(); }),
    vscode.window.onDidChangeActiveTextEditor(() => suggestionStatus.refresh()),
    vscode.languages.registerInlineCompletionItemProvider({ pattern: '**' }, new InlineSuggestions(providers, suggestionStatus)),
    // The editor toolbar swaps between three icons; all of them open the same explanation.
    ...[SUGGESTION_WORKING_COMMAND, SUGGESTION_BLOCKED_COMMAND].map((id) => vscode.commands.registerCommand(id, () => vscode.commands.executeCommand(SUGGESTION_STATUS_COMMAND))),
    vscode.commands.registerCommand(SUGGESTION_STATUS_COMMAND, async () => {
      suggestionStatus.refresh();
      const reason = suggestionStatus.reason;
      // With no model chosen, offer to pick one instead of only explaining.
      if (reason === 'no model is selected') {
        const pick = await vscode.window.showWarningMessage('Vectra typing suggestions need a model. None is selected for the current connection.', 'Select model');
        if (pick) await vscode.commands.executeCommand('vectra.selectModel');
        return;
      }
      // Otherwise explain the current state and offer a button to turn suggestions on or off.
      const detail = reason
        ? `Typing suggestions are not available: ${reason}.`
        : `Typing suggestions are on, using ${completionModel(getConfig())}. Pause while typing, or write a comment and press Enter; Tab accepts.`;
      const failure = suggestionStatus.error ? ` The last request failed: ${suggestionStatus.error}` : '';
      const toggle = getConfig().inlineSuggestions ? 'Turn off' : 'Turn on';
      if (await vscode.window.showInformationMessage(detail + failure, toggle) === toggle) {
        await vscode.workspace.getConfiguration('vectra').update('inlineSuggestions', !getConfig().inlineSuggestions, vscode.ConfigurationTarget.Global);
      }
    })
  );
  // In-editor review of proposed changes; the chat refreshes whenever one is accepted or rejected.
  context.subscriptions.push(new InlineReview(patches, () => getConfig().inlineReview), patches.onDidChange(() => void chat.refresh()));
  // Register the chat view, the diff provider, every Vectra command, and the settings and trust listeners.
  context.subscriptions.push(
    localLlama,
    commands,
    status,
    vscode.workspace.registerTextDocumentContentProvider(DIFF_SCHEME, diffs),
    vscode.window.registerWebviewViewProvider(ChatViewProvider.viewType, chat, {
      webviewOptions: { retainContextWhenHidden: true }
    }),
    vscode.commands.registerCommand('vectra.open', async () => {
      output.appendLine('[Vectra] Open requested.');
      await chat.reveal();
    }),
    vscode.commands.registerCommand('vectra.showLogs', () => output.show(true)),
    vscode.commands.registerCommand('vectra.checkSelection', () => chat.checkSelection()),
    vscode.commands.registerCommand('vectra.attachFiles', async () => {
      await chat.attachFiles();
    }),
    vscode.commands.registerCommand('vectra.selectMmproj', async () => {
      // Choose a vision projector (mmproj) file, then restart the local model so it can read images.
      if (!requireTrustedWorkspace('select a local vision projector')) return;
      try {
        const projector = await localLlama!.selectMmproj();
        if (projector && getConfig().localModelPath) {
          await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Vectra: restarting local model with vision…' }, () => localLlama!.startConfiguredModel());
          await chat.refresh();
          void vscode.window.showInformationMessage(`Vectra vision projector ready: ${projector}`);
        }
      } catch (error) { void vscode.window.showErrorMessage(`Vectra mmproj failed: ${messageOf(error)}`); }
    }),
    vscode.commands.registerCommand('vectra.selectLocalModel', async () => {
      // Let the user pick a GGUF model file from disk and start it.
      if (!requireTrustedWorkspace('launch a local model')) return;
      try {
        const modelId = await localLlama!.chooseLocalModel();
        if (modelId) {
          await chat.refresh();
          void vscode.window.showInformationMessage(`Vectra local model ready: ${modelId}`);
        }
      } catch (error) {
        output.appendLine(`[Vectra] Local model error: ${messageOf(error)}`);
        void vscode.window.showErrorMessage(`Vectra local model failed: ${messageOf(error)}`);
      }
    }),
    vscode.commands.registerCommand('vectra.downloadModel', async () => {
      // Download a model file, then select and start it.
      if (!requireTrustedWorkspace('download a local model')) return;
      try {
        const modelId = await localLlama!.downloadAndSelectModel();
        if (modelId) {
          await chat.refresh();
          void vscode.window.showInformationMessage(`Vectra local model ready: ${modelId}`);
        }
      } catch (error) {
        output.appendLine(`[Vectra] Model download error: ${messageOf(error)}`);
        void vscode.window.showErrorMessage(`Vectra model download failed: ${messageOf(error)}`);
      }
    }),
    vscode.commands.registerCommand('vectra.setApiKey', async () => {
      await configureCloudProvider(credentials, providers, chat);
    }),
    vscode.commands.registerCommand('vectra.connectChatGPT', async () => {
      await configureChatGPT(chatgpt, providers, chat);
    }),
    vscode.commands.registerCommand('vectra.connectClaude', async () => {
      await configureClaude(credentials, providers, chat);
    }),
    vscode.commands.registerCommand('vectra.selectCloudConnection', async () => {
      // The first button is account sign-in only. Claude has none for other apps, so it is reached through API Key.
      await configureChatGPT(chatgpt, providers, chat);
    }),
    vscode.commands.registerCommand('vectra.selectProvider', async () => {
      const picked = await vscode.window.showQuickPick(providerItems(), {
        title: 'Vectra: Advanced provider selection',
        placeHolder: `Current: ${getConfig().provider}`
      });
      if (!picked) return;
      // Switching provider clears the model, because model names differ between providers.
      await updateProvider(picked.id);
      await updateModel('');
      await chat.refresh();
    }),
    vscode.commands.registerCommand('vectra.selectModel', async () => {
      await selectProviderModel(providers, chat);
    }),
    vscode.commands.registerCommand('vectra.testConnection', async () => {
      try {
        // A local model has to be running before its connection can be tested.
        if (getConfig().provider === 'llamaCpp' && !localLlama!.isReady) {
          if (!requireTrustedWorkspace('launch a local model')) return;
          const started = await localLlama!.startConfiguredModel();
          if (!started) throw new Error('No local GGUF model is selected. Click Local Model first.');
        }
        const result = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: 'Testing Vectra model connection…' },
          () => providers.testConnection()
        );
        void vscode.window.showInformationMessage(result);
      } catch (error) {
        void vscode.window.showErrorMessage(`Vectra connection failed: ${messageOf(error)}`);
      }
    }),
    vscode.commands.registerCommand('vectra.openSettings', async () => {
      await vscode.commands.executeCommand('workbench.action.openSettings', '@ext:laudarisd.vectra-ai');
    }),
    vscode.commands.registerCommand('vectra.supportDeveloper', async () => {
      // Open the configured support link, but only when it is a valid HTTPS URL.
      const url = getConfig().supportDeveloperUrl.trim();
      if (!url) {
        void vscode.window.showInformationMessage('No developer support URL is configured. Set vectra.supportDeveloperUrl first.');
        return;
      }
      let uri: vscode.Uri;
      try { uri = vscode.Uri.parse(url, true); } catch { void vscode.window.showErrorMessage('The configured developer support URL is invalid.'); return; }
      if (uri.scheme !== 'https') { void vscode.window.showErrorMessage('Developer support URL must use HTTPS.'); return; }
      await vscode.env.openExternal(uri);
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('vectra')) void chat.refresh();
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => {
      output.appendLine('[Vectra] Workspace trust granted.');
      void chat.refresh();
      // Now that the workspace is trusted, start the configured local model if it is not running yet.
      if (getConfig().provider === 'llamaCpp' && getConfig().localModelPath && !localLlama!.isRunning) {
        void localLlama!.startConfiguredModel().then(() => chat.refresh()).catch((error) => {
          output.appendLine(`[Vectra] Local model did not auto-start after trust: ${messageOf(error)}`);
        });
      }
    })
  );

  output.appendLine('[Vectra] View provider and commands registered.');

  // Only auto-run a local executable in a trusted workspace.
  if (vscode.workspace.isTrusted && getConfig().provider === 'llamaCpp' && getConfig().localModelPath) {
    void localLlama.startConfiguredModel().then(() => chat.refresh()).catch((error) => {
      output.appendLine(`[Vectra] Local model did not auto-start: ${messageOf(error)}`);
    });
  }

  // A VSIX can be installed successfully while its Activity Bar container is hidden by a restored
  // layout. On the first activation of this fixed release, explicitly reveal Vectra and keep a
  // status-bar entry as a permanent fallback.
  const firstVisibleKey = 'vectra.ui.v1_0_0.sidebar.revealed';
  if (!context.globalState.get<boolean>(firstVisibleKey)) {
    void context.globalState.update(firstVisibleKey, true);
    setTimeout(() => {
      void chat.reveal().then(() => {
        output.appendLine('[Vectra] First-run view revealed.');
      }).catch((error) => {
        output.appendLine(`[Vectra] Could not auto-reveal view: ${messageOf(error)}`);
        void vscode.window.showInformationMessage('Vectra is installed. Open it from the status bar or Command Palette.', 'Open Vectra').then((choice) => {
          if (choice === 'Open Vectra') void vscode.commands.executeCommand('vectra.open');
        });
      });
    }, 800);
  }
}

/** Called by VS Code on shutdown; stops the local model process. */
export function deactivate(): void {
  extensionOutput?.appendLine('[Vectra] Deactivating.');
  void localLlama?.stop();
}

/** Returns true in a trusted workspace; otherwise asks the user to trust it and returns false. */
function requireTrustedWorkspace(action: string): boolean {
  if (vscode.workspace.isTrusted) return true;
  // Modal on purpose: a toast here is invisible when notifications are silenced,
  // which makes the Local Model button look like it does nothing at all.
  void vscode.window.showWarningMessage(`Trust this workspace before Vectra can ${action}.`, { modal: true }, 'Manage Workspace Trust').then((choice) => {
    if (choice === 'Manage Workspace Trust') void vscode.commands.executeCommand('workbench.trust.manage');
  });
  return false;
}

/** Walks the user through picking an API provider, entering its key, and choosing a model. */
async function configureCloudProvider(
  credentials: LocalCredentialStore,
  providers: ProviderManager,
  chat: ChatViewProvider
): Promise<void> {
  // Step 1: choose which API provider to set up.
  const cloudItems: Array<vscode.QuickPickItem & { id: ProviderId }> = [
    { id: 'openai', label: 'OpenAI', description: 'Use your OpenAI API key' },
    { id: 'anthropic', label: 'Anthropic / Claude', description: 'Use your Anthropic API key' },
    { id: 'gemini', label: 'Google Gemini', description: 'Use your Gemini API key' },
    { id: 'openaiCompatible', label: 'Local API', description: 'Remote/self-hosted OpenAI-compatible host and API key' }
  ];
  const current = getConfig().provider;
  const picked = await vscode.window.showQuickPick(cloudItems, {
    title: 'Vectra: API Key',
    placeHolder: cloudItems.some((x) => x.id === current) ? `Current provider: ${current}` : 'Choose your API provider'
  });
  if (!picked) return;

  // Step 2: ask for the API key, pre-filled with any key already saved.
  const existing = await credentials.get(picked.id);
  const key = await vscode.window.showInputBox({
    title: `Vectra: ${picked.label} API key`,
    prompt: `Stored only on this computer in ${credentials.filePath}. Vectra does not upload or sync the key.`,
    value: existing ?? '',
    password: true,
    ignoreFocusOut: true,
    placeHolder: 'Paste API key'
  });
  if (key === undefined) return;
  if (!key.trim()) {
    void vscode.window.showWarningMessage('An API key is required for this provider.');
    return;
  }
  // Step 3 (Local API only): ask for the server address and whether to accept an untrusted certificate.
  if (picked.id === 'openaiCompatible') {
    const currentConfig = getConfig();
    const baseUrl = await vscode.window.showInputBox({
      title: 'Vectra: Local API host',
      prompt: 'Enter the OpenAI-compatible base URL. Include /v1 when your server requires it.',
      value: currentConfig.openaiCompatibleBaseUrl,
      ignoreFocusOut: true,
      placeHolder: 'https://your-server.example/v1',
      validateInput: (value) => {
        try { const url = new URL(value.trim()); return ['http:', 'https:'].includes(url.protocol) ? undefined : 'Use an http:// or https:// URL.'; }
        catch { return 'Enter a valid URL, for example https://server.example/v1'; }
      }
    });
    if (baseUrl === undefined) return;
    let allowInsecureTls = false;
    if (baseUrl.trim().toLowerCase().startsWith('https://')) {
      const choice = await vscode.window.showWarningMessage(
        'Does this Local API use a self-signed or otherwise untrusted certificate? Disabling certificate verification makes interception possible.',
        { modal: true },
        'Keep verification',
        'Allow certificate (Shows model)'
      );
      if (!choice) return;
      allowInsecureTls = choice === 'Allow certificate (Shows model)';
    }
    await updateOpenAICompatibleBaseUrl(baseUrl.trim());
    await updateOpenAICompatibleAllowInsecureTls(allowInsecureTls);
  }
  // Save the key, switch to this provider, and clear the previous provider's model.
  await credentials.set(picked.id, key);
  await updateProvider(picked.id);
  await updateModel('');
  await chat.refresh();

  // Finally offer the model picker; the key stays saved even if listing models fails.
  try {
    await selectProviderModel(providers, chat);
  } catch (error) {
    void vscode.window.showWarningMessage(`API key saved locally, but model discovery failed: ${messageOf(error)}`);
  }
}

/**
 * Anthropic does not provide Claude consumer-plan OAuth to general third-party
 * apps. Keep this dedicated path honest and simple: send users to the official
 * Console when they need a key, then store that key using Vectra's existing
 * local credential store and immediately offer model selection.
 */
async function configureClaude(
  credentials: LocalCredentialStore,
  providers: ProviderManager,
  chat: ChatViewProvider
): Promise<void> {
  // Ask whether the user already has a key or needs to open the Console to create one.
  const choice = await vscode.window.showInformationMessage(
    'Connect Claude using an Anthropic Console API key. Claude app subscriptions and API usage are separate.',
    { modal: true },
    'I have an API key',
    'Get API key'
  );
  if (!choice) return;
  if (choice === 'Get API key') {
    await vscode.env.openExternal(vscode.Uri.parse('https://platform.claude.com/settings/keys'));
  }
  // Ask for the key, pre-filled with any key already saved.
  const existing = await credentials.get('anthropic');
  const key = await vscode.window.showInputBox({
    title: 'Vectra: Connect Claude',
    prompt: `Paste an Anthropic Console API key. It stays on this computer in ${credentials.filePath}.`,
    value: existing ?? '',
    password: true,
    ignoreFocusOut: true,
    placeHolder: 'sk-ant-…'
  });
  if (key === undefined) return;
  if (!key.trim()) {
    void vscode.window.showWarningMessage('Enter an Anthropic API key to connect Claude.');
    return;
  }
  // Save the key, switch to Anthropic, then offer the model picker.
  await credentials.set('anthropic', key.trim());
  await updateProvider('anthropic');
  await updateModel('');
  await chat.refresh();
  try {
    await selectProviderModel(providers, chat);
  } catch (error) {
    void vscode.window.showWarningMessage(`Claude key saved locally, but model discovery failed: ${messageOf(error)}`);
  }
}

/** Signs in to ChatGPT, or offers continue / change model / sign out when already signed in. */
async function configureChatGPT(
  auth: ChatGPTAuthManager,
  providers: ProviderManager,
  chat: ChatViewProvider
): Promise<void> {
  // Already signed in: offer account actions instead of signing in again.
  const identity = await auth.identity();
  if (identity) {
    const choice = await vscode.window.showQuickPick([
      { label: '$(account) Continue with this account', description: identity.email, action: 'continue' as const },
      { label: '$(list-selection) Select ChatGPT model', description: 'Change the model used by Vectra', action: 'model' as const },
      { label: '$(sign-out) Sign out', description: 'Remove ChatGPT credentials from this computer', action: 'signout' as const }
    ], { title: 'Vectra: ChatGPT', placeHolder: `Connected as ${identity.email}` });
    if (!choice) return;
    // Signing out falls back to the local model provider if ChatGPT was the active one.
    if (choice.action === 'signout') {
      await auth.signOut();
      if (getConfig().provider === 'chatgpt') {
        await updateProvider('llamaCpp');
        await updateModel('');
      }
      await chat.refresh();
      void vscode.window.showInformationMessage('Vectra signed out of ChatGPT.');
      return;
    }
    await updateProvider('chatgpt');
    if (choice.action === 'model') await selectProviderModel(providers, chat);
    else await selectDefaultChatGPTModel(providers, chat);
    await chat.refresh();
    return;
  }

  // Not signed in yet: run the sign-in, then switch to ChatGPT with a default model.
  const connected = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Vectra: waiting for ChatGPT sign-in…', cancellable: false },
    () => auth.signIn()
  );
  await updateProvider('chatgpt');
  await updateModel('');
  await chat.refresh();
  void vscode.window.showInformationMessage(`Vectra connected to ChatGPT as ${connected.email}.`);
  await selectDefaultChatGPTModel(providers, chat);
}

/** Select a low-cost account model without interrupting login with a picker. */
async function selectDefaultChatGPTModel(providers: ProviderManager, chat: ChatViewProvider): Promise<void> {
  const models = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Vectra: choosing an efficient ChatGPT model…' },
    () => providers.listModels()
  );
  const model = preferredChatGPTModel(models);
  if (!model) throw new Error('This ChatGPT account did not return any models available to Vectra.');
  await updateModel(model.id);
  await chat.refresh();
}

/** Loads the current provider's models and lets the user pick one or type a model ID. */
async function selectProviderModel(providers: ProviderManager, chat: ChatViewProvider): Promise<void> {
  const config = getConfig();
  // Local models are files on disk, so they use their own picker.
  if (config.provider === 'llamaCpp') {
    await vscode.commands.executeCommand('vectra.selectLocalModel');
    return;
  }
  // Ask the provider for its list of models.
  const models: ModelInfo[] = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `Vectra: loading ${config.provider} models…` },
    () => providers.listModels()
  );
  if (config.provider === 'chatgpt' && models.length === 0) {
    throw new Error('This ChatGPT account did not return any models available to Vectra. Try reconnecting with an eligible ChatGPT account.');
  }
  // Manual selection is an advanced path. Login uses the economical automatic
  // choice above, while this picker lets an informed user override it.
  if (config.provider === 'chatgpt' && !config.model) {
    await updateModel(preferredChatGPTModel(models)?.id ?? models[0].id);
    await chat.refresh();
  }
  // Show the list plus an entry for typing a model ID by hand.
  const manual = '$(edit) Enter model ID manually…';
  const picked = await vscode.window.showQuickPick([
    ...models.map((model) => ({ label: model.label || model.id, description: model.label ? model.id : model.detail, detail: model.label ? model.detail : undefined })),
    { label: manual, description: 'Use an exact model ID' }
  ], { title: 'Vectra: Select AI model', placeHolder: config.model ? `Current: ${config.model}` : 'Choose a model' });
  if (!picked) return;
  // Turn the picked row back into a model ID, then save it.
  let id = picked.label;
  if (picked.label === manual) {
    const value = await vscode.window.showInputBox({ title: 'Vectra: Model ID', value: config.model });
    if (!value?.trim()) return;
    id = value.trim();
  } else {
    const match = models.find((m) => m.label === picked.label || m.id === picked.label || m.id === picked.description);
    id = match?.id ?? picked.description ?? picked.label;
  }
  await updateModel(id);
  await chat.refresh();
}

/** The full provider list shown by the advanced "select provider" command. */
function providerItems(): Array<vscode.QuickPickItem & { id: ProviderId }> {
  return [
    { id: 'llamaCpp', label: 'Local llama.cpp', description: 'GGUF model selected from your computer' },
    { id: 'ollama', label: 'Ollama', description: 'Advanced: existing Ollama server' },
    { id: 'chatgpt', label: 'ChatGPT', description: 'Use an eligible ChatGPT plan without an API key' },
    { id: 'openai', label: 'OpenAI' },
    { id: 'anthropic', label: 'Anthropic / Claude' },
    { id: 'gemini', label: 'Google Gemini' },
    { id: 'openaiCompatible', label: 'Local API', description: 'Remote/self-hosted OpenAI-compatible endpoint' }
  ];
}
/** Turns any thrown value into a readable message. */
function messageOf(error: unknown): string { return error instanceof Error ? error.message : String(error); }
