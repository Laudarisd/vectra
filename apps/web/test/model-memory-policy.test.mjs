import test from 'node:test';
import assert from 'node:assert/strict';
import { recommendedModelParametersB } from '../server/memory/model-memory-policy.mjs';
import { recommendCatalogEntries } from '../server/services/model-recommender.mjs';
import { CURATED_MODELS } from '../server/services/model-catalog.mjs';

test('16 GB laptop catalog never labels a 7B or 8B model recommended', () => {
  const hardware = { gpus: [{}], cpuCores: 8, performanceCores: 6, totalRamMiB: 16384, platform: 'darwin' };
  assert.equal(recommendedModelParametersB(hardware), 4);
  const recommended = recommendCatalogEntries(hardware, CURATED_MODELS);
  assert.ok(recommended.length > 0);
  assert.ok(recommended.every((entry) => entry.paramCount <= 4));
});
