const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, mkdir, symlink, writeFile, rm } = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const {
  discoverGgufModels,
  discoverOllamaModels,
  normalizeShardPath,
  appModelDirectories,
  broadModelDirectories,
  storageModelDirectories
} = require('../build/LocalModelSelection/LocalModelDiscovery.js');

const nested = (...parts) => join(...parts);

test('local discovery finds GGUF models while excluding projectors and later shards', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'vectra-discovery-'));
  try {
    await Promise.all([
      writeFile(join(directory, 'model.gguf'), Buffer.alloc(64)),
      writeFile(join(directory, 'sharded-00001-of-00002.gguf'), Buffer.alloc(32)),
      writeFile(join(directory, 'sharded-00002-of-00002.gguf'), Buffer.alloc(32)),
      writeFile(join(directory, 'mmproj-model-f16.gguf'), Buffer.alloc(16))
    ]);
    const models = await discoverGgufModels({ roots: [directory], maxDirectories: 1, limit: 20, includeDefaults: false });
    assert.deepEqual(models.map((model) => model.label).sort(), [
      'model.gguf',
      'sharded-00001-of-00002.gguf'
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('automatic discovery includes arbitrary home folders and mounted storage roots', () => {
  const roots = storageModelDirectories();
  assert.ok(roots.length > 0);
  assert.ok(roots.some((entry) => entry === require('node:os').homedir()));
  if (process.platform === 'win32') assert.ok(roots.some((entry) => /^[A-Z]:\\$/i.test(entry)));
});

test('local discovery follows a symlinked/junctioned models directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vectra-discovery-link-'));
  try {
    const realDirectory = join(root, 'real-models');
    await mkdir(realDirectory);
    await writeFile(join(realDirectory, 'linked-model.gguf'), Buffer.alloc(64));
    const linkPath = join(root, 'linked-models');
    try {
      await symlink(realDirectory, linkPath, 'junction');
    } catch (error) {
      // Symlink creation can require elevated privileges on some CI/Windows
      // setups; skip rather than fail the suite when the platform refuses.
      if (error.code === 'EPERM') return;
      throw error;
    }
    const models = await discoverGgufModels({ roots: [root], maxDirectories: 500, limit: 20, includeDefaults: false });
    assert.ok(models.some((model) => model.label === 'linked-model.gguf'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('broad personal folders are scanned separately from app-specific caches, not mixed into the same priority tier', () => {
  // Downloads/Documents/Desktop can be huge; keeping them out of the
  // priority tier is what stops them from starving the maxDirectories
  // budget before app caches (huggingface, lm-studio, jan, ...) are reached.
  const broad = broadModelDirectories();
  const app = appModelDirectories();
  assert.deepEqual(broad.map((entry) => entry.split(/[\\/]/).pop()).sort(), ['Desktop', 'Documents', 'Downloads']);
  for (const entry of broad) assert.ok(!app.includes(entry), `${entry} should not also appear in the priority tier`);
});

test('local discovery normalizes a selected shard to the first shard', () => {
  assert.match(normalizeShardPath('C:/models/demo-00003-of-00008.gguf'), /demo-00001-of-00008\.gguf$/);
});

test('local discovery can be cancelled before a broad filesystem scan starts', async () => {
  const controller = new AbortController();
  controller.abort();
  const models = await discoverGgufModels({
    roots: [require('node:os').homedir()],
    maxDirectories: 20_000,
    limit: 500,
    signal: controller.signal
  });
  assert.deepEqual(models, []);
});

test('Ollama auto-detection refuses non-local endpoints', async () => {
  assert.deepEqual(await discoverOllamaModels('https://example.com'), []);
});

test('the .cache directory is never skipped because the Hugging Face hub lives there', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vectra-discovery-cache-'));
  try {
    const hub = nested(root, '.cache', 'huggingface', 'hub', 'models--org--repo', 'snapshots', 'abc123');
    await mkdir(hub, { recursive: true });
    await writeFile(join(hub, 'cached-model.gguf'), Buffer.alloc(64));
    const models = await discoverGgufModels({ roots: [root], includeDefaults: false, limit: 20 });
    assert.ok(models.some((model) => model.label === 'cached-model.gguf'), 'a model under .cache must still be discoverable');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('maxDepth bounds how far below a root the walk descends', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vectra-discovery-depth-'));
  try {
    const deep = nested(root, 'a', 'b', 'c', 'd', 'e');
    await mkdir(deep, { recursive: true });
    await writeFile(join(deep, 'deep-model.gguf'), Buffer.alloc(64));
    const shallow = await discoverGgufModels({ roots: [root], includeDefaults: false, maxDepth: 2, limit: 20 });
    assert.equal(shallow.length, 0, 'depth 2 must not reach a model five levels down');
    const full = await discoverGgufModels({ roots: [root], includeDefaults: false, maxDepth: 8, limit: 20 });
    assert.ok(full.some((model) => model.label === 'deep-model.gguf'), 'depth 8 must reach it');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a time budget bounds the walk in wall-clock terms', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vectra-discovery-budget-'));
  try {
    // A wide, deep tree so an unbounded walk would take far longer than the budget.
    for (let branch = 0; branch < 12; branch++) {
      await mkdir(nested(root, `branch-${branch}`, 'x', 'y', 'z'), { recursive: true });
    }
    const started = Date.now();
    await discoverGgufModels({ roots: [root], includeDefaults: false, timeBudgetMs: 200, limit: 500 });
    assert.ok(Date.now() - started < 1_500, 'a 200ms budget must not run for over a second');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('package and toolchain caches are skipped while sibling models are still found', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vectra-discovery-skip-'));
  try {
    await mkdir(join(root, 'site-packages'), { recursive: true });
    await writeFile(nested(root, 'site-packages', 'vendored.gguf'), Buffer.alloc(64));
    await writeFile(join(root, 'real-model.gguf'), Buffer.alloc(64));
    const models = await discoverGgufModels({ roots: [root], includeDefaults: false, limit: 20 });
    const labels = models.map((model) => model.label);
    assert.ok(labels.includes('real-model.gguf'));
    assert.ok(!labels.includes('vendored.gguf'), 'site-packages must not be descended into');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a self-referential junction terminates instead of looping', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vectra-discovery-loop-'));
  try {
    await writeFile(join(root, 'loop-model.gguf'), Buffer.alloc(64));
    const inner = join(root, 'inner');
    await mkdir(inner);
    try {
      // Points back at its own ancestor: identity by path alone would recurse forever.
      await symlink(root, join(inner, 'back'), 'junction');
    } catch (error) {
      if (error.code === 'EPERM') return;
      throw error;
    }
    const started = Date.now();
    const models = await discoverGgufModels({ roots: [root], includeDefaults: false, maxDepth: 8, limit: 50 });
    assert.ok(Date.now() - started < 5_000, 'a junction cycle must not stall the walk');
    assert.ok(models.some((model) => model.label === 'loop-model.gguf'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const { planLocalModelMemory, recommendedModelParametersB } = require('../build/MemoryManagement/LocalModelMemoryPolicy.js');

const m1Pro16 = { cpuCores: 8, performanceCores: 6, totalRamMiB: 16384 };

test('16 GB laptops recommend at most 4B rather than 8B', () => {
  assert.equal(recommendedModelParametersB(m1Pro16), 4);
});

test('memory plan leaves OS headroom and scales load under pressure', () => {
  const balanced = planLocalModelMemory({ hardware: m1Pro16, modelBytes: 2.4 * 1024 ** 3, requestedContextSize: 16384, residentOnGpu: false });
  const pressured = planLocalModelMemory({ hardware: m1Pro16, modelBytes: 7 * 1024 ** 3, requestedContextSize: 16384, residentOnGpu: false });
  assert.equal(balanced.contextSize, 8192);
  assert.equal(balanced.threads, 4);
  assert.equal(pressured.contextSize, 2048);
  assert.equal(pressured.threads, 3);
  assert.equal(pressured.batchSize, 128);
  assert.ok(pressured.usableMemoryMiB < m1Pro16.totalRamMiB);
});

const Module = require('node:module');
const os = require('node:os');

// The local-model picker is pure UI orchestration, so it is exercised against a
// minimal `vscode` stub. This covers the failure the rewrite was for -- a picker
// that never appears, or appears and then strands its promise.

const pickers = [];
const store = { localModelDirectory: '', localModelPath: '', ollamaBaseUrl: 'http://127.0.0.1:11434' };
let chosenFolder = os.tmpdir();

const vscodeStub = {
  QuickPickItemKind: { Separator: -1 },
  ProgressLocation: { Notification: 15, Window: 10 },
  ConfigurationTarget: { Global: 1 },
  Uri: { file: (fsPath) => ({ fsPath }) },
  window: {
    createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }),
    createQuickPick: () => {
      const pick = {
        items: [], activeItems: [], selectedItems: [],
        busy: false, title: '', placeholder: '', ignoreFocusOut: false,
        shown: 0, disposed: false, _hide: [], _accept: [],
        onDidHide(fn) { pick._hide.push(fn); return { dispose() {} }; },
        onDidAccept(fn) { pick._accept.push(fn); return { dispose() {} }; },
        show() { pick.shown++; },
        hide() { pick._hide.forEach((fn) => fn()); },
        dispose() { pick.disposed = true; }
      };
      pickers.push(pick);
      return pick;
    },
    showOpenDialog: async () => [{ fsPath: chosenFolder }],
    showErrorMessage: async () => undefined,
    showWarningMessage: async () => undefined,
    showInformationMessage: async () => undefined,
    showQuickPick: async () => undefined,
    withProgress: async (_options, run) => run({ report() {} }, { onCancellationRequested() {} })
  },
  workspace: {
    isTrusted: true,
    getConfiguration: () => ({
      get: (key, fallback) => (store[key] === undefined ? fallback : store[key]),
      update: async (key, value) => { store[key] = value; }
    })
  },
  commands: { executeCommand: async () => undefined },
  env: { openExternal: async () => true }
};

const originalResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  return request === 'vscode' ? 'vscode' : originalResolve.call(this, request, ...rest);
};
require.cache.vscode = { id: 'vscode', filename: 'vscode', loaded: true, exports: vscodeStub };

const { LlamaCppRuntime } = require('../build/LocalModelRuntime/LlamaCppRuntime.js');
const { pickBestInstalledModel } = require('../build/LocalModelSelection/InstalledModelScore.js');

const settle = () => new Promise((resolve) => setTimeout(resolve, 250));

test('installed model list recommends the strongest model that fits this computer', () => {
  const hardware = { gpus: [], cpuCores: 8, totalRamMiB: 16 * 1024, platform: process.platform };
  const models = [
    { kind: 'gguf', id: '/models/large.gguf', label: 'Qwen-8B-Q4_K_M.gguf', detail: '5.2 GB', size: 5.2 * 1024 ** 3 },
    { kind: 'gguf', id: '/models/best.gguf', label: 'Qwen-4B-Q4_K_M.gguf', detail: '2.7 GB', size: 2.7 * 1024 ** 3 },
    { kind: 'gguf', id: '/models/small.gguf', label: 'Qwen-1.5B-Q4_K_M.gguf', detail: '1.1 GB', size: 1.1 * 1024 ** 3 }
  ];
  assert.equal(pickBestInstalledModel(models, hardware).id, '/models/best.gguf');
});

test('the picker is visible with its actions before any scanning starts', async () => {
  const runtime = new LlamaCppRuntime();
  const promise = runtime.chooseLocalModel();
  const pick = pickers.at(-1);

  assert.equal(pick.shown, 1, 'the picker must be shown synchronously, not after the scan');
  // Without this the picker vanishes the moment focus returns to the webview
  // that launched it, which is what made the button look dead.
  assert.equal(pick.ignoreFocusOut, true);
  assert.equal(pick.busy, true);
  assert.deepEqual(
    pick.items.map((item) => item.action),
    ['browseFile', 'chooseFolder', 'scanEverywhere'],
    'every action must already be selectable while detection is still running'
  );

  pick.hide();
  assert.equal(await promise, undefined);
  assert.equal(pick.disposed, true, 'hiding must dispose the picker');
});

test('a second request re-reveals the running picker instead of stacking another', async () => {
  const runtime = new LlamaCppRuntime();
  const first = runtime.chooseLocalModel();
  const opened = pickers.length;
  const second = runtime.chooseLocalModel();

  assert.equal(pickers.length, opened, 'a second click must not create a second picker');
  assert.equal(pickers.at(-1).shown, 2, 'it must re-reveal the existing one');

  pickers.at(-1).hide();
  assert.deepEqual(await Promise.all([first, second]), [undefined, undefined]);
});

test('choosing a model folder saves it and reopens the picker without deadlocking', async () => {
  const runtime = new LlamaCppRuntime();
  chosenFolder = os.tmpdir();
  store.localModelDirectory = '';

  const promise = runtime.chooseLocalModel();
  const outer = pickers.at(-1);
  const opened = pickers.length;

  outer.selectedItems = [outer.items.find((item) => item.action === 'chooseFolder')];
  outer._accept.forEach((fn) => fn());
  // The replacement must be created promptly even when saving VS Code
  // settings is slower than filesystem discovery.
  await settle();

  // Releasing the re-entrancy guard before running the sub-flow is what keeps
  // this from awaiting its own promise forever.
  assert.ok(pickers.length > opened, 'choosing a folder must reopen the picker');
  assert.match(pickers.at(-1).items.find((item) => item.action === 'chooseFolder').detail, new RegExp(chosenFolder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  pickers.at(-1).hide();
  const result = await Promise.race([promise, new Promise((_r, reject) => setTimeout(() => reject(new Error('deadlocked')), 5_000))]);
  assert.equal(result, undefined);
  // The replacement opens immediately while the VS Code setting is saved in
  // parallel. The outer flow does not finish until both have completed.
  assert.equal(store.localModelDirectory, chosenFolder, 'the folder must be persisted as the default');
  assert.equal(outer.disposed, true, 'the outer picker must not be left undisposed');
});

const { effectiveBudgetMiB, recommendCatalogEntries, recommendCatalogTiers, pickBestCatalogEntry, describeHardwareBudget } = require('../build/DownloadModels/ModelRecommender.js');

const CATALOG = [
  { id: 'small', label: 'Small', family: 'llama', paramCount: 1, quant: 'Q4_K_M', kind: 'llm', sizeBytes: 1, minVramMiB: 1024, minRamMiB: 1536 },
  { id: 'balanced', label: 'Balanced', family: 'phi', paramCount: 3.8, quant: 'Q4_K_M', kind: 'llm', sizeBytes: 1, minVramMiB: 3072, minRamMiB: 4096 },
  { id: 'mid', label: 'Mid', family: 'qwen', paramCount: 7, quant: 'Q4_K_M', kind: 'llm', sizeBytes: 1, minVramMiB: 5632, minRamMiB: 7168 },
  { id: 'large', label: 'Large', family: 'qwen', paramCount: 32, quant: 'Q4_K_M', kind: 'llm', sizeBytes: 1, minVramMiB: 21504, minRamMiB: 24576 },
  { id: 'vision', label: 'Vision', family: 'qwen', paramCount: 3, quant: 'Q4_K_M', kind: 'vlm', sizeBytes: 1, minVramMiB: 4096, minRamMiB: 5632 }
];

test('effectiveBudgetMiB prefers VRAM when a GPU reported it', () => {
  const budget = effectiveBudgetMiB({ gpus: [], maxVramMiB: 8192, cpuCores: 8, totalRamMiB: 32768, platform: 'linux' });
  assert.deepEqual(budget, { mib: 8192, source: 'vram' });
});

test('effectiveBudgetMiB falls back to a conservative fraction of RAM without a sized GPU', () => {
  const budget = effectiveBudgetMiB({ gpus: [], maxVramMiB: undefined, cpuCores: 8, totalRamMiB: 32768, platform: 'linux' });
  assert.deepEqual(budget, { mib: 16384, source: 'ram' });
});

test('recommendCatalogEntries filters by memory and dynamic thermal target', () => {
  const hw = { gpus: [], maxVramMiB: 8000, cpuCores: 8, totalRamMiB: 16384, platform: 'linux' };
  const result = recommendCatalogEntries(hw, CATALOG);
  // The 7B model fits memory but is deliberately kept out of the recommended
  // tier on a 16 GB laptop.
  assert.deepEqual(result.map((e) => e.id), ['balanced', 'vision', 'small']);
});

test('recommendCatalogEntries returns an empty list when nothing fits', () => {
  const hw = { gpus: [], maxVramMiB: 512, cpuCores: 2, totalRamMiB: 2048, platform: 'linux' };
  const result = recommendCatalogEntries(hw, CATALOG);
  assert.deepEqual(result, []);
});

test('recommendCatalogEntries respects the limit parameter', () => {
  const hw = { gpus: [], maxVramMiB: 40000, cpuCores: 16, totalRamMiB: 65536, platform: 'linux' };
  const result = recommendCatalogEntries(hw, CATALOG, 2);
  assert.equal(result.length, 2);
});

test('recommendCatalogTiers offers a larger RAM-backed model separately', () => {
  const hw = { gpus: [{}], maxVramMiB: 8000, cpuCores: 16, totalRamMiB: 65536, platform: 'linux' };
  const tiers = recommendCatalogTiers(hw, CATALOG);
  assert.ok(!tiers.fast.some((entry) => entry.id === 'mid'));
  assert.ok(tiers.hybrid.some((entry) => entry.id === 'mid'));
  assert.ok(tiers.hybrid.some((entry) => entry.id === 'large'));
});

test('pickBestCatalogEntry highlights a balanced laptop-friendly text model', () => {
  const hw = { gpus: [{}], maxVramMiB: 8000, cpuCores: 16, totalRamMiB: 65536, platform: 'linux' };
  const best = pickBestCatalogEntry(recommendCatalogTiers(hw, CATALOG));
  // 7B fits, but the 3.8B model is the cooler balanced default.
  assert.equal(best.id, 'balanced');
});

test('pickBestCatalogEntry returns undefined when nothing fits', () => {
  const hw = { gpus: [], maxVramMiB: 512, cpuCores: 2, totalRamMiB: 2048, platform: 'linux' };
  assert.equal(pickBestCatalogEntry(recommendCatalogTiers(hw, CATALOG)), undefined);
});

test('describeHardwareBudget summarizes GPU and RAM-only machines', () => {
  assert.equal(describeHardwareBudget({ gpus: [{}], maxVramMiB: 8192, cpuCores: 8, totalRamMiB: 32768, platform: 'linux' }), '8 GB GPU memory · 32 GB RAM');
  assert.equal(describeHardwareBudget({ gpus: [], cpuCores: 8, totalRamMiB: 16384, platform: 'darwin' }), '16 GB RAM');
});

const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { downloadFile } = require('../build/DownloadModels/ModelDownloader.js');

async function withServer(handler, run) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function tempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'vectra-download-test-'));
}

test('downloadFile streams a URL to disk and leaves no .part file behind', async () => {
  const payload = Buffer.from('a'.repeat(50_000));
  await withServer(
    (req, res) => {
      res.setHeader('content-length', String(payload.length));
      res.end(payload);
    },
    async (base) => {
      const dir = await tempDir();
      const dest = path.join(dir, 'model.gguf');
      const progressCalls = [];
      await downloadFile(`${base}/model.gguf`, dest, {
        onProgress: (done, total) => progressCalls.push([done, total])
      });

      const written = await fs.readFile(dest);
      assert.ok(written.equals(payload));
      await assert.rejects(fs.access(`${dest}.part`));
      assert.ok(progressCalls.length > 0);
      assert.equal(progressCalls.at(-1)[0], payload.length);
      assert.equal(progressCalls.at(-1)[1], payload.length);
    }
  );
});

test('downloadFile verifies an expected sha256 and rejects on mismatch, cleaning up the .part file', async () => {
  const payload = Buffer.from('hello world');
  await withServer(
    (req, res) => res.end(payload),
    async (base) => {
      const dir = await tempDir();
      const dest = path.join(dir, 'model.gguf');
      await assert.rejects(
        downloadFile(`${base}/model.gguf`, dest, { expectedSha256: '0'.repeat(64) }),
        /checksum mismatch/i
      );
      await assert.rejects(fs.access(dest));
      await assert.rejects(fs.access(`${dest}.part`));
    }
  );
});

test('downloadFile succeeds when the expected sha256 matches', async () => {
  const payload = Buffer.from('hello world');
  const expected = crypto.createHash('sha256').update(payload).digest('hex');
  await withServer(
    (req, res) => res.end(payload),
    async (base) => {
      const dir = await tempDir();
      const dest = path.join(dir, 'model.gguf');
      await downloadFile(`${base}/model.gguf`, dest, { expectedSha256: expected });
      assert.ok((await fs.readFile(dest)).equals(payload));
    }
  );
});

test('downloadFile cleans up the .part file and never creates the final path when aborted mid-download', async () => {
  await withServer(
    (req, res) => {
      res.setHeader('content-length', '10000000');
      res.write(Buffer.alloc(100_000));
      // Never end the response — the abort should fire before the client gives up waiting.
    },
    async (base) => {
      const dir = await tempDir();
      const dest = path.join(dir, 'model.gguf');
      const controller = new AbortController();
      const downloadPromise = downloadFile(`${base}/model.gguf`, dest, { signal: controller.signal });
      setTimeout(() => controller.abort(), 50);
      await assert.rejects(downloadPromise);
      await assert.rejects(fs.access(dest));
      await assert.rejects(fs.access(`${dest}.part`));
    }
  );
});

test('downloadFile rejects with a clear error on a non-2xx response', async () => {
  await withServer(
    (req, res) => {
      res.statusCode = 404;
      res.end('not found');
    },
    async (base) => {
      const dir = await tempDir();
      const dest = path.join(dir, 'model.gguf');
      await assert.rejects(downloadFile(`${base}/missing.gguf`, dest), /404/);
      await assert.rejects(fs.access(dest));
    }
  );
});
