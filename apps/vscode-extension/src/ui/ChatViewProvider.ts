// Beginner guide: Hosts the sidebar chat: sends state to the webview and handles every button and message from it.
import { randomBytes, randomUUID } from 'node:crypto';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { AgentController } from '../agent/AgentController';
import { AgentMode, Attachment, ChatMessage, EditProposal, PermissionMode } from '../types';
import { DeviceMode, getConfig, updateDeviceMode, updatePermissionMode, updateTheme } from '../utils/config';
import { detectGpus } from '../utils/gpu';
import { AttachmentService } from '../documents/AttachmentService';
import { DiffContentProvider } from '../workspace/DiffContentProvider';
import { LocalCredentialStore } from '../providers/LocalCredentialStore';
import { LlamaCppRuntime } from '../runtime/llama/LlamaCppRuntime';
import { EditProposalManager } from '../workspace/EditProposalManager';
import { suggestPrompts } from './PromptSuggestions';
import { revealInEditor } from '../navigation/FileNavigator';
import { asksForLocation, firstLineReference } from '../navigation/fileReferences';
import { PlanManager } from '../state/PlanManager';
import { TodoManager } from '../state/TodoManager';
import { AgentRuntimeEvent, AgentSession } from '../agent/AgentSession';
import { LocalChatHistory } from '../history/LocalChatHistory';
import { ChatGPTAuthManager } from '../auth/chatgpt';

interface WebviewMessage {
  type: string;
  text?: string;
  mode?: AgentMode;
  id?: string;
  editMessageId?: string;
  value?: string;
  line?: number;
  endLine?: number;
}

/** Coordinates the sidebar webview with extension-owned session state. */
export class ChatViewProvider implements vscode.WebviewViewProvider {
  static readonly viewType = 'vectra.chat';

  private static readonly HISTORY_KEY = 'vectra.chatHistory';
  private static readonly MODE_KEY = 'vectra.mode';
  private static readonly ACTIVE_CHAT_KEY = 'vectra.activeChatId';
  private static readonly MAX_STORED_MESSAGES = 300;

  private view?: vscode.WebviewView;
  private readonly session: AgentSession<ChatMessage>;
  private readonly pendingAttachments: Attachment[] = [];
  private readonly messageAttachments = new Map<string, Attachment[]>();
  private abortController?: AbortController;
  private pendingPlanRevision = '';
  private pendingSelectionCheck = false;
  private activeChatId: string = randomUUID();
  private hasResolvedView = false;

  private get messages(): ChatMessage[] { return this.session.messages; }
  private get busy(): boolean { return this.session.isBusy; }

  /** True while a request is running, when the model has no capacity for anything else. */
  get isBusy(): boolean { return this.busy; }

  /** Mirrors the typing-suggestion state at the top of the sidebar: the Vectra logo animates while a suggestion is being written. */
  showSuggestionState(state: string, detail: string): void {
    this.suggestionState = { state, detail };
    void this.post({ type: 'suggestionState', state, detail });
  }
  private suggestionState = { state: 'blocked', detail: '' };

  /** Called after the user switches mode in the sidebar. */
  onModeChanged?: () => void;

  /** The mode selected in the sidebar, remembered per workspace so it is known before the sidebar opens. */
  get mode(): AgentMode { return this.workspaceState.get<AgentMode>(ChatViewProvider.MODE_KEY, 'ask'); }

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly controller: AgentController,
    private readonly patches: EditProposalManager,
    private readonly todos: TodoManager,
    private readonly plans: PlanManager,
    private readonly diffs: DiffContentProvider,
    private readonly credentials: LocalCredentialStore,
    private readonly chatgpt: ChatGPTAuthManager,
    private readonly localLlama: LlamaCppRuntime,
    private readonly attachmentService: AttachmentService,
    private readonly workspaceState: vscode.Memento,
    private readonly history: LocalChatHistory,
    private readonly extensionVersion: string = ''
  ) {
    // Attachment payloads (base64/text) are deliberately not persisted here —
    // ChatMessage only carries attachment metadata, so history survives a
    // reload without workspaceState ballooning from re-stored file content.
    const saved = this.workspaceState.get<ChatMessage[]>(ChatViewProvider.HISTORY_KEY, []);
    const savedId = this.workspaceState.get<string>(ChatViewProvider.ACTIVE_CHAT_KEY, '');
    if (Array.isArray(saved) && saved.length) this.history.save(saved, getConfig().provider, getConfig().model, savedId || undefined);
    void this.workspaceState.update(ChatViewProvider.HISTORY_KEY, []);
    void this.workspaceState.update(ChatViewProvider.ACTIVE_CHAT_KEY, '');
    this.session = new AgentSession<ChatMessage>({
      messages: [],
      todos: this.todos,
      plans: this.plans
    });
    this.session.events.subscribe((event) => this.forwardRuntimeEvent(event));
  }

  private persistMessages(): void {
    const trimmed = this.messages.length > ChatViewProvider.MAX_STORED_MESSAGES
      ? this.messages.slice(-ChatViewProvider.MAX_STORED_MESSAGES)
      : this.messages;
    void this.workspaceState.update(ChatViewProvider.HISTORY_KEY, trimmed);
    void this.workspaceState.update(ChatViewProvider.ACTIVE_CHAT_KEY, this.activeChatId);
    if (trimmed.length) this.history.save(trimmed, getConfig().provider, getConfig().model, this.activeChatId);
  }

  private startNewChat(): void {
    this.session.clear();
    this.activeChatId = randomUUID();
    this.pendingAttachments.splice(0);
    this.messageAttachments.clear();
    void this.workspaceState.update(ChatViewProvider.HISTORY_KEY, []);
    void this.workspaceState.update(ChatViewProvider.ACTIVE_CHAT_KEY, '');
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    if (this.hasResolvedView) this.startNewChat();
    this.hasResolvedView = true;
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'media')]
    };
    webviewView.webview.html = this.getHtml(webviewView.webview);
    webviewView.webview.onDidReceiveMessage((message: WebviewMessage) => void this.handleMessage(message));
    // The status strip under the composer names the editor file Vectra reads as context.
    const postActiveFile = () => void this.post({ type: 'activeFile', value: activeFileLabel() });
    const editorWatch = vscode.Disposable.from(
      vscode.window.onDidChangeActiveTextEditor(postActiveFile),
      vscode.window.onDidChangeVisibleTextEditors(postActiveFile)
    );
    webviewView.onDidDispose(() => { editorWatch.dispose(); this.view = undefined; });
    void this.postState();
    if (this.pendingSelectionCheck) {
      this.pendingSelectionCheck = false;
      void this.runPrompt('selection', defaultSelectionPrompt());
    }
  }

  async reveal(): Promise<void> {
    await vscode.commands.executeCommand('workbench.view.extension.vectraSidebar');
  }

  async checkSelection(): Promise<void> {
    await this.reveal();
    if (!this.view) {
      this.pendingSelectionCheck = true;
      return;
    }
    await this.runPrompt('selection', defaultSelectionPrompt());
  }

  async refresh(): Promise<void> {
    await this.postState();
  }

  async attachFiles(): Promise<void> {
    try {
      const files = await this.attachmentService.pick();
      for (const file of files) {
        if (!this.pendingAttachments.some((item) => item.name === file.name && item.size === file.size)) {
          this.pendingAttachments.push(file);
        }
      }
      await this.postState();
    } catch (error) {
      void vscode.window.showErrorMessage(`Vectra attachment failed: ${messageOf(error)}`);
    }
  }

  private async handleMessage(message: WebviewMessage): Promise<void> {
    try {
      switch (message.type) {
        case 'ready':
          await this.postState();
          void this.post({ type: 'suggestionState', ...this.suggestionState });
          break;
        case 'modeChanged':
          if (message.mode && ['agent', 'ask', 'selection'].includes(message.mode)) await this.workspaceState.update(ChatViewProvider.MODE_KEY, message.mode);
          this.onModeChanged?.();
          break;
        case 'refreshHistory':
          await this.postState();
          break;
        case 'selectPermissionMode':
          await this.selectPermissionMode();
          break;
        case 'send':
          if (message.text?.trim() && message.mode) {
            await this.runPrompt(message.mode, message.text.trim(), message.editMessageId);
          }
          break;
        case 'stop':
          this.abortController?.abort();
          break;
        case 'attachFiles':
          await this.attachFiles();
          break;
        case 'removeAttachment':
          if (message.id) {
            const index = this.pendingAttachments.findIndex((item) => item.id === message.id);
            if (index >= 0) this.pendingAttachments.splice(index, 1);
            await this.postState();
          }
          break;
        case 'showDiff':
          if (message.id) await this.diffs.showDiff(message.id);
          break;
        case 'accept':
          if (message.id) {
            const accepted = this.patches.get(message.id);
            await this.patches.accept(message.id);
            if (accepted) this.markProposalBatchApplied([accepted.path]);
            this.patches.clearCompleted();
            this.persistMessages();
            await this.postState();
          }
          break;
        case 'reject':
          if (message.id) {
            this.patches.reject(message.id);
            this.patches.clearCompleted();
            await this.postState();
          }
          break;
        case 'undo':
          if (message.id) {
            await this.patches.undo(message.id);
            await this.postState();
          }
          break;
        case 'acceptAll':
          const acceptedPaths = this.patches.list()
            .filter((proposal) => proposal.status === 'pending')
            .map((proposal) => proposal.path);
          await this.patches.acceptAllPending();
          this.markProposalBatchApplied(acceptedPaths);
          this.patches.clearCompleted();
          this.persistMessages();
          await this.postState();
          break;
        case 'rejectAll':
          this.patches.rejectAllPending();
          this.patches.clearCompleted();
          await this.postState();
          break;
        case 'clearCompleted':
          this.patches.clearCompleted();
          await this.postState();
          break;
        case 'approvePlan':
          this.plans.approve();
          await this.postState();
          break;
        case 'rejectPlan':
          this.plans.reject();
          await this.postState();
          break;
        case 'requestPlanChanges':
          if (message.text?.trim()) {
            // Rejecting releases the suspended run. After it settles, send the
            // feedback as a visible user turn so the revised plan has context.
            this.pendingPlanRevision = message.text.trim();
            this.plans.reject();
            await this.postState();
          }
          break;
        case 'cancelPlan':
          // Cancelling is stronger than rejecting: resolve the approval wait
          // first, then stop the active run so the composer becomes available
          // instead of letting the model immediately propose another plan.
          this.plans.reject();
          this.abortController?.abort();
          await this.postState();
          break;
        case 'clearChat':
          this.startNewChat();
          await this.postState();
          break;
        case 'openHistory': {
          if (!message.id) break;
          const chat = this.history.get(message.id);
          if (!chat) break;
          this.startNewChat();
          this.activeChatId = chat.id;
          for (const item of chat.messages) this.session.addMessage(item);
          this.persistMessages();
          await this.postState();
          break;
        }
        case 'deleteHistory':
          if (message.id) {
            this.history.delete(message.id);
            if (message.id === this.activeChatId) this.startNewChat();
            await this.postState();
          }
          break;
        case 'setApiKey':
          await vscode.commands.executeCommand('vectra.setApiKey');
          break;
        case 'connectChatGPT':
          await vscode.commands.executeCommand('vectra.connectChatGPT');
          break;
        case 'connectClaude':
          await vscode.commands.executeCommand('vectra.connectClaude');
          break;
        case 'selectCloudConnection':
          await vscode.commands.executeCommand('vectra.selectCloudConnection');
          break;
        case 'selectLocalModel':
          await vscode.commands.executeCommand('vectra.selectLocalModel');
          break;
        case 'downloadModel':
          await vscode.commands.executeCommand('vectra.downloadModel');
          break;
        case 'selectMmproj':
          await vscode.commands.executeCommand('vectra.selectMmproj');
          break;
        case 'selectModel':
          await vscode.commands.executeCommand('vectra.selectModel');
          break;
        case 'openSettings':
          await vscode.commands.executeCommand('vectra.openSettings');
          break;
        case 'setDeviceMode':
          if (message.value === 'auto' || message.value === 'gpu' || message.value === 'cpu') {
            await updateDeviceMode(message.value);
            await this.postState();
          }
          break;
        case 'setTheme':
          if (message.value === 'auto' || message.value === 'grayWhite') {
            await updateTheme(message.value);
            await this.postState();
          }
          break;
        case 'testConnection':
          await vscode.commands.executeCommand('vectra.testConnection');
          break;
        case 'supportDeveloper':
          await vscode.commands.executeCommand('vectra.supportDeveloper');
          break;
        case 'openFile':
          if (!await revealInEditor({ path: message.value ?? '', line: message.line, endLine: message.endLine })) {
            void vscode.window.showInformationMessage(`Vectra could not find ${message.value || 'an open file'} in this workspace.`);
          }
          break;
        case 'openExternal':
          if (message.value && /^https?:\/\//i.test(message.value)) {
            await vscode.env.openExternal(vscode.Uri.parse(message.value));
          }
          break;
      }
    } catch (error) {
      const text = messageOf(error);
      void vscode.window.showErrorMessage(`Vectra: ${text}`);
      await this.post({ type: 'error', message: text });
    }
  }

  /**
   * Replace the stale "not written" review text after the write succeeds.
   * This updates chat state only; accepting the proposal already wrote files.
   */
  private markProposalBatchApplied(paths: string[]): void {
    if (!paths.length) return;
    const message = [...this.messages].reverse().find((item) =>
      item.role === 'assistant' &&
      item.content.includes('Nothing in this batch has been written to disk yet.') &&
      paths.some((filePath) => item.content.includes(filePath))
    );
    if (!message) return;
    message.content = message.content
      .replace('Nothing in this batch has been written to disk yet.', 'Accepted and written to disk successfully.')
      .replace(/\n\nUse Accept or Accept all below to apply (?:it|them)\./, '');
  }

  private async selectPermissionMode(): Promise<void> {
    const current = getConfig().permissionMode;
    const selected = await vscode.window.showQuickPick([
      {
        label: '$(shield) Ask me',
        description: current === 'ask' ? 'Current' : '',
        detail: 'Pause for plan, file-change, command, and path-operation approval.',
        value: 'ask' as PermissionMode
      },
      {
        label: '$(rocket) Full permission',
        description: current === 'full' ? 'Current' : '',
        detail: 'Apply edits and run commands without asking again. Commands can affect files outside this workspace.',
        value: 'full' as PermissionMode
      }
    ], { title: 'Vectra agent permissions', placeHolder: 'Choose how Agent mode handles workspace actions' });
    if (!selected) return;
    await updatePermissionMode(selected.value);
    await this.postState();
  }

  private async runPrompt(mode: AgentMode, text: string, editMessageId?: string): Promise<void> {
    if (this.busy) {
      void vscode.window.showInformationMessage('Vectra is already working. Stop the current request first.');
      return;
    }

    const config = getConfig();
    if (config.provider === 'llamaCpp' && !this.localLlama.isReady) {
      const started = await this.localLlama.startConfiguredModel();
      if (!started) throw new Error('No local GGUF model selected. Click Local Model first, or API Key for cloud.');
    }
    this.localLlama.unloadWhenIdle(0);

    const attachments = editMessageId
      ? this.branchFromEditedMessage(editMessageId)
      : this.pendingAttachments.splice(0);
    const userMessage: ChatMessage = {
      id: randomUUID(),
      role: 'user',
      content: text,
      createdAt: Date.now(),
      mode,
      attachments: attachments.map(toAttachmentMeta)
    };
    this.session.addMessage(userMessage);
    this.rememberAttachments(userMessage.id, attachments);
    this.persistMessages();

    // A resolved plan from a finished task must not linger in the UI as if it
    // still applied to this new one — AgentController.run() resets it too,
    // but doing it here keeps the very next postState() in sync immediately.
    if (mode === 'agent') this.plans.reset();

    this.abortController = new AbortController();

    // Streamed deltas (chat/ask replies only — see AgentController.converse)
    // are shown live under this id; the real message pushed below on
    // completion is what actually persists and survives a reload.
    const streamId = randomUUID();
    try {
      const result = await this.session.run(async ({ events, signal }) => {
        // AgentSession is already busy here. Publish that state before any
        // progress or token event so the webview reveals Stop and does not
        // clear the first playful activity line as a stale idle update.
        await this.postState();
        events.emit({ type: 'ui.progress', message: 'Reading your request and the workspace…' });
        return this.controller.run({
          mode,
          permissionMode: config.permissionMode,
          userText: text,
          history: this.messages.slice(0, -1),
          attachments,
          signal,
          onProgress: (progress) => events.emit({ type: 'ui.progress', message: progress }),
          onDelta: (delta) => events.emit({ type: 'ui.delta', id: streamId, delta }),
          onThinking: (delta) => events.emit({ type: 'ui.thinking', delta }),
          onTodosChanged: (todos) => events.emit({ type: 'ui.todos', todos }),
          onPlanChanged: (plan) => events.emit({ type: 'ui.plan', plan }),
          onProposalsChanged: () => void this.postState(),
          onSubagentEvent: (subagent) => events.emit({ type: 'ui.subagent', subagent }),
          onToolActivity: (activity) => events.emit({ type: 'ui.toolActivity', activity }),
          onUsage: (usage) => events.emit({ type: 'ui.usage', usage })
        });
      }, this.abortController.signal);
      this.session.addMessage({
        id: streamId,
        role: 'assistant',
        content: result.text,
        createdAt: Date.now()
      });
      // "Which line has the issue?" is answered by showing it, not only by naming it.
      const location = asksForLocation(text) ? firstLineReference(result.text) : undefined;
      if (location) void revealInEditor(location);
    } catch (error) {
      this.session.addMessage({
        id: streamId,
        role: 'assistant',
        content: this.abortController.signal.aborted ? 'Request stopped.' : `Error: ${messageOf(error)}`,
        createdAt: Date.now()
      });
    } finally {
      this.abortController = undefined;
      this.localLlama.unloadWhenIdle(getConfig().llamaCppIdleUnloadMinutes);
      this.persistMessages();
      await this.postState();
      const revision = this.pendingPlanRevision;
      this.pendingPlanRevision = '';
      if (revision) {
        queueMicrotask(() => void this.runPrompt('agent', `Revise the proposed plan with this feedback: ${revision}`));
      }
    }
  }

  /**
   * Remove the abandoned conversation branch and reuse the original message's
   * in-memory attachments. Pending proposals belong to the abandoned answer,
   * so they are rejected before the edited prompt runs again.
   */
  private branchFromEditedMessage(messageId: string): Attachment[] {
    const index = this.messages.findIndex((message) => message.id === messageId && message.role === 'user');
    if (index < 0) throw new Error('The message being edited is no longer available in this chat session.');

    const originalAttachments = this.messageAttachments.get(messageId) ?? [];
    const removed = this.messages.splice(index);
    for (const message of removed) this.messageAttachments.delete(message.id);

    const discarded = this.patches.list().filter((proposal) => proposal.status === 'pending').length;
    this.patches.rejectAllPending();
    if (discarded > 0) {
      const noun = discarded === 1 ? 'proposal' : 'proposals';
      void vscode.window.showInformationMessage(
        `Vectra discarded ${discarded} pending ${noun} from the message you're replacing. Nothing from it was written to disk.`
      );
    }

    // Attachments added while editing are included alongside the original set.
    const newlyAttached = this.pendingAttachments.splice(0);
    return deduplicateAttachments([...originalAttachments, ...newlyAttached]);
  }

  /** Retain a bounded number of attachment payloads for session-only resend. */
  private rememberAttachments(messageId: string, attachments: Attachment[]): void {
    if (!attachments.length) return;
    this.messageAttachments.set(messageId, [...attachments]);
    while (this.messageAttachments.size > 8) {
      const oldest = this.messageAttachments.keys().next().value as string | undefined;
      if (!oldest) break;
      this.messageAttachments.delete(oldest);
    }
  }

  private async postState(): Promise<void> {
    const config = getConfig();
    const activePlan = this.plans.get();
    // A model served by a runtime already running on this computer (picked under Local
    // Model) uses the OpenAI-compatible provider, but it is still a local model.
    const localRuntime = config.provider === 'openaiCompatible' && isLoopbackUrl(config.openaiCompatibleBaseUrl);
    const isLocal = config.provider === 'llamaCpp' || config.provider === 'ollama' || localRuntime;
    const chatgptConnected = await this.chatgpt.isSignedIn();
    const hasKey = isLocal || config.provider === 'openaiCompatible' || (config.provider === 'chatgpt' ? chatgptConnected : await this.credentials.has(config.provider));
    const chatgptIdentity = await this.chatgpt.identity();
    const localModelName = config.provider === 'llamaCpp'
      ? (config.localModelPath ? path.basename(config.localModelPath) : '')
      : config.provider === 'ollama' || localRuntime
        ? config.model
        : '';
    await this.post({
      type: 'state',
      messages: this.messages,
      history: this.history.list(),
      proposals: this.patches.list().map(toWebviewProposal),
      todos: this.todos.list(),
      // Resolved HITL cards are execution state, not permanent chat history.
      // Keep the approved plan internally for write gating, but remove its UI
      // card immediately after the user decides.
      plan: activePlan?.status === 'pending' ? activePlan : undefined,
      attachments: this.pendingAttachments.map(toAttachmentMeta),
      busy: this.busy,
      provider: config.provider,
      model: config.model,
      localModelName,
      localModelRunning: config.provider === 'llamaCpp' && this.localLlama.isReady,
      visionEnabled: config.provider === 'llamaCpp' && this.localLlama.visionEnabled,
      hasKey,
      chatgptConnected,
      chatgptAccount: chatgptIdentity?.email || '',
      isLocal,
      workspaceTrusted: vscode.workspace.isTrusted,
      deviceMode: config.deviceMode,
      permissionMode: config.permissionMode,
      theme: config.theme,
      activeFile: activeFileLabel(),
      suggestions: this.busy ? [] : suggestPrompts({
        lastUser: lastMessageText(this.messages, 'user'),
        lastAssistant: lastMessageText(this.messages, 'assistant'),
        pendingChanges: this.patches.list().filter((proposal) => proposal.status === 'pending').map((proposal) => proposal.path),
        activeFile: activeFileLabel()
      }),
      gpuInfo: await this.describeGpus(config.deviceMode)
    });
  }

  /** Only shells out to probe hardware when the user is actually looking at GPU mode. */
  private async describeGpus(deviceMode: DeviceMode): Promise<string> {
    if (deviceMode === 'cpu') return '';
    try {
      const gpus = await detectGpus();
      if (!gpus.length) return 'No GPU detected — falling back to CPU.';
      return `${gpus.length} GPU${gpus.length > 1 ? 's' : ''} detected: ${gpus.map((gpu) => gpu.name).join(', ')}`;
    } catch {
      return '';
    }
  }

  private async post(payload: unknown): Promise<void> {
    await this.view?.webview.postMessage(payload);
  }

  /** Translate host-neutral runtime events into the extension webview protocol. */
  private forwardRuntimeEvent(event: AgentRuntimeEvent): void {
    switch (event.type) {
      case 'ui.progress':
        void this.post({ type: 'progress', message: event.message });
        break;
      case 'ui.delta':
        void this.post({ type: 'chatDelta', id: event.id, delta: event.delta });
        break;
      case 'ui.thinking':
        void this.post({ type: 'thinking', delta: event.delta });
        break;
      case 'ui.todos':
        void this.post({ type: 'todoUpdate', todos: event.todos });
        break;
      case 'ui.plan':
        void this.post({ type: 'planUpdate', plan: event.plan });
        break;
      case 'ui.subagent':
        void this.post({ type: 'subagentUpdate', subagent: event.subagent });
        break;
      case 'ui.toolActivity':
        void this.post({ type: 'toolActivity', activity: event.activity });
        break;
      case 'ui.usage':
        void this.post({ type: 'usage', usage: event.usage });
        break;
    }
  }

  private getHtml(webview: vscode.Webview): string {
    const nonce = randomBytes(16).toString('hex');
    const script = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'main.js'));
    const fileLinks = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'fileLinks.js'));
    const style = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'main.css'));
    const icon = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'VectraLogo.png'));
    const theme = getConfig().theme === 'grayWhite' ? 'grayWhite' : '';
    return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1.0"/><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; img-src ${webview.cspSource} data:; script-src 'nonce-${nonce}';"/><link rel="stylesheet" href="${style}"/><title>Vectra</title></head><body data-theme="${theme}">
<main id="app">
<header class="topbar"><div class="brand-wrap"><img class="brand-icon" src="${icon}" alt=""/><span class="brand">Vectra</span><span id="suggestionChip" class="suggestion-chip hidden" role="status"></span></div><button id="settingsButton" class="settings-button" title="Vectra settings" aria-label="Vectra settings">⚙</button></header>
<section class="connection-bar"><button id="cloudConnectionButton" class="connection-button" title="Sign in with your ChatGPT account">ChatGPT</button><button id="apiKeyButton" class="connection-button">API Key</button><button id="localModelButton" class="connection-button">Local Model</button><button id="testButton" class="connection-button">Test</button><button id="downloadModelButton" class="connection-button">Download</button></section>
<nav class="modes"><button class="mode" data-mode="agent">Agent</button><button class="mode active" data-mode="ask">Ask</button><button class="mode" data-mode="selection">Check Selection</button></nav>
<section id="messages" class="messages" aria-live="polite"></section>
<section class="composer-wrap"><div id="historyPanel" class="history-panel hidden"><div class="history-title">Local history</div><div id="chatHistory" class="chat-history"></div></div><div id="attachments" class="attachment-list"></div><div id="suggestions" class="suggestions" aria-label="Suggested prompts"></div><textarea id="prompt" rows="3" placeholder="Ask Vectra…"></textarea><div class="composer-actions"><div class="left-actions"><button id="attachButton" class="secondary">＋ File</button><button id="clearButton" class="secondary">New Chat</button><button id="historyButton" class="secondary" title="Show saved local chats" aria-expanded="false" aria-controls="historyPanel">History</button><button id="permissionButton" class="secondary permission-button" title="Choose agent permissions" aria-haspopup="menu">Ask me <span aria-hidden="true">⌄</span></button></div><button id="sendButton" class="primary">Send</button><button id="stopButton" class="danger hidden">Stop</button></div><div class="status-bar"><span id="runTimer" class="status-chip hidden" title="Time spent on this request"></span><button id="agentsButton" class="status-chip" title="Show the agent map" aria-haspopup="dialog"><span class="agent-dot"></span><span id="agentsCount">0 agents</span></button><span id="activeFile" class="status-chip hidden"></span></div></section>
</main>
<dialog id="settingsDialog" class="settings-dialog"><form method="dialog" class="settings-card"><div class="settings-title"><div><strong>Vectra Settings</strong><div class="settings-subtitle">Runtime, model capability and support</div></div><button class="dialog-close" value="cancel" aria-label="Close">×</button></div><section class="settings-section"><h3>Runtime</h3><div id="runtimeInfo" class="runtime-info"></div><div class="device-row"><span>Device</span><select id="deviceMode"><option value="auto">Auto</option><option value="gpu">GPU</option><option value="cpu">CPU</option></select></div><div class="device-row"><span>Theme</span><select id="themeMode"><option value="auto">Match VS Code</option><option value="grayWhite">Gray / White</option></select></div><div id="gpuInfo" class="capability-info hidden"></div><div id="capabilityInfo" class="capability-info"></div></section><section class="settings-section"><h3>General information</h3><div class="contact-grid"><span>Version</span><strong>v${this.extensionVersion}</strong><span>Email</span><strong>test@gmail.com</strong><span>Contact</span><strong>+0000000000</strong><span>GitHub</span><strong>Laudarisd</strong></div></section><section class="settings-section"><h3>Support & advanced</h3><div class="settings-actions"><button id="advancedSettingsButton" type="button" class="secondary">Advanced Settings</button><button id="supportButton" type="button" class="secondary">Support Developer</button></div></section><div class="dialog-actions"><button value="cancel" class="primary">Done</button></div></form></dialog>
<dialog id="agentDialog" class="settings-dialog agent-dialog"><form method="dialog" class="settings-card"><div class="settings-title"><div><strong>Agent map</strong><div id="agentSummary" class="settings-subtitle"></div></div><button class="dialog-close" value="cancel" aria-label="Close">×</button></div><div id="agentMap" class="agent-map"></div></form></dialog>
<script nonce="${nonce}" src="${fileLinks}"></script><script nonce="${nonce}" src="${script}"></script></body></html>`;
  }
}

function activeFileLabel(): string {
  // Clicking into the chat can leave no "active" editor, so fall back to the
  // file still visible beside it instead of hiding the chip.
  const isFile = (editor: vscode.TextEditor) => ['file', 'untitled', 'vscode-remote'].includes(editor.document.uri.scheme);
  const active = vscode.window.activeTextEditor;
  const document = (active && isFile(active) ? active : vscode.window.visibleTextEditors.find(isFile))?.document;
  return document ? vscode.workspace.asRelativePath(document.uri, false) : '';
}

function defaultSelectionPrompt(): string {
  return 'Explain and review the EXACT current selection in detail. Walk through the selected lines/fields, what they do, how they relate, assumptions, bugs or edge cases, and improvements. Do not edit files.';
}

/** True for a URL on this computer, such as a local llama-server, LM Studio or vLLM endpoint. */
function isLoopbackUrl(value: string): boolean {
  try {
    return ['localhost', '127.0.0.1', '[::1]', '0.0.0.0'].includes(new URL(value).hostname);
  } catch {
    return false;
  }
}

/** Text of the newest message from one side of the chat, or '' when there is none. */
function lastMessageText(messages: readonly ChatMessage[], role: ChatMessage['role']): string {
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index].role === role) return messages[index].content;
  }
  return '';
}

function toWebviewProposal(
  proposal: EditProposal
): Omit<EditProposal, 'baseContent' | 'proposedContent' | 'baseHash' | 'binaryOutputBase64'> {
  const {
    baseContent: _baseContent,
    proposedContent: _proposedContent,
    baseHash: _baseHash,
    binaryOutputBase64: _binaryOutput,
    ...safe
  } = proposal;
  return safe;
}

function toAttachmentMeta(attachment: Attachment) {
  return {
    id: attachment.id,
    name: attachment.name,
    mime: attachment.mime,
    size: attachment.size,
    kind: attachment.kind
  };
}

function deduplicateAttachments(attachments: Attachment[]): Attachment[] {
  const seen = new Set<string>();
  return attachments.filter((attachment) => {
    const key = `${attachment.path || attachment.name}:${attachment.size}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
