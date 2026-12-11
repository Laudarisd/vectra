import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import { EditProposal } from '../SharedUtilities/types';
import { agentWorktreeRoot, normalizeAgentPath, resolveWorkspacePath } from '../WorkspaceAccess/path';
import { sha256, sha256Bytes, stripEnclosingCodeFence } from '../SharedUtilities/text';
import { createDocumentBytes, documentFormatForPath, extractDocumentText, isWritableDocumentFormat } from '../DocumentHandling/DocumentCodec';
import { WorkspaceTools } from '../WorkspaceAccess/WorkspaceTools';
import { ApprovalState } from '../AgentManagement/AgentSession';
import { applyHunk, diffLines, revertHunk } from './lineDiff';

/**
 * Owns Vectra's review-before-write boundary.
 *
 * The agent can prepare many related files during one run, but none of those
 * files reaches disk until the user accepts the corresponding proposal. A
 * pending proposal also acts as a small virtual workspace overlay: later agent
 * steps can refine or read the proposed content without producing conflicting
 * proposals for the same path.
 */
export class EditProposalManager {
  /** Every proposal by id, including ones already accepted or rejected. */
  private readonly proposals = new Map<string, EditProposal>();
  /** Records each proposal's approval request and the user's decision. */
  private readonly approvals = new ApprovalState();

  /** Callbacks to run when the review list changes. */
  private readonly listeners = new Set<() => void>();

  constructor(private readonly tools: WorkspaceTools) {}

  /** Runs `listener` after the review list changes, so the chat panel and the editor stay in step. */
  onDidChange(listener: () => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  /** Tells every listener that the review list changed. */
  private notify(): void {
    // Changes inside a subagent's worktree are not on the user's review list.
    if (!agentWorktreeRoot()) for (const listener of this.listeners) listener();
  }

  /** The proposals for where the caller works, newest first. */
  list(): EditProposal[] {
    // A subagent's worktree has its own proposals; the review list and every
    // pending-path check only ever see the ones for where the caller works.
    const scope = agentWorktreeRoot();
    return [...this.proposals.values()].filter((proposal) => proposal.scope === scope).sort((a, b) => b.createdAt - a.createdAt);
  }

  /** Looks up a proposal by id. */
  get(id: string): EditProposal | undefined {
    return this.proposals.get(id);
  }

  /** The pending proposal for a file, if there is one. */
  getPendingForPath(filePath: string): EditProposal | undefined {
    const normalized = normalizeAgentPath(filePath);
    return this.list().find(
      (proposal) => proposal.status === 'pending' && normalizeAgentPath(proposal.path) === normalized
    );
  }

  /** Return proposed text so later tool calls can reason over the pending project. */
  readPendingText(filePath: string): string | undefined {
    const proposal = this.getPendingForPath(filePath);
    if (!proposal || proposal.kind === 'delete' || proposal.contentType !== 'text') return undefined;
    return proposal.proposedContent;
  }

  /** Proposes new full content for a text file, updating that file's pending proposal if one exists. */
  async proposeFile(
    filePath: string,
    rawProposedContent: string,
    reason = 'Agent-proposed change'
  ): Promise<EditProposal> {
    const proposedContent = stripEnclosingCodeFence(rawProposedContent);
    const pending = this.getPendingForPath(filePath);
    if (pending) {
      if (pending.kind === 'delete' || pending.contentType !== 'text') {
        throw new Error(`${filePath} already has an incompatible pending proposal.`);
      }

      // Refine the existing virtual file instead of creating proposals that
      // would become stale as soon as the first one is accepted.
      pending.proposedContent = proposedContent;
      pending.reason = reason;
      pending.createdAt = Date.now();
      this.notify();
      return pending;
    }

    // No pending proposal yet: keep the file's current content so the change can be reviewed.
    const current = await this.tools.readWholeFile(filePath);
    return this.store({
      id: randomUUID(),
      path: normalizeAgentPath(filePath),
      reason,
      kind: current.exists ? 'modify' : 'create',
      baseContent: current.content,
      proposedContent,
      baseHash: sha256(current.content),
      createdAt: Date.now(),
      status: 'pending',
      contentType: 'text'
    });
  }

  /** Proposes replacing, deleting or inserting lines in a file, by line number. */
  async proposeLineEdit(
    filePath: string,
    startLine: number,
    endLine: number,
    content: string,
    mode: 'replace' | 'delete' | 'insert-before' | 'insert-after',
    reason = 'Agent-proposed line edit'
  ): Promise<EditProposal> {
    // Start from the pending version of the file if there is one, otherwise from disk.
    const pendingText = this.readPendingText(filePath);
    const current = pendingText === undefined
      ? await this.tools.readWholeFile(filePath)
      : { exists: true, content: pendingText };
    if (!current.exists) throw new Error(`File does not exist: ${filePath}`);

    // Split into lines, remembering the line-ending style and whether the file ends with a newline.
    const eol = current.content.includes('\r\n') ? '\r\n' : '\n';
    const hasTrailingNewline = /\r?\n$/.test(current.content);
    const lines = current.content.split(/\r?\n/);
    if (hasTrailingNewline) lines.pop();

    // Keep the line numbers inside the file, then apply the edit.
    const maxLine = Math.max(1, lines.length);
    const start = clamp(startLine, 1, maxLine);
    const end = clamp(endLine, start, maxLine);
    const replacement = content ? content.replace(/\r\n/g, '\n').split('\n') : [];

    if (mode === 'replace') lines.splice(start - 1, end - start + 1, ...replacement);
    else if (mode === 'delete') lines.splice(start - 1, end - start + 1);
    else if (mode === 'insert-before') lines.splice(start - 1, 0, ...replacement);
    else lines.splice(start, 0, ...replacement);

    // Join the lines again and hand the result to proposeFile.
    let proposed = lines.join(eol);
    if (hasTrailingNewline) proposed += eol;
    return this.proposeFile(filePath, proposed, reason);
  }

  /** Proposes creating or replacing a .pdf or .docx document from text content. */
  async proposeDocument(
    filePath: string,
    content: string,
    reason = 'Agent-proposed document change',
    title?: string,
    requireExisting = false
  ): Promise<EditProposal> {
    if (this.getPendingForPath(filePath)) throw new Error(`${filePath} already has a pending proposal.`);
    const format = documentFormatForPath(filePath);
    if (!format || !isWritableDocumentFormat(format)) {
      throw new Error('Document creation/editing supports .pdf and .docx. PPTX/XLSX/RTF are read/parse only.');
    }

    // Editing needs the file to exist; creating needs it to be absent.
    const current = await this.tools.readRawFile(filePath);
    if (requireExisting && !current.exists) throw new Error(`Document does not exist: ${filePath}`);
    if (!requireExisting && current.exists) throw new Error(`${filePath} already exists. Use edit_document.`);

    // Build the new document's bytes now; they are written only when the user accepts.
    const baseText = current.exists ? await extractDocumentText(filePath, current.bytes) : '';
    const output = createDocumentBytes(filePath, content, title);
    return this.store({
      id: randomUUID(),
      path: normalizeAgentPath(filePath),
      reason,
      kind: current.exists ? 'modify' : 'create',
      baseContent: baseText || `[${format.toUpperCase()} document: no extractable text]`,
      proposedContent: content,
      baseHash: sha256Bytes(current.bytes),
      createdAt: Date.now(),
      status: 'pending',
      contentType: 'document',
      documentFormat: format,
      binaryOutputBase64: Buffer.from(output).toString('base64')
    });
  }

  /** Proposes deleting a file, keeping its current content for the review. */
  async proposeDelete(filePath: string, reason = 'Agent-proposed deletion'): Promise<EditProposal> {
    if (this.getPendingForPath(filePath)) throw new Error(`${filePath} already has a pending proposal.`);
    const raw = await this.tools.readRawFile(filePath);
    if (!raw.exists) throw new Error(`Cannot delete missing file: ${filePath}`);

    // Work out what to show as the "before" side: document text, file text, or a placeholder.
    const format = documentFormatForPath(filePath);
    let baseContent = '';
    let contentType: EditProposal['contentType'] = 'binary';
    if (format) {
      baseContent = await extractDocumentText(filePath, raw.bytes);
      contentType = 'document';
    } else {
      try {
        baseContent = (await this.tools.readWholeFile(filePath)).content;
        contentType = 'text';
      } catch {
        baseContent = `[Binary file: ${filePath}]`;
      }
    }

    return this.store({
      id: randomUUID(),
      path: normalizeAgentPath(filePath),
      reason,
      kind: 'delete',
      baseContent: baseContent || `[${format?.toUpperCase() || 'Binary'} file]`,
      proposedContent: '',
      baseHash: sha256Bytes(raw.bytes),
      createdAt: Date.now(),
      status: 'pending',
      contentType,
      documentFormat: format
    });
  }

  /** Writes a pending proposal to disk, after checking the file did not change in the meantime. */
  async accept(id: string): Promise<void> {
    const proposal = this.requireProposal(id);
    await this.assertFresh(proposal);
    await this.prepareCreateDirectories([proposal]);
    await this.applyProposal(proposal);
    proposal.status = 'accepted';
    this.approvals.approve(id);
    this.notify();
  }

  /**
   * Applies one changed block of a pending text edit and leaves the other
   * blocks pending. The last block finishes the proposal like a normal accept.
   */
  async acceptHunk(id: string, index: number): Promise<void> {
    const proposal = this.requireProposal(id);
    const hunks = diffLines(proposal.baseContent, proposal.proposedContent);
    if (proposal.kind !== 'modify' || proposal.contentType !== 'text' || hunks.length <= 1 || !hunks[index]) return this.accept(id);
    await this.assertFresh(proposal);
    const next = applyHunk(proposal.baseContent, hunks[index]);
    await this.applyProposal({ ...proposal, proposedContent: next });
    proposal.baseContent = next;
    proposal.baseHash = sha256(next);
    this.notify();
  }

  /** Drops one changed block from a pending text edit. Dropping the last block rejects the proposal. */
  rejectHunk(id: string, index: number): void {
    const proposal = this.requireProposal(id);
    const hunks = diffLines(proposal.baseContent, proposal.proposedContent);
    if (proposal.kind !== 'modify' || proposal.contentType !== 'text' || hunks.length <= 1 || !hunks[index]) return this.reject(id);
    proposal.proposedContent = revertHunk(proposal.proposedContent, hunks[index]);
    this.notify();
  }

  /**
   * Writes a proposal straight to disk and forgets it. Only for a subagent's
   * own git worktree: nothing there reaches the real workspace until the
   * agent finishes and its changes are proposed for review as a whole.
   */
  async writeIsolated(id: string): Promise<void> {
    const proposal = this.requireProposal(id);
    if (!proposal.scope) throw new Error('Only a subagent worktree change can skip review.');
    this.proposals.delete(id);
    this.approvals.approve(id);
    const resolved = resolveWorkspacePath(proposal.path);
    if (proposal.kind === 'delete') {
      await vscode.workspace.fs.delete(resolved.uri, { recursive: false, useTrash: false });
      return;
    }
    await vscode.workspace.fs.createDirectory(resolved.uri.with({ path: path.posix.dirname(resolved.uri.path) }));
    await vscode.workspace.fs.writeFile(resolved.uri, proposal.binaryOutputBase64
      ? Buffer.from(proposal.binaryOutputBase64, 'base64')
      : Buffer.from(proposal.proposedContent, 'utf8'));
  }

  /** Accepts every pending proposal; all are checked first, so a stale one stops the batch before any write. */
  async acceptAllPending(): Promise<void> {
    const pending = this.list().filter((proposal) => proposal.status === 'pending');
    for (const proposal of pending) await this.assertFresh(proposal);
    await this.prepareCreateDirectories(pending);
    for (const proposal of pending) {
      await this.applyProposal(proposal);
      proposal.status = 'accepted';
      this.approvals.approve(proposal.id);
    }
    this.notify();
  }

  /** Marks a pending proposal as rejected; nothing is written. */
  reject(id: string): void {
    const proposal = this.requireProposal(id);
    proposal.status = 'rejected';
    this.approvals.reject(id);
    this.notify();
  }

  /**
   * Reverse an already-written change back to its pre-accept content. Only
   * available for accepted text-file proposals, and only while the file on
   * disk still matches what was written — otherwise a later edit would be
   * silently clobbered.
   */
  async undo(id: string): Promise<void> {
    const proposal = this.proposals.get(id);
    if (!proposal) throw new Error('Edit proposal no longer exists.');
    if (proposal.status !== 'accepted') throw new Error(`Only accepted changes can be undone (this one is ${proposal.status}).`);
    if (proposal.contentType !== 'text') throw new Error('Undo is only supported for text file changes.');
    await this.assertMatchesApplied(proposal);
    await this.revertProposal(proposal);
    proposal.status = 'undone';
    this.notify();
  }

  /** Rejects every pending proposal. */
  rejectAllPending(): void {
    for (const proposal of this.proposals.values()) {
      if (proposal.status === 'pending') {
        proposal.status = 'rejected';
        this.approvals.reject(proposal.id);
      }
    }
    this.notify();
  }

  /** Forgets every proposal that is no longer pending. */
  clearCompleted(): void {
    for (const [id, proposal] of this.proposals) {
      if (proposal.status !== 'pending') this.proposals.delete(id);
    }
  }

  /** Saves a new proposal, tags it with the subagent worktree if there is one, and notifies listeners. */
  private store(proposal: EditProposal): EditProposal {
    const scope = agentWorktreeRoot();
    if (scope) proposal.scope = scope;
    this.proposals.set(proposal.id, proposal);
    this.approvals.request('edit', proposal, proposal.id);
    this.notify();
    return proposal;
  }

  /** Returns a proposal that must exist and still be pending, or throws. */
  private requireProposal(id: string): EditProposal {
    const proposal = this.proposals.get(id);
    if (!proposal) throw new Error('Edit proposal no longer exists.');
    if (proposal.status !== 'pending') throw new Error(`Proposal is already ${proposal.status}.`);
    return proposal;
  }

  /** Marks the proposal stale and throws if the file changed since the proposal was made. */
  private async assertFresh(proposal: EditProposal): Promise<void> {
    if (proposal.contentType === 'text' && proposal.kind !== 'delete') {
      const current = await this.tools.readWholeFile(proposal.path);
      const shouldExist = proposal.kind !== 'create';
      if (current.exists !== shouldExist || sha256(current.content) !== proposal.baseHash) {
        proposal.status = 'stale';
        throw new Error(`${proposal.path} changed after the proposal was created. Ask Vectra to regenerate it.`);
      }
      return;
    }

    const raw = await this.tools.readRawFile(proposal.path);
    const shouldExist = proposal.kind !== 'create';
    if (raw.exists !== shouldExist || sha256Bytes(raw.bytes) !== proposal.baseHash) {
      proposal.status = 'stale';
      throw new Error(`${proposal.path} changed after the proposal was created. Ask Vectra to regenerate it.`);
    }
  }

  /** Throws if the file no longer holds what this proposal wrote, so undo cannot overwrite later edits. */
  private async assertMatchesApplied(proposal: EditProposal): Promise<void> {
    if (proposal.kind === 'delete') return;
    const current = await this.tools.readWholeFile(proposal.path);
    if (!current.exists || sha256(current.content) !== sha256(proposal.proposedContent)) {
      throw new Error(`${proposal.path} changed since this was applied. Undo it manually.`);
    }
  }

  /** Mirrors applyProposal in reverse: restores baseContent, or removes/recreates the file. */
  private async revertProposal(proposal: EditProposal): Promise<void> {
    const resolved = resolveWorkspacePath(proposal.path);
    if (proposal.kind === 'create') {
      await vscode.workspace.fs.delete(resolved.uri, { recursive: false, useTrash: false });
      return;
    }
    if (proposal.kind === 'delete') {
      await vscode.workspace.fs.createDirectory(resolved.uri.with({ path: path.posix.dirname(resolved.uri.path) }));
      const edit = new vscode.WorkspaceEdit();
      edit.createFile(resolved.uri, { ignoreIfExists: false, overwrite: false });
      edit.insert(resolved.uri, new vscode.Position(0, 0), proposal.baseContent);
      if (!await vscode.workspace.applyEdit(edit)) {
        throw new Error(`VS Code could not restore ${proposal.path}.`);
      }
      return;
    }

    // A modified file gets its whole text replaced with the original content.
    const document = await vscode.workspace.openTextDocument(resolved.uri);
    const lastLine = Math.max(0, document.lineCount - 1);
    const edit = new vscode.WorkspaceEdit();
    edit.replace(
      resolved.uri,
      new vscode.Range(new vscode.Position(0, 0), document.lineAt(lastLine).range.end),
      proposal.baseContent
    );
    if (!await vscode.workspace.applyEdit(edit)) {
      throw new Error(`VS Code could not undo the change to ${proposal.path}.`);
    }
  }

  /** Creates the parent folders needed by proposals that add new files. */
  private async prepareCreateDirectories(proposals: EditProposal[]): Promise<void> {
    for (const proposal of proposals) {
      if (proposal.kind !== 'create') continue;
      const resolved = resolveWorkspacePath(proposal.path);
      await vscode.workspace.fs.createDirectory(resolved.uri.with({ path: path.posix.dirname(resolved.uri.path) }));
    }
  }

  /** Performs the change on disk: delete the file, write a document, or create/replace a text file. */
  private async applyProposal(proposal: EditProposal): Promise<void> {
    const resolved = resolveWorkspacePath(proposal.path);
    if (proposal.kind === 'delete') {
      await vscode.workspace.fs.delete(resolved.uri, { recursive: false, useTrash: false });
      return;
    }
    if (proposal.contentType === 'document' && proposal.binaryOutputBase64) {
      await vscode.workspace.fs.writeFile(resolved.uri, Buffer.from(proposal.binaryOutputBase64, 'base64'));
      return;
    }

    // Text files go through a VS Code edit: a new file is created, an existing one is fully replaced.
    const edit = new vscode.WorkspaceEdit();
    if (proposal.kind === 'create') {
      edit.createFile(resolved.uri, { ignoreIfExists: false, overwrite: false });
      edit.insert(resolved.uri, new vscode.Position(0, 0), proposal.proposedContent);
    } else {
      const document = await vscode.workspace.openTextDocument(resolved.uri);
      const lastLine = Math.max(0, document.lineCount - 1);
      edit.replace(
        resolved.uri,
        new vscode.Range(new vscode.Position(0, 0), document.lineAt(lastLine).range.end),
        proposal.proposedContent
      );
    }
    if (!await vscode.workspace.applyEdit(edit)) {
      throw new Error(`VS Code could not apply the proposed change to ${proposal.path}.`);
    }
  }
}

/** Rounds a number down and keeps it between min and max. */
function clamp(value: number, min: number, max: number): number {
  const number = Number.isFinite(value) ? Math.floor(value) : min;
  return Math.min(max, Math.max(min, number));
}
