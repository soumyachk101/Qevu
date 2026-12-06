/**
 * [INPUT]: Reads one spawned process ID through platform process counters and
 * receives an optional abort signal and clock for bounded sampling.
 * [OUTPUT]: Exports process-resource readers, conversion parsers, and a
 * cancellable bounded sampler with timestamped samples and summaries.
 * [POS]: Owns platform-specific CPU, resident/working-set, and high-water
 * counter interpretation for qualification probes. It never reads a process
 * tree or attributes GPU memory to a process.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';

const execute = promisify(execFile);
export const RESOURCE_SAMPLE_INTERVAL_MS = 500;
export const RESOURCE_COMMAND_TIMEOUT_MS = 2000;
export const RESOURCE_SAMPLE_LIMIT = 512;

const number = value => {
  if (value == null || String(value).trim() === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
};

export function parseMacProcessOutput(output) {
  const fields = String(output).trim().split(/\s+/);
  if (fields.length < 2) return;
  const residentKiB = number(fields[0]);
  const cpuTimeMs = parseCpuTime(fields[1]);
  if (residentKiB === null && cpuTimeMs === null) return;
  return {
    residentBytes: residentKiB === null ? null : residentKiB * 1024,
    residentSource: 'ps rss',
    residentUnit: 'bytes',
    cpuTimeMs,
    cpuTimeSource: 'ps time',
    cpuTimeUnit: 'ms',
    highWaterResidentBytes: null,
    highWaterSource: 'unavailable: ps exposes current RSS only',
  };
}

function parseCpuTime(value) {
  const text = String(value).trim();
  const parts = text.split('-');
  let days = 0;
  const clock = parts.at(-1);
  if (parts.length === 2) {
    days = number(parts[0]);
    if (days === null) return null;
  } else if (parts.length !== 1) return null;
  const fields = clock.split(':');
  if (fields.length === 2) fields.unshift('0');
  if (fields.length !== 3) return null;
  const hours = number(fields[0]);
  const minutes = number(fields[1]);
  const seconds = number(fields[2]);
  if (hours === null || minutes === null || seconds === null || minutes >= 60 || seconds >= 60) return null;
  return Math.round((((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000);
}

export function parseWindowsProcessOutput(output) {
  const fields = String(output).trim().split('|');
  if (fields.length !== 3) return;
  const residentBytes = number(fields[0]);
  const highWaterResidentBytes = number(fields[1]);
  const cpuTimeMs = number(fields[2]);
  if (residentBytes === null && highWaterResidentBytes === null && cpuTimeMs === null) return;
  return {
    residentBytes,
    residentSource: 'System.Diagnostics.Process.WorkingSet64',
    residentUnit: 'bytes',
    cpuTimeMs,
    cpuTimeSource: 'System.Diagnostics.Process.TotalProcessorTime',
    cpuTimeUnit: 'ms',
    highWaterResidentBytes,
    highWaterSource: highWaterResidentBytes === null
      ? 'unavailable: process exited or counter unavailable'
      : 'System.Diagnostics.Process.PeakWorkingSet64',
  };
}

function pidValue(pid) {
  const value = Number(pid);
  if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError('process ID must be a positive integer');
  return String(value);
}

function commandOptions(signal) {
  return {
    signal,
    timeout: RESOURCE_COMMAND_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    maxBuffer: 4096,
    windowsHide: true,
  };
}

export async function readProcessResources(pid, { platform = process.platform, signal, executeFile = execute } = {}) {
  const id = pidValue(pid);
  if (platform === 'win32') {
    const script = "$p=Get-Process -Id " + id + " -ErrorAction Stop; [Console]::WriteLine(\"$($p.WorkingSet64)|$($p.PeakWorkingSet64)|$([int64]$p.TotalProcessorTime.TotalMilliseconds)\")";
    const result = await executeFile('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script,
    ], commandOptions(signal));
    return parseWindowsProcessOutput(result.stdout);
  }
  if (platform === 'darwin') {
    const result = await executeFile('/bin/ps', ['-o', 'rss=', '-o', 'time=', '-p', id], commandOptions(signal));
    return parseMacProcessOutput(result.stdout);
  }
  return;
}

function isoTimestamp(clock) {
  const value = clock();
  return new Date(value).toISOString();
}

export function createProcessResourceSampler({
  pid,
  signal,
  intervalMs = RESOURCE_SAMPLE_INTERVAL_MS,
  maxSamples = RESOURCE_SAMPLE_LIMIT,
  sample = readProcessResources,
  clock = Date.now,
} = {}) {
  const child = new AbortController();
  const combined = signal ? AbortSignal.any([child.signal, signal]) : child.signal;
  const samples = [];
  let running;
  let stopped = false;
  let phase;

  function counters() {
    return { count: 0, residentCount: 0, peak: null, highWater: null, first: null, last: null,
      firstCpu: null, lastCpu: null, cpuCount: 0, residentSource: null, cpuSource: null, highWaterSource: null };
  }
  const lifetime = counters();

  function record(stats, item) {
    stats.count++;
    stats.first ??= item.timestamp;
    stats.last = item.timestamp;
    if (Number.isFinite(item.residentBytes)) {
      stats.residentCount++;
      stats.peak = Math.max(stats.peak ?? 0, item.residentBytes);
      stats.residentSource = item.residentSource;
    }
    if (Number.isFinite(item.highWaterResidentBytes)) {
      stats.highWater = Math.max(stats.highWater ?? 0, item.highWaterResidentBytes);
      stats.highWaterSource = item.highWaterSource;
    }
    if (Number.isFinite(item.cpuTimeMs)) {
      stats.cpuCount++;
      stats.firstCpu ??= item.cpuTimeMs;
      stats.lastCpu = item.cpuTimeMs;
      stats.cpuSource = item.cpuTimeSource;
    }
  }

  function summarize(stats) {
    return {
      sampleCount: stats.count,
      resident: { peakBytes: stats.peak, samples: stats.residentCount, unit: 'bytes', source: stats.residentSource ?? 'unavailable' },
      cpu: { firstTimeMs: stats.firstCpu, lastTimeMs: stats.lastCpu,
        deltaMs: stats.cpuCount >= 2 ? stats.lastCpu - stats.firstCpu : null, unit: 'ms', source: stats.cpuSource ?? 'unavailable' },
      phase: { startedAt: stats.first, endedAt: stats.last,
        durationMs: stats.count >= 2 ? Math.max(0, Date.parse(stats.last) - Date.parse(stats.first)) : null },
      highWaterResident: { peakBytes: stats.highWater, unit: 'bytes', source: stats.highWaterSource ?? 'unavailable' },
    };
  }

  function beginPhase() {
    if (phase) throw new Error('overlapping process measurement intervals');
    const current = phase = counters();
    return () => {
      if (phase === current) phase = undefined;
      return summarize(current);
    };
  }

  async function collect() {
    while (!combined.aborted) {
      try {
        const value = await sample(pid, { signal: combined });
        if (value) {
          const item = { timestamp: isoTimestamp(clock), ...value };
          if (samples.length < maxSamples) samples.push(item);
          record(lifetime, item);
          if (phase) record(phase, item);
        }
      } catch {
        // A process can exit between the sample command and its response.
        // Missing counters are represented by the final unavailable summary.
      }
      if (combined.aborted) break;
      await sleep(intervalMs, undefined, { signal: combined }).catch(() => {});
    }
  }

  function start() {
    if (!running) running = collect();
    return running;
  }

  async function stop() {
    if (!stopped) {
      stopped = true;
      child.abort();
    }
    await running;
  }

  function report() {
    return {
      intervalMs, maxSamples, droppedSamples: lifetime.count - samples.length,
      samples: samples.slice(), ...summarize(lifetime),
      gpuMemory: {
        value: null,
        unit: 'bytes',
        source: 'unavailable: no process-attributable GPU counter',
      },
    };
  }

  return { start, stop, report, beginPhase };
}
