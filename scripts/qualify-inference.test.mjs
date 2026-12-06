/**
 * [INPUT]: Uses synthetic SSE bytes and synthetic server task events.
 * [OUTPUT]: Defines parser and cancellation evidence fixtures for node:test.
 * [POS]: Exercises transport boundaries without launching a server or qualifying hardware.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { cancelledSlotRelease } from './qualify-server.mjs';
import { readChatStream } from './qualify-stream.mjs';

const frame = packet => 'data: ' + JSON.stringify(packet) + '\r\n\r\n';
const choice = (delta, finish_reason = null) => frame({ choices: [{ index: 0, delta, finish_reason }] });
const hidden = choice({ reasoning_content: 'fixture reasoning, discard' });
const visible = choice({ content: 'Café' });
const finish = choice({}, 'stop');
const usage = { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11 };
const stats = frame({ choices: [], usage, timings: { predicted_per_second: 12 } });
const done = 'data: [DONE]\r\n\r\n';

async function* chunks(text, size = 7) {
  const bytes = Buffer.from(text);
  for (let i = 0; i < bytes.length; i += size) yield bytes.subarray(i, i + size);
}

test('one-byte chunks split UTF-8, CRLF, JSON and the terminal marker', async () => {
  let notifications = 0;
  const result = await readChatStream(chunks(': keepalive\r\n\r\n' + hidden + visible + finish + stats + done, 1),
    () => { notifications++; });
  assert.equal(notifications, 1);
  assert.deepEqual(result, { transport: 'completed', visible: 'Café', finish: 'stop', usage, tokensPerSecond: 12 });
});

test('accepts LF and multiple events in one chunk', async () => {
  const wire = (visible + choice({}, 'length') + stats + done).replaceAll('\r\n', '\n');
  assert.equal((await readChatStream(chunks(wire, 65536))).finish, 'length');
});

for (const [name, wire] of [
  ['premature EOF', visible],
  ['missing finish reason', visible + done],
  ['missing terminal marker', visible + finish],
  ['hidden-only generation', hidden + finish + done],
  ['duplicate finish', visible + finish + finish + done],
  ['post-terminal data', visible + finish + done + visible],
  ['server error', visible + frame({ error: { message: 'fixture error' } })],
  ['named SSE error', 'event: error\ndata: {}\n\n'],
  ['invalid JSON', 'data: [broken\n\n'],
  ['invalid usage', visible + finish + frame({ choices: [], usage: { ...usage, total_tokens: 0 } }) + done],
  ['tool call', choice({ tool_calls: [{}] })],
  ['unparsed thinking', choice({ content: '<thi' }) + choice({ content: 'nk>fixture' })]
]) {
  test('rejects ' + name, async () => {
    await assert.rejects(readChatStream(chunks(wire)));
  });
}

test('disconnects on first visible delta, skips reasoning and closes the iterator', async () => {
  let closed = false;
  let callbacks = 0;
  async function* stream() {
    try {
      yield Buffer.from(hidden);
      assert.equal(callbacks, 0);
      yield Buffer.from(visible);
      assert.fail('read past the requested disconnect');
    } finally { closed = true; }
  }
  const result = await readChatStream(stream(), () => {
    callbacks++;
    return 'disconnect';
  });
  assert.equal(closed, true);
  assert.equal(callbacks, 1);
  assert.deepEqual(result, { transport: 'disconnected' });
});

test('requires an ordered server cancellation and release of the active task', () => {
  const start = { type: 'start', task: 4, slot: 0 };
  const release = { type: 'release', task: 4, slot: 0 };
  const cancel = { type: 'cancel', task: 4 };
  assert.equal(cancelledSlotRelease([start, cancel, release]), release);
  for (const trace of [[start, release], [start, cancel], [start, release, cancel],
    [start, { ...cancel, task: 5 }, release], [start, cancel, { ...release, slot: 1 }]]) {
    assert.equal(cancelledSlotRelease(trace), undefined);
  }
});
