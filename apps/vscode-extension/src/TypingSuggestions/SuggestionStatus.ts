import * as vscode from 'vscode';

/** Command that explains the current suggestion state when an indicator is clicked. */
export const SUGGESTION_STATUS_COMMAND = 'vectra.suggestionStatus';
/** Same action as the command above; a second id lets the editor toolbar show a spinner icon while working. */
export const SUGGESTION_WORKING_COMMAND = 'vectra.suggestionWorking';
/** A third id for the same action, used by the toolbar's "blocked" icon. */
export const SUGGESTION_BLOCKED_COMMAND = 'vectra.suggestionBlocked';
/** Read by package.json to choose which toolbar icon is visible. */
const STATE_CONTEXT_KEY = 'vectra.suggestions';
/** How long "no suggestion" or an error stays visible before the indicator returns to its resting state. */
const NOTICE_MS = 5_000;

/** What the indicators show. */
export type SuggestionState = 'ready' | 'working' | 'blocked' | 'empty' | 'failed';

/**
 * The reason suggestions cannot run right now, as a short phrase for the
 * user, or undefined when they can.
 */
export type SuggestionBlocker = () => string | undefined;

/**
 * Makes typing suggestions visible in three places at once:
 *
 *   - the editor toolbar (top right of the file being edited),
 *   - the Vectra logo at the top of the sidebar, which animates while working,
 *   - the status bar at the bottom.
 *
 * States: ready (Vectra logo / lightbulb), working (spinner), blocked
 * (crossed circle, with the reason), empty (the model had nothing to add) and
 * failed (the model's error). Without this, a suggestion that never arrives
 * looks exactly like a feature that is not there.
 */
export class SuggestionStatus implements vscode.Disposable {
  /** The status bar entry at the bottom of the window. */
  private readonly item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 99);
  /** Timer that returns a short-lived notice to the resting state. */
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** Message of the most recent model error, or '' after a request that worked. */
  private lastError = '';

  /**
   * @param blocker why suggestions are unavailable right now, if they are
   * @param onState told about every change, so the sidebar can mirror it
   */
  constructor(private readonly blocker: SuggestionBlocker, private readonly onState?: (state: SuggestionState, detail: string) => void) {
    this.item.command = SUGGESTION_STATUS_COMMAND;
    this.refresh();
    this.item.show();
  }

  /** Why suggestions are unavailable, or undefined when they are ready. */
  get reason(): string | undefined { return this.blocker(); }
  /** The most recent model error, shown when the user clicks an indicator. */
  get error(): string { return this.lastError; }

  /** Redraws the resting state. Call it whenever a setting, the mode or the model changes. */
  refresh(): void {
    this.clearTimer();
    const reason = this.blocker();
    if (reason) this.show('blocked', '$(circle-slash) Vectra suggestions', `Typing suggestions are not available: ${reason}.`);
    else this.show('ready', '$(lightbulb) Vectra suggestions', 'Typing suggestions are on. Pause while typing, or write a comment and press Enter; press Tab to accept.');
  }

  /** Shows the spinner while a suggestion is being requested. */
  working(): void {
    this.clearTimer();
    this.show('working', '$(loading~spin) Vectra is suggesting…', 'Asking the model for a suggestion. Keep typing to cancel.');
  }

  /** The request finished. `shown` is false when the model had nothing useful to add. */
  finished(shown: boolean): void {
    this.lastError = '';
    if (shown) return this.refresh();
    this.notice('empty', '$(lightbulb) No suggestion here', 'The model had nothing to add at this spot. Type a little more, or describe what you want in a comment.');
  }

  /** Remembers the model's error and shows it for a few seconds. */
  failed(error: unknown): void {
    this.lastError = error instanceof Error ? error.message : String(error);
    this.notice('failed', '$(warning) Vectra suggestion failed', this.lastError);
  }

  /** A cancelled request is not a failure: the user simply kept typing. */
  cancelled(): void { this.refresh(); }

  /** A short-lived state that falls back to the resting one by itself. */
  private notice(state: SuggestionState, text: string, detail: string): void {
    this.clearTimer();
    this.show(state, text, detail);
    this.timer = setTimeout(() => this.refresh(), NOTICE_MS);
  }

  /** Updates every indicator together so they never disagree. */
  private show(state: SuggestionState, text: string, detail: string): void {
    this.item.text = text;
    this.item.tooltip = `${detail} Click for details.`;
    // The editor toolbar has three icons; "empty" and "failed" reuse the resting one.
    const toolbar = state === 'working' || state === 'blocked' ? state : 'ready';
    void vscode.commands.executeCommand('setContext', STATE_CONTEXT_KEY, toolbar);
    this.onState?.(state, detail);
  }

  /** Cancels a pending return to the resting state. */
  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** Removes the status bar entry and any timer. */
  dispose(): void {
    this.clearTimer();
    this.item.dispose();
  }
}
