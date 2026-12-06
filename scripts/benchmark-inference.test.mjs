/**
 * [INPUT]: Uses synthetic benchmark rows and bounded host-memory fixtures.
 * [OUTPUT]: Defines aggregation, percentile, preflight and failed-attempt fixtures for node:test.
 * [POS]: Verifies benchmark output math without launching a server or qualifying hardware.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { aggregateTrials, percentile, resourcePreflight, toCSV } from './benchmark-inference.mjs';

const row = (overrides = {}) => ({
  status: 'passed', phase: 'measured', runType: 'warm', loadMs: null, promptProcessingMs: 2,
  firstVisibleTokenMs: 10, throughputTokensPerSecond: 20, promptTokens: 90, outputTokens: 10,
  actualContextTokens: 100, peakRssKiB: 1000, cancelLatencyMs: null, ...overrides
});

test('percentile uses inclusive interpolation and handles boundaries', () => {
  assert.equal(percentile([], 0.5), null);
  assert.equal(percentile([7], 0), 7);
  assert.equal(percentile([1, 2, 3, 4], 0), 1);
  assert.equal(percentile([1, 2, 3, 4], 0.5), 2.5);
  assert.ok(Math.abs(percentile([1, 2, 3, 4], 0.95) - 3.85) < 1e-12);
  assert.equal(percentile([1, 2, 3, 4], 1), 4);
});

test('aggregation separates process-cold and measured warm samples', () => {
  const summary = aggregateTrials([
    row({ runType: 'cold', loadMs: 500, firstVisibleTokenMs: 80 }),
    row({ runType: 'warm', firstVisibleTokenMs: 10, throughputTokensPerSecond: 20 }),
    row({ runType: 'warm', firstVisibleTokenMs: 20, throughputTokensPerSecond: 30 }),
    row({ runType: 'warm', phase: 'warmup', firstVisibleTokenMs: 100 }),
    row({ status: 'failed', reason: 'OOM', firstVisibleTokenMs: null }),
    row({ status: 'skipped', phase: 'measured', reason: 'preflight rejected' })
  ]);
  assert.deepEqual(summary.sampleCounts, { cold: 1, warm: 2, measured: 3 });
  assert.deepEqual(summary.statusCounts, { passed: 4, failed: 1, skipped: 1 });
  assert.equal(summary.cold.loadMs.median, 500);
  assert.equal(summary.cold.firstVisibleTokenMs.p95, 80);
  assert.equal(summary.warm.firstVisibleTokenMs.median, 15);
  assert.equal(summary.warm.throughputTokensPerSecond.p95, 29.5);
  assert.equal(summary.warm.loadMs.sampleCount, 0);
});

test('failed and skipped attempts stay visible in CSV', () => {
  const rows = [row({ status: 'failed', reason: 'server exited (137)' }),
    row({ status: 'skipped', reason: 'estimated memory exceeds budget' })];
  const csv = toCSV(rows);
  assert.match(csv, /trialId,runType,phase/);
  assert.match(csv, /server exited \(137\)/);
  assert.match(csv, /estimated memory exceeds budget/);
});

test('resource preflight permits the default profile and bounds large experiments', () => {
  assert.equal(resourcePreflight({ context: 4096, backend: 'cpu', modelBytes: 3_000_000_000, memoryBytes: 8_000_000_000 }).allowed, true);
  const skipped = resourcePreflight({ context: 131072, backend: 'metal', modelBytes: 3_000_000_000, memoryBytes: 8_000_000_000, availableBytes: 6_000_000_000 });
  assert.equal(skipped.allowed, false);
  assert.match(skipped.reason, /exceeds/);
});


test('skips larger experiments when the current host has little available memory', () => {
  const result = resourcePreflight({ context: 8192, backend: 'cpu', modelBytes: 3_000_000_000,
    memoryBytes: 32_000_000_000, availableBytes: 500_000_000 });
  assert.equal(result.allowed, false);
  assert.equal(result.budgetBytes, 500_000_000);
});

test('summarizes cancellation separately from throughput trials', () => {
  const result = aggregateTrials([row(), row({ phase: 'cancellation', cancelLatencyMs: 13 })]);
  assert.deepEqual(result.cancellation, {median: 13, p95: 13, sampleCount: 1});
  assert.equal(result.sampleCounts.warm, 1);
});
