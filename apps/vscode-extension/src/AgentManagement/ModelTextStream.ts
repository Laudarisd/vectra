export class VisibleModelTextStream {
  /** Text received but not released yet, because it may end in half a tag. */
  private pending = '';
  /** True while the stream is inside a <think> block. */
  private hidden = false;
  /** All the visible text released so far. */
  private value = '';

  /** Takes optional callbacks: one for text the user should see, one for the model's thinking. */
  constructor(
    private readonly onVisible?: (delta: string) => void,
    private readonly onThinking?: (delta: string) => void
  ) {}

  /** Adds a streamed chunk and releases whatever part of it is safe to pass on. */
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

  /** Sorts the buffered text into visible and thinking parts; `final` flushes whatever is left. */
  private drain(final: boolean): void {
    while (this.pending) {
      const lower = this.pending.toLowerCase();
      // Inside a <think> block: everything up to the closing tag is thinking text.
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

      // Outside a block: find the next opening or closing tag.
      const open = lower.indexOf('<think');
      const strayClose = lower.indexOf('</think>');
      // A closing tag with no opening one: show the text before it and drop the tag.
      if (strayClose >= 0 && (open < 0 || strayClose < open)) {
        this.emit(this.pending.slice(0, strayClose));
        this.pending = this.pending.slice(strayClose + '</think>'.length);
        continue;
      }
      // An opening tag: show the text before it, then go hidden once the whole tag has arrived.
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

      // No complete tag left: at the end show it all, otherwise hold back a possibly half-written tag.
      if (final) {
        this.emit(this.pending.replace(/<\/?think\b[^>]*>/gi, ''));
        this.pending = '';
        return;
      }
      const keep = Math.max(partialTagSuffix(this.pending, '<think'), partialTagSuffix(this.pending, '</think>'));
      this.emit(keep ? this.pending.slice(0, -keep) : this.pending);
      this.pending = keep ? this.pending.slice(-keep) : '';
      return;
    }
  }
}

/** How many characters at the end of `value` could be the beginning of `tag`; 0 when none. */
function partialTagSuffix(value: string, tag: string): number {
  const lower = value.toLowerCase();
  const wanted = tag.toLowerCase();
  const maximum = Math.min(lower.length, wanted.length - 1);
  for (let length = maximum; length > 0; length--) {
    if (lower.endsWith(wanted.slice(0, length))) return length;
  }
  return 0;
}
