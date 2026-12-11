import { AgentAction, EditProposal } from '../SharedUtilities/types';
import { truncateMiddle, safeJson } from '../SharedUtilities/text';

/** Turns an action into text so two identical actions can be recognised as repeats. */
export function actionFingerprint(action: unknown): string {
  return JSON.stringify(action);
}

/** One final-summary line per already-applied path operation, from the validated action itself. */
export function describeWorkspaceMutation(action: AgentAction): string {
  switch (action.type) {
    case 'create_directory': return `created folder ${action.path}`;
    case 'delete_directory': return `deleted folder ${action.path}`;
    case 'rename_path': return `renamed ${action.path} to ${action.destinationPath}`;
    case 'move_path': return `moved ${action.path} to ${action.destinationPath}`;
    case 'copy_path': return `copied ${action.path} to ${action.destinationPath}`;
    default: return `changed ${'path' in action && typeof action.path === 'string' ? action.path : action.type}`;
  }
}

/**
 * " (line 3 - line 42)" for a proposal, from the real base/proposed content
 * rather than the model's narration. For a modify this is the smallest edited
 * region (common prefix/suffix lines stripped); a create spans the whole file.
 */
export function describeProposalLines(proposal: EditProposal): string {
  if (proposal.kind === 'delete') return '';
  const proposedLines = proposal.proposedContent.split(/\r?\n/);
  if (proposal.kind === 'create' || !proposal.baseContent) {
    return proposedLines.length <= 1 ? ' (line 1)' : ` (line 1 - line ${proposedLines.length})`;
  }
  const baseLines = proposal.baseContent.split(/\r?\n/);
  const maxOverlap = Math.min(baseLines.length, proposedLines.length);
  let prefix = 0;
  while (prefix < maxOverlap && baseLines[prefix] === proposedLines[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < maxOverlap - prefix &&
    baseLines[baseLines.length - 1 - suffix] === proposedLines[proposedLines.length - 1 - suffix]
  ) suffix++;
  const first = prefix + 1;
  // A pure deletion leaves no new lines; anchor it to the edit position.
  const last = Math.max(first, proposedLines.length - suffix);
  return first === last ? ` (line ${first})` : ` (line ${first} - line ${last})`;
}

/** Makes a tool name readable for progress lines, e.g. "vectra_read_file" becomes "Read File". */
export function deepToolLabel(name: string): string {
  return name.replace(/^vectra_/, '').replace(/_/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());
}

/** Shortens any value to one line of at most 150 characters for a progress message. */
export function summarizeLogValue(value: unknown): string {
  const plain = typeof value === 'string' ? value : safeJson(value);
  return truncateMiddle(plain.replace(/\s+/g, ' ').trim(), 150);
}
