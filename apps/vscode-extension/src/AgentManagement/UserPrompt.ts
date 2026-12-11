import { AgentRunResult, Attachment, ChatMessage, Plan, TodoItem, WorkspaceContext } from '../SharedUtilities/types';
import { truncateMiddle } from '../SharedUtilities/text';
import { formatRecentHistory } from './ConversationContext';

/** Assembles the user prompt for one agent step: task, workspace, attachments, chat, plan, todos, tool results. */
export function buildUserPrompt(
  task: string,
  history: ChatMessage[],
  context: WorkspaceContext,
  observations: string[],
  attachments: Attachment[],
  proposals: AgentRunResult['proposals'],
  todos: TodoItem[],
  plan: Plan | undefined,
  maxCharacters: number
): string {
  // Turn each piece of state into a text section, with a plain fallback when it is empty.
  const recentHistory = formatRecentHistory(history);
  // Only the 32 most recent tool results are included.
  const observationsText = observations.length
    ? observations.slice(-32).map((observation, index) => `OBSERVATION ${index + 1}\n${observation}`).join('\n\n')
    : 'No tool observations yet.';
  // Proposed changes that the user has not accepted yet.
  const pendingText = proposals.length
    ? `These exist only as reviewed proposals, NOT yet written to disk. Do not tell the user they were created, ` +
      `saved, or now present until the user accepts them.\n` +
      proposals.map((proposal) => `- ${proposal.kind}: ${proposal.path}`).join('\n')
    : 'No proposals are pending. Nothing has been written or is queued for review right now.';
  // The todo list as checkboxes: [x] completed, [~] in progress, [ ] pending.
  const todoText = todos.length
    ? todos.map((item) => `- [${item.status === 'completed' ? 'x' : item.status === 'in_progress' ? '~' : ' '}] ${item.content} (${item.status})`).join('\n')
    : 'No todo list yet.';
  // The current plan and its status, or a reminder that a plan is optional.
  const planText = plan
    ? `Plan (${plan.status}):\n${plan.steps.map((step) => `- ${step.text}`).join('\n')}`
    : 'No plan. A plan is optional: propose one with propose_plan only for a large multi-step change. Every file change, folder change and command is approved by the user on its own.';

  // The task stays at the beginning and recent evidence stays at the end. If a
  // very large session must be truncated, these are the two highest-value areas.
  return truncateMiddle(
    `CURRENT USER TASK\n${task}\n\n` +
    `WORKSPACE CONTEXT\n${formatWorkspaceContext(context)}\n\n` +
    `PARSED ATTACHMENTS\n${formatAttachmentContext(attachments)}\n\n` +
    `RECENT CHAT\n${recentHistory || 'No previous chat.'}\n\n` +
    `PENDING REVIEW BATCH\n${pendingText}\n\n` +
    `PLAN\n${planText}\n\n` +
    `TODO LIST\n${todoText}\n\n` +
    `TOOL OBSERVATIONS\n${observationsText}\n\n` +
    `ACTIVE TASK REMINDER\n${task}\n` +
    'This task replaces any conflicting or unfinished request in RECENT CHAT. Never repeat an old tool action unless this task explicitly requests it.\n\n' +
    'Return the next JSON action envelope. Finish the complete task in this run.',
    maxCharacters
  );
}

/** Describes the workspace for the prompt: folders, open files, project instructions, selection, diagnostics. */
function formatWorkspaceContext(context: WorkspaceContext): string {
  const sections: string[] = [
    `Workspace folders: ${context.workspaceFolders.join(', ') || 'none'}`,
    `Open files: ${context.openFiles.join(', ') || 'none'}`
  ];
  if (context.projectInstructions) {
    sections.push(`PROJECT INSTRUCTIONS (from VECTRA.md, follow these for this workspace):\n${context.projectInstructions}`);
  }
  if (context.workspaceOverview) sections.push(`Workspace overview:\n${context.workspaceOverview}`);
  if (context.activeFile) {
    sections.push(`Active file: ${context.activeFile}${context.activeLanguage ? ` (${context.activeLanguage})` : ''}`);
  }
  if (context.selectionText) {
    sections.push(
      `EXACT CURRENT SELECTION lines ${context.selectionStartLine}-${context.selectionEndLine}:\n${context.selectionText}`
    );
  }
  if (context.activeFileContent) sections.push(`Active file content snapshot:\n${context.activeFileContent}`);
  if (context.diagnostics.length) sections.push(`Active diagnostics:\n${context.diagnostics.join('\n')}`);
  return sections.join('\n\n');
}

/** Lists the 12 most recent attachments with their parsed text, sharing one size budget between them. */
function formatAttachmentContext(attachments: Attachment[]): string {
  if (!attachments.length) return 'No user or tool attachments.';
  const selected = attachments.slice(-12);
  const perAttachmentBudget = Math.max(4_000, Math.floor(80_000 / selected.length));
  return selected.map((attachment) => {
    const extracted = attachment.text?.trim();
    const content = extracted
      ? `\nParsed content:\n${truncateMiddle(extracted, Math.min(40_000, perAttachmentBudget))}`
      : '\nParsed content: unavailable; use visual inspection when supported.';
    return `- ${attachment.name} (${attachment.kind}, ${attachment.mime}, ${attachment.size} bytes)${content}`;
  }).join('\n\n');
}
