#!/usr/bin/env bash
# Build the shared core and run Vectra Web. Stop it with Ctrl+C.
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
WEB_DIR="$SCRIPT_DIR/apps/web"

command -v node >/dev/null 2>&1 || { echo "Error: Node.js is not installed or not on PATH." >&2; exit 1; }
command -v npm >/dev/null 2>&1 || { echo "Error: npm is not installed or not on PATH." >&2; exit 1; }

echo "Starting Vectra Web..."
echo "Press Ctrl+C to stop the server."
exec npm start --prefix "$WEB_DIR"
