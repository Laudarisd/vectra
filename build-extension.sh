#!/usr/bin/env bash
# Build and verify the Vectra VS Code extension from any working directory.
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
EXTENSION_DIR="$SCRIPT_DIR/apps/vscode-extension"

command -v node >/dev/null 2>&1 || { echo "Error: Node.js is not installed or not on PATH." >&2; exit 1; }
command -v npm >/dev/null 2>&1 || { echo "Error: npm is not installed or not on PATH." >&2; exit 1; }

echo "Testing Vectra extension..."
npm test --prefix "$EXTENSION_DIR"

echo "Building Vectra extension bundle..."
npm run bundle --prefix "$EXTENSION_DIR"

echo "Done. Extension bundle: $EXTENSION_DIR/dist/extension.js"
