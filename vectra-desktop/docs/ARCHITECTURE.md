# Architecture

Vectra has one WPF UI with three selectable engines. ChatGPT mode uses the official Codex app-server via newline-delimited JSON-RPC over stdio. Codex owns authentication, conversation threads, tool execution, sandboxing and streaming. Vectra renders turn/item events and handles approval requests.

Local mode starts the selected llama-server binary on loopback with the selected GGUF, context size, GPU layers and optional vision projector. Remote mode connects directly to the configured vLLM-compatible `/v1` endpoint. Both use `CompatibleModelProvider` to call `/models` and `/chat/completions`, and `AgentHarness` to dispatch only registered native skills. Tool outputs and project data are untrusted; mutations and commands require user approval. The model is not given an unrestricted local execution endpoint. Model history is scoped by provider and selected model; bounded recent messages are fed back into the agent. The native agent is limited to eight steps per task. This is separate from Codex and does not consume its subscription allowance.

`WorkspaceSnapshot` and `WorkspaceNode` provide bounded local inventory and changes, not semantic analysis. `DesktopContext` uses Win32 monitor enumeration and screenshot capture. The UI explicitly selects and previews image context. All modes share the same workspace UI and conversation copying controls.

## Folder layout

```
VectraDesktopUI.slnx            solution (open this, or run src/build.cmd)
src/
  Vectra.Core/                  engine-independent logic, no UI
    AgentManagement/            AgentHarness (ask model / run tool loop), AgentContracts
    ModelProviders/             CompatibleModelProvider (OpenAI-compatible HTTP)
    ToolCollections/            WorkspaceSkills (file tools), CommandRunner
    WorkspaceAccess/            WorkspacePolicy (path rules), WorkspaceSnapshot (inventory)
    DocumentHandling/           OfficeDocumentReader, ReadableText
  Vectra.Codex/                 CodexConnection (JSON-RPC to codex app-server), JsonFields
  Vectra.Windows/               DesktopContext (windows, monitors, screenshots)
  Vectra.Desktop/               WPF app: App.xaml, app.manifest
    ChatInterface/              MainWindow.xaml and its code, one file per job:
                                  MainWindow.xaml.cs      shared state, start-up, shutdown
                                  MainWindow.Connection   connect engines, Settings, sign-in
                                  MainWindow.Chat         send prompt, message bubbles
                                  MainWindow.CodexEvents  Codex events and approvals
                                  MainWindow.Model        local/remote model chat
                                  MainWindow.History      conversation list
                                  MainWindow.Workspace    project folder, scan, preview
                                  MainWindow.Screen       screen capture, attachments
    Settings/                   SettingsWindow, ModelSettings (model-settings.json)
    LocalModelRuntime/          starts and stops llama-server
    ChatHistory/                ModelConversationStore (local/remote chats)
    WorkspaceAccess/            WorkspaceNode (file tree shown in the UI)
    Assets/                     Vectra.ico, VectraLogo.png
  Vectra.Tests/                 console test program for Vectra.Core
docs/                           architecture, skills, security, dependencies, test plan
samples/demo_workspace/         small project with a planted bug for trying the agent
```
