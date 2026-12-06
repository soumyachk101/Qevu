/**
 * [INPUT]: Starts a verified local llama-server and reads its startup and slot diagnostics.
 * [OUTPUT]: Exports a private server session, bounded requests and backend evidence.
 * [POS]: Owns process cleanup and OS measurements for the engineering probe.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { execFile, spawn } from 'node:child_process';
import { request } from 'node:http';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { join } from 'node:path';
import { ProbeError } from './qualify-stream.mjs';

const execute = promisify(execFile);
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  /^(PATH|HOME|SystemRoot|WINDIR|TEMP|TMPDIR|TMP|USERPROFILE|LOCALAPPDATA)$/i.test(name)));

export async function reportedVersion(server, signal) {
  const result = await execute(server, ['--version'], {
    env, signal, timeout: 15000, killSignal: 'SIGKILL', maxBuffer: 65536, windowsHide: true
  });
  return /(?:^|\n)version: [^\r\n]*\(build (\d+), commit ([a-f0-9]+)\)\s*(?:\n|$)/m
    .exec(result.stdout + '\n' + result.stderr)?.slice(1);
}

async function sampleRSS(pid, signal) {
  const options = { signal, timeout: 2000, killSignal: 'SIGKILL', maxBuffer: 65536, windowsHide: true };
  if (process.platform === 'win32') {
    const result = await execute(join(process.env.SystemRoot, 'System32', 'tasklist.exe'),
      ['/FI', 'PID eq ' + pid, '/FO', 'CSV', '/NH'], options);
    const fields = result.stdout.trim().split('","');
    if (fields[1] !== String(pid) || !/K"\s*$/i.test(fields.at(-1))) return;
    return Number(fields.at(-1).replace(/[^\d]/g, ''));
  }
  const result = await execute('/bin/ps', ['-o', 'rss=', '-p', String(pid)], options);
  return Number(result.stdout.trim());
}

export function cancelledSlotRelease(trace) {
  const index = trace.findIndex(e => e.type === 'cancel');
  if (index < 0) return;
  const task = trace[index].task;
  if (!trace.slice(0, index).some(e => e.type === 'start' && e.task === task && e.slot === 0)) return;
  return trace.slice(index + 1).find(e => e.type === 'release' && e.task === task && e.slot === 0);
}

export function startServer({ server, model, backend, key, signal, context, report }) {
  const gpu = backend === 'metal';
  const args = ['--model', model, '--alias', 'qevu-probe', '--host', '127.0.0.1', '--port', '0',
    '--verbosity', '4', '--offline', '--no-ui', '--no-agent', '--no-ui-mcp-proxy', '--no-mmproj', '--parallel', '1',
    '--ctx-size', String(context), '--slots', '--reasoning', 'off', '--reasoning-format', 'deepseek',
    '--jinja', '--cache-ram', '0', '--no-context-shift', '--fit', 'off', '--perf', '--log-colors', 'off',
    '--device', gpu ? 'MTL0' : 'none', '--n-gpu-layers', gpu ? '99' : '0'];
  if (!gpu) args.push('--no-kv-offload', '--no-op-offload');
  signal.throwIfAborted();
  const started = performance.now();
  const child = spawn(server, args, {
    env: { ...env, LLAMA_API_KEY: key }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
  });
  const ended = new AbortController();
  const sessionSignal = AbortSignal.any([ended.signal, signal]);
  let port;
  let loading;
  const events = [];
  const evidence = report.backendEvidence = { deviceArgument: gpu ? 'MTL0' : 'none', modelBuffersMiB: {} };
  const memory = report.memory = {
    sampledPeakRSS: { value: null, unit: 'KiB', samples: 0, method: process.platform === 'win32'
      ? 'Maximum tasklist working set sampled at approximately 500 ms intervals'
      : 'Maximum ps rss sampled at approximately 500 ms intervals' },
    peakDeviceMemory: { value: null, reason: 'No process-wide GPU high-water mark exposed by server' }
  };
  const sampler = (async () => {
    while (child.pid && !sessionSignal.aborted) {
      try {
        const value = await sampleRSS(child.pid, sessionSignal);
        if (Number.isFinite(value) && value > 0) {
          memory.sampledPeakRSS.value = Math.max(memory.sampledPeakRSS.value ?? 0, value);
          memory.sampledPeakRSS.samples++;
        }
      } catch { /* Sampling is optional on hosts without a process counter. */ }
      await sleep(500, null, { signal: sessionSignal }).catch(() => {});
    }
  })();

  function line(s) {
    const address = /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(s);
    if (address) port = Number(address[1]);
    if (/\bloading model '/.test(s)) loading = performance.now();
    if (/\bmodel loaded\s*$/.test(s)) report.load = {
      milliseconds: performance.now() - (loading ?? started),
      method: loading == null ? 'spawn to model-loaded diagnostic, including warmup'
        : 'server loading-model to model-loaded diagnostics, including warmup'
    };
    const stop = /:\s*(EOS|EOT|EOG) token\s*=\s*(\d+) '/.exec(s);
    if (stop) {
      report.stopTokenIdsFromLog ??= {};
      const ids = report.stopTokenIdsFromLog[stop[1]] ??= [];
      if (ids.length < 64 && !ids.includes(+stop[2])) ids.push(+stop[2]);
    }
    const buffer = /:\s*([\w.-]+) model buffer size\s*=\s*([\d.]+) MiB/.exec(s);
    if (buffer && Number(buffer[2]) > 0) {
      evidence.modelBuffersMiB[buffer[1]] = (evidence.modelBuffersMiB[buffer[1]] ?? 0) + Number(buffer[2]);
    }
    const layers = /offloaded (\d+)\/(\d+) layers to GPU/.exec(s);
    if (layers) evidence.layers = { offloaded: +layers[1], total: +layers[2] };
    const slot = /id\s+(\d+)\s*\| task (\d+) \| (processing task|stop processing: n_tokens = (\d+), truncated = (\d+))/.exec(s);
    const cancel = /cancel task, id_task = (\d+)/.exec(s);
    if (events.length >= 128) return;
    if (slot) events.push({ type: slot[4] ? 'release' : 'start', slot: +slot[1], task: +slot[2],
      tokens: Number(slot[4]), truncated: Number(slot[5]), time: performance.now() });
    if (cancel) events.push({ type: 'cancel', task: +cancel[1], time: performance.now() });
  }
  for (const pipe of [child.stdout, child.stderr]) {
    let tail = '';
    pipe.setEncoding('utf8');
    pipe.on('data', chunk => {
      const lines = (tail + chunk).split('\n');
      tail = lines.pop().slice(-8192);
      lines.forEach(line);
    });
  }
  const closed = new Promise(resolve => {
    child.on('error', () => ended.abort(new ProbeError('server process error')));
    child.once('close', (code, sig) => {
      ended.abort(new ProbeError('server exited (' + (code ?? sig) + ')'));
      resolve();
    });
  });

  async function waitFor(read, timeout, message) {
    const deadline = performance.now() + timeout;
    for (;;) {
      sessionSignal.throwIfAborted();
      const value = read();
      if (value) return value;
      if (performance.now() >= deadline) throw new ProbeError(message);
      await sleep(20, null, { signal: sessionSignal });
    }
  }
  function open(path, body, { auth = true } = {}) {
    const headers = auth ? { Authorization: 'Bearer ' + key } : {};
    if (body) headers['Content-Type'] = 'application/json';
    return new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path, method: body ? 'POST' : 'GET',
        headers, agent: false, signal: AbortSignal.any([sessionSignal, AbortSignal.timeout(120000)]) }, resolve);
      req.on('error', reject);
      req.end(body && JSON.stringify(body));
    });
  }
  async function json(path, body) {
    const res = await open(path, body);
    try {
      if (res.statusCode !== 200) throw new ProbeError(path + ' returned HTTP ' + res.statusCode);
      const parts = [];
      let size = 0;
      for await (const chunk of res) {
        size += chunk.length;
        if (size > 1024 * 1024) throw new ProbeError(path + ' response too large');
        parts.push(chunk);
      }
      return JSON.parse(Buffer.concat(parts).toString('utf8'));
    } finally { res.destroy(); }
  }
  return {
    waitFor, open, json, events, ready: () => waitFor(() => port, 180000, 'server startup timed out'),
    verifyBackend() {
      const buffers = Object.keys(evidence.modelBuffersMiB);
      const metal = buffers.some(name => /^(MTL\d|Metal)/i.test(name));
      const valid = gpu ? metal && evidence.layers?.offloaded > 0
        : buffers.length && buffers.every(name => /^(CPU|AMX|BLAS)/i.test(name)) && !evidence.layers?.offloaded;
      if (!valid) throw new ProbeError('model buffer placement or offloaded layers did not confirm ' + backend);
    },
    async stop() {
      if (child.exitCode === null && child.signalCode === null && child.pid) child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 1500);
      try { await closed; await sampler; } finally { clearTimeout(timer); }
      if (!memory.sampledPeakRSS.samples) memory.sampledPeakRSS.reason = 'Process RSS counter unavailable';
    }
  };
}
