import { ChatMessage } from '../SharedUtilities/types';
import { liveInformationQuery } from '../ToolCollections/Web/liveWeb';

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
const EDIT_CLAIM_VERB = /\b(?:created|generated|wrote|written|saved|added|implemented|updated|modified|edited|changed|inserted|appended|replaced|fixed|applied|renamed|moved|copied|deleted|removed)\b/i;

/** True when a reply says it created or edited files, which must be checked against real tool calls. */
export function claimsUnverifiedCreation(message: string): boolean {
  return CREATION_CLAIM_PATTERN.test(message) || (EDIT_CLAIM_VERB.test(message) && NAMES_A_FILE.test(message));
}

/** Concrete mutation requests must never finish as a zero-tool Deep Agent narration. */
const WORKSPACE_MUTATION_REQUEST_PATTERN =
  /\b(?:create|make|generate|add|write|rename|move|copy|delete|remove|edit|update|change|fix)\b[\s\S]{0,120}\b(?:file|files|folder|folders|directory|directories|readme|document|documents|project|script|scripts|module|modules|component|components)\b/i;

/** "add this code to simple_gnn.py" names its target by file name, with none of the nouns above. */
const CHANGE_VERB = /\b(?:create|make|generate|add|write|rename|move|copy|delete|remove|edit|update|change|fix|modify|insert|append|replace|refactor|put)\b/i;

/** True when the request mentions creating, changing, or removing something in the workspace. */
export function requestsWorkspaceMutation(task: string): boolean {
  return WORKSPACE_MUTATION_REQUEST_PATTERN.test(task) || (CHANGE_VERB.test(task) && NAMES_A_FILE.test(task));
}

/** A question about how to do something is not an instruction to do it. */
const OPENS_AS_QUESTION = /^[^a-z]*(?:how|what|why|when|where|which|who|is|are|does|do|did|should|explain|tell me)[^a-z]/i;

/** True when the user is telling Vectra to change the workspace, as opposed to asking about doing so. */
export function isChangeInstruction(task: string): boolean {
  return requestsWorkspaceMutation(task) && !OPENS_AS_QUESTION.test(task);
}

/** A rename, move or copy the user spelled out completely. */
export interface PathOperationRequest {
  type: 'rename_path' | 'move_path' | 'copy_path';
  /** The file to act on, as the user named it. */
  source: string;
  /** The new name, or the folder to put it in (written with a trailing slash). */
  destination: string;
}

/** The three path operations Vectra can carry out by itself. */
const PATH_VERB = /\b(rename|move|copy)\b/i;
/** Every file name in a request, with an optional folder path in front of it. */
const FILE_NAMES = /(?:[\w.-]+[\\/])*[\w-]+\.(?:[a-z][a-z0-9]{1,5}|[chr])\b/gi;
/** "to src/", "into the utils folder": a folder to move or copy into. */
const INTO_FOLDER = /\b(?:to|into|in|inside)\s+(?:the\s+)?(?:([\w.-]+(?:[\\/][\w.-]+)*)[\\/](?=\s|$)|([\w.-]+(?:[\\/][\w.-]+)*)\s+(?:folder|directory))/i;
/** Words such as "and" or "then" that signal the request asks for more than one operation. */
const MORE_WORK_FOLLOWS = /\b(?:and|then|also|after that)\b/i;

/**
 * Recognises a request that is nothing but one rename, move or copy, such as
 * "rename model_cbb.py to model_cnn.py" or "move utils.py into the src folder".
 * Vectra can carry these out itself, which matters with small models that
 * announce the rename without calling the tool.
 *
 * Returns undefined when the request is a question, names no clear source and
 * destination, or asks for more than the one operation, so that anything
 * needing judgement still goes to the model.
 */
export function pathOperationRequest(task: string, activeFile = ''): PathOperationRequest | undefined {
  const verb = PATH_VERB.exec(task)?.[1].toLowerCase();
  if (!verb || OPENS_AS_QUESTION.test(task)) return undefined;
  const names = [...task.matchAll(FILE_NAMES)].map((match) => ({ text: match[0].replace(/\\/g, '/'), end: match.index + match[0].length }));
  const folder = INTO_FOLDER.exec(task);
  const lastEnd = Math.max(names[names.length - 1]?.end ?? 0, folder ? folder.index + folder[0].length : 0);
  if (MORE_WORK_FOLLOWS.test(task.slice(lastEnd))) return undefined;

  const type = verb === 'rename' ? 'rename_path' : verb === 'move' ? 'move_path' : 'copy_path';
  const refersToOpenFile = /\b(?:this|the current|the open|the active)\s+file\b|\b(?:rename|move|copy)\s+it\b/i.test(task);
  if (names.length === 2) return { type, source: names[0].text, destination: names[1].text };
  if (names.length === 1 && folder && verb !== 'rename') return { type, source: names[0].text, destination: `${(folder[1] ?? folder[2]).replace(/\\/g, '/')}/` };
  if (names.length === 1 && activeFile && refersToOpenFile) return { type, source: activeFile.replace(/\\/g, '/'), destination: names[0].text };
  return undefined;
}

/**
 * The full destination path for a path operation. A bare new name stays in
 * the source's folder ("rename src/a.py to b.py" gives src/b.py), and a
 * folder destination keeps the file's own name.
 */
export function pathOperationDestination(source: string, destination: string): string {
  const folderOf = (filePath: string) => (filePath.includes('/') ? filePath.slice(0, filePath.lastIndexOf('/') + 1) : '');
  if (destination.endsWith('/')) return `${destination}${source.slice(source.lastIndexOf('/') + 1)}`;
  return destination.includes('/') ? destination : `${folderOf(source)}${destination}`;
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

/** A built-in workflow chosen for a request, with the extra instructions it adds to the prompt. */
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
