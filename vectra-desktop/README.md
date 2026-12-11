# VectraDesktopUI — Beta 0.0.1

A native Windows desktop assistant for ChatGPT (Codex), local GGUF models and remote OpenAI-compatible servers such as vLLM. Original Vectra logo retained. This beta is source for local evaluation, not a production-certified build.

## Build and launch

1. Install the .NET 10 SDK and a compatible Visual Studio, or use PowerShell.
2. Open `VectraDesktopUI.slnx` at the repository root, or run `src/build.cmd` to restore, build, run the core tests and publish.
3. Launch `src/bin/publish/VectraDesktopUI.exe`.
4. Open **Settings > AI connection** and choose how the AI should run. Click **Save and connect** (or **Continue with ChatGPT** for initial account login).
5. Enter a prompt and press Enter or Send. Shift+Enter adds a new line. Stop cancels a running task; it is not undo.

## Choose an AI connection

| Choice | How to configure | Usage |
|---|---|---|
| ChatGPT account | Select the official Windows `codex.exe` from https://github.com/openai/codex/releases and sign in via the browser | Codex subscription allowance; no purchased API key |
| Local model | Select a `.gguf` model file and `llama-server.exe` from https://github.com/ggml-org/llama.cpp/releases | Your own CPU/GPU; no ChatGPT allowance |
| Remote model | Enter the server URL ending `/v1` and the exact model ID. Test connection loads `/models`. An optional bearer access key is held in memory only. | Your own server capacity and policies; no ChatGPT allowance |

Remote example: `http://localhost:8000/v1` (a vLLM server on this computer), model `Qwen/Qwen3.5-35B-A3B`. Replace both with your own server and model. It is prefilled but is not contacted until the user explicitly tests/connects. Prefer HTTPS or a trusted VPN; HTTP is not encrypted. Server access, model name, supported modalities and availability must be verified locally.

For local models, download a suitable llama.cpp Windows build including its runtime DLLs, select the runtime and a compatible instruct/chat GGUF. CPU mode is the default (GPU layers = 0); set GPU layers and context size according to hardware. A model directory containing only Hugging Face `.safetensors` is not a GGUF model and cannot be loaded by this local adapter. Use a compatible GGUF conversion or serve that model with vLLM. For image-capable GGUF models select the matching multimodal projector `.gguf` and enable the vision checkbox. For remote vision enable the checkbox only when the deployed model and server support image input. Local and remote models need to be connected again after restarting the app; stored settings are restored. Access keys are never stored in settings files.

## Workspace and screens

- **Open workspace**: select a dedicated project folder. The searchable tree shows directories, filenames, file sizes and modified dates. Preview supported text and saved Office files, copy full paths or open the containing folder. Close detaches the workspace and starts a new chat.
- **Track folder changes**: scans locally every five seconds, with bounded inventory and a change list. **Analyze** sends a read-oriented project analysis request to the selected AI. File inventory is not full semantic analysis. The agent reads relevant content on demand.
- **Screens**: choose Active application, a numbered screen (with resolution and primary display indicator), or All screens. Capture via the button or Ctrl+Shift+Space. Review each preview; click it to enlarge. Include captures on send controls sharing. This is a snapshot, not continuous live video.
- **Auto permissions**: no manual read/write switch. With a workspace selected Codex uses a workspace-write sandbox and prompts for additional approvals. Without a workspace Codex uses read-only. Local/remote skills read the selected folder and explicitly request permission for each text write or command. Terminal execution on local/remote engines is not sandboxed; it runs with your Windows privileges. Decline unfamiliar commands.
- **History**: Codex threads use the official engine's local storage. Local/remote chats use separate provider/model-specific local histories. Open any conversation and select text, press Ctrl+C, use Copy, or use Copy chat. Right-click a message to copy its original text or selection. Literal escaped Unicode in assistant prose is decoded for display; genuine non-English characters and fenced/inline code are preserved. Raw text remains available.

## Source organization

- `src/Vectra.Desktop`: the WPF app. `ChatInterface/` (main window, split into `MainWindow.*.cs` files by job), `Settings/`, `LocalModelRuntime/` (llama-server lifecycle), `ChatHistory/` (local/remote chat storage), `WorkspaceAccess/` (file tree), `Assets/` (icon and logo).
- `src/Vectra.Codex`: official app-server RPC transport, login, threads and streamed events.
- `src/Vectra.Core`: `AgentManagement/` (bounded agent harness), `ModelProviders/` (self-hosted model HTTP adapter), `ToolCollections/` (guarded native skills and command runner), `WorkspaceAccess/` (path policy and inventory), `DocumentHandling/` (Office extraction, readable text).
- `src/Vectra.Windows`: Win32 monitor/window capture, UI Automation and Explorer context.
- `src/Vectra.Tests`: deterministic core tests including a mocked HTTP transport test. The runtime never uses the test provider.

More detail: `docs/ARCHITECTURE.md`, `docs/SKILLS.md`, `docs/SECURITY.md`, `docs/DEPENDENCIES.md`.

## Limitations and privacy

ChatGPT account mode uses Codex allowance, not ordinary web-chat allowance or existing web history. Local and remote chat currently displays completed model answers with tool activity rather than token-by-token streaming; Codex streaming remains. The local/remote agent uses a bounded JSON instruction/tool loop (eight steps per task), not the Codex harness, and capability depends on the selected model's instruction following. Native file editing supports text files; saved Office files can be read but not edited natively. Small model context limits may require smaller tasks. Workspace scans are bounded (500 directories / 10,000 entries); no exhaustive semantic indexing or empty-folder inventory. Image capture may include other windows and is resized to a maximum dimension of 1920 pixels. Local histories are unencrypted JSON; local screenshots and Codex threads persist under `%LOCALAPPDATA%/VectraDesktopUI`. Clear attachments affects future turns, not past history or capture files on disk. No API key for ChatGPT; the remote server may require its own access key. No Claude integration, full Markdown renderer, continuous recording, native mouse control, or Office editing in this beta. Local scan exclusions are not Codex sandbox rules. Use a disposable Git workspace for testing.

External model weights, Codex and llama.cpp binaries are not bundled. No live requests were sent to the example vLLM server during source preparation. Windows compilation, real login, live model inference, monitor enumeration and WPF rendering have not been run in the preparation environment. See `docs/LOCAL_TEST_PLAN.md` and verify on your PC.
