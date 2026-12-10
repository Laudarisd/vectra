// Beginner guide: Checks that each subagent's git worktree is isolated, reports its changes, and cleans up.
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const uri = (fsPath) => ({ fsPath, path: fsPath.replace(/\\/g, '/'), with: (change) => uri(change.path) });
const vscodeStub = {
  Uri: { file: uri, joinPath: (base, ...segments) => uri(path.join(base.fsPath, ...segments)) },
  window: {},
  workspace: {
    workspaceFolders: [],
    fs: {
      createDirectory: (target) => fs.mkdir(target.fsPath, { recursive: true }),
      writeFile: (target, bytes) => fs.writeFile(target.fsPath, bytes),
      delete: (target) => fs.rm(target.fsPath)
    }
  }
};
const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === 'vscode') return vscodeStub;
  return originalLoad.call(this, request, parent, isMain);
};
const { AgentWorktrees } = require('../build/workspace/AgentWorktrees.js');
const { EditProposalManager } = require('../build/workspace/EditProposalManager.js');
const { agentWorktreeScope, resolveWorkspacePath } = require('../build/utils/path.js');
const { AgentController } = require('../build/agent/AgentController.js');
Module._load = originalLoad;

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });

// Every temporary folder a test makes is removed when the file finishes.
const scratch = [];
const tempDir = async (prefix) => { const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix)); scratch.push(dir); return dir; };
test.after(async () => { for (const dir of scratch) await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined); });

/** A repository with one commit, one uncommitted edit, and one untracked file. */
async function repository() {
  const folder = await tempDir('vectra-wt-test-');
  git(folder, 'init', '-q');
  git(folder, 'config', 'core.autocrlf', 'false');
  await fs.writeFile(path.join(folder, 'a.txt'), 'one\ntwo\nthree\n');
  await fs.writeFile(path.join(folder, 'gone.txt'), 'remove me\n');
  git(folder, 'add', '-A');
  git(folder, '-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-q', '-m', 'first');
  await fs.writeFile(path.join(folder, 'a.txt'), 'one\ntwo\nthree\nuncommitted\n');
  await fs.writeFile(path.join(folder, 'untracked.txt'), 'new\n');
  return folder;
}

test('a worktree starts from the files on disk and reports only what the agent changed', async () => {
  const folder = await repository();
  const worktrees = new AgentWorktrees(await tempDir('vectra-wt-parent-'));
  assert.equal(await worktrees.get('agent-1', folder, false), undefined, 'nothing is created until asked');
  const tree = await worktrees.get('agent-1', folder, true);
  assert.equal(await fs.readFile(path.join(tree.root, 'a.txt'), 'utf8'), 'one\ntwo\nthree\nuncommitted\n');
  assert.equal(await fs.readFile(path.join(tree.root, 'untracked.txt'), 'utf8'), 'new\n');
  assert.deepEqual(await worktrees.changes(tree), [], 'the snapshot itself is not a change');

  await fs.writeFile(path.join(tree.root, 'a.txt'), 'ONE\ntwo\nthree\nuncommitted\n');
  await fs.mkdir(path.join(tree.root, 'src'));
  await fs.writeFile(path.join(tree.root, 'src', 'added.ts'), 'export {};\n');
  await fs.rm(path.join(tree.root, 'gone.txt'));
  await fs.writeFile(path.join(tree.root, 'image.bin'), Buffer.from([1, 0, 2]));

  const changes = Object.fromEntries((await worktrees.changes(tree)).map((change) => [change.path, change]));
  assert.deepEqual(Object.keys(changes).sort(), ['a.txt', 'gone.txt', 'image.bin', 'src/added.ts']);
  assert.equal(changes['a.txt'].content, 'ONE\ntwo\nthree\nuncommitted\n');
  assert.equal(changes['a.txt'].baseContent, 'one\ntwo\nthree\nuncommitted\n');
  assert.equal(changes['src/added.ts'].baseContent, '');
  assert.equal(changes['gone.txt'].deleted, true);
  assert.equal(changes['image.bin'].content, undefined, 'a binary file has no text to review');
  assert.equal(await fs.readFile(path.join(folder, 'a.txt'), 'utf8'), 'one\ntwo\nthree\nuncommitted\n', 'the real workspace is untouched');
  assert.match(git(folder, 'status', '--porcelain'), /^ M a\.txt\n\?\? untracked\.txt\n$/, 'the user\'s index and stash are untouched');
  assert.equal(git(folder, 'stash', 'list'), '');

  await worktrees.release('agent-1', folder);
  await assert.rejects(fs.stat(tree.dir));
  assert.equal(git(folder, 'worktree', 'list').trim().split('\n').length, 1);
});

test('parallel agents get separate worktrees, and a failed run removes them all', async () => {
  const folder = await repository();
  const worktrees = new AgentWorktrees(await tempDir('vectra-wt-parent-'));
  const [first, second] = await Promise.all([worktrees.get('agent-a', folder, true), worktrees.get('agent-b', folder, true)]);
  assert.notEqual(first.dir, second.dir);
  await fs.writeFile(path.join(first.root, 'a.txt'), 'first agent\n');
  assert.equal(await fs.readFile(path.join(second.root, 'a.txt'), 'utf8'), 'one\ntwo\nthree\nuncommitted\n');
  await worktrees.releaseAll(folder);
  await assert.rejects(fs.stat(first.dir));
  await assert.rejects(fs.stat(second.dir));
});

test('a folder that is not a git repository gets no worktree', async () => {
  const folder = await tempDir('vectra-wt-plain-');
  assert.equal(await new AgentWorktrees().get('agent-1', folder, true), undefined);
});

test('merge keeps both sides when they touch different lines and refuses a real conflict', async () => {
  const worktrees = new AgentWorktrees();
  const base = 'one\ntwo\nthree\nfour\nfive\n';
  assert.equal(await worktrees.merge('ONE\ntwo\nthree\nfour\nfive\n', base, 'one\ntwo\nthree\nfour\nFIVE\n'), 'ONE\ntwo\nthree\nfour\nFIVE\n');
  assert.equal(await worktrees.merge('mine\ntwo\nthree\nfour\nfive\n', base, 'theirs\ntwo\nthree\nfour\nfive\n'), undefined);
});

test('inside a worktree scope a write lands in the worktree and never joins the review list', async () => {
  const main = await tempDir('vectra-wt-main-');
  const worktree = await tempDir('vectra-wt-scope-');
  vscodeStub.workspace.workspaceFolders = [{ uri: uri(main), name: 'main', index: 0 }];
  const patches = new EditProposalManager({ readWholeFile: async () => ({ exists: false, content: '' }) });
  const mine = await patches.proposeFile('src/new.ts', 'from the user workspace');

  await agentWorktreeScope.run({ root: worktree }, async () => {
    assert.equal(resolveWorkspacePath('src/new.ts').uri.fsPath, path.join(worktree, 'src', 'new.ts'));
    assert.equal(patches.getPendingForPath('src/new.ts'), undefined, 'the workspace proposal is not this agent\'s');
    const proposal = await patches.proposeFile('src/new.ts', 'from the agent');
    await patches.writeIsolated(proposal.id);
    assert.deepEqual(patches.list(), []);
  });

  assert.equal(await fs.readFile(path.join(worktree, 'src', 'new.ts'), 'utf8'), 'from the agent');
  await assert.rejects(fs.stat(path.join(main, 'src', 'new.ts')), 'nothing reached the real workspace');
  assert.deepEqual(patches.list().map((proposal) => proposal.id), [mine.id]);
  assert.equal(mine.proposedContent, 'from the user workspace');
  await assert.rejects(patches.writeIsolated(mine.id), /skip review/);
});

test('changes from a finished agent become review proposals, merged with what changed meanwhile', async () => {
  const folder = await repository();
  await fs.writeFile(path.join(folder, 'crlf.txt'), 'alpha\r\nbeta\r\n');
  await fs.writeFile(path.join(folder, 'clash.txt'), 'original\n');
  vscodeStub.workspace.workspaceFolders = [{ uri: uri(folder), name: 'main', index: 0 }];
  const tools = {
    readWholeFile: async (file) => fs.readFile(path.join(folder, file), 'utf8').then((content) => ({ exists: true, content }), () => ({ exists: false, content: '' })),
    readRawFile: async (file) => fs.readFile(path.join(folder, file)).then((bytes) => ({ exists: true, bytes }), () => ({ exists: false, bytes: Buffer.alloc(0) }))
  };
  const patches = new EditProposalManager(tools);
  const controller = new AgentController({}, {}, tools, patches, {}, {}, {});
  const tree = await controller.worktrees.get('agent-1', folder, true);

  await fs.writeFile(path.join(tree.root, 'a.txt'), 'one\ntwo\nthree\nuncommitted\nagent line\n');
  await fs.writeFile(path.join(tree.root, 'crlf.txt'), 'alpha\r\nBETA\r\n');
  await fs.writeFile(path.join(tree.root, 'clash.txt'), 'agent version\n');
  await fs.writeFile(path.join(tree.root, 'fresh.txt'), 'brand new\n');
  await fs.rm(path.join(tree.root, 'gone.txt'));
  // Meanwhile the real workspace moved on: one compatible edit, one clashing edit.
  await fs.writeFile(path.join(folder, 'a.txt'), 'USER\ntwo\nthree\nuncommitted\n');
  await fs.writeFile(path.join(folder, 'clash.txt'), 'user version\n');

  const notes = [];
  const opts = { permissionMode: 'ask', proposalIds: new Set(), onToolActivity: (activity) => notes.push(activity.label) };
  const harvest = await controller.harvestWorktree('agent-1', folder, false, opts);

  const proposals = Object.fromEntries(patches.list().map((proposal) => [proposal.path, proposal]));
  assert.deepEqual(Object.keys(proposals).sort(), ['a.txt', 'crlf.txt', 'fresh.txt', 'gone.txt']);
  assert.equal(proposals['a.txt'].proposedContent, 'USER\ntwo\nthree\nuncommitted\nagent line\n', 'both edits survive the merge');
  assert.equal(proposals['crlf.txt'].proposedContent, 'alpha\r\nBETA\r\n', 'line endings of the real file are kept');
  assert.equal(proposals['fresh.txt'].kind, 'create');
  assert.equal(proposals['gone.txt'].kind, 'delete');
  assert.equal(opts.proposalIds.size, 4);
  assert.equal(await fs.readFile(path.join(folder, 'clash.txt'), 'utf8'), 'user version\n', 'a conflict never overwrites the user');
  assert.match(harvest.kept, /clash\.txt \(conflicts with another change\)/);
  assert.match(notes.join('\n'), /ready for review: .*a\.txt/);
  assert.equal(await fs.readFile(path.join(tree.root, 'clash.txt'), 'utf8'), 'agent version\n', 'the conflicting work is kept for the user');
  execFileSync('git', ['worktree', 'remove', '--force', tree.dir], { cwd: folder });
});

test('the worktree of a failed agent is discarded without proposing anything', async () => {
  const folder = await repository();
  vscodeStub.workspace.workspaceFolders = [{ uri: uri(folder), name: 'main', index: 0 }];
  const patches = new EditProposalManager({ readWholeFile: async () => ({ exists: false, content: '' }) });
  const controller = new AgentController({}, {}, {}, patches, {}, {}, {});
  const tree = await controller.worktrees.get('agent-1', folder, true);
  await fs.writeFile(path.join(tree.root, 'half-done.txt'), 'partial\n');
  const harvest = await controller.harvestWorktree('agent-1', folder, true, { permissionMode: 'ask', proposalIds: new Set() });
  assert.deepEqual(harvest, { proposed: [] });
  assert.deepEqual(patches.list(), []);
  await assert.rejects(fs.stat(tree.dir));
});
