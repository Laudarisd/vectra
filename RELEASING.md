# Releasing Vectra AI (VS Code extension)

Pushing a **new version** to `main` publishes the extension everywhere
automatically. This file is the checklist to follow each time.

## What happens automatically

`.github/workflows/publish-extension.yaml` runs on every push to `main`:

1. Reads `version` from `apps/vscode-extension/package.json`.
2. If the tag `v<version>` already exists → stops. Nothing is published.
3. If the tag does not exist → runs tests, builds the `.vsix`, publishes it to
   the VS Marketplace, creates the `v<version>` tag, and creates a GitHub
   release with the `.vsix` attached.

So **the version bump is the release trigger**. A push to `main` without a
version bump never publishes. You do not create tags by hand.

## Release checklist

Example: releasing `1.2.4` → next time `1.2.5`.

### 1. Bump the version (5 places — the build fails if any is missed)

| File | What to change |
| --- | --- |
| `apps/vscode-extension/package.json` | `"version": "1.2.5"` |
| `apps/vscode-extension/package-lock.json` | `"version"` at the top **and** under `packages[""]` |
| `apps/vscode-extension/README.md` | `Current extension release: **1.2.5**.` |
| `README.md` (repo root) | version badge: `extension-1.2.5-blue` and its alt text |
| `package.json` (repo root) | `"version": "1.2.5"` |

Shortcut for the first two:

```bash
cd apps/vscode-extension
npm version 1.2.5 --no-git-tag-version
```

### 2. Update the changelog

Add a new section at the **very top** of `apps/vscode-extension/CHANGELOG.md`
(directly under `# Changelog`). The Marketplace shows this file on the
extension's Changelog tab.

```markdown
# Changelog

## 1.2.5

- What was added, changed, or fixed, written for users.
```

### 3. Verify locally

```bash
cd apps/vscode-extension
npm run package
```

This runs the tests, bundles, checks the bundle size, checks that the
README/changelog mention the new version, and builds `vectra-ai-1.2.5.vsix`.
If it passes locally it will pass in CI. Optionally install the `.vsix` in
VS Code (Extensions → `…` → Install from VSIX) to try it.

### 4. Commit and push to main

```bash
git add -A
git commit -m "release: v1.2.5"
git push origin main        # or merge your dev branch into main and push
```

### 5. Confirm

- GitHub → **Actions** → **Publish Vectra AI** run is green.
- Tag `v1.2.5` and a GitHub release appear in the repo.
- The Marketplace page shows 1.2.5 (can take a few minutes to update).

## Version numbers

`MAJOR.MINOR.PATCH` — normally bump the last number by one
(`1.2.4` → `1.2.5`). Use a MINOR bump (`1.3.0`) for a large feature set.
The Marketplace rejects a version that was already published, so never reuse one.

## If something goes wrong

| Problem | Fix |
| --- | --- |
| Run says "Tag already exists - nothing to publish" | The version was not bumped. Do step 1 and push again. |
| "Verify publishing credential" fails | The `VSCE_PAT` repository secret is missing or empty (Settings → Secrets and variables → Actions). |
| Publish fails with 401 / expired token | The Azure DevOps PAT expired. Create a new one (Marketplace → Manage scope) and update the `VSCE_PAT` secret, then re-run the failed job. |
| Tests or `check:release` fail | Fix on a branch, push to `main` again. No tag was created, so the same version retries. |
| Published, but tag/release step failed | Re-run the job: publishing is skipped for an existing version and the tag/release is created. |

## Manual release (fallback)

Pushing a tag still publishes that version:

```bash
git tag v1.2.5 && git push origin v1.2.5
```

The tag must match the version in `apps/vscode-extension/package.json`.
