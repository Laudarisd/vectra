# Vectra Extension Architecture

## Products

- `src/` contains the VS Code extension, with every file in a folder named for what it does.
- `../web/` is the standalone web application, including its product-owned core in `core/`.
- The two products do not depend on a repository-level shared package or generated copies of one another.

## Extension domains

Only the two entry points, `src/extension.ts` and `src/index.ts`, sit at the top of `src/`.

| Folder | What is in it |
| --- | --- |
| `AgentManagement/` | Running a request: the controller, the agent runtime, sessions, prompts, subagent roles, and reading what a request asks for. |
| `AgentWorktrees/` | A private git worktree per subagent, and bringing its changes back for review. |
| `ChangeReview/` | Proposed file changes, the diff view, and the tick/cross review inside the file. |
| `ChatGPTSignIn/` | Browser sign-in with a ChatGPT account. |
| `ChatInterface/` | The sidebar chat, suggested prompts, and saved chat history. |
| `ContextAndTokens/` | How much a model can read, how much Vectra sends, and counting model calls. |
| `DocumentHandling/` | Reading attachments: PDFs, Word files, images, and tables. |
| `DownloadModels/` | The model catalogue, recommendations, Hugging Face search, and downloading. |
| `FileNavigation/` | Opening a file and highlighting a line the chat mentioned. |
| `HardwareDetection/` | Finding the GPU, CPU cores, and memory of this computer. |
| `LocalModelRuntime/` | Installing llama.cpp, starting and stopping a model, and choosing its launch settings. |
| `LocalModelSelection/` | Finding the model files and model servers already on this computer, and the menus for choosing or downloading a model. |
| `MemoryManagement/` | Planning how a local model fits in RAM and GPU memory. |
| `ModelProviders/` | One client per model service, the provider chooser, and stored API keys. |
| `PlansAndTodos/` | The plan awaiting approval and the task checklist. |
| `Settings/` | Reading and writing Vectra's settings. |
| `SharedUtilities/` | Types and small helpers used everywhere: text, HTTP, concurrency. |
| `ToolCollections/` | Every tool the agent can call, their rules, and the code that carries them out. `Web/` holds web search, page fetching and image tools. |
| `TypingSuggestions/` | Suggestions while typing in the editor, and the indicator that shows them working. |
| `WorkspaceAccess/` | Reading, searching, and changing workspace files, git, and approved commands. |

## Safety boundary

The agent runtime never receives direct VS Code workspace or shell access. It invokes guarded host tools that preserve workspace boundaries, sensitive-file policy, plan approval, edit review, and command confirmation. Vectra Web's core exposes only uploaded/generated-file tools and does not provide arbitrary browser filesystem access.

## Local model lifecycle

`LlamaCppRuntime` launches `llama-server`, while `LlamaRuntimeProfile` selects hardware-aware context, GPU, KV-cache, and prompt-cache options. Model loading has its own timeout. Inference uses `vectra.localRequestTimeoutSeconds` (3600 seconds by default), so slow loading, prompt ingestion, or CPU inference is not cut off by the former generic 120-second request limit.

Conversational responses stream when supported. Structured agent/tool responses remain non-streaming because incomplete JSON or tool calls cannot be safely executed.

## Build boundary

Extension TypeScript compiles to the ignored `build/` directory for tests, then `scripts/bundle.mjs` (esbuild) creates the single Marketplace runtime file `dist/extension.js`. The VSIX excludes TypeScript source, intermediate output, scripts, dependencies, and Web files. Extension packaging does not build or package Web. Vectra Web compiles `core/src/` into its own ignored `core/dist/` before starting, testing, or building.
