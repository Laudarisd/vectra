import * as vscode from 'vscode';
import { EditProposalManager } from './EditProposalManager';

/** URI scheme of the virtual documents shown on each side of a proposal's diff. */
export const DIFF_SCHEME = 'dev-agent-diff';

/** Supplies the "before" and "after" text of a proposed change to VS Code's diff view. */
export class DiffContentProvider implements vscode.TextDocumentContentProvider {
  // The event VS Code listens to for content changes; part of the provider interface.
  private readonly emitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.emitter.event;

  constructor(private readonly patches: EditProposalManager) {}

  /** Returns the before or after text of the proposal named in the URI's query. */
  provideTextDocumentContent(uri: vscode.Uri): string {
    const params = new URLSearchParams(uri.query);
    const id = params.get('id');
    const side = params.get('side');
    if (!id) {
      return '';
    }
    const proposal = this.patches.get(id);
    if (!proposal) {
      return 'Proposal no longer exists.';
    }
    return side === 'before' ? proposal.baseContent : proposal.proposedContent;
  }

  /** Opens a side-by-side diff of a proposal. */
  async showDiff(id: string): Promise<void> {
    const proposal = this.patches.get(id);
    if (!proposal) {
      throw new Error('Proposal no longer exists.');
    }
    const before = this.makeUri(proposal.path, id, 'before');
    const after = this.makeUri(proposal.path, id, 'after');
    const title = `${proposal.path} — Agent Proposal`;
    await vscode.commands.executeCommand('vscode.diff', before, after, title, { preview: true });
  }

  /** Builds the virtual document URI for one side of a proposal. */
  private makeUri(path: string, id: string, side: 'before' | 'after'): vscode.Uri {
    return vscode.Uri.from({
      scheme: DIFF_SCHEME,
      path: `/${path}`,
      query: `id=${encodeURIComponent(id)}&side=${side}`
    });
  }
}
