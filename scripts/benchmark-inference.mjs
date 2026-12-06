/**
 * [INPUT]: Reads a provisioned qualification manifest and starts its authenticated local server.
 * [OUTPUT]: Writes benchmark-summary.json and benchmark-raw.csv with real streaming measurements.
 * [POS]: Engineering benchmark entry point for fixed synthetic workloads and bounded context trials.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { arch, cpus, platform, release, totalmem } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { cancelledSlotRelease, probeModel, reportedVersion, startServer } from './qualify-server.mjs';
import { ProbeError, readChatStream } from './qualify-stream.mjs';

export const CONTEXT_PROFILES = Object.freeze([4096, 8192, 16384, 32768, 65536, 131072]);
const DEFAULT_CONTEXT = 4096;
const DEFAULT_WARMUPS = 3;
const DEFAULT_TRIALS = 5;
const DEFAULT_DEADLINE_MS = 10 * 60 * 1000;
const OUTPUT_RESERVE = 64;
const SAFETY_MARGIN = 16;
const MAX_WARMUPS = 20;
const MAX_TRIALS = 100;
const MAX_DEADLINE_MS = 60 * 60 * 1000;
const manifest = JSON.parse(await readFile(new URL('../runtime/gemma-e2b.json', import.meta.url), 'utf8'));
const modelSHA = manifest.files.find(file => file.role === 'text')?.sha256;
const revision = manifest.runtime.revision;

export function percentile(values, probability) {
  if (!values.length) return null;
  const ordered = values.filter(Number.isFinite).slice().sort((a, b) => a - b);
  if (!ordered.length) return null;
  const position = (ordered.length - 1) * probability;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return ordered[lower];
  return ordered[lower] + (ordered[upper] - ordered[lower]) * (position - lower);
}

function metricSummary(rows, key) {
  const values = rows.map(row => row[key]).filter(value => Number.isFinite(value));
  return { median: percentile(values, 0.5), p95: percentile(values, 0.95), sampleCount: values.length };
}

export function aggregateTrials(rows) {
  const measured = rows.filter(row => row.status === 'passed' && row.phase === 'measured');
  const cold = measured.filter(row => row.runType === 'cold');
  const warm = measured.filter(row => row.runType === 'warm');
  const metrics = ['loadMs', 'promptProcessingMs', 'firstVisibleTokenMs', 'throughputTokensPerSecond',
    'promptTokens', 'outputTokens', 'actualContextTokens', 'peakRssKiB', 'promptEvaluatedTokens'];
  const summarize = group => Object.fromEntries(metrics.map(metric => [metric, metricSummary(group, metric)]));
  return {
    sampleCounts: { cold: cold.length, warm: warm.length, measured: measured.length },
    statusCounts: rows.reduce((counts, row) => {
      counts[row.status] = (counts[row.status] ?? 0) + 1;
      return counts;
    }, {}),
    cancellation: metricSummary(rows.filter(row => row.phase === 'cancellation' && row.status === 'passed'), 'cancelLatencyMs'),
    cold: summarize(cold),
    warm: summarize(warm)
  };
}

export function resourcePreflight({ context, backend, modelBytes, memoryBytes = totalmem(), availableBytes = process.availableMemory() }) {
  const estimatedBytes = modelBytes + context * 128 * 1024;
  const physicalBudget = Math.floor(memoryBytes * 0.75);
  // Experimental sizes must fit the OS-reported available memory before any model is mapped.
  const budgetBytes = context > DEFAULT_CONTEXT ? Math.min(physicalBudget, availableBytes) : physicalBudget;
  const allowed = estimatedBytes <= budgetBytes;
  return {
    allowed,
    backend,
    context,
    estimatedBytes,
    budgetBytes,
    availableBytes,
    estimateMethod: "model bytes plus 128 KiB per context token",
    reason: allowed ? null : `estimated memory ${estimatedBytes} exceeds preflight memory budget ${budgetBytes}`
  };
}

function requireGate(condition, message) {
  if (!condition) throw new ProbeError(message);
}

async function digest(path, signal) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
  return hash.digest('hex');
}

const fingerprint = value => createHash('sha256').update(value).digest('hex');

function csvCell(value) {
  if (value == null) return '';
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function toCSV(rows) {
  const columns = [
    'trialId', 'runType', 'phase', 'workload', 'status', 'reason', 'backend', 'contextRequestedTokens',
    'actualContextTokens', 'promptTokens', 'promptEvaluatedTokens', 'outputTokens', 'rssSamples', 'loadMs', 'promptProcessingMs',
    'firstVisibleTokenMs', 'throughputTokensPerSecond', 'throughputMethod', 'peakRssKiB',
    'cancelRequested', 'serverCancellationConfirmed', 'cancelLatencyMs', 'modelSha256', 'runtimeRevision'
  ];
  return [columns.join(','), ...rows.map(row => columns.map(column => csvCell(row[column])).join(','))].join('\n') + '\n';
}

function baseRow({ trialId, runType, phase, workload, backend, context, modelSha256, runtimeRevision }) {
  return {
    trialId, runType, phase, workload, status: 'skipped', reason: null, backend,
    contextRequestedTokens: context, actualContextTokens: null, promptTokens: null, outputTokens: null,
    loadMs: null, promptProcessingMs: null, firstVisibleTokenMs: null, throughputTokensPerSecond: null,
    throughputMethod: null, peakRssKiB: null, cancelRequested: false, serverCancellationConfirmed: null,
    cancelLatencyMs: null, modelSha256, runtimeRevision
  };
}

async function applyTemplate(session, messages) {
  const rendered = await session.json('/apply-template', {
    model: probeModel, messages, chat_template_kwargs: { enable_thinking: false }
  });
  requireGate(typeof rendered.prompt === 'string' && messages.every(message => rendered.prompt.includes(message.content.trim())),
    'template did not render the complete benchmark workload');
  const tokenized = await session.json('/tokenize', {
    content: rendered.prompt, add_special: true, parse_special: true
  });
  requireGate(Array.isArray(tokenized.tokens) && tokenized.tokens.length > 0 && tokenized.tokens.every(Number.isSafeInteger),
    'invalid tokenizer result');
  return { prompt: rendered.prompt, promptTokens: tokenized.tokens.length };
}

async function buildWorkload(session, context) {
  const messages = [{ role: 'user', content: 'Qevu deterministic inference benchmark. Return one concise sentence. amber' }];
  let words = Math.max(1, context - OUTPUT_RESERVE - SAFETY_MARGIN);
  for (;;) {
    messages[0].content = 'Qevu deterministic inference benchmark. Return one concise sentence.' + ' amber'.repeat(words);
    const rendered = await applyTemplate(session, messages);
    const excess = rendered.promptTokens + OUTPUT_RESERVE + SAFETY_MARGIN - context;
    if (excess <= 0) {
      requireGate(rendered.promptTokens >= Math.min(context * 0.9, context - OUTPUT_RESERVE - SAFETY_MARGIN),
        'benchmark workload did not exercise the selected context');
      return { messages: structuredClone(messages), ...rendered };
    }
    requireGate(excess < words, 'benchmark workload cannot fit the selected context');
    words -= excess;
  }
}

async function requestCompletion(session, workload, row, signal, { cancel = false } = {}) {
  signal.throwIfAborted();
  const body = {
    model: probeModel, chat_template_kwargs: { enable_thinking: false }, cache_prompt: false, messages: workload.messages, temperature: 0, seed: 42,
    stream: true, stream_options: { include_usage: true }, max_tokens: OUTPUT_RESERVE,
    ignore_eos: cancel
  };
  const started = performance.now();
  let firstVisible = null;
  let timings = null;
  const finishPhase = session.beginResourcePhase();
  let response;
  try {
    response = await session.open('/v1/chat/completions', body);
    requireGate(response.statusCode === 200, 'chat returned HTTP ' + response.statusCode);
    requireGate(response.headers['content-type']?.startsWith('text/event-stream'), 'chat did not return SSE');
    const result = await readChatStream(response, () => {
      if (firstVisible == null) firstVisible = performance.now() - started;
      if (cancel) {
        row.cancelRequested = true;
        row.firstVisibleTokenMs = firstVisible;
        row.promptTokens = workload.promptTokens;
        row._disconnectAt = performance.now();
        return 'disconnect';
      }
    }, packet => {
      if (packet.timings && typeof packet.timings === 'object') timings = packet.timings;
    });
    if (cancel) {
      requireGate(result.transport === 'disconnected', 'stream finished before cancellation');
      return result;
    }
    requireGate(result.usage?.prompt_tokens === workload.promptTokens, 'server usage differs from rendered prompt token count');
    requireGate(result.usage.completion_tokens <= OUTPUT_RESERVE, 'output exceeded reservation');
    row.status = 'passed';
    row.actualContextTokens = result.usage.total_tokens;
    row.promptTokens = result.usage.prompt_tokens;
    row.outputTokens = result.usage.completion_tokens;
    row.promptEvaluatedTokens = Number.isSafeInteger(timings?.prompt_n) ? timings.prompt_n : null;
    row.promptProcessingMs = Number.isFinite(timings?.prompt_ms) ? timings.prompt_ms : null;
    row.firstVisibleTokenMs = firstVisible;
    row.throughputTokensPerSecond = result.tokensPerSecond;
    row.throughputMethod = result.tokensPerSecond === null ? null : 'server timings.predicted_per_second';
    return result;
  } finally {
    response?.destroy();
    const { resident } = finishPhase();
    row.rssSamples = resident.samples;
    row.peakRssKiB = resident.peakBytes == null ? null : Math.ceil(resident.peakBytes / 1024);
  }
}

function markUnstarted(rows, next, count, runType, phase, workload, options, reason) {
  for (let index = next; index < count; index++) {
    const row = baseRow({ trialId: rows.length + 1, runType, phase, workload, ...options });
    row.reason = reason;
    rows.push(row);
  }
}

async function cancellationTrial(session, rows, workload, options, signal) {
  const row = baseRow({ trialId: rows.length + 1, runType: 'warm', phase: 'cancellation', workload: workload.name, ...options });
  const cursor = session.events.length;
  try {
    await requestCompletion(session, workload, row, signal, { cancel: true });
    const release = await session.waitFor(() => cancelledSlotRelease(session.events.slice(cursor)), 10000,
      'disconnect observed without matching server cancellation and slot release');
    const slots = await session.json('/slots');
    requireGate(Array.isArray(slots) && slots.length === 1 && slots[0].is_processing === false, 'slot still busy after cancellation');
    row.status = 'passed';
    row.actualContextTokens = release.tokens;
    row.serverCancellationConfirmed = true;
    row.cancelLatencyMs = release.time - row._disconnectAt;
    row.reason = null;
  } catch (error) {
    row.status = 'failed';
    row.serverCancellationConfirmed = false;
    row.reason = error instanceof ProbeError ? error.message : 'operation failed';
  } finally {
    delete row._disconnectAt;
    rows.push(row);
  }
}

async function writeOutput(directory, summary, rows) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const files = [
    ['benchmark-summary.json', JSON.stringify(summary, null, 2) + '\n'],
    ['benchmark-raw.csv', toCSV(rows)]
  ];
  for (const [name, contents] of files) {
    const target = resolve(directory, name);
    const temporary = target + '.' + randomBytes(12).toString('hex') + '.tmp';
    try {
      await writeFile(temporary, contents, { flag: 'wx', mode: 0o600 });
      await rename(temporary, target);
    } finally { await rm(temporary, { force: true }); }
  }
}

function parseConfiguration() {
  const { values } = parseArgs({ options: {
    inputs: { type: 'string' }, backend: { type: 'string' }, output: { type: 'string' }, context: { type: 'string' },
    warmups: { type: 'string', default: String(DEFAULT_WARMUPS) }, trials: { type: 'string', default: String(DEFAULT_TRIALS) },
    'deadline-ms': { type: 'string', default: String(DEFAULT_DEADLINE_MS) }
  } });
  requireGate(values.inputs && values.backend && values.output,
    'specify --inputs FILE --backend cpu|metal --output DIRECTORY [--context 4096|8192|16384|32768|65536|131072]');
  const context = values.context == null ? DEFAULT_CONTEXT : Number(values.context);
  const warmups = Number(values.warmups);
  const trials = Number(values.trials);
  const deadlineMs = Number(values['deadline-ms']);
  requireGate(['cpu', 'metal'].includes(values.backend), 'backend must be cpu or metal');
  requireGate(CONTEXT_PROFILES.includes(context), 'context must be one of the documented bounded profiles');
  requireGate(Number.isInteger(warmups) && warmups >= 0 && warmups <= MAX_WARMUPS, 'warmups must be an integer from 0 through 20');
  requireGate(Number.isInteger(trials) && trials >= 5 && trials <= MAX_TRIALS, 'trials must be an integer from 5 through 100');
  requireGate(Number.isInteger(deadlineMs) && deadlineMs >= 1000 && deadlineMs <= MAX_DEADLINE_MS,
    'deadline-ms must be an integer from 1000 through 3600000');
  return { inputs: resolve(values.inputs), backend: values.backend, output: resolve(values.output), context, warmups, trials, deadlineMs };
}

async function main() {
  const config = parseConfiguration();
  const input = JSON.parse(await readFile(config.inputs, { encoding: 'utf8' }));
  const outputReal = await realpath(config.output).catch(() => config.output);
  const inputReal = await realpath(config.inputs).catch(() => config.inputs);
  const inputPaths = [inputReal, ...await Promise.all([input.model, input.server].filter(p => typeof p === 'string')
    .map(async p => realpath(p).catch(() => resolve(p))))];
  for (const name of ['benchmark-summary.json', 'benchmark-raw.csv']) {
    const target = resolve(outputReal, name);
    requireGate(!inputPaths.includes(await realpath(target).catch(() => target)), 'output would replace a benchmark input');
  }
  requireGate(!inputPaths.includes(outputReal), 'output would replace inputs');
  const report = {
    schemaVersion: 1, status: 'failed', startedAt: new Date().toISOString(), backend: config.backend,
    contextRequestedTokens: config.context, host: { platform: platform(), release: release(), arch: arch(),
      cpu: cpus()[0]?.model, logicalCPUs: cpus().length, ramBytes: totalmem() },
    modelSha256: null, runtimeRevision: revision,
    cli: { warmups: config.warmups, trials: config.trials, deadlineMs: config.deadlineMs }, rows: []
  };
  const rows = report.rows;
  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(config.deadlineMs)]);
  const interrupt = () => abort.abort(new ProbeError('interrupted by signal'));
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  signals.forEach(name => process.on(name, interrupt));
  let session;
  try {
    requireGate(typeof input.server === 'string' && typeof input.model === 'string', 'manifest must provide server and model paths');
    for (const path of [input.server, input.model]) {
      requireGate(isAbsolute(path), 'server and model must be absolute paths');
      requireGate(outputReal !== await realpath(path).catch(() => path), 'output would replace a benchmark input');
      requireGate((await stat(path)).isFile(), 'server and model must be regular files');
    }
    requireGate(input.runtimeRevision === revision && input.modelSha256 === modelSHA, 'manifest does not match runtime and model pins');
    const modelBytes = (await stat(input.model)).size;
    requireGate(modelBytes > 0, 'model file is empty');
    report.preflight = resourcePreflight({ context: config.context, backend: config.backend, modelBytes });
    const options = { backend: config.backend, context: config.context, modelSha256: null, runtimeRevision: revision };
    const workloadName = 'near-capacity-fixed-synthetic';
    if (!report.preflight.allowed) {
      for (const phase of ['cold', 'warmup', 'measured']) {
        const count = phase === 'cold' ? 1 : phase === 'warmup' ? config.warmups : config.trials;
        markUnstarted(rows, 0, count, phase === 'cold' ? 'cold' : 'warm', phase === 'cold' ? 'measured' : phase, workloadName, options,
          report.preflight.reason);
      }
      report.status = 'skipped';
      report.failure = report.preflight.reason;
      return;
    }
    report.modelSha256 = await digest(input.model, signal);
    requireGate(report.modelSha256 === modelSHA, 'local model SHA-256 mismatch');
    options.modelSha256 = report.modelSha256;
    const version = await reportedVersion(input.server, signal);
    requireGate(version?.[0] === '12359' && version[1].length >= 9 && revision.startsWith(version[1]),
      'executable version does not report pinned build and commit');
    report.runtime = { revision, build: 12359, reportedCommit: version[1], executableSha256: await digest(input.server, signal) };
    session = startServer({ ...input, context: config.context, key: randomBytes(32).toString('hex'),
      backend: config.backend, signal, report });
    await session.ready();
    requireGate(report.load, 'model-loaded diagnostic missing');
    session.verifyBackend();
    const props = await session.json('/props');
    requireGate(props.total_slots === 1 && props.default_generation_settings?.n_ctx === config.context,
      'slot count or context mismatch');
    report.templateSha256 = fingerprint(props.chat_template ?? '');
    requireGate(typeof props.chat_template === 'string' && props.chat_template.trim(), 'missing model template');
    const finishIdle = session.beginResourcePhase();
    try { await sleep(3000, undefined, { signal }); } finally { report.idle = finishIdle(); }
    const workload = { name: workloadName, ...(await buildWorkload(session, config.context)) };
    const trialOptions = { ...options };
    const cold = baseRow({ trialId: rows.length + 1, runType: 'cold', phase: 'measured', workload: workload.name, ...trialOptions });
    cold.loadMs = report.load.milliseconds;
    try {
      await requestCompletion(session, workload, cold, signal);
    } catch (error) {
      cold.status = 'failed';
      cold.reason = error instanceof ProbeError ? error.message : 'operation failed';
    }
    rows.push(cold);
    for (let index = 0; index < config.warmups; index++) {
      const row = baseRow({ trialId: rows.length + 1, runType: 'warm', phase: 'warmup', workload: workload.name, ...trialOptions });
      row.reason = 'warmup discarded from summaries';
      try { await requestCompletion(session, workload, row, signal); }
      catch (error) { row.status = 'failed'; row.reason = error instanceof ProbeError ? error.message : 'operation failed'; }
      rows.push(row);
    }
    for (let index = 0; index < config.trials; index++) {
      const row = baseRow({ trialId: rows.length + 1, runType: 'warm', phase: 'measured', workload: workload.name, ...trialOptions });
      try { await requestCompletion(session, workload, row, signal); }
      catch (error) { row.status = 'failed'; row.reason = error instanceof ProbeError ? error.message : 'operation failed'; }
      rows.push(row);
    }
    await cancellationTrial(session, rows, workload, trialOptions, signal);
    report.status = rows.some(row => row.status === 'failed') ? 'failed' : 'passed';
  } catch (error) {
    report.failure = signal.aborted ? 'benchmark interrupted or deadline exceeded' : error instanceof ProbeError
      ? error.message : 'operation failed (' + (/^[A-Z_0-9]+$/.test(error.code) ? error.code : error.name) + ')';
    report.status = 'failed';
    if (!rows.length) {
      const workload = 'near-capacity-fixed-synthetic';
      const reason = report.failure;
      const options = { backend: config.backend, context: config.context, modelSha256: report.modelSha256, runtimeRevision: revision };
      markUnstarted(rows, 0, 1, 'cold', 'measured', workload, options, reason);
      markUnstarted(rows, 0, config.warmups, 'warm', 'warmup', workload, options, reason);
      markUnstarted(rows, 0, config.trials, 'warm', 'measured', workload, options, reason);
    }
  } finally {
    await session?.stop();
    if (signal.aborted) { report.status = 'failed'; report.failure = 'benchmark interrupted or deadline exceeded'; }

    report.summary = aggregateTrials(rows);
    report.finishedAt = new Date().toISOString();
    const summaryDocument = { ...report };
    delete summaryDocument.rows;
    await writeOutput(config.output, summaryDocument, rows);
    signals.forEach(name => process.off(name, interrupt));
    if (report.status === 'failed') {
      process.exitCode = 1;
      process.stderr.write((report.failure ?? rows.find(row => row.status === 'failed')?.reason ?? 'benchmark failed') + '\n');
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    process.stderr.write((error instanceof ProbeError ? error.message : 'Benchmark arguments or output unavailable') + '\n');
    process.exitCode = 1;
  });
}
