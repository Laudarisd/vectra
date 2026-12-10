// Beginner guide: Shows a suggestion under the editor panel when the user pauses typing; Tab inserts it.
//
// A plain <textarea> cannot draw grey "ghost" text inside itself, so the
// suggestion appears in a strip directly under the editor instead:
//
//   pause typing  ->  ask the server  ->  show the strip
//   Tab           ->  insert the suggestion at the cursor
//   Esc, or keep typing  ->  dismiss it
//
// app.js calls VectraEditorSuggestions.attach(editor, options) for each editor it opens.
(function () {
  /** Wait for a pause in typing, so a burst of keystrokes costs one request. */
  const TYPING_PAUSE_MS = 500;

  /**
   * @param {HTMLTextAreaElement} editor the editor to suggest for
   * @param {{ request: (body: object) => Promise<{ text?: string }>, language: string, fileName: string }} options
   *   `request` sends the text around the cursor to the server and resolves with its suggestion.
   */
  function attach(editor, options) {
    const strip = document.createElement('div');
    strip.className = 'viewer-suggestion';
    strip.hidden = true;
    const hint = document.createElement('span');
    hint.className = 'viewer-suggestion-hint';
    hint.textContent = 'Suggestion · Tab to insert · Esc to dismiss';
    const preview = document.createElement('pre');
    strip.append(hint, preview);
    editor.insertAdjacentElement('afterend', strip);

    let timer = 0;
    // Each request gets a number; a reply is used only if no newer one was started meanwhile.
    let latest = 0;
    let suggestion = '';

    const dismiss = () => { suggestion = ''; strip.hidden = true; };

    async function ask() {
      const cursor = editor.selectionStart;
      if (cursor !== editor.selectionEnd) return;
      const text = editor.value;
      const prefix = text.slice(0, cursor);
      const suffix = text.slice(cursor);
      const lines = prefix.split('\n');
      const request = ++latest;
      const reply = await options.request({
        language: options.language,
        fileName: options.fileName,
        prefix,
        suffix,
        lineBeforeCursor: lines[lines.length - 1],
        lineAfterCursor: suffix.split('\n', 1)[0],
        previousLine: lines.length > 1 ? lines[lines.length - 2] : ''
      }).catch(() => ({ text: '' }));
      // The user typed or moved on while the model was answering: the reply no longer fits.
      if (request !== latest || editor.value !== text || editor.selectionStart !== cursor) return;
      suggestion = reply.text || '';
      if (!suggestion) return dismiss();
      preview.textContent = suggestion;
      strip.hidden = false;
    }

    editor.addEventListener('input', () => {
      dismiss();
      latest++;
      clearTimeout(timer);
      timer = setTimeout(ask, TYPING_PAUSE_MS);
    });

    editor.addEventListener('keydown', (event) => {
      if (!suggestion) return;
      if (event.key === 'Tab') {
        event.preventDefault();
        const cursor = editor.selectionStart;
        editor.setRangeText(suggestion, cursor, cursor, 'end');
        dismiss();
        // Tell the page the text changed, exactly as if the user had typed it.
        editor.dispatchEvent(new Event('input', { bubbles: true }));
      } else if (event.key === 'Escape') {
        event.preventDefault();
        dismiss();
      }
    });

    // A suggestion belongs to one cursor position; clicking elsewhere makes it stale.
    editor.addEventListener('mousedown', dismiss);
    editor.addEventListener('blur', () => { clearTimeout(timer); latest++; dismiss(); });
  }

  window.VectraEditorSuggestions = { attach };
})();
