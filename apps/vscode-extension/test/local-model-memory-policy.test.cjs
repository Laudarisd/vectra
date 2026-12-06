const test = require('node:test');
const assert = require('node:assert/strict');
const { planLocalModelMemory, recommendedModelParametersB } = require('../build/memory/LocalModelMemoryPolicy.js');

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
