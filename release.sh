#!/usr/bin/env bash
# One-command release for the Vectra VS Code extension.
#
#   1. Edit VERSION and MESSAGE below (bash allows no spaces around "=").
#   2. Add a "## <VERSION>" section at the top of apps/vscode-extension/CHANGELOG.md.
#   3. Run:  ./release.sh
#
# The script writes VERSION into every file that carries it, runs the tests and
# the release check, commits everything, and pushes main. GitHub Actions then
# publishes to the Marketplace and creates the v<VERSION> tag and release.
#
# It deliberately does NOT create the tag: if the tag already exists when the
# workflow starts, the workflow assumes that version is released and bumps to
# the next patch number instead.
set -euo pipefail

VERSION="1.2.16"
MESSAGE="fix: load the right local model, direct rename/move/copy, better typing suggestions"

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
EXT="$ROOT/apps/vscode-extension"
TAG="v$VERSION"
cd "$ROOT"

fail() { echo "Error: $*" >&2; exit 1; }

[ -n "$MESSAGE" ] || fail "MESSAGE is empty. Set the commit message at the top of release.sh."
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "VERSION must look like 1.2.8 (got '$VERSION')."
[ "$(git rev-parse --abbrev-ref HEAD)" = "main" ] || fail "Switch to the main branch first."

echo "Checking the remote..."
git fetch origin main --tags --quiet
[ -z "$(git rev-list HEAD..origin/main)" ] || fail "origin/main has commits you do not have. Run 'git pull' first."
if git ls-remote --exit-code --tags origin "refs/tags/$TAG" >/dev/null 2>&1; then
  fail "$TAG is already released. Raise VERSION at the top of release.sh."
fi
grep -q "^## $VERSION\$" "$EXT/CHANGELOG.md" || fail "Add a '## $VERSION' section to apps/vscode-extension/CHANGELOG.md first."

echo "Setting version $VERSION..."
npm version "$VERSION" --no-git-tag-version --allow-same-version --prefix "$EXT" >/dev/null
npm version "$VERSION" --no-git-tag-version --allow-same-version >/dev/null
node - "$VERSION" "$ROOT/README.md" "$EXT/README.md" <<'NODE'
const fs = require('node:fs');
const [version, rootReadme, extReadme] = process.argv.slice(2);
const swap = (file, pattern, replacement) => {
  const before = fs.readFileSync(file, 'utf8');
  if (!pattern.test(before)) { console.error(`Error: version marker not found in ${file}`); process.exit(1); }
  fs.writeFileSync(file, before.replace(pattern, replacement));
};
swap(rootReadme, /extension-\d+\.\d+\.\d+-blue" alt="Extension version \d+\.\d+\.\d+"/, `extension-${version}-blue" alt="Extension version ${version}"`);
swap(extReadme, /Current extension release: \*\*\d+\.\d+\.\d+\*\*\./, `Current extension release: **${version}**.`);
NODE

echo "Testing and packaging (this is the same check CI runs)..."
npm run package --prefix "$EXT"

echo "Committing and pushing..."
git add -A
git diff --cached --quiet && fail "Nothing to commit."
git commit -m "$MESSAGE"
git push origin main

echo
echo "Pushed $VERSION to main. GitHub Actions will publish it and create $TAG."
echo "Watch it with: gh run watch"
