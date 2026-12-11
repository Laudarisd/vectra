const test = require('node:test');
const assert = require('node:assert/strict');
const { buildLlamaRuntimeProfile, parseLlamaServerFlags } = require('../build/LocalModelRuntime/LlamaRuntimeProfile.js');

const FLAGS = parseLlamaServerFlags('--fit --flash-attn --parallel --batch-size --ubatch-size --cache-prompt --cache-reuse --jinja --spec-type --metrics --cache-type-k --cache-type-v --cpu-moe');

test('resident GPU profile adapts context, quantizes KV cache, and enables prompt reuse', () => {
  const profile = buildLlamaRuntimeProfile({
    hardware: { gpus: [{}], maxVramMiB: 16384, cpuCores: 12, totalRamMiB: 32768, platform: 'win32' },
    modelBytes: 5 * 1024 ** 3,
    requestedContextSize: 16384,
    deviceMode: 'auto', gpuLayers: 'auto', splitMode: 'layer', cpuMoe: false, noMmap: false, supportedFlags: FLAGS
  });
  assert.equal(profile.mode, 'gpu-resident');
  assert.equal(profile.contextSize, 4096);
  assert.ok(profile.args.includes('--cache-prompt'));
  assert.ok(profile.args.includes('--jinja'));
  assert.deepEqual(profile.args.slice(profile.args.indexOf('--spec-type'), profile.args.indexOf('--spec-type') + 2), ['--spec-type', 'ngram-cache']);
  assert.ok(profile.args.includes('--cache-type-k'));
  assert.deepEqual(profile.args.slice(profile.args.indexOf('--batch-size'), profile.args.indexOf('--batch-size') + 2), ['--batch-size', '256']);
  assert.deepEqual(profile.args.slice(profile.args.indexOf('--ubatch-size'), profile.args.indexOf('--ubatch-size') + 2), ['--ubatch-size', '128']);
});

test('resident GPU profile caps CPU threads, the RAM prompt cache, and idle polling', () => {
  const profile = buildLlamaRuntimeProfile({
    hardware: { gpus: [{}], maxVramMiB: 16384, cpuCores: 12, totalRamMiB: 32768, platform: 'win32' },
    modelBytes: 5 * 1024 ** 3,
    requestedContextSize: 16384,
    deviceMode: 'auto', gpuLayers: 'auto', splitMode: 'layer', cpuMoe: false, noMmap: false,
    supportedFlags: parseLlamaServerFlags('--cache-ram --poll')
  });
  const value = (flag) => profile.args[profile.args.indexOf(flag) + 1];
  assert.equal(value('-t'), '4');
  assert.equal(value('--cache-ram'), '1024');
  assert.equal(value('--poll'), '0');
});

test('hybrid profile reduces context and quantizes KV cache', () => {
  const profile = buildLlamaRuntimeProfile({
    hardware: { gpus: [{}], maxVramMiB: 8192, cpuCores: 12, totalRamMiB: 32768, platform: 'linux' },
    modelBytes: 14 * 1024 ** 3,
    requestedContextSize: 16384,
    deviceMode: 'auto', gpuLayers: 'auto', splitMode: 'layer', cpuMoe: false, noMmap: false, supportedFlags: FLAGS
  });
  assert.equal(profile.mode, 'hybrid');
  assert.equal(profile.contextSize, 2048);
  assert.ok(profile.args.includes('--cache-type-k'));
});

test('unsupported optional flags are omitted', () => {
  const profile = buildLlamaRuntimeProfile({
    hardware: { gpus: [], cpuCores: 4, totalRamMiB: 8192, platform: 'linux' },
    modelBytes: 2 * 1024 ** 3,
    requestedContextSize: 8192,
    deviceMode: 'cpu', gpuLayers: 'auto', splitMode: 'layer', cpuMoe: true, noMmap: false, supportedFlags: new Set()
  });
  assert.ok(!profile.args.includes('--flash-attn'));
  assert.deepEqual(profile.args.slice(-4), ['--gpu-layers', '0', '--split-mode', 'layer']);
});

test('threads are never left unset, even with no explicit input -- avoids llama-server\'s all-cores default', () => {
  const profile = buildLlamaRuntimeProfile({
    hardware: { gpus: [], cpuCores: 8, totalRamMiB: 16384, platform: 'linux' },
    modelBytes: 2 * 1024 ** 3,
    requestedContextSize: 8192,
    deviceMode: 'cpu', gpuLayers: 'auto', splitMode: 'layer', cpuMoe: false, noMmap: false, supportedFlags: new Set()
  });
  assert.ok(profile.args.includes('-t'));
  assert.ok(profile.args.includes('-tb'));
  assert.equal(profile.args[profile.args.indexOf('-t') + 1], '6');
});

test('auto profile uses two thirds of performance cores on hybrid CPUs', () => {
  const profile = buildLlamaRuntimeProfile({
    hardware: { gpus: [{}], maxVramMiB: undefined, cpuCores: 8, performanceCores: 6, efficiencyCores: 2, totalRamMiB: 16384, platform: 'darwin' },
    modelBytes: 1.7 * 1024 ** 3,
    requestedContextSize: 16384,
    deviceMode: 'auto', gpuLayers: 'auto', splitMode: 'layer', cpuMoe: false, noMmap: false, supportedFlags: FLAGS
  });
  assert.equal(profile.args[profile.args.indexOf('-t') + 1], '4');
});

test('performance profile uses every logical core, including efficiency cores', () => {
  const profile = buildLlamaRuntimeProfile({
    hardware: { gpus: [{}], cpuCores: 8, performanceCores: 6, efficiencyCores: 2, totalRamMiB: 16384, platform: 'darwin' },
    modelBytes: 1.7 * 1024 ** 3,
    requestedContextSize: 16384,
    deviceMode: 'auto', gpuLayers: 'auto', splitMode: 'layer', cpuMoe: false, noMmap: false, supportedFlags: FLAGS,
    threadProfile: 'performance'
  });
  assert.equal(profile.args[profile.args.indexOf('-t') + 1], '8');
});

test('efficiency profile halves the performance-core count for the quietest option', () => {
  const profile = buildLlamaRuntimeProfile({
    hardware: { gpus: [{}], cpuCores: 8, performanceCores: 6, efficiencyCores: 2, totalRamMiB: 16384, platform: 'darwin' },
    modelBytes: 1.7 * 1024 ** 3,
    requestedContextSize: 16384,
    deviceMode: 'auto', gpuLayers: 'auto', splitMode: 'layer', cpuMoe: false, noMmap: false, supportedFlags: FLAGS,
    threadProfile: 'efficiency'
  });
  assert.equal(profile.args[profile.args.indexOf('-t') + 1], '3');
});

test('an explicit cpuThreads override always wins over the thread profile', () => {
  const profile = buildLlamaRuntimeProfile({
    hardware: { gpus: [{}], cpuCores: 8, performanceCores: 6, efficiencyCores: 2, totalRamMiB: 16384, platform: 'darwin' },
    modelBytes: 1.7 * 1024 ** 3,
    requestedContextSize: 16384,
    deviceMode: 'auto', gpuLayers: 'auto', splitMode: 'layer', cpuMoe: false, noMmap: false, supportedFlags: FLAGS,
    threadProfile: 'performance', cpuThreads: 2
  });
  assert.equal(profile.args[profile.args.indexOf('-t') + 1], '2');
});

const { mkdtemp, mkdir, rm, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { findServerExecutable } = require('../build/LocalModelRuntime/LlamaCppInstaller.js');

test('findServerExecutable recovers a nested Vectra llama.cpp install', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vectra-llama-install-'));
  try {
    const bin = join(root, 'b1234', 'bin');
    await mkdir(bin, { recursive: true });
    const executable = join(bin, process.platform === 'win32' ? 'llama-server.exe' : 'llama-server');
    await writeFile(executable, '');
    assert.equal(await findServerExecutable(root, 5), executable);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the installer follows the release marker to the build that actually has binaries', async () => {
  const { findLatestAsset } = require('../build/LocalModelRuntime/LlamaCppInstaller.js');
  const platform = process.platform === 'win32' ? 'win-cpu-x64.zip' : process.platform === 'darwin' ? `macos-${process.arch}.tar.gz` : `ubuntu-${process.arch}.tar.gz`;
  const originalFetch = global.fetch;
  const seen = [];
  global.fetch = async (url) => {
    const target = String(url);
    seen.push(target);
    if (target.endsWith('/releases/latest')) return Response.json({ tag_name: 'v1.1.1', assets: [{ name: 'nightly-tag.txt', browser_download_url: 'https://example.com/nightly-tag.txt' }] });
    if (target === 'https://example.com/nightly-tag.txt') return new Response('b12977\n');
    if (target.endsWith('/releases/tags/b12977')) {
      return Response.json({ tag_name: 'b12977', assets: [
        { name: 'cudart-llama-bin-win-cuda-12.4-x64.zip', browser_download_url: 'https://example.com/cudart', size: 1 },
        { name: `llama-b12977-bin-${platform}`, browser_download_url: 'https://example.com/build', size: 26_000_000 }
      ] });
    }
    throw new Error(`unexpected request ${target}`);
  };
  try {
    const asset = await findLatestAsset(false);
    assert.equal(asset.name, `llama-b12977-bin-${platform}`);
    assert.equal(asset.version, 'b12977');
    assert.equal(asset.downloadUrl, 'https://example.com/build');
    assert.equal(seen.length, 3);
  } finally {
    global.fetch = originalFetch;
  }
});
