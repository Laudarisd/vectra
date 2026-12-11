# Vectra Code Structure

The repository contains these products:

```text
docs/assets/                 Documentation images
apps/vscode-extension/       VS Code extension
apps/web/                    Browser application
vectra-desktop/              Windows desktop application
vectra_gitio/                Landing page assets
```

## VS Code extension

```text
apps/vscode-extension/
|-- src/                     One folder per job; see ARCHITECTURE.md for the full table
|   |-- AgentManagement/     Running a request: controller, runtime, sessions, prompts
|   |-- ToolCollections/     Every tool the agent can call
|   |-- ModelProviders/      One client per model service
|   |-- ...                  17 more folders, each named for what it does
|   |-- extension.ts         Extension composition root
|   `-- index.ts             Exports used by tests
|-- media/                   Extension webview assets
|-- scripts/                 Build and release checks
|-- dist/extension.js        Single bundled Marketplace runtime
`-- test/                    Extension tests
```

`build/` is ignored intermediate test output. VS Code requires the JavaScript entry point declared by `main`; TypeScript source is not included in the VSIX.

## Web application

```text
apps/web/
|-- core/
|   `-- src/                 Web-owned agent runtime, in the same folder names as the Extension
|-- public/                  Browser client, HTML, and styles
|-- server/                  server.mjs plus one folder per job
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
