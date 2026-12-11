export class VisibleModelTextStream {
  /** Text received but not yet sorted into visible or thinking. */
  private pending = '';
  /** True while the stream is inside a <think> block. */
  private hidden = false;
  /** All visible text emitted so far. */
  private value = '';

  /** Takes optional callbacks for visible text and for private thinking text. */
  constructor(
    private readonly onVisible?: (delta: string) => void,
    private readonly onThinking?: (delta: string) => void
  ) {}

  /** Feeds in the next piece of streamed model output. */
  push(chunk: string): void {
    this.pending += String(chunk ?? '');
    this.drain(false);
  }

  /** Flush the buffer and return the complete visible (non-thinking) text. */
  finish(): string {
    this.drain(true);
    return this.value.trim();
  }

  /** Records visible text and passes it to the visible-text callback. */
  private emit(text: string): void {
    if (!text) return;
    this.value += text;
    this.onVisible?.(text);
  }

  /** Splits the buffered text into visible and thinking parts; `final` flushes whatever is left. */
  private drain(final: boolean): void {
    while (this.pending) {
      const lower = this.pending.toLowerCase();
      // Inside a thinking block: forward text to onThinking until </think> appears.
      if (this.hidden) {
        const close = lower.indexOf('</think>');
        if (close >= 0) {
          this.onThinking?.(this.pending.slice(0, close));
          this.pending = this.pending.slice(close + '</think>'.length);
          this.hidden = false;
          continue;
        }
        if (final) { this.onThinking?.(this.pending); this.pending = ''; return; }
        // Stream out the thinking text, keeping only a possible partial closing tag.
        const keep = partialTagSuffix(this.pending, '</think>');
        this.onThinking?.(keep ? this.pending.slice(0, -keep) : this.pending);
        this.pending = keep ? this.pending.slice(-keep) : '';
        return;
      }

      // Outside a thinking block: look for the next opening tag, or a closing tag with no opener.
      const open = lower.indexOf('<think');
      const strayClose = lower.indexOf('</think>');
      // A closing tag with no opener: show the text before it and drop the tag.
      if (strayClose >= 0 && (open < 0 || strayClose < open)) {
        this.emit(this.pending.slice(0, strayClose));
        this.pending = this.pending.slice(strayClose + '</think>'.length);
        continue;
      }
      // An opening tag: show the text before it, then switch to hidden mode.
      if (open >= 0) {
        this.emit(this.pending.slice(0, open));
        const end = this.pending.indexOf('>', open);
        if (end < 0) {
          this.pending = this.pending.slice(open);
          if (final) this.pending = '';
          return;
        }
        this.pending = this.pending.slice(end + 1);
        this.hidden = true;
        continue;
      }

      // No tags left. At the end of the stream, show everything that remains.
      if (final) {
        this.emit(this.pending.replace(/<\/?think\b[^>]*>/gi, ''));
        this.pending = '';
        return;
      }
      // Mid-stream: show the text but hold back what could be the start of a tag.
      const keep = Math.max(partialTagSuffix(this.pending, '<think'), partialTagSuffix(this.pending, '</think>'));
      this.emit(keep ? this.pending.slice(0, -keep) : this.pending);
      this.pending = keep ? this.pending.slice(-keep) : '';
      return;
    }
  }
}

/** How many characters at the end of `value` could be the beginning of `tag` (0 if none). */
function partialTagSuffix(value: string, tag: string): number {
  const lower = value.toLowerCase();
  const wanted = tag.toLowerCase();
  const maximum = Math.min(lower.length, wanted.length - 1);
  for (let length = maximum; length > 0; length--) {
    if (lower.endsWith(wanted.slice(0, length))) return length;
  }
  return 0;
}
