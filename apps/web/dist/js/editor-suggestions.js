(function () {
  /** Wait for a pause in typing, so a burst of keystrokes costs one request. */
  const TYPING_PAUSE_MS = 500;

  /**
   * @param {HTMLTextAreaElement} editor the editor to suggest for
   * @param {{ request: (body: object) => Promise<{ text?: string }>, language: string, fileName: string }} options
   *   `request` sends the text around the cursor to the server and resolves with its suggestion.
   */
  function attach(editor, options) {
    // Build the suggestion strip (a hint and a preview) and place it right under the editor.
    const strip = document.createElement('div');
    strip.className = 'viewer-suggestion';
    strip.hidden = true;
    const hint = document.createElement('span');
    hint.className = 'viewer-suggestion-hint';
    hint.textContent = 'Suggestion · Tab to insert · Esc to dismiss';
    const preview = document.createElement('pre');
    strip.append(hint, preview);
    editor.insertAdjacentElement('afterend', strip);

    // The timer that waits for a pause in typing.
    let timer = 0;
    // Each request gets a number; a reply is used only if no newer one was started meanwhile.
    let latest = 0;
    // The suggestion on screen right now, or empty when there is none.
    let suggestion = '';

    /** Forgets the current suggestion and hides the strip. */
    const dismiss = () => { suggestion = ''; strip.hidden = true; };

    /** Sends the text around the cursor to the server and shows the reply if it still fits. */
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

    // Typing hides the old suggestion and restarts the wait for a pause.
    editor.addEventListener('input', () => {
      dismiss();
      latest++;
      clearTimeout(timer);
      timer = setTimeout(ask, TYPING_PAUSE_MS);
    });

    // Tab inserts the suggestion at the cursor; Escape throws it away.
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

  // Make attach() available to file-viewer.js through the window object.
  window.VectraEditorSuggestions = { attach };
})();
