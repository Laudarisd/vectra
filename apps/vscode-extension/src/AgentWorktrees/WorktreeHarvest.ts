import { PermissionMode, ToolActivity } from '../SharedUtilities/types';
import { AgentWorktrees } from './AgentWorktrees';
import { EditProposalManager } from '../ChangeReview/EditProposalManager';
import { WorkspaceTools } from '../WorkspaceAccess/WorkspaceTools';

/** The parts of a run the harvest reports back to. */
export interface HarvestHost {
  permissionMode: PermissionMode;
  proposalIds: Set<string>;
  onProposalsChanged?: () => void;
  onToolActivity?: (event: ToolActivity) => void;
}

/**
 * Hands a finished subagent's worktree back: each file it changed becomes an
 * ordinary review proposal in the real workspace, merged with whatever
 * changed there meanwhile. Returns the paths now proposed, and the kept
 * worktree's location when something could not be brought over.
 */
export async function harvestWorktree(
  worktrees: AgentWorktrees,
  patches: EditProposalManager,
  tools: WorkspaceTools,
  agentId: string,
  folder: string,
  failed: boolean,
  opts: HarvestHost
): Promise<{ proposed: string[]; kept?: string }> {
  // An agent that never made a worktree has nothing to hand back.
  const tree = await worktrees.get(agentId, folder, false);
  if (!tree) return { proposed: [] };
  // "proposed" collects the paths brought over; "left" collects the ones that could not be.
  const proposed: string[] = [];
  const left: string[] = [];
  const reason = 'Change made by a subagent in its own git worktree';
  const unix = (text: string) => text.replace(/\r\n/g, '\n');
  try {
    // A failed agent's changes are not brought over at all.
    for (const change of failed ? [] : await worktrees.changes(tree)) {
      try {
        // Look at what is pending for this file and what is on disk right now.
        const pending = patches.getPendingForPath(change.path);
        const pendingText = patches.readPendingText(change.path);
        const onDisk = await tools.readWholeFile(change.path);
        // Turn the change into a delete proposal or a file proposal.
        let id: string;
        if (change.deleted) {
          if (!onDisk.exists) continue;
          if (pending) throw new Error('another change is pending');
          id = (await patches.proposeDelete(change.path, reason)).id;
        } else {
          if (change.content === undefined || change.baseContent === undefined) throw new Error('binary file');
          if (pending && pendingText === undefined) throw new Error('another change is pending');
          const current = pendingText ?? onDisk.content;
          let next = unix(change.content);
          if (unix(current) === next) continue;
          // The workspace moved on since the agent's snapshot (another agent
          // or the user): keep both sides, or leave the file for a human.
          if (unix(current) !== unix(change.baseContent)) {
            const merged = await worktrees.merge(unix(current), unix(change.baseContent), next);
            if (merged === undefined) throw new Error('conflicts with another change');
            next = merged;
          }
          // Keep the real file's line endings so the review shows only real edits.
          const content = current.includes('\r\n') ? next.replace(/\n/g, '\r\n') : current ? next : change.content;
          id = (await patches.proposeFile(change.path, content, reason)).id;
        }
        // With full permission the change is applied straight away instead of waiting for review.
        if (opts.permissionMode === 'full') await patches.accept(id);
        opts.proposalIds.add(id);
        proposed.push(change.path);
      } catch (error) {
        left.push(`${change.path} (${error instanceof Error ? error.message : String(error)})`);
      }
    }
  } catch (error) {
    left.push(error instanceof Error ? error.message : String(error));
  }
  // Remove the worktree, unless something was left behind for the user to inspect.
  await worktrees.release(agentId, folder, left.length > 0);
  // Tell the UI what was brought over and, if anything was left, where the kept worktree is.
  if (proposed.length) {
    opts.onProposalsChanged?.();
    opts.onToolActivity?.({ event: 'note', runId: '', tool: '', agentId, label: `Worktree changes ${opts.permissionMode === 'full' ? 'applied' : 'ready for review'}: ${proposed.join(', ')}` });
  }
  if (!left.length) return { proposed };
  const kept = `${tree.root}: ${left.join('; ')}`;
  opts.onToolActivity?.({ event: 'note', runId: '', tool: '', agentId, label: `Kept worktree ${kept}` });
  return { proposed, kept };
}
