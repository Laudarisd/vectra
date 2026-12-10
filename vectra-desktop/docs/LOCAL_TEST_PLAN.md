# Local acceptance test plan — Beta 0.0.1

These are proposed acceptance tests, not recorded passes. Use a disposable sample workspace.

1. Build via `src/build.cmd`. Confirm deterministic tests pass and the published executable launches. Check Settings > About for beta 0.0.1 and the original logo.
2. ChatGPT: select the official Codex binary, sign in, send Hello, verify streaming, Stop, new chat, resume history, search and remove/archive. Verify no API-key or model selector is required.
3. Remote: enter your authorized server URL and model ID. Test connection, confirm model discovery, save/connect, send a simple chat. For HTTP confirm the warning. Try an invalid endpoint and incorrect model ID and confirm clear errors. Restart and reconnect.
4. Local: choose a compatible GGUF and llama-server.exe with its runtime DLLs. Connect, verify process readiness, send Hello, stop a task, switch engines and check the child process exits. Try an invalid GGUF and insufficient memory case.
5. Open samples/demo_workspace. Inspect nested tree, filter, select file details, preview, copy path, open folder. Add, modify and remove a file; verify tracker and Changes. Ask Analyze to describe relevant files without editing. Close workspace and verify a new chat.
6. Ask each engine to fix the disposable calculator and run tests. Review actual tool output. Decline native write/command requests and verify no write/process happens. Codex edits inside the workspace sandbox need not prompt individually; verify scope and diffs.
7. Test each connected display individually and All screens, including a screen to the left of the primary display and mixed DPI if available. Review thumbnails, enlarge a preview, clear screen context, then send without images. For a vision model check actual interpretation of each image. A text-only model must reject image input with a clear message.
8. Ask for a response in Korean and a code snippet containing literal Unicode escape sequences. Verify normal Unicode appears, fenced code remains exact, text can be selected and copied, Copy chat works, and original text is available. Reopen conversation and repeat. Test local/remote history separately from Codex history.
9. Check selected workspace privacy and local files. Confirm remote access keys are not written to disk and screen previews are not included if unchecked. Check that changing engine does not send the previous provider's history.
10. Verify actual server and Windows behavior before use with confidential projects. All network, UI, screen and hardware tests require your PC and/or authorized server.
