import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, mkdir, symlink, writeFile, chmod, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { discoverInstalledModels, discoverLocalRuntimes, searchGgufModels, storageModelRoots } from '../server/LocalModelSelection/local-discovery.mjs';

test('web and extension share mounted-storage model roots', () => {
  assert.ok(storageModelRoots().includes(homedir()));
});

test('local runtime discovery reads OpenAI-compatible model listings', async () => {
  const server = http.createServer((_request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ data: [{ id: 'vision-local' }, { id: 'code-local' }] }));
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  try {
    const port = server.address().port;
    const runtimes = await discoverLocalRuntimes([{ name: 'Test runtime', baseUrl: `http://127.0.0.1:${port}/v1`, discoveryUrl: `http://127.0.0.1:${port}/v1/models` }]);
    const runtime = runtimes.find((item) => item.name === 'Test runtime');
    assert.deepEqual(runtime.models, ['code-local', 'vision-local']);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('GGUF search is bounded and excludes vision projectors', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vectra-model-search-'));
  try {
    await mkdir(join(root, 'nested'));
    await writeFile(join(root, 'nested', 'Qwen-Code-Q4.gguf'), '');
    await writeFile(join(root, 'nested', 'mmproj-Qwen.gguf'), '');
    assert.deepEqual(await searchGgufModels({ roots: [root], query: 'code', includeDefaults: false }), [join(root, 'nested', 'Qwen-Code-Q4.gguf')]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('GGUF search follows a symlinked/junctioned models directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vectra-model-search-link-'));
  try {
    const realDirectory = join(root, 'real-models');
    await mkdir(realDirectory);
    await writeFile(join(realDirectory, 'linked-model.gguf'), '');
    const linkPath = join(root, 'linked-models');
    try {
      await symlink(realDirectory, linkPath, 'junction');
    } catch (error) {
      // Symlink creation can require elevated privileges on some CI/Windows
      // setups; skip rather than fail the suite when the platform refuses.
      if (error.code === 'EPERM') return;
      throw error;
    }
    const results = await searchGgufModels({ roots: [root], includeDefaults: false });
    assert.ok(results.includes(join(linkPath, 'linked-model.gguf')), 'should find the model through the symlinked directory');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('shared installed-model inventory includes offline GGUF files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vectra-installed-models-'));
  try {
    const file = join(root, 'local-coder.gguf');
    await writeFile(file, 'model');
    const inventory = await discoverInstalledModels({ extraRoots: [root], maxDirectories: 1, maxModels: 10 });
    assert.ok(inventory.gguf.some((item) => item.id === file));
    assert.ok(Array.isArray(inventory.ollama));
    assert.ok(Array.isArray(inventory.runtimes));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

import { LocalLlamaManager, normalizeShardPath, detectMmproj } from '../server/LocalModelRuntime/local-llama.mjs';

test('normalizeShardPath selects the first GGUF shard', () => {
  assert.equal(normalizeShardPath('/models/Qwen-00003-of-00008.gguf'), '/models/Qwen-00001-of-00008.gguf');
  assert.equal(normalizeShardPath('/models/model.gguf'), '/models/model.gguf');
});

test('detectMmproj finds a nearby projector', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vectra-mmproj-'));
  try {
    const model = join(dir, 'Qwen3VL-4B-Instruct-Q4_K_M.gguf');
    await writeFile(model, '');
    await writeFile(join(dir, 'mmproj-Qwen3VL-4B-Instruct-Q8_0.gguf'), '');
    await writeFile(join(dir, 'mmproj-Qwen3VL-4B-Instruct-F16.gguf'), '');
    await writeFile(join(dir, 'mmproj-Qwen3VL-8B-Instruct-F16.gguf'), '');
    assert.equal(await detectMmproj(model), join(dir, 'mmproj-Qwen3VL-4B-Instruct-F16.gguf'));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('detectMmproj never attaches a vision projector to a text-only model', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vectra-mmproj-text-'));
  try {
    const model = join(dir, 'Qwen3-4B-Q4_K_M.gguf');
    await writeFile(model, '');
    await writeFile(join(dir, 'mmproj-Qwen3VL-4B-Instruct-F16.gguf'), '');
    assert.equal(await detectMmproj(model), undefined);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('LocalLlamaManager launches a llama-server compatible process', { skip: process.platform === 'win32' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vectra-local-'));
  const manager = new LocalLlamaManager();
  try {
    const model = join(dir, 'test.gguf');
    const fakeJs = join(dir, 'fake.mjs');
    const executable = join(dir, 'llama-server');
    await writeFile(model, '');
    await writeFile(fakeJs, `#!/usr/bin/env node\nimport http from 'node:http';\nconst a=process.argv.slice(2); const get=(n)=>{const i=a.indexOf(n);return i>=0?a[i+1]:''}; const port=Number(get('--port')); const id=get('--alias')||'fake'; const s=http.createServer((q,r)=>{r.setHeader('content-type','application/json'); if(q.url==='/health')return r.end(JSON.stringify({status:'ok'})); if(q.url==='/v1/models')return r.end(JSON.stringify({data:[{id}]})); r.statusCode=404;r.end('{}')}); s.listen(port,'127.0.0.1'); process.on('SIGTERM',()=>s.close(()=>process.exit(0)));\n`);
    await writeFile(executable, `#!/bin/sh\nexec node ${JSON.stringify(fakeJs)} "$@"\n`);
    await chmod(executable, 0o755);
    const port = 19000 + Math.floor(Math.random() * 1000);
    const status = await manager.start({ modelPath: model, serverPath: executable, port, contextSize: 2048, timeoutSeconds: 10 });
    assert.equal(status.status, 'ready');
    assert.equal(status.running, true);
    assert.deepEqual(await manager.listModels(), ['test.gguf']);
  } finally {
    await manager.stop().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});


test('LocalLlamaManager moves to the next free port when preferred port is occupied', { skip: process.platform === 'win32' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vectra-port-'));
  const blocker = http.createServer((_req, res) => res.end('occupied'));
  const manager = new LocalLlamaManager();
  try {
    await new Promise((resolve, reject) => {
      blocker.once('error', reject);
      blocker.listen(0, '127.0.0.1', resolve);
    });
    const blockedPort = blocker.address().port;
    const model = join(dir, 'test.gguf');
    const fakeJs = join(dir, 'fake.mjs');
    const executable = join(dir, 'llama-server');
    await writeFile(model, '');
    await writeFile(fakeJs, `#!/usr/bin/env node\nimport http from 'node:http';\nconst a=process.argv.slice(2); const get=(n)=>{const i=a.indexOf(n);return i>=0?a[i+1]:''}; const port=Number(get('--port')); const id=get('--alias')||'fake'; const key=get('--api-key'); const s=http.createServer((q,r)=>{r.setHeader('content-type','application/json'); if(q.url==='/health')return r.end(JSON.stringify({status:'ok'})); if(q.url==='/v1/models')return r.end(JSON.stringify({data:[{id}]})); if(q.url==='/v1/chat/completions'){if(key && q.headers.authorization!==\`Bearer \${key}\`){r.statusCode=401;return r.end('{}')}return r.end(JSON.stringify({choices:[{message:{content:'ok'}}]}))} r.statusCode=404;r.end('{}')}); s.listen(port,'127.0.0.1'); process.on('SIGTERM',()=>s.close(()=>process.exit(0)));\n`);
    await writeFile(executable, `#!/bin/sh\nexec node ${JSON.stringify(fakeJs)} "$@"\n`);
    await chmod(executable, 0o755);
    const status = await manager.start({ modelPath: model, serverPath: executable, port: blockedPort, contextSize: 2048, timeoutSeconds: 10 });
    assert.equal(status.status, 'ready');
    assert.notEqual(status.port, blockedPort);
    assert.equal(status.port, blockedPort + 1);
    assert.equal(status.apiKey, undefined);
    assert.match(status.logs.join('\n'), new RegExp(`Port ${blockedPort} is busy; using ${blockedPort + 1}`));
    assert.match(status.logs.join('\n'), /--api-key/);
    assert.match(status.logs.join('\n'), /--no-webui/);
    const connection = manager.connection();
    assert.ok(connection.apiKey);
    const chat = await fetch(`${connection.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${connection.apiKey}` },
      body: JSON.stringify({ model: connection.modelId, messages: [{ role: 'user', content: 'hello' }] })
    });
    assert.equal(chat.status, 200);
  } finally {
    await manager.stop().catch(() => {});
    await new Promise((resolve) => blocker.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

import { recommendedModelParametersB } from '../server/MemoryManagement/model-memory-policy.mjs';
import { recommendCatalogEntries } from '../server/DownloadModels/model-recommender.mjs';
import { CURATED_MODELS } from '../server/DownloadModels/model-catalog.mjs';

test('16 GB laptop catalog never labels a 7B or 8B model recommended', () => {
  const hardware = { gpus: [{}], cpuCores: 8, performanceCores: 6, totalRamMiB: 16384, platform: 'darwin' };
  assert.equal(recommendedModelParametersB(hardware), 4);
  const recommended = recommendCatalogEntries(hardware, CURATED_MODELS);
  assert.ok(recommended.length > 0);
  assert.ok(recommended.every((entry) => entry.paramCount <= 4));
});
