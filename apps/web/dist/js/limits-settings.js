(function () {
  /** Claude's standard context window and per-file upload limit: the defaults shown in the boxes. */
  const DEFAULT_CONTEXT_TOKENS = 200000;
  const DEFAULT_UPLOAD_MEGABYTES = 30;
  /** The server accepts up to 260 MB per request, and a file grows by about a third when sent. */
  const MAX_UPLOAD_MEGABYTES = 150;
  // Names under which the two choices are saved in the browser's localStorage.
  const CONTEXT_KEY = 'vectra.contextTokens';
  const UPLOAD_KEY = 'vectra.uploadMegabytes';

  /** A saved number inside its allowed range, or the default when nothing valid is saved. */
  function saved(key, fallback, min, max) {
    const value = Math.floor(Number(localStorage.getItem(key)));
    return Number.isFinite(value) && value >= min ? Math.min(value, max) : fallback;
  }

  /** The context size the user chose, in tokens, kept between 2,000 and 2,000,000. */
  const contextTokens = () => saved(CONTEXT_KEY, DEFAULT_CONTEXT_TOKENS, 2000, 2000000);
  /** The largest upload the user chose, in megabytes. */
  const uploadMegabytes = () => saved(UPLOAD_KEY, DEFAULT_UPLOAD_MEGABYTES, 1, MAX_UPLOAD_MEGABYTES);
  /** The same upload limit in bytes, for comparing with a file's size. */
  const uploadBytes = () => uploadMegabytes() * 1024 * 1024;

  /** 200000 -> "200,000" */
  const withCommas = (value) => Number(value).toLocaleString('en-US');

  /**
   * Connects the Settings fields.
   * @param {{ context: HTMLInputElement, upload: HTMLInputElement, support: HTMLElement }} elements
   * @param {() => Promise<{ contextTokens: number|null, outputTokens: number|null, source: string }>} lookUp
   *   asks the server what the selected model supports
   */
  function bind(elements, lookUp) {
    // The two number boxes and the line of text that explains the model's own limit.
    const { context, upload, support } = elements;

    /** Puts the saved values in the boxes; called each time Settings opens. */
    function show() {
      context.value = String(contextTokens());
      upload.value = String(uploadMegabytes());
      void describeSupport();
    }

    /** Saves what is in the boxes; called when the user presses Save. */
    function save() {
      localStorage.setItem(CONTEXT_KEY, String(Math.floor(Number(context.value)) || DEFAULT_CONTEXT_TOKENS));
      localStorage.setItem(UPLOAD_KEY, String(Math.floor(Number(upload.value)) || DEFAULT_UPLOAD_MEGABYTES));
      show();
    }

    /** Says what the model supports and what will actually be used: the smaller of the two. */
    async function describeSupport() {
      support.textContent = 'Checking what the selected model supports…';
      const limits = await lookUp().catch(() => ({ contextTokens: null, outputTokens: null, source: 'the limit could not be read just now' }));
      const chosen = Math.floor(Number(context.value)) || DEFAULT_CONTEXT_TOKENS;
      if (!limits.contextTokens) {
        support.textContent = `Model limit unknown (${limits.source}). Vectra will send up to ${withCommas(chosen)} tokens.`;
        return;
      }
      const used = Math.min(chosen, limits.contextTokens);
      const reply = limits.outputTokens ? ` and reply with up to ${withCommas(limits.outputTokens)}` : '';
      const note = chosen > limits.contextTokens ? ' Your choice is larger than the model allows, so the model limit applies.' : '';
      support.textContent = `This model supports ${withCommas(limits.contextTokens)} tokens of input${reply} (from ${limits.source}). Vectra will send up to ${withCommas(used)}.${note}`;
    }

    // Changing the context box updates the explanation straight away.
    context.addEventListener('change', () => void describeSupport());
    return { show, save, describeSupport };
  }

  // Make the limits available to the other script files through the window object.
  window.VectraLimits = { contextTokens, uploadBytes, uploadMegabytes, bind };
})();
