// Beginner guide: Opens a file the chat mentioned, scrolls to the line, and highlights it for a moment.
import * as path from 'node:path';
import * as vscode from 'vscode';
import { getConfig } from '../utils/config';
import { FileReference } from './fileReferences';

/** How long the jumped-to lines stay highlighted. */
const HIGHLIGHT_MS = 4_000;

/**
 * Opens `reference` in the editor. With a line, the editor scrolls there, the
 * cursor is placed on it, and the lines flash so the eye finds them. Returns
 * false when the file cannot be found, so the caller can tell the user.
 */
export async function revealInEditor(reference: FileReference): Promise<boolean> {
  const uri = await locate(reference.path);
  if (!uri) return false;
  const document = await vscode.workspace.openTextDocument(uri);
  const editor = await vscode.window.showTextDocument(document, { preview: true });
  if (reference.line === undefined) return true;

  // Line numbers in chat are 1-based; the editor counts from 0. Stay inside the file.
  const first = Math.min(Math.max(reference.line, 1), document.lineCount) - 1;
  const last = Math.min(Math.max(reference.endLine ?? reference.line, reference.line), document.lineCount) - 1;
  const range = new vscode.Range(first, 0, last, document.lineAt(last).text.length);
  editor.selection = new vscode.Selection(range.start, range.start);
  editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);

  const highlight = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new vscode.ThemeColor('editor.findMatchHighlightBackground'),
    overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.findMatchForeground'),
    overviewRulerLane: vscode.OverviewRulerLane.Center
  });
  editor.setDecorations(highlight, [range]);
  setTimeout(() => highlight.dispose(), HIGHLIGHT_MS);
  return true;
}

/**
 * Finds the file a mention refers to. An empty path means "the file I have
 * open". A bare name such as "utils.py" is searched for in the workspace and
 * used only when exactly one file has that name.
 */
async function locate(mention: string): Promise<vscode.Uri | undefined> {
  if (!mention) return vscode.window.activeTextEditor?.document.uri;
  const exists = async (uri: vscode.Uri) => vscode.workspace.fs.stat(uri).then(() => uri, () => undefined);
  if (path.isAbsolute(mention)) return exists(vscode.Uri.file(mention));
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    const direct = await exists(vscode.Uri.joinPath(folder.uri, ...mention.split('/')));
    if (direct) return direct;
  }
  const matches = await vscode.workspace.findFiles(`**/${mention}`, getConfig().excludeGlob, 2);
  return matches.length === 1 ? matches[0] : undefined;
}
