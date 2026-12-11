import { AgentRunRequest, TextProvider, WorkspaceContext } from '../SharedUtilities/types';
import { AgentConfiguration } from '../Settings/config';
import { truncateMiddle } from '../SharedUtilities/text';
import { directAnswerCharBudget, knownContextTokens } from '../ContextAndTokens/ContextLimits';
import { buildChatSystemPrompt, parseAgentEnvelope } from './protocol';
import { formatRecentHistory, isStatusOnlyReply } from './ConversationContext';
import { isChangeInstruction } from './TaskIntent';
import { guidedEdit } from './RecoveredEdits';
import { AgentServices, RunLoopOptions } from './RunContext';

/**
 * Single plain-prose completion for a conversational turn. No tools, no
 * forced JSON schema. `shrink` (1 or less) cuts the request down after a
 * server said the previous one was too long. `seen` is optional workspace
 * text Vectra read itself, for a model too small to use the tools.
 */
export async function converse(provider: TextProvider, request: AgentRunRequest, config: AgentConfiguration, shrink = 1, seen = ''): Promise<string> {
  request.onProgress?.("Thinky-thinkin' real hard…");
  const systemPrompt = buildChatSystemPrompt();
  // Keep the prompt small: only recent chat, sized to what the model can read.
  const history = formatRecentHistory(request.history);
  const charBudget = Math.floor(directAnswerCharBudget(config, systemPrompt.length) * shrink);
  // The user's own words always go in whole; workspace text and history share the room that is left.
  const spareRoom = charBudget - request.userText.length - 200;
  const workspaceRoom = seen && spareRoom > 300 ? Math.floor(spareRoom * WORKSPACE_SHARE) : 0;
  const workspaceText = workspaceRoom ? `WHAT VECTRA CAN SEE IN THE WORKSPACE (answer from this when the question is about the project)\n${truncateMiddle(seen, workspaceRoom)}\n\n` : '';
  const historyRoom = spareRoom - workspaceText.length;
  const recentChat = history && historyRoom > 200 ? `RECENT CHAT (finished history, for reference only)\n${truncateMiddle(history, historyRoom)}\n\n` : '';
  // A retry (see below) must not re-stream: the first attempt's partial
  // text is already shown, and a second stream would visibly duplicate it.
  let streamingClaimed = false;
  // Sends one chat request; the optional nudge is extra wording added on a retry.
  const ask = (nudge = '') => {
    const onDelta = streamingClaimed ? undefined : request.onDelta;
    streamingClaimed = true;
    return provider.complete({
      systemPrompt,
      userPrompt: truncateMiddle(
        `${workspaceText}${recentChat}THE USER JUST SAID\n${request.userText}\n\n` +
        `Reply to them directly and naturally.${nudge}`,
        Math.max(charBudget, 300)
      ),
      model: config.model,
      structured: false,
      // Small talk gets no extended thinking pass. Without this a
      // thinking-capable local model answered "hello" with a long hidden
      // deliberation followed by an essay.
      reasoning: 'minimal',
      signal: request.signal,
      onDelta
    });
  };

  // Tool-tuned local models sometimes answer a greeting with an envelope or a
  // status line anyway. Unwrap it, then retry once with an explicit nudge.
  let reply = parseAgentEnvelope(await ask()).message.trim();
  if (isStatusOnlyReply(reply)) {
    if (request.signal?.aborted) throw new Error('Request cancelled.');
    reply = parseAgentEnvelope(
      await ask(' Do not reply with a status line such as "task completed" — the user asked you a question, so answer it in a friendly sentence.')
    ).message.trim();
  }
  // Still nothing useful after the retry: fall back to a fixed greeting.
  return isStatusOnlyReply(reply)
    ? 'Hi! I am Vectra, your coding assistant in VS Code. What would you like to work on?'
    : reply;
}

/** How much of the spare room in a small request goes to workspace text; the rest is for recent chat. */
const WORKSPACE_SHARE = 0.7;

/**
 * What Vectra can read by itself for a model that cannot call tools: the
 * top-level file list, the open file's name, and the selection or the start
 * of the open file.
 */
async function workspaceGlimpse(services: AgentServices, context: WorkspaceContext): Promise<string> {
  const listing = context.workspaceOverview || await services.tools.listDirectory('', 60, 1).catch(() => '');
  const openText = context.selectionText || context.activeFileContent || '';
  return [
    listing,
    context.activeFile ? `Open file: ${context.activeFile}` : '',
    openText ? `${context.selectionText ? 'Selected text' : 'Start of the open file'}:\n${truncateMiddle(openText, 1_500)}` : '',
    context.diagnostics.length ? `Problems reported by the editor:\n${context.diagnostics.slice(0, 5).join('\n')}` : ''
  ].filter(Boolean).join('\n\n');
}

/**
 * Handles a task for a model whose window cannot hold Vectra's tool
 * instructions. An edit request for one small file is done by asking for the
 * whole updated file; everything else gets a plain answer, with the file list
 * and open file Vectra read itself so questions about the project still work.
 */
export async function answerWithoutTools(services: AgentServices, request: AgentRunRequest, opts: RunLoopOptions, shrink = 1): Promise<string> {
  const tokens = knownContextTokens(opts.config);
  request.onProgress?.(`This model reads ${tokens?.toLocaleString('en-US')} tokens at a time, so Vectra is sending a short request without its tools…`);
  if (opts.mode === 'agent' && isChangeInstruction(request.userText)) {
    const edited = await guidedEdit(services, '', opts);
    if (edited) return edited;
  }
  const seen = await workspaceGlimpse(services, opts.workspaceContext);
  return converse(opts.provider, { ...request, signal: opts.signal }, opts.config, shrink, seen);
}
