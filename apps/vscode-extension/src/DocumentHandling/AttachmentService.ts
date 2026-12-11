import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import { Attachment } from '../SharedUtilities/types';
import { getConfig } from '../Settings/config';
import { parseAttachmentBytes } from './AttachmentParser';

/** Most files accepted from one use of the file picker; extra selections are ignored. */
const MAX_ATTACHMENTS_PER_PICK = 12;

/** Loads user-selected and workspace files through the shared attachment parser. */
export class AttachmentService {
  /** Shows the file picker and loads each chosen file as an attachment. */
  async pick(): Promise<Attachment[]> {
    const uris = await vscode.window.showOpenDialog({
      title: 'Vectra: Attach files',
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: true,
      openLabel: 'Attach'
    });
    if (!uris?.length) return [];

    const results: Attachment[] = [];
    for (const uri of uris.slice(0, MAX_ATTACHMENTS_PER_PICK)) {
      results.push(await this.loadUri(uri, 'picker'));
    }
    return results;
  }

  /** Loads a file from the open project as an attachment. */
  async loadWorkspacePath(uri: vscode.Uri): Promise<Attachment> {
    return this.loadUri(uri, 'workspace');
  }

  /** Reads one file, refuses it if it is over the size limit, and parses it into an attachment. */
  private async loadUri(uri: vscode.Uri, source: Attachment['source']): Promise<Attachment> {
    const bytes = await vscode.workspace.fs.readFile(uri);
    const name = path.basename(uri.fsPath || uri.path);
    // The largest attachment is the user's own choice (vectra.maxUploadMegabytes).
    const limitMegabytes = getConfig().maxUploadMegabytes;
    if (bytes.byteLength > limitMegabytes * 1024 * 1024) {
      throw new Error(
        `${name} is ${(bytes.byteLength / 1024 / 1024).toFixed(1)} MB, above your ${limitMegabytes} MB upload limit. ` +
        'Raise it in Vectra Settings if you want to attach this file.'
      );
    }

    const parsed = await parseAttachmentBytes(name, bytes, uri.fsPath || undefined);
    return {
      id: randomUUID(),
      name,
      size: bytes.byteLength,
      source,
      path: uri.fsPath,
      ...parsed
    };
  }
}
