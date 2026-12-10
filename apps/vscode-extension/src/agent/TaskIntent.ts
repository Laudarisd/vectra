// Beginner guide: Reads what a user message is asking for: a workspace change, web research, or a built-in workflow.
import { ChatMessage } from '../types';
import { liveInformationQuery } from '../tools/web/liveWeb';

/** Only substantial external-research requests trigger automatic evidence
 * audits. A single current fact should remain fast; explicit research,
 * comparison, literature, due-diligence, and multi-source requests continue. */
export function needsMoreResearch(task: string, searchCalls: number, fetchCalls: number): boolean {
  const researchShaped = /\b(?:deep\s+research|research|investigat(?:e|ion)|compare|comparison|literature|papers?|studies|systematic|evidence|sources?|citations?|due\s+diligence|market\s+analysis|competitive\s+analysis|latest\s+developments?|comprehensive|in[- ]depth)\b/i.test(task);
  if (!researchShaped) return false;
  return searchCalls < 2 || fetchCalls < 2;
}

/**
 * Extract an explicit internet-search topic. A bare follow-up such as "do a
 * web search" inherits the most recent user question instead of letting a
 * small model invent a subject from workspace context.
 */
export function requestedWebQuery(task: string, history: ChatMessage[]): string | undefined {
  const value = String(task || '').trim();
  const liveQuery = liveInformationQuery(value);
  if (liveQuery) return liveQuery;
  const explicitlyRequestsWeb = /\b(?:search|look\s*up|browse|check)\s+(?:the\s+)?(?:web|internet|online)\b|\b(?:web|internet|online)\s+(?:search|look\s*up|browse)\b/i.test(value);
  if (!explicitlyRequestsWeb) return undefined;

  const stripped = value
    .replace(/\b(?:you\s+(?:need|have)\s+to|please|can\s+you|could\s+you)\b/gi, ' ')
    .replace(/\b(?:search|look\s*up|browse|check)\s+(?:the\s+)?(?:web|internet|online)\b/gi, ' ')
    .replace(/\b(?:web|internet|online)\s+(?:search|look\s*up|browse)\b/gi, ' ')
    .replace(/\b(?:do|perform|use|for|about|on)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (stripped.length >= 4) return stripped;

  return [...history]
    .reverse()
    .find((message) => message.role === 'user' && message.content.trim())
    ?.content.trim();
}

/**
 * Loose net for "I just did file/folder work" narration, used only to decide
 * whether a zero-action reply deserves one grounding challenge before it
 * reaches the user. False positives cost one extra turn; false negatives let
 * a fabricated claim straight through, so this stays deliberately broad.
 */
const CREATION_CLAIM_PATTERN =
  /\b(?:created|creating|generated|generating|built|building|wrote|written|writing|saved|saving|added|adding|implemented|implementing|set up|setting up|prepared|preparing|made|making)\b[\s\S]{0,80}\b(?:file|files|folder|folders|directory|directories|pipeline|pipelines|project|script|scripts|module|modules|component|components)\b/i;

/** A file named by its extension, such as `simple_gnn.py`, which the word lists above cannot see. */
const NAMES_A_FILE = /\b[\w-]+\.(?:[a-z][a-z0-9]{1,5}|[chr])\b/i;
/** "The code has been updated in simple_gnn.py" claims an edit just as "created a file" claims a creation. */
const EDIT_CLAIM_VERB = /\b(?:created|generated|wrote|written|saved|added|implemented|updated|modified|edited|changed|inserted|appended|replaced|fixed|applied)\b/i;

export function claimsUnverifiedCreation(message: string): boolean {
  return CREATION_CLAIM_PATTERN.test(message) || (EDIT_CLAIM_VERB.test(message) && NAMES_A_FILE.test(message));
}

/** Concrete mutation requests must never finish as a zero-tool Deep Agent narration. */
const WORKSPACE_MUTATION_REQUEST_PATTERN =
  /\b(?:create|make|generate|add|write|rename|move|copy|delete|remove|edit|update|change|fix)\b[\s\S]{0,120}\b(?:file|files|folder|folders|directory|directories|readme|document|documents|project|script|scripts|module|modules|component|components)\b/i;

/** "add this code to simple_gnn.py" names its target by file name, with none of the nouns above. */
const CHANGE_VERB = /\b(?:create|make|generate|add|write|rename|move|copy|delete|remove|edit|update|change|fix|modify|insert|append|replace|refactor|put)\b/i;

export function requestsWorkspaceMutation(task: string): boolean {
  return WORKSPACE_MUTATION_REQUEST_PATTERN.test(task) || (CHANGE_VERB.test(task) && NAMES_A_FILE.test(task));
}

/** A question about how to do something is not an instruction to do it. */
const OPENS_AS_QUESTION = /^[^a-z]*(?:how|what|why|when|where|which|who|is|are|does|do|did|should|explain|tell me)[^a-z]/i;

/** True when the user is telling Vectra to change the workspace, as opposed to asking about doing so. */
export function isChangeInstruction(task: string): boolean {
  return requestsWorkspaceMutation(task) && !OPENS_AS_QUESTION.test(task);
}

/** A short go-ahead such as "yes", "do it" or "go ahead". */
const GO_AHEAD = /^[^a-z]*(?:(?:yes|yeah|yep|ok|okay|sure|please|do it|do that|go ahead|go on|proceed|continue|now|then)[^a-z]*)+$/i;

/** The change being asked for: this message, or the earlier request that a short go-ahead refers to. */
export function changeRequestText(task: string, history: ChatMessage[]): string {
  if (!GO_AHEAD.test(task)) return task;
  const earlier = history.filter((message) => message.role === 'user' && !GO_AHEAD.test(message.content));
  return earlier[earlier.length - 1]?.content ?? task;
}

/** True when the user is confirming a change they asked for in their previous message. */
export function confirmsChangeInstruction(task: string, history: ChatMessage[]): boolean {
  if (!GO_AHEAD.test(task)) return false;
  const earlier = history.filter((message) => message.role === 'user' && !GO_AHEAD.test(message.content));
  const previous = earlier[earlier.length - 1];
  return Boolean(previous && isChangeInstruction(previous.content));
}

export interface BuiltInSkillSelection {
  name: string;
  readOnly: boolean;
  instructions: string;
}

/** Explicit built-in workflow pilot: skills guide work but never grant tools. */
export function selectBuiltInSkill(task: string): BuiltInSkillSelection | undefined {
  if (!/\breview\s+(?:the\s+)?current\s+diff\b/i.test(task)) return undefined;
  return {
    name: 'Review current diff',
    readOnly: true,
    instructions:
      'SELECTED SKILL: Review current diff. This workflow is strictly read-only and does not change approval or tool permissions. ' +
      'Read Git status and the current diff, inspect the affected source where needed, and report findings ordered by severity. ' +
      'For every finding include the file and line context, concrete impact, and a specific recommendation. ' +
      'Then list verification gaps and finish with a concise summary. If no issue is found, say so and name what was inspected.'
  };
}
