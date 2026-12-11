import { normalizeAgentPath } from '../WorkspaceAccess/path';
import { AgentServices, RunLoopOptions, resolveProposals } from './RunContext';

/** Content of one Deep scratch file entry across deepagents versions (plain string, {content}, or line array). */
function scratchFileContent(entry: unknown): string | undefined {
  if (typeof entry === 'string') return entry;
  if (Array.isArray(entry)) {
    return entry.every((line) => typeof line === 'string') ? entry.join('\n') : undefined;
  }
  if (entry && typeof entry === 'object') {
    const content = (entry as { content?: unknown }).content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content) && content.every((line) => typeof line === 'string')) return content.join('\n');
  }
  return undefined;
}

/** Models address scratch with container-style absolute paths ("/workspace/…"); map them onto the real workspace. */
function scratchWorkspacePath(scratchPath: string): string {
  return normalizeAgentPath(scratchPath).replace(/^\/+/, '').replace(/^workspace\//i, '');
}

/** Recover project-shaped deliverables, never internal notes, plans, or todo state. */
export function isScratchRecoveryAllowed(planStatus: string | undefined, scratchPath: string): boolean {
  if (planStatus !== 'approved') return false;
  const path = scratchWorkspacePath(scratchPath);
  if (!path || path.startsWith('.') || /(^|\/)(?:notes?|scratch|plans?|todos?)(?:\/|\.|$)/i.test(path)) return false;
  return /(^|\/)[^/]+\.[a-z0-9][a-z0-9._-]*$/i.test(path);
}

/**
 * Turns files left in Deep Agents' scratch state into real reviewed
 * proposals. Only runs when the model produced no real file proposal itself:
 * a model that used the real tools was using scratch deliberately for notes,
 * and those must not be pushed at the user as project files.
 */
export async function rescueScratchFiles(services: AgentServices, state: unknown, opts: RunLoopOptions): Promise<void> {
  // Nothing to rescue when the model already proposed real files itself.
  if (resolveProposals(services.patches, [...opts.proposalIds]).length > 0) return;
  // Scratch is never a second route around approval. Recovery is allowed
  // only after the same task's plan has passed the normal user gate.
  if (services.plans.get()?.status !== 'approved') {
    opts.onProgress?.('Skipped scratch recovery · no approved plan authorizes workspace proposals…');
    return;
  }
  // Read the list of scratch files from the agent's final state.
  const files = (state as { files?: Record<string, unknown> } | undefined)?.files;
  if (!files || typeof files !== 'object' || Array.isArray(files)) return;
  let rescued = 0;
  // Propose each project-like scratch file (20 at most) as a change for review.
  for (const [scratchPath, entry] of Object.entries(files).slice(0, 20)) {
    if (!isScratchRecoveryAllowed('approved', scratchPath)) continue;
    const content = scratchFileContent(entry);
    if (!content?.trim()) continue;
    try {
      const proposal = await services.patches.proposeFile(
        scratchWorkspacePath(scratchPath),
        content,
        'Recovered from agent scratch space: the model wrote this file internally instead of proposing it to the real workspace.'
      );
      opts.proposalIds.add(proposal.id);
      if (opts.permissionMode === 'full') {
        await services.patches.accept(proposal.id);
        opts.workspaceMutations.push(`changed ${proposal.path}`);
      }
      rescued++;
    } catch {
      // Outside the workspace, sensitive, or otherwise unproposable — skip it.
    }
  }
  // Tell the UI how many files were rescued.
  if (rescued) {
    opts.onProposalsChanged?.();
    opts.onProgress?.(`Rescued ${rescued} file${rescued === 1 ? '' : 's'} the agent left in scratch — added to the review batch…`);
  }
}
