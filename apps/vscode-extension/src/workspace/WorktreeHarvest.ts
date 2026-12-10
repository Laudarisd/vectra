// Beginner guide: Turns what a subagent changed in its git worktree into review proposals in the real workspace.
import { PermissionMode, ToolActivity } from '../types';
import { AgentWorktrees } from './AgentWorktrees';
import { EditProposalManager } from './EditProposalManager';
import { WorkspaceTools } from './WorkspaceTools';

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
  const tree = await worktrees.get(agentId, folder, false);
  if (!tree) return { proposed: [] };
  const proposed: string[] = [];
  const left: string[] = [];
  const reason = 'Change made by a subagent in its own git worktree';
  const unix = (text: string) => text.replace(/\r\n/g, '\n');
  try {
    for (const change of failed ? [] : await worktrees.changes(tree)) {
      try {
        const pending = patches.getPendingForPath(change.path);
        const pendingText = patches.readPendingText(change.path);
        const onDisk = await tools.readWholeFile(change.path);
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
  await worktrees.release(agentId, folder, left.length > 0);
  if (proposed.length) {
    opts.onProposalsChanged?.();
    opts.onToolActivity?.({ event: 'note', runId: '', tool: '', agentId, label: `Worktree changes ${opts.permissionMode === 'full' ? 'applied' : 'ready for review'}: ${proposed.join(', ')}` });
  }
  if (!left.length) return { proposed };
  const kept = `${tree.root}: ${left.join('; ')}`;
  opts.onToolActivity?.({ event: 'note', runId: '', tool: '', agentId, label: `Kept worktree ${kept}` });
  return { proposed, kept };
}
