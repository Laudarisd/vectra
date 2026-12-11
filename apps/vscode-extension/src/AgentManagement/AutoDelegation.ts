import type { PlannedTurn } from './DeepAgentRuntime';

/** The most subagents one request is split across. */
const MAX_AGENTS = 4;
/** Fewer files than this is quicker to read directly than to hand out. */
const MIN_FILES = 6;

/** The request covers the project as a whole, or asks for parallel work outright. */
const WHOLE_PROJECT = /\b(?:project|code ?base|repo(?:sitory)?|workspace|monorepo)\b|\b(?:every|each|all(?: the| my| our)?) (?:folders?|modules?|packages?|apps?|components?|files?|code)\b|\bin parallel\b|\bsub-?agents?\b/i;
/** Building something new has no existing folders worth handing out. */
const STARTS_BY_CREATING = /^\s*(?:please\s+)?(?:create|build|make|generate|scaffold|write|add|implement|set ?up|init)/i;

/** Read-only roles only: a split Vectra chose by itself must never write. First match wins. */
const ROLES = [
  { role: 'security', brief: 'Do a security review of', when: /\b(?:security|vulnerabilit\w*|exploit\w*|injection|secrets?)\b/i },
  { role: 'reviewer', brief: 'Review', when: /\b(?:review|audit|bugs?|code quality|tech(?:nical)? debt|find (?:\w+ ){0,3}(?:issues?|problems?|errors?))\b/i },
  { role: 'researcher', brief: 'Study', when: /\b(?:explain|understand|analy[sz]e|analysis|summar\w+|overview|architecture|walk ?through|how (?:does|do|is|are))\b/i }
] as const;

/** The subagent role a request calls for, when it is broad enough to split at all. */
export function delegationRole(task: string): (typeof ROLES)[number] | undefined {
  if (STARTS_BY_CREATING.test(task) || !WHOLE_PROJECT.test(task)) return undefined;
  return ROLES.find((item) => item.when.test(task));
}

/**
 * Splits workspace-relative file paths into at most MAX_AGENTS areas, largest
 * first. A project that keeps everything under one folder (apps/, src/) is
 * split one level further down, so each area is a real unit of work.
 */
export function delegationAreas(files: readonly string[]): string[] {
  // Count files per folder, going one level deeper (up to 3) until at least two areas appear.
  let areas = new Map<string, number>();
  for (let depth = 1; depth <= 3 && areas.size < 2; depth++) {
    areas = new Map();
    for (const file of files) {
      const segments = file.split('/');
      if (segments.length <= depth || segments[0].startsWith('.')) continue;
      const area = segments.slice(0, depth).join('/');
      areas.set(area, (areas.get(area) ?? 0) + 1);
    }
  }
  // Largest areas first; anything beyond the agent limit is merged into the last area.
  const ranked = [...areas].sort((a, b) => b[1] - a[1]).map(([area]) => area);
  if (ranked.length < 2) return [];
  return ranked.length <= MAX_AGENTS ? ranked : [...ranked.slice(0, MAX_AGENTS - 1), ranked.slice(MAX_AGENTS - 1).join(', ')];
}

/** The orchestrator's first turn: one subagent per area, or undefined when the request should not be split. */
export function planDelegation(task: string, files: readonly string[]): PlannedTurn | undefined {
  const role = delegationRole(task);
  const areas = role && files.length >= MIN_FILES ? delegationAreas(files) : [];
  if (!role || !areas.length) return undefined;
  return {
    text: `Splitting this across ${areas.length} ${role.role} agents working in parallel: ${areas.join(' | ')}.`,
    calls: areas.map((area) => ({
      name: 'task',
      args: {
        subagent_type: role.role,
        description: `${role.brief} this part of the workspace: ${area}. Stay inside it. Start by listing its files, read the ones that matter, ` +
          'and report concrete findings with file paths and line numbers. Say plainly when you find nothing worth reporting.\n\n' +
          `The user's request, which you are covering for this part only:\n${task}`
      }
    }))
  };
}
