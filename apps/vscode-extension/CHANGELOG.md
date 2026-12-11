# Changelog

## 1.2.17

- **Small models adjust by themselves.** Vectra reads the model's real context window and sizes each request to fit, instead of refusing or showing a raw "HTTP 400" error. A "too long" rejection is retried with a shorter request, also in the middle of a longer task.
- **Very small models still answer.** A model too small for the tools (under about 6,000 tokens) gets the file list and the open file from Vectra itself, so questions about the project work, and it can still edit one small file for review.
- **Vectra Web does the same.** It asks the local server for its real window, scales chat history and file text to it, and switches to a plain chat for very small models.
- **Smaller download.** The extension bundle is about 9% smaller.
- **Better pick of the vision helper file.** An f16 helper is now preferred over a bf16 one instead of tying with it.
- **Tidier code.** Long files were split by job, unused code was removed, and Vectra Desktop was reorganised and builds again.

## 1.2.16

- **The right local model.** Starting a model while another model server was already using the same port left Vectra talking to the old one. Vectra now starts on a free port, and the work log names the model that is really loaded.
- **Rename, move and copy.** A plain request such as "rename a.py to b.py" or "move utils.py into the helpers folder" is carried out directly, instead of depending on the model to call the tool. A claimed rename that did not happen is no longer reported as done.
- **Typing suggestions follow your comment.** The comment above the cursor is passed to the model as the task, and a suggestion no longer repeats that comment, even reworded, or answers with comments only.
- **Limits you choose.** Settings now has a context size (in tokens) and a largest upload size (in MB), starting at Claude's defaults of 200,000 tokens and 30 MB. Next to it, Vectra shows how many tokens the selected model supports and how many it will actually send.
- **Small models adjust by themselves.** Vectra reads the model's real context window and sizes each request to fit. A model too small for the tools still gets a direct answer or a single-file edit, and a "too long" rejection is retried with a shorter request instead of being shown as an error. Vectra Web does the same.
- **Calmer indicator.** While a suggestion is being written only the "Suggestions on" label blinks; the Vectra logo stays still.

## 1.2.15

- **Typing suggestions.** In Agent mode, pause while typing or write a comment and press Enter: Vectra suggests the code or text as grey ghost text, and Tab inserts it. Suggestions use a fast model, stay short, and never repeat lines the file already has.
- **You can see it working.** The Vectra logo animates and a "Suggestions on" label blinks while a suggestion is being written, with a matching icon in the editor toolbar and the status bar. Each says why when suggestions are unavailable.
- **Jump to the line.** File and line mentions in an answer are links that open the file and highlight the line. Asking "which line has the issue?" opens it by itself.
- **Suggested next prompts.** After each answer, up to three follow-ups appear above the message box.
- **Edits that land with small local models.** When a model says it changed a file but did not, Vectra asks it for the updated file directly and proposes the result for review, or says plainly that nothing was written.
- **Agent mode with ChatGPT.** A reply that mixed a tool request with a made-up result no longer drops the request.
- **Ask mode.** A short go-ahead such as "yes, do it" now carries out the change you asked for just before.
- **Plainer progress.** The work log describes each step as it happens, and a model served on this computer shows under Local.

## 1.2.14

- **Parallel agents.** Larger tasks are split across subagents that run at the same time. Vectra also splits whole-project reviews, security reviews and analyses by folder on its own. Each agent has its own box in the work log and the new Agent map.
- **Isolated agent work.** A subagent that writes files works in its own git worktree, and its changes come back as normal review proposals.
- **Review inside the file.** Each edit shows old lines against new at its place in the file, with a tick to accept and a cross to reject that change.
- **Simpler approvals.** Vectra asks only before creating, editing or deleting files, changing folders, and running commands. A plan is optional, and a plain change request in Ask mode is carried out instead of refused.
- **Clearer work log.** Model calls with token counts, what each tool returned, the agent's own notes, and a summary of what was read, searched, changed and run.
- **Self-checking.** Agents validate their results, and a run that changes files gets a final check before it answers.
- **Reliable live answers.** Weather comes straight from a forecast service, unrelated search results are filtered out, and page text is read from the top results.
- **Local models.** Automatic llama.cpp install works again after llama.cpp changed its release layout, local runs use less memory and heat, and a model with a small context window no longer fails its first call.
- **Ask is the default mode**, and "Ask me" remains the default permission.
- **Connections.** The first button is ChatGPT sign-in; Claude and Gemini are under API Key. "Deep Agents" is now "Vectra Agent".
- A status strip under the composer shows the run timer, running agents, and the open file.

## 1.2.13

- Made unmistakably live questions such as weather, current prices, exchange rates, and breaking news run an initial host-side web search instead of depending on small local models to select the tool.
- Added the same live-information preflight to Vectra Web, including compatibility-mode evidence injection and recoverable network failures.

## 1.2.12

- Fixed general date and time questions when using local models by providing the current host clock in both conversational and agent prompts.
- Made explicit web-search requests run through the extension host in Ask and Agent modes, preventing small local models from skipping the search or inventing an unrelated query.
- Bare follow-ups such as “do a web search” now reuse the most recent user question.

## 1.2.11

- Added a link to the Vectra website at the top of the Marketplace README.

## 1.2.10

- Added a direct Visual Studio Marketplace install link at the top of the GitHub README.

## 1.2.9

- Refreshed the screenshots in the README and Marketplace listing to show the current sidebar, the local model picker, and the model download recommendations.
- Documented the **Ask me** and **Full permission** modes under "Working safely".

## 1.2.8

- The **Full permission** button is now highlighted in blue to match the rest of the composer, instead of the yellow warning colour.

## 1.2.7

- Added a permission picker next to **History** in the chat composer with two modes: **Ask me** (the default) and **Full permission**.
- **Ask me** keeps the existing behavior: Vectra pauses for your approval before plans, file changes, terminal commands, and folder operations.
- **Full permission** lets Agent mode approve its own plans, apply file edits, and run commands and folder operations without asking again. Commands can affect files outside the workspace, so the button is highlighted while this mode is on.
- The choice is saved per workspace as `vectra.permissionMode`, so Full permission in one project does not carry over to others.
- Workspace trust, sensitive-path protection, and read-only sub-agents apply in both modes.

## 1.2.6

- Combined ChatGPT and Claude into one compact **Cloud AI** button with a provider chooser, while preserving both existing connection flows.
- Ranked detected local models against the current computer's memory-aware size target, moved the best installed option to the top, labeled it **Best available**, and highlighted it automatically.

## 1.2.5

### Faster, cooler local models

- Replaced the fixed 8B recommendation with memory-aware model selection that favors laptop-friendly models and leaves headroom for the OS and editor.
- Added dynamic CPU, GPU, context, KV-cache, and concurrency profiles to reduce heat and memory pressure while keeping generation responsive.

### Better document handling

- Improved large-PDF processing with balanced page sampling, page-aware evidence, bounded OCR work, and lower peak image memory in both products.

### Live activity and history

- Added a Vectra-styled animated working state, connected activity timeline, tool durations, failures, and expandable redacted tool inputs/results.
- Completed work logs remain inspectable, and Vectra Web now preserves them with local chat history.

### Connections and usability

- Added the dedicated Claude API connection alongside Continue with ChatGPT and existing providers.
- Added one-command Bash and Windows launchers for building the extension and running Vectra Web.
- Updated Vectra identity responses to credit creator Laudari Sudip and link the official GitHub repository.

## 1.2.4

### New: Continue with ChatGPT

- Added **Continue with ChatGPT** as its own connection, placed before API Key. Sign in through your browser and use an eligible ChatGPT plan with no OpenAI API key.
- Sign-in uses browser OAuth/OIDC with PKCE, a loopback-only callback, verified identity tokens, VS Code SecretStorage, and rotating refresh tokens. Vectra never reads your ChatGPT conversations.
- ChatGPT plan requests go through the supported streaming Responses API with response storage disabled, and still use the full Vectra agent: skills, workspace context, reviewed edits, confirmed terminal commands, attachments, and selection review.
- Added connected-account status, account-specific model discovery and selection, and sign-out.

### Cloud models side by side

- GPT (ChatGPT plan or OpenAI API key), Claude (Anthropic API key), Gemini, and local models are all selectable from the same sidebar. Claude stays on its documented Anthropic API-key path; local models and API-key providers are unchanged.
- Improved agent thinking so longer tasks are planned and reasoned through more reliably.

### Sidebar improvements

- The selected connection (ChatGPT, API Key, or Local Model) is now highlighted in blue, matching the selected Agent / Ask / Check Selection mode.
- **History** moved next to **New Chat** under the message box; it opens a compact list of saved local chats above the composer.
- **Download** now highlights the single best model for your PC at the top of the list (pre-selected, with your detected GPU memory and RAM), followed by other models that fit.

## 1.2.3

- Consolidated the extension agent runtime, tools, document utilities, and model utilities into one canonical source location per domain.
- Preserved extension behavior and release packaging while removing duplicate source-folder structure.

## 1.1.8

- Added persistent multi-source research runs in the VS Code extension so Vectra can continue searching, compare evidence, and recover from individual web-tool failures instead of stopping after the first result.
- Strengthened live web access across the extension and web app with search-provider fallbacks, recoverable timeouts, reader fallbacks for blocked pages, and structured academic-paper discovery.
- Fixed Vectra Web request cancellation so normal HTTP request completion no longer aborts ongoing weather, market, research, or other live-information work.
- Added Vectra Web's universal artifact viewer for images and OCR regions, PDFs, rendered Markdown, code, text, and generated-document content before download, including saved-conversation previews.
- Minified the extension's production bundle and added a 2.50 MiB bundle-size gate so future builds cannot silently grow beyond the release budget.
- Expanded the main, extension, and web documentation with model discovery, CPU/GPU/hybrid execution, OpenAI-compatible local API setup, Marketplace installation, privacy, and troubleshooting guidance.

## 1.1.7

- Vectra Web: `show_image` now displays uploaded PDFs — pass the PDF name plus a 1-based `page` and the server rasterizes that page on demand from the original document (native-text pages included, which were never pre-rendered before). "x.pdf is not an image attachment" errors are gone, and OCR + image-view requests show the page with highlighted text regions.
- Vectra Web: new `fetch_image` agent tool downloads a public web image (SSRF-guarded, size-capped, format-sniffed) and opens it in the split viewer; given a web page URL instead of an image file, it returns the page's referenced image URLs (og:image and `<img>` sources) so the agent can fetch the right one instead of just citing a link. Fetched images become attachments reusable with `show_image`.
- Vectra Web: images transcribed by visual OCR keep display-only bytes, so an uploaded image or rendered PDF page can still be re-displayed and highlighted after OCR instead of failing with "No image bytes found".

- Deep Agents runs are no longer cut off by a derived step budget: they now run until the agent finishes or you cancel. Long research runs no longer stop early with a "step budget (120 internal steps)" message. `vectra.deepAgentRecursionLimit` remains available as an opt-in cap (0 = unlimited).
- The activity log now reads as a timeline: a rail connects the steps, finished steps show how long they took, and the current step ticks a live timer.
- Live web access now works in both products: `web_search` and `web_fetch` moved into the shared core, Vectra Web gained working implementations of both (it previously only advertised them), and real-time questions (weather, time, news, prices) now route to the agent so those tools are actually used instead of a "I can't know that" chat reply.
- The agent now knows the current date and time on every request and answers date questions directly instead of claiming no real-time access.
- Vectra Web: new split image viewer with two agent tools — `show_image` re-displays an uploaded image with optional labeled bounding boxes (fractions of the image, so any resolution works), and `draw_image` renders a model-generated SVG figure (plot, chart, diagram). The viewer opens as a third panel automatically and every visual stays re-openable and downloadable from its message.
- Live "Thinking…" display in both products: a reasoning model's `<think>` stream now renders in a collapsible block with a ticking timer instead of being discarded, so long analyses show what the model is working through. Also fixes Vectra Web briefly flashing raw think markup in streamed replies.

## 1.1.6

- Fixed file creation with local models: JSON tool envelopes broken by unescaped newlines in long file content are now repaired and executed, and OpenAI-style `tool_calls` (`write_file`, `file_path`, container-style `/workspace/…` paths) are accepted and mapped to Vectra's real tools instead of being dropped.
- A tool envelope that still cannot be parsed is retried once with explicit escaping instructions and never shown to the user as raw JSON; turns that only narrate an action ("Creating README.md…") without calling a tool are re-asked to act.
- Files a Deep Agents run leaves in its internal scratch space are now recovered as real reviewed proposals instead of silently vanishing.
- The final answer now lists what changed: proposed file changes with their edited line ranges, plus folder/path operations applied during the run.
- The todo checklist renders inline inside the active assistant message (with its close button) and disappears automatically when the run finishes, instead of lingering as a separate panel.

## 1.1.5

- Added remote/self-hosted OpenAI-compatible API configuration with optional self-signed TLS support.
- Added shared local chat history for the web app and VS Code extension; reloads now begin with a fresh chat.

## 1.1.4

- Fixed plan approval as a hard execution boundary so approved file operations continue in the same request instead of requiring repeated prompts.
- Moved plan review into the chat flow with checklist steps, duplicate-step cleanup, and automatic collapse after approval or rejection.

## 1.1.3

- Added a specialized Deep Agents subagent team — planner, researcher, coder, tester, reviewer, security, and documentation — each limited to only the host tools its role needs (coordination tools and further delegation are never available to any of them).
- Delegated work now shows as a live, collapsible group in the activity log instead of interleaving with the main run, in both the extension sidebar and Vectra Web.
- Added `vectra.maxConcurrentSubagents` to bound how many subagent tool calls run at once, protecting the single local llama.cpp process from being hammered by several delegated tasks together.
- Fixed Vectra Web's activity log: it previously cycled a handful of canned strings on a timer instead of reflecting the agent's real progress; it now renders the same live events the extension does.

## 1.1.2

- Bounded local model detection with a wall-clock deadline, per-tier depth limits, and a per-directory read timeout, so a first scan finishes in seconds instead of crawling every drive letter to depth 12.
- Rebuilt the Local Model flow as one live picker that appears before any scanning, streams results in, and no longer dismisses itself when focus returns to the chat view.
- A chosen model folder is now remembered and scanned on its own, with "Change model folder" and "Scan whole computer" always available; selecting a model no longer narrows that folder to the file's own directory.
- Resolved symlinked and junctioned directories by real path so self-referential Windows profile junctions can no longer stall a scan.

## 1.1.1

- Accelerated broad GGUF discovery with bounded concurrent directory reads and user cancellation.
- Restored automatic `llama-server` detection for Vectra-managed installs, model-adjacent binaries, and Windows WinGet installs.

## 1.1.0

- Unified tool metadata, aliases, risk policy, progress wording, web-safe file generation, and installed-model discovery in the shared TypeScript core used by both the extension and Node.js web host.

## 1.0.1

- Added the shared Vectra agent core and Deep Agents orchestration while keeping workspace access behind Vectra's reviewed host tools.
- Expanded the workspace toolset with explicit folder creation, rename, move, copy, and confirmed directory deletion.
- Restored live generation progress, token streaming where supported, and the Stop control.
- Fixed human-in-the-loop plan approval so agent runs pause for a decision and never report unexecuted file or folder creation as complete.
- Automatically removes resolved plan and file-review cards from chat after approval or rejection.
- Improved tool naming, local-model discovery, context handling, and extension/web capability parity.
- Added adaptive llama.cpp launch profiles, native function calling with a compatibility fallback, model-driven tool discovery, prompt-cache reuse, and separate larger hybrid GPU/RAM model recommendations.

## 1.0.0

Initial public release, published on the VS Code Marketplace as **Vectra AI** (`laudarisd.vectra-ai`) — an upgraded, continued version of the previous Vectra agent, now released under a new Marketplace identifier.

Vectra is a local AI coding agent for VS Code: point it at a GGUF model through llama.cpp (or your own OpenAI/Anthropic/Gemini/Ollama/OpenAI-compatible endpoint), and it reads your repository, proposes reviewed edits, and runs approved commands.

- Local and cloud model providers: llama.cpp (GGUF), Ollama, OpenAI, Anthropic, Gemini, and any OpenAI-compatible endpoint.
- Repo-aware Agent and Ask modes with read/search/edit tools, a mandatory reviewed-plan step before any write or execution action, and a live todo checklist for multi-step tasks.
- Every file change is a reviewed diff (create, replace, line-level edit, or delete) — nothing is written until you accept it.
- Command and test execution always requires explicit confirmation.
- Document support: read PDF/DOCX/PPTX/XLSX/RTF, generate/edit PDF/DOCX, and inspect images or scanned pages with a vision-capable local model.
- Git-aware context: read-only `git status`/`git diff` tools and automatic loading of project instructions from `VECTRA.md`.
- Streaming conversational replies, persistent chat history across reloads, and markdown/fenced-code rendering with copy buttons.
- Automatic context-window clamping and configurable idle timeouts so local CPU/GPU inference isn't cut off or rejected for exceeding `n_ctx`.
- Shared engine and UI with Vectra Web, so the same agent runs in VS Code and in the browser.
