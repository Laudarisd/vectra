// Beginner guide: Checks that m od el r ec om me nd er.t es t behavior stays correct as the project changes.
const test = require('node:test');
const assert = require('node:assert/strict');
const { effectiveBudgetMiB, recommendCatalogEntries, recommendCatalogTiers, pickBestCatalogEntry, describeHardwareBudget } = require('../build/models/ModelRecommender.js');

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
