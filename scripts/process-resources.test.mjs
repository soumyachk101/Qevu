/**
 * [INPUT]: Uses deterministic platform-counter text and an injected sampler.
 * [OUTPUT]: Defines conversion, unavailable-counter, and sampler-cleanup fixtures.
 * [POS]: Verifies process resource measurement without launching a server.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createProcessResourceSampler, parseMacProcessOutput, parseWindowsProcessOutput } from './process-resources.mjs';

test('converts macOS RSS KiB and elapsed CPU time to bytes and milliseconds', () => {
  assert.deepEqual(parseMacProcessOutput(' 2048 1:02:03.50\n'), {
    residentBytes: 2097152,
    residentSource: 'ps rss',
    residentUnit: 'bytes',
    cpuTimeMs: 3723500,
    cpuTimeSource: 'ps time',
    cpuTimeUnit: 'ms',
    highWaterResidentBytes: null,
    highWaterSource: 'unavailable: ps exposes current RSS only',
  });
  assert.equal(parseMacProcessOutput('not-a-counter'), undefined);
});

test('converts Windows working set and genuine peak counter', () => {
  const result = parseWindowsProcessOutput('1048576|2097152|1250\r\n');
  assert.equal(result.residentBytes, 1048576);
  assert.equal(result.highWaterResidentBytes, 2097152);
  assert.equal(result.cpuTimeMs, 1250);
  assert.equal(parseWindowsProcessOutput('||||'), undefined);
});

test('records unavailable values and bounded cleanup deterministically', async () => {
  let calls = 0;
  let aborted = false;
  let entered;
  const enteredPromise = new Promise(resolve => { entered = resolve; });
  const sampler = createProcessResourceSampler({
    pid: 42,
    intervalMs: 1,
    maxSamples: 1,
    clock: () => 0,
    sample: async (_pid, { signal }) => {
      calls++;
      entered();
      signal.addEventListener('abort', () => { aborted = true; }, { once: true });
      return calls === 1 ? {
        residentBytes: null,
        residentSource: 'fixture unavailable',
        cpuTimeMs: null,
        cpuTimeSource: 'fixture unavailable',
        highWaterResidentBytes: null,
        highWaterSource: 'fixture unavailable',
      } : undefined;
    },
  });
  sampler.start();
  await enteredPromise;
  await sampler.stop();
  const report = sampler.report();
  assert.equal(aborted, true);
  assert.equal(report.sampleCount, 1);
  assert.equal(report.resident.peakBytes, null);
  assert.equal(report.highWaterResident.peakBytes, null);
  assert.equal(report.gpuMemory.value, null);
});


test('counts peak RSS and CPU time after the raw-sample buffer fills', async () => {
  let count = 0;
  let complete;
  const sampled = new Promise(resolve => { complete = resolve; });
  const sampler = createProcessResourceSampler({ pid: 42, intervalMs: 1, maxSamples: 1,
    sample: async () => {
      count += 1;
      if (count === 3) setImmediate(complete);
      return { residentBytes: count * 10, residentSource: 'fixture', cpuTimeMs: count, cpuTimeSource: 'fixture' };
    } });
  const endPhase = sampler.beginPhase();
  sampler.start();
  await sampled;
  await sampler.stop();
  const totals = sampler.report();
  assert.equal(totals.samples.length, 1);
  assert.ok(totals.droppedSamples >= 2);
  assert.equal(totals.resident.peakBytes, count * 10);
  assert.equal(endPhase().cpu.deltaMs, count - 1);
  assert.equal(sampler.beginPhase()().resident.peakBytes, null);
});
