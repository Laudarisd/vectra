# Dependencies

- .NET 10 SDK, Windows 10/11, WPF. NuGet restores System.Drawing.Common.
- ChatGPT: official native Codex binary, https://github.com/openai/codex/releases. This runtime is not a locally installed AI model.
- Local: llama.cpp Windows release with required DLLs, https://github.com/ggml-org/llama.cpp/releases; compatible GGUF model and optional matching multimodal projector. GPU support depends on the downloaded runtime and hardware. Models and engine binaries are external prerequisites, not redistributed in this source package.
- Remote: reachable vLLM/OpenAI-compatible server exposing `/v1/models` and `/v1/chat/completions`; optional server access key. Docs: https://docs.vllm.ai/en/stable/serving/online_serving/openai_compatible_server/.
- No Python or Node.js installation required for the main WPF app. If you request execution of your own Python/Node project, that project's runtimes are still needed.
