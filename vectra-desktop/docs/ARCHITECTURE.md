# Architecture

Vectra has one WPF UI with three selectable engines. ChatGPT mode uses the official Codex app-server via newline-delimited JSON-RPC over stdio. Codex owns authentication, conversation threads, tool execution, sandboxing and streaming. Vectra renders turn/item events and handles approval requests.

Local mode starts the selected llama-server binary on loopback with the selected GGUF, context size, GPU layers and optional vision projector. Remote mode connects directly to the configured vLLM-compatible `/v1` endpoint. Both use `CompatibleModelProvider` to call `/models` and `/chat/completions`, and `AgentHarness` to dispatch only registered native skills. Tool outputs and project data are untrusted; mutations and commands require user approval. The model is not given an unrestricted local execution endpoint. Model history is scoped by provider and selected model; bounded recent messages are fed back into the agent. The native agent is limited to eight steps per task. This is separate from Codex and does not consume its subscription allowance.

`WorkspaceSnapshot` and `WorkspaceTree` provide bounded local inventory and changes, not semantic analysis. `DesktopContext` uses Win32 monitor enumeration and screenshot capture. The UI explicitly selects and previews image context. All modes share the same workspace UI and conversation copying controls.
