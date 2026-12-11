import * as path from 'node:path';
import * as vscode from 'vscode';
import { ProviderManager } from '../ModelProviders/ProviderManager';
import { getConfig } from '../Settings/config';
import { isSensitiveAgentPath } from '../WorkspaceAccess/path';
import { SuggestionStatus } from './SuggestionStatus';
import { COMPLETION_SYSTEM, cleanCompletion, commentInstruction, completionModel, completionPrompt, replyTokenLimit, shouldSuggest } from './completionText';

/** Wait for a short pause in typing before asking the model, so a burst of keystrokes costs one request. */
const TYPING_PAUSE_MS = 250;

/** The suggestion currently on offer, and the text it was made for. */
interface Offered {
  document: string;
  /** Everything before the cursor when the suggestion was requested. */
  prefix: string;
  text: string;
}

/**
 * Inline suggestions for manual editing. VS Code calls this as the user
 * types; nothing is ever inserted unless the user presses Tab, and each new
 * keystroke cancels the request still in flight.
 *
 * Speed comes from three things: a short pause before asking, a small reply
 * limit so the model stops early, and reusing the suggestion already on
 * screen while the user types along with it.
 */
export class InlineSuggestions implements vscode.InlineCompletionItemProvider {
  /** The last suggestion shown, reused while the user types along with it. */
  private offered: Offered | undefined;

  constructor(private readonly providers: ProviderManager, private readonly status: SuggestionStatus) {}

  /** Called by VS Code as the user types; returns one suggestion, or nothing. */
  async provideInlineCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
    _context: vscode.InlineCompletionContext,
    token: vscode.CancellationToken
  ): Promise<vscode.InlineCompletionItem[] | undefined> {
    // Do nothing while suggestions are blocked, or when the document is not a normal file.
    if (this.status.reason || !['file', 'untitled'].includes(document.uri.scheme)) return undefined;
    // Keys and credentials are never sent to a model for completion.
    if (!getConfig().allowSensitiveFiles && isSensitiveAgentPath(document.fileName)) return undefined;

    // Collect the text around the cursor.
    const line = document.lineAt(position.line).text;
    const before = line.slice(0, position.character);
    const previous = position.line > 0 ? document.lineAt(position.line - 1).text : '';
    const prefix = document.getText(new vscode.Range(new vscode.Position(0, 0), position));

    // Typing the first characters of the suggestion on screen keeps the rest of it: no new request.
    const remaining = this.remainingOffer(document.uri.toString(), prefix);
    if (remaining) return this.item(remaining, position);
    if (!shouldSuggest(before, line.slice(position.character), previous)) return undefined;

    // Wait for a pause in typing; a new keystroke cancels this request.
    await new Promise((resolve) => setTimeout(resolve, TYPING_PAUSE_MS));
    if (token.isCancellationRequested) return undefined;

    // Ask the model, stopping the request if VS Code cancels this call.
    const controller = new AbortController();
    const cancel = token.onCancellationRequested(() => controller.abort());
    this.status.working();
    try {
      const config = getConfig();
      const suffix = document.getText(new vscode.Range(position, document.lineAt(document.lineCount - 1).range.end));
      const reply = await (await this.providers.getProvider()).complete({
        systemPrompt: COMPLETION_SYSTEM,
        userPrompt: completionPrompt(document.languageId, path.basename(document.fileName), prefix, suffix, commentInstruction(before, previous)),
        model: completionModel(config),
        structured: false,
        // No extended reasoning, and a reply only as long as this spot needs.
        reasoning: 'minimal',
        maxTokens: replyTokenLimit(before),
        signal: controller.signal
      });
      // Tidy the reply and remember it as the suggestion on offer.
      const text = cleanCompletion(reply, before, prefix, suffix);
      if (token.isCancellationRequested) { this.status.cancelled(); return undefined; }
      this.status.finished(Boolean(text));
      if (!text) return undefined;
      this.offered = { document: document.uri.toString(), prefix, text };
      return this.item(text, position);
    } catch (error) {
      // Typing on cancels the request, which is normal. A real failure is reported
      // by the indicators, because a suggestion that silently never arrives looks broken.
      if (token.isCancellationRequested || controller.signal.aborted) this.status.cancelled();
      else this.status.failed(error);
      return undefined;
    } finally {
      cancel.dispose();
    }
  }

  /** What is left of the suggestion on offer after the user typed part of it, or '' when it no longer applies. */
  private remainingOffer(document: string, prefix: string): string {
    const offered = this.offered;
    if (!offered || offered.document !== document || !prefix.startsWith(offered.prefix)) return '';
    const typed = prefix.slice(offered.prefix.length);
    return offered.text.startsWith(typed) ? offered.text.slice(typed.length) : '';
  }

  /** Wraps the text as a single suggestion inserted at the cursor. */
  private item(text: string, position: vscode.Position): vscode.InlineCompletionItem[] {
    return [new vscode.InlineCompletionItem(text, new vscode.Range(position, position))];
  }
}
