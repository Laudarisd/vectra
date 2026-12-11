import { els, state, persistSession } from './state.js';
import { streamChat } from './server-requests.js';
import { persistChat } from './chat-history.js';
import { render } from './chat-messages.js';
import { renderAttachments } from './attachments.js';
import { openArtifactViewer } from './file-viewer.js';
import { pushWebActivityStep, handleWebToolActivity, handleWebSubagentEvent, finishWebActivity } from './work-log.js';
import { openSettings } from './settings-dialog.js';
import { loadModels } from './model-connection.js';
import { refreshLocalStatus, openLocalDialog } from './local-models.js';
export { editMessage, resendMessage, autoGrow };

// Composer controls: send or stop, Enter to send, grow the box while typing.
els.send.addEventListener('click', () => { if (state.busy) state.chatAbort?.abort(); else void send(); });
els.prompt.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); void send(); }
});
els.prompt.addEventListener('input', autoGrow);

/** Sends the message (or the given text) with its attachments and shows the reply as it streams in. */
async function send(overrideText) {
  const text = (typeof overrideText === 'string' ? overrideText : els.prompt.value).trim();
  if ((!text && !state.attachments.length) || state.busy) return;
  // A local model must be running; otherwise open its settings instead of sending.
  if (state.provider === 'llamaCpp') {
    const local = await refreshLocalStatus().catch(() => state.localStatus);
    if (!(local.running && local.status === 'ready')) { await openLocalDialog(); return; }
    state.baseUrl = local.baseUrl;
    state.model = local.modelId || state.model;
    persistSession();
  }
  // Without a model, key or endpoint, open the place where the user can provide it.
  if (!state.model) { if (state.provider === 'llamaCpp') await openLocalDialog(); else if (state.provider === 'localAuto') await loadModels(); else openSettings(); return; }
  if (!['llamaCpp', 'localAuto'].includes(state.provider) && !state.apiKey) { openSettings(); return; }
  if (state.provider === 'openaiCompatible' && !state.baseUrl) { openSettings(); return; }

  // An edited or resent message replaces itself and everything that came after it.
  if (state.editingIndex >= 0) state.messages.splice(state.editingIndex);
  state.editingIndex = -1;
  // The user message remembers its uploads so the chat always shows which files were sent.
  state.messages.push({ role: 'user', content: text || 'Please analyze the attached files.', createdAt: Date.now(),
    ...(state.attachments.length ? { files: state.attachments.map((file) => ({ name: file.name, kind: file.kind, size: file.size })) } : {}) });
  // Keep the attachments for this request and clear the composer.
  const payloadAttachments = state.attachments;
  state.attachments = [];
  els.prompt.value = ''; autoGrow(); renderAttachments();
  els.prompt.placeholder = 'Message Vectra';
  // Mark the app busy; the abort controller is what the Stop button cancels.
  state.busy = true;
  state.chatAbort = new AbortController();
  // Keep real progress visible instead of showing a speculative assistant reply.
  // Server and tool events update this log while the requested work continues.
  const initialStep = 'Reading your request…';
  const placeholder = { role: 'assistant', content: '', pending: true, activityLog: [{ text: initialStep, at: Date.now() }], artifacts: [], createdAt: Date.now() };
  state.messages.push(placeholder); render();
  await persistChat().catch((error) => console.warn('Could not save chat history:', error));

  // Stream the reply: the first callback receives the text so far, the second receives progress events.
  try {
    const data = await streamChat({
      provider: state.provider,
      apiKey: state.apiKey,
      baseUrl: state.baseUrl,
      allowInsecureTls: state.allowInsecureTls,
      model: state.model,
      contextTokens: window.VectraLimits.contextTokens(),
      agentHarness: 'deepagents',
      conversationId: state.currentChatId,
      messages: state.messages.filter((message) => !message.pending),
      attachments: payloadAttachments
    }, state.chatAbort.signal, (text) => {
      // Real streamed output replaces the "Generating…" activity line the
      // moment the first token arrives, so a slow local model still shows
      // visible progress instead of one long silent wait.
      placeholder.content = text;
      render();
    }, (event) => {
      if (!placeholder.pending) return;
      if (event.type === 'progress') pushWebActivityStep(placeholder, event.message);
      else if (event.type === 'activity') handleWebToolActivity(placeholder, event.activity || {});
      else if (event.type === 'subagent') handleWebSubagentEvent(placeholder, event.subagent || {});
      else if (event.type === 'thinking') { // live <think> reasoning for the collapsible block
        if (!placeholder.thinking) placeholder.thinkingStartedAt = Date.now();
        placeholder.thinking = (placeholder.thinking || '') + event.delta;
      }
      render();
    });
    // Finished: store the final text and files, and close the work log.
    placeholder.content = data.text;
    placeholder.artifacts = data.artifacts || [];
    placeholder.pending = false;
    finishWebActivity(placeholder);
    // Every generated artifact can be inspected before download.
    if (placeholder.artifacts.length) openArtifactViewer(placeholder.artifacts[placeholder.artifacts.length - 1]);
  } catch (error) {
    placeholder.content = error.name === 'AbortError' ? 'Generation stopped. Edit or resend your message whenever you are ready.' : `Error: ${error.message}`;
    placeholder.pending = false;
    finishWebActivity(placeholder);
  } finally {
    state.busy = false; state.chatAbort = null; render();
    await persistChat().catch((error) => console.warn('Could not save chat history:', error));
  }
}

/** Puts an earlier user message back in the composer so it can be changed and sent again. */
function editMessage(index) {
  if (state.busy) return;
  const message = state.messages[index];
  if (!message || message.role !== 'user') return;
  state.editingIndex = index;
  els.prompt.value = message.content;
  els.prompt.placeholder = 'Edit your message, then send';
  autoGrow();
  els.prompt.focus();
  render();
}

/** Sends an earlier user message again, replacing everything that came after it. */
async function resendMessage(index) {
  if (state.busy) return;
  const message = state.messages[index];
  if (!message || message.role !== 'user') return;
  state.editingIndex = index;
  await send(message.content);
}

/** Grows the message box to fit its text, up to a fixed height. */
function autoGrow() { els.prompt.style.height = 'auto'; els.prompt.style.height = `${Math.min(180, Math.max(28, els.prompt.scrollHeight))}px`; }
