/**
 * [INPUT]: Reads operator-supplied local server and model paths plus their pinned revisions.
 * [OUTPUT]: Writes a JSON gate report for one CPU or Metal run and exits nonzero on failure.
 * [POS]: Engineering-only entry point for real offline inference, separate from the desktop app.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { arch, cpus, platform, release, totalmem } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { cancelledSlotRelease, probeModel, reportedVersion, startServer } from './qualify-server.mjs';
import { ProbeError, readChatStream } from './qualify-stream.mjs';

const manifest = JSON.parse(await readFile(new URL('../runtime/gemma-e2b.json', import.meta.url), 'utf8'));
const modelSHA = manifest.files.find(file => file.role === 'text').sha256;
const revision = manifest.runtime.revision;
const context = 4096;
const reserve = 64;
const safety = 16;

function requireGate(condition, message) {
  if (!condition) throw new ProbeError(message);
}
async function digest(path, signal) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
  return hash.digest('hex');
}
const fingerprint = value => createHash('sha256').update(value).digest('hex');

async function generate(session, messages, maxTokens, measurements, cancel = false) {
  const chat = { model: probeModel, messages, chat_template_kwargs: { enable_thinking: false } };
  const { prompt } = await session.json('/apply-template', chat);
  requireGate(typeof prompt === 'string' && messages.every(m => prompt.includes(m.content.trim())),
    'template did not render the complete conversation');
  const { tokens } = await session.json('/tokenize', { content: prompt, add_special: true, parse_special: true });
  requireGate(Array.isArray(tokens) && tokens.length > 0 && tokens.every(Number.isSafeInteger), 'invalid tokenizer result');
  Object.assign(measurements, { renderedPromptSha256: fingerprint(prompt), promptTokens: tokens.length,
    reservedOutputTokens: maxTokens, safetyMarginTokens: safety });
  requireGate(tokens.length + maxTokens + safety <= context, 'tokenized prompt exceeds reserved context');

  const start = performance.now();
  const response = await session.open('/v1/chat/completions', { ...chat, temperature: 0, seed: 42,
    stream: true, stream_options: { include_usage: true }, max_tokens: maxTokens, ignore_eos: cancel });
  try {
    requireGate(response.statusCode === 200, 'chat returned HTTP ' + response.statusCode);
    requireGate(response.headers['content-type']?.startsWith('text/event-stream'), 'chat did not return SSE');
    const result = await readChatStream(response, () => {
      measurements.timeToFirstVisibleMs = performance.now() - start;
      if (cancel) {
        measurements.transportDisconnectRequested = true;
        measurements.disconnectedAtMs = performance.now();
        return 'disconnect';
      }
    });
    measurements.transport = result.transport;
    if (cancel) {
      requireGate(result.transport === 'disconnected', 'stream finished before cancellation');
      return;
    }
    requireGate(result.usage?.prompt_tokens === tokens.length, 'server usage differs from rendered prompt token count');
    requireGate(result.usage.completion_tokens <= maxTokens, 'output exceeded reservation');
    Object.assign(measurements, { visibleOutput: result.visible, usage: result.usage, finishReason: result.finish,
      tokensPerSecond: result.tokensPerSecond, throughputMethod: result.tokensPerSecond == null
        ? 'unavailable: server omitted generation timing' : 'server timings.predicted_per_second' });
    return result.visible;
  } finally { response.destroy(); }
}

async function exercise(session, report) {
  const unauth = await session.open('/tokenize', { content: 'probe' }, { auth: false });
  unauth.destroy();
  requireGate(unauth.statusCode === 401, 'server accepted unauthenticated request or returned unexpected status');
  const props = await session.json('/props');
  requireGate(props.build_info === 'b12359-' + report.runtime.reportedCommit, 'loaded server build differs from executable');
  requireGate(props.total_slots === 1 && props.default_generation_settings?.n_ctx === context, 'slot count or context mismatch');
  session.verifyBackend();
  requireGate(typeof props.chat_template === 'string' && props.chat_template.trim(), 'missing model template');
  report.templateSha256 = fingerprint(props.chat_template);
  report.slotContextTokens = props.default_generation_settings.n_ctx;
  report.stopToken = { source: '/props eos_token', text: props.eos_token || null, tokenIds: null };
  if (props.eos_token) {
    const { tokens } = await session.json('/tokenize', { content: props.eos_token, add_special: false, parse_special: true });
    report.stopToken.tokenIds = tokens;
  } else report.stopToken.reason = 'No EOS token reported';
  const messages = [{ role: 'user', content: 'Which planet is called the Red Planet? Answer in one sentence.' }];
  report.stage = 'first streamed turn';
  const answer = await generate(session, messages, reserve, report.turns.first = {});
  report.stage = 'multi-turn stream';
  messages.push({ role: 'assistant', content: answer }, { role: 'user', content: 'Spell the name of that planet in capital letters.' });
  await generate(session, messages, reserve, report.turns.followup = {});

  report.stage = 'near-capacity context';
  const prefix = ' amber';
  const longMessages = [{ role: 'user', content: '' }];
  for (let words = context - reserve - safety; words > 0;) {
    longMessages[0].content = prefix.repeat(words) + ' Answer with one color.';
    const rendered = await session.json('/apply-template', { messages: longMessages, chat_template_kwargs: { enable_thinking: false } });
    const { tokens } = await session.json('/tokenize', { content: rendered.prompt, add_special: true, parse_special: true });
    const excess = tokens.length + reserve + safety - context;
    if (excess <= 0) {
      requireGate(tokens.length >= context * 0.9, 'context fixture did not exercise the selected profile');
      break;
    }
    requireGate(excess < words, 'context fixture cannot fit with output reservation');
    words -= excess;
  }
  await generate(session, longMessages, reserve, report.turns.nearCapacity = {});
  report.stage = 'compute cancellation';
  const cursor = session.events.length;
  const cancel = report.cancellation = { computeStopped: false, slotReused: false };
  await generate(session, [{ role: 'user', content: 'List the numbers from one through five hundred in words, one number per line.' }],
    512, cancel, true);
  const releaseEvent = await session.waitFor(() => cancelledSlotRelease(session.events.slice(cursor)),
    10000, 'disconnect observed without a matching server cancellation and slot release');
  requireGate(!releaseEvent.truncated && releaseEvent.tokens < cancel.promptTokens + cancel.reservedOutputTokens - 1,
    'slot reached truncation or output limit before cancellation');
  const slots = await session.json('/slots');
  requireGate(slots.length === 1 && slots[0].id === 0 && slots[0].is_processing === false, 'cancelled slot still busy');
  Object.assign(cancel, { computeStopped: true, taskId: releaseEvent.task, releasedSlot: 0,
    tokensAtRelease: releaseEvent.tokens, method: 'task start, server cancel, matching slot release, idle /slots',
    releaseAfterDisconnectMs: releaseEvent.time - cancel.disconnectedAtMs });
  delete cancel.disconnectedAtMs;
  report.stage = 'slot reuse';
  const reuseCursor = session.events.length;
  await generate(session, [{ role: 'user', content: 'Name one primary color.' }], reserve, report.turns.reuse = {});
  await session.waitFor(() => session.events.slice(reuseCursor).some(e =>
    e.type === 'release' && e.slot === 0 && e.task !== releaseEvent.task), 2000, 'slot reuse not observed');
  cancel.slotReused = true;
}

async function main() {
  const { values: args } = parseArgs({ options: {
    inputs: { type: 'string' }, backend: { type: 'string' }, output: { type: 'string' }
  } });
  requireGate(args.inputs && args.output, 'specify --inputs FILE --backend cpu|metal --output FILE');
  const output = resolve(args.output);
  const inputPath = resolve(args.inputs);
  const target = await realpath(output).catch(() => output);
  requireGate(target !== await realpath(inputPath).catch(() => inputPath), 'output would replace inputs');
  const report = { schemaVersion: 1, status: 'failed', stage: 'inputs', backend: args.backend,
    startedAt: new Date().toISOString(), host: { platform: platform(), release: release(), arch: arch(),
      cpu: cpus()[0]?.model, logicalCPUs: cpus().length, ramBytes: totalmem() },
    contextRequestedTokens: context, maxCompletedContextExercisedTokens: null, turns: {} };
  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(10 * 60 * 1000)]);
  const interrupt = () => abort.abort(new ProbeError('interrupted by signal'));
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  signals.forEach(name => process.on(name, interrupt));
  let session;
  let safeOutput = true;
  try {
    requireGate(['cpu', 'metal'].includes(args.backend), 'backend must be cpu or metal');
    requireGate((await stat(inputPath)).size <= 16384, 'input manifest too large');
    const input = JSON.parse(await readFile(inputPath, { encoding: 'utf8', signal }));
    for (const path of [input.server, input.model]) {
      requireGate(typeof path === 'string' && isAbsolute(path), 'server and model must be absolute paths');
      if (target === await realpath(path).catch(() => path)) {
        safeOutput = false;
        throw new ProbeError('output would replace a qualification input');
      }
      requireGate((await stat(path)).isFile(), 'server and model must be regular files');
    }
    requireGate(input.runtimeRevision === revision && input.modelSha256 === modelSHA,
      'manifest does not match runtime and model pins');
    report.stage = 'model integrity';
    report.modelSha256 = await digest(input.model, signal);
    requireGate(report.modelSha256 === modelSHA, 'local model SHA-256 mismatch');
    report.stage = 'runtime identity';
    const version = await reportedVersion(input.server, signal);
    requireGate(version?.[0] === '12359' && version[1].length >= 9 && revision.startsWith(version[1]),
      'executable version does not report pinned build and commit');
    report.runtime = { revision, build: 12359, reportedCommit: version[1], executableSha256: await digest(input.server, signal) };
    report.stage = 'server startup';
    session = startServer({ ...input, context, key: randomBytes(32).toString('hex'), backend: args.backend, signal, report });
    await session.ready();
    requireGate(report.load, 'model-loaded diagnostic missing');
    report.stage = 'server configuration';
    await exercise(session, report);
    signal.throwIfAborted();
    report.status = 'passed';
    report.stage = 'complete';
  } catch (error) {
    report.failure = signal.aborted ? 'probe interrupted or deadline exceeded' : error instanceof ProbeError
      ? error.message : 'operation failed (' + (/^[A-Z_0-9]+$/.test(error.code) ? error.code : error.name) + ')';
    process.exitCode = 1;
  } finally {
    await session?.stop();
    if (signal.aborted) {
      report.status = 'failed';
      report.failure = 'probe interrupted or deadline exceeded';
      process.exitCode = 1;
    }
    const completed = Object.values(report.turns).flatMap(turn => turn.usage ? [turn.usage.total_tokens] : []);
    if (completed.length) report.maxCompletedContextExercisedTokens = Math.max(...completed);
    report.finishedAt = new Date().toISOString();
    if (safeOutput) {
      const temp = output + '.' + randomBytes(12).toString('hex') + '.tmp';
      try {
        await writeFile(temp, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
        await rename(temp, output);
      } finally { await rm(temp, { force: true }); }
    }
    signals.forEach(name => process.off(name, interrupt));
    if (report.status === 'failed') process.stderr.write(report.stage + ': ' + report.failure + '\n');
  }
}

main().catch(error => {
  process.stderr.write((error instanceof ProbeError ? error.message : 'Qualification arguments or output file unavailable') + '\n');
  process.exitCode = 1;
});
