# Vectra Code Structure

The repository contains two independent products:

```text
docs/assets/                 Documentation images
tools/                       Repository maintenance scripts
apps/vscode-extension/       VS Code extension
apps/web/                    Browser application
```

## VS Code extension

```text
apps/vscode-extension/
|-- src/
|   |-- agent/               Orchestration, runtime, sessions, and host dispatch
|   |-- documents/           Attachment parsing, contracts, and document codecs
|   |-- models/              Model discovery, runtime policy, catalog, and downloads
|   |-- providers/           Cloud and local provider clients
|   |-- runtime/llama/       llama.cpp process and launch policy
|   |-- state/               Plan and todo session state
|   |-- tools/               Tool contracts, catalogs, policy, and implementations
|   |-- ui/                  VS Code webview provider
|   |-- workspace/           Guarded workspace, Git, and command operations
|   `-- extension.ts         Extension composition root
|-- media/                   Extension webview assets
|-- scripts/                 Build and release checks
|-- dist/extension.js        Single bundled Marketplace runtime
`-- test/                    Extension and core tests
```

`build/` is ignored intermediate test output. VS Code requires the JavaScript entry point declared by `main`; TypeScript source is not included in the VSIX.

## Web application

```text
apps/web/
|-- core/
|   `-- src/                 Web-owned agent runtime and contracts
|-- public/                  Browser client, HTML, and styles
|-- server/                  HTTP API and product services
|-- scripts/build.mjs        Web build
`-- test/                    Web and core tests
```

`core/dist/` is generated before Web start, test, and build commands. Web does not get copied into the Extension package.

## Important boundaries

- `AgentController` coordinates Extension runs but does not directly mutate the workspace.
- `ExtensionToolExecutor` routes validated actions to guarded host implementations.
- `EditProposalManager` owns pending reviewed edits.
- `WorkspacePathOperations` owns confirmed directory and path changes.
- `LlamaCppRuntime` owns the local llama-server process.
- The Extension owns its unified source domains. Cross-product behavior should be ported deliberately and tested in each product rather than maintained as a duplicate Extension `core` tree.

## Build commands

- From `apps/vscode-extension/`, `npm run compile` builds the intermediate test output.
- `npm run build` compiles and creates the single runtime bundle.
- `npm test` runs the Extension tests; `npm run test:all` also runs canonical Web tests.
- `npm run build:web` builds the canonical Web product directly.
- `npm run package` tests and bundles the Extension, validates release metadata, and creates the VSIX.
- `npm run test:all` and `npm run build:all` are repository-wide checks for both products.
