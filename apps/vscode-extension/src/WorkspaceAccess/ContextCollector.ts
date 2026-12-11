import * as vscode from 'vscode';
import { AgentMode, WorkspaceContext } from '../SharedUtilities/types';
import { getConfig } from '../Settings/config';
import { isSensitiveAgentPath, relativeToWorkspace } from './path';
import { truncateMiddle } from '../SharedUtilities/text';

/** Project instruction files looked for in the workspace root, in this order. */
const INSTRUCTION_FILE_CANDIDATES = ['VECTRA.md', '.vectra/instructions.md', '.vectra/VECTRA.md'];

/** Gathers what the model should know about the editor: open files, active file, selection, problems. */
export class ContextCollector {
  /** Builds the workspace context that is sent along with one request. */
  async collect(mode: AgentMode): Promise<WorkspaceContext> {
    const config = getConfig();
    const editor = vscode.window.activeTextEditor;
    const workspaceFolders = (vscode.workspace.workspaceFolders ?? []).map((folder: vscode.WorkspaceFolder) => folder.name);
    // List up to 40 open files, hiding sensitive ones unless the user allowed them.
    const openFiles = vscode.workspace.textDocuments
      .filter((document) => document.uri.scheme === 'file' && !document.isClosed)
      .map((document) => relativeToWorkspace(document.uri))
      .filter((value): value is string => Boolean(value))
      .filter((value) => config.allowSensitiveFiles || !isSensitiveAgentPath(value))
      .slice(0, 40);

    const projectInstructions = vscode.workspace.isTrusted ? await this.loadProjectInstructions() : undefined;

    // Without an open editor or workspace trust, no file content is included.
    if (!editor || !vscode.workspace.isTrusted) {
      return { workspaceFolders, openFiles, diagnostics: [], projectInstructions };
    }

    // A sensitive active file is named, but its content is left out.
    const document = editor.document;
    const activeFile = relativeToWorkspace(document.uri) ?? document.fileName;
    const sensitive = !config.allowSensitiveFiles && isSensitiveAgentPath(activeFile);
    if (sensitive) {
      return { workspaceFolders, openFiles, activeFile, activeLanguage: document.languageId, diagnostics: [], projectInstructions };
    }
    // Include the selection, and the whole file unless it is large and the mode is Agent.
    const selection = editor.selection;
    const selectionText = selection.isEmpty ? undefined : document.getText(selection);
    const shouldIncludeWholeActiveFile = mode !== 'agent' || document.getText().length <= 40_000;
    const activeFileContent = shouldIncludeWholeActiveFile
      ? truncateMiddle(document.getText(), 50_000)
      : undefined;

    // Include up to 30 errors and warnings reported for the active file.
    const diagnostics = config.showDiagnosticsInContext
      ? vscode.languages.getDiagnostics(document.uri)
          .filter((diagnostic: vscode.Diagnostic) => diagnostic.severity <= vscode.DiagnosticSeverity.Warning)
          .slice(0, 30)
          .map((diagnostic: vscode.Diagnostic) => {
            const severity = diagnostic.severity === vscode.DiagnosticSeverity.Error ? 'error' : 'warning';
            return `${severity} L${diagnostic.range.start.line + 1}: ${diagnostic.message}`;
          })
      : [];

    return {
      workspaceFolders,
      activeFile,
      activeLanguage: document.languageId,
      activeFileContent,
      selectionText: selectionText ? truncateMiddle(selectionText, 50_000) : undefined,
      selectionStartLine: selection.isEmpty ? undefined : selection.start.line + 1,
      selectionEndLine: selection.isEmpty ? undefined : selection.end.line + 1,
      openFiles,
      diagnostics,
      projectInstructions
    };
  }

  /**
   * Mirrors CLAUDE.md/.cursorrules-style project instructions: a workspace-root
   * file the user maintains once, applied automatically to every turn instead
   * of having to be repeated in each prompt. First match wins; kept small since
   * it is included in-full on every request regardless of provider context size.
   */
  private async loadProjectInstructions(): Promise<string | undefined> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) return undefined;
    for (const candidate of INSTRUCTION_FILE_CANDIDATES) {
      try {
        const uri = vscode.Uri.joinPath(folder.uri, candidate);
        const bytes = await vscode.workspace.fs.readFile(uri);
        const text = new TextDecoder().decode(bytes).trim();
        if (text) return truncateMiddle(text, 8_000);
      } catch {
        // Try the next candidate; none existing is the common case.
      }
    }
    return undefined;
  }
}
