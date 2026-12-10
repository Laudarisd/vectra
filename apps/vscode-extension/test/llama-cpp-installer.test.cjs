// Beginner guide: Checks that llama cpp installer behavior stays correct as the project changes.
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, mkdir, rm, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { findServerExecutable } = require('../build/runtime/llama/LlamaCppInstaller.js');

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
  const { findLatestAsset } = require('../build/runtime/llama/LlamaCppInstaller.js');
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
