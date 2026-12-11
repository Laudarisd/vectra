import * as vscode from 'vscode';
import { EditProposal } from '../SharedUtilities/types';
import { resolveWorkspacePath } from '../WorkspaceAccess/path';
import { EditProposalManager } from './EditProposalManager';
import { DiffHunk, diffLines } from './lineDiff';

/** Command run by the tick button on a change box. */
export const ACCEPT_CHANGE_COMMAND = 'vectra.acceptChange';
/** Command run by the cross button on a change box. */
export const REJECT_CHANGE_COMMAND = 'vectra.rejectChange';
/** Short wait before redrawing, so several changes arriving together cause one redraw. */
const REFRESH_DELAY_MS = 60;

/**
 * In-editor review. Every changed block of a pending text edit becomes a box
 * pinned to its lines in the real file: the lines to be replaced are tinted,
 * the box shows old against new, and its title carries the tick and cross.
 * The file itself is never touched until the tick is clicked, so saving or
 * auto-save cannot write an unreviewed change.
 */
export class InlineReview implements vscode.Disposable {
  /** Creates the boxes (comment threads) that show each change inside the file. */
  private readonly comments = vscode.comments.createCommentController('vectra.review', 'Vectra changes');
  /** The background tint for lines a pending change would replace. */
  private readonly replaced = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new vscode.ThemeColor('diffEditor.removedLineBackground'),
    overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.modifiedForeground'),
    overviewRulerLane: vscode.OverviewRulerLane.Left
  });
  /** Which proposal, and which block of it, each box on screen belongs to. */
  private readonly threads = new Map<vscode.CommentThread, { id: string; hunk: number }>();
  /** Proposals whose file was already brought into view once. */
  private readonly revealed = new Set<string>();
  /** Event listeners and commands to clean up on dispose. */
  private readonly subscriptions: vscode.Disposable[];
  /** The scheduled redraw, if one is waiting. */
  private timer: ReturnType<typeof setTimeout> | undefined;

  /** Redraws when proposals or visible editors change, and registers the accept and reject commands. */
  constructor(private readonly patches: EditProposalManager, private readonly enabled: () => boolean) {
    this.subscriptions = [
      patches.onDidChange(() => this.schedule()),
      vscode.window.onDidChangeVisibleTextEditors(() => this.tint()),
      vscode.commands.registerCommand(ACCEPT_CHANGE_COMMAND, (thread: vscode.CommentThread) => this.decide(thread, true)),
      vscode.commands.registerCommand(REJECT_CHANGE_COMMAND, (thread: vscode.CommentThread) => this.decide(thread, false))
    ];
  }

  /** Several proposals usually arrive together; one redraw covers them all. */
  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.refresh(), REFRESH_DELAY_MS);
  }

  /** Rebuilds every change box from the current list of pending proposals. */
  private async refresh(): Promise<void> {
    for (const thread of this.threads.keys()) thread.dispose();
    this.threads.clear();
    const pending = this.enabled() ? this.patches.list().filter(isReviewableInFile) : [];
    for (const proposal of pending) {
      const uri = resolveWorkspacePath(proposal.path).uri;
      const hunks = diffLines(proposal.baseContent, proposal.proposedContent);
      hunks.forEach((hunk, index) => {
        const thread = this.comments.createCommentThread(uri, hunkRange(hunk), [changeComment(hunk)]);
        thread.label = `${proposal.reason} · change ${index + 1} of ${hunks.length}`;
        thread.canReply = false;
        thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
        this.threads.set(thread, { id: proposal.id, hunk: index });
      });
      // Bring a newly proposed file into view once, without taking the keyboard away from the chat.
      if (hunks.length && !this.revealed.has(proposal.id)) {
        this.revealed.add(proposal.id);
        await vscode.window.showTextDocument(uri, { preserveFocus: true, preview: true, selection: hunkRange(hunks[0]) }).then(undefined, () => undefined);
      }
    }
    this.tint();
  }

  /** Tints the lines each pending block would replace, in every editor showing that file. */
  private tint(): void {
    for (const editor of vscode.window.visibleTextEditors) {
      const ranges = [...this.threads.keys()]
        .filter((thread) => thread.uri.toString() === editor.document.uri.toString())
        .map((thread) => thread.range)
        .filter((range): range is vscode.Range => Boolean(range));
      editor.setDecorations(this.replaced, ranges);
    }
  }

  /** Accepts or rejects the block a box belongs to, then redraws. */
  private async decide(thread: vscode.CommentThread, accept: boolean): Promise<void> {
    const target = this.threads.get(thread);
    if (!target) return;
    try {
      if (accept) await this.patches.acceptHunk(target.id, target.hunk);
      else this.patches.rejectHunk(target.id, target.hunk);
      // A fully decided proposal leaves the review list, exactly as it does from the chat panel.
      if (this.patches.get(target.id)?.status !== 'pending') this.patches.clearCompleted();
    } catch (error) {
      void vscode.window.showErrorMessage(`Vectra: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.schedule();
  }

  /** Stops the timer and removes listeners, tints and boxes. */
  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    for (const item of this.subscriptions) item.dispose();
    this.replaced.dispose();
    this.comments.dispose();
  }
}

/** Only an edit to an existing text file has lines to pin a box to; new files and deletions are reviewed in the chat panel. */
function isReviewableInFile(proposal: EditProposal): boolean {
  return proposal.status === 'pending' && proposal.kind === 'modify' && proposal.contentType === 'text';
}

/** The lines a block replaces; a pure insertion is pinned to the line it follows. */
function hunkRange(hunk: DiffHunk): vscode.Range {
  const first = hunk.oldLines.length ? hunk.oldStart : Math.max(0, hunk.oldStart - 1);
  const last = hunk.oldLines.length ? hunk.oldStart + hunk.oldLines.length - 1 : first;
  return new vscode.Range(first, 0, last, 0);
}

/** The box content: the old lines marked "-" and the new lines marked "+". */
function changeComment(hunk: DiffHunk): vscode.Comment {
  const body = new vscode.MarkdownString();
  body.appendCodeblock([...hunk.oldLines.map((line) => `- ${line}`), ...hunk.newLines.map((line) => `+ ${line}`)].join('\n'), 'diff');
  return { body, mode: vscode.CommentMode.Preview, author: { name: 'Vectra' } };
}
