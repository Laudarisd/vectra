export interface SuggestionContext {
  /** Text of the latest user and assistant messages, empty when there are none. */
  lastUser: string;
  lastAssistant: string;
  /** Paths of the file changes still waiting for the user's review. */
  pendingChanges: readonly string[];
  /** The file open in the editor, if any. */
  activeFile: string;
}

/** The most suggestions shown at once. */
const MAX_SUGGESTIONS = 3;
/** The last part of a path, for example "main.ts". */
const fileName = (filePath: string) => filePath.split(/[\\/]/).pop() ?? filePath;

/**
 * Up to three follow-up prompts for the composer. They are picked by simple
 * rules from the state of the chat, so they appear instantly, cost no model
 * call, and work the same with a slow local model. The first matching
 * situation wins; each list is ordered most useful first.
 */
export function suggestPrompts(context: SuggestionContext): string[] {
  const { lastUser, lastAssistant, pendingChanges, activeFile } = context;
  const open = activeFile ? fileName(activeFile) : '';
  // Keeps only the entries that are real text and cuts the list to the limit.
  const pick = (...items: Array<string | false | undefined>) => items.filter((item): item is string => Boolean(item)).slice(0, MAX_SUGGESTIONS);

  // Empty chat: suggest ways to get started.
  if (!lastAssistant) {
    return pick(
      open && `Explain what ${open} does`,
      open && `Review ${open} for bugs`,
      'Summarize this project',
      'Find something worth improving in this project'
    );
  }
  // The assistant described a change but did not write it.
  if (/^Nothing was written\b/i.test(lastAssistant)) {
    return pick('Apply that change to the file now', 'Show me the complete updated file', 'Explain the change before making it');
  }
  // File changes are waiting for review.
  if (pendingChanges.length) {
    const target = pendingChanges.length === 1 ? fileName(pendingChanges[0]) : 'these changes';
    return pick(`Explain the change to ${target}`, `Review ${target} for mistakes before I accept`, 'Add tests for this change');
  }
  // The last answer mentions a failure.
  if (/\b(?:error|exception|traceback|failed|failing|could not|couldn't|unable to)\b/i.test(lastAssistant)) {
    return pick('Fix that error', 'Explain why it failed', 'Try a different approach');
  }
  // The user asked for a review and the answer reports problems.
  if (/\b(?:issues?|bugs?|findings?|vulnerabilit\w+|problems?)\b/i.test(lastAssistant) && /\b(?:review|audit|check|bugs?|security)\b/i.test(lastUser)) {
    return pick('Fix the issues you found', 'Fix only the most serious one', 'Explain the first issue in more detail');
  }
  // The assistant ended with a question.
  if (/\?\s*$/.test(lastAssistant.trim())) {
    return pick('Yes, go ahead', 'No, leave it as it is', 'Explain the options first');
  }
  // The assistant says it changed something.
  if (/\b(?:prepared|created|added|updated|changed|applied|renamed|deleted|moved)\b/i.test(lastAssistant)) {
    return pick('Run the tests', 'Explain what you changed', 'Review the change for bugs');
  }
  // Nothing specific matched: offer general follow-ups.
  return pick('Explain that in more detail', 'Show me an example', open ? `Apply this to ${open}` : 'What should I do next?');
}
