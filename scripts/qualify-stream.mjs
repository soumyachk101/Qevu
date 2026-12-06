/**
 * [INPUT]: Consumes byte chunks from the pinned server's OpenAI chat event stream.
 * [OUTPUT]: Exports readChatStream and ProbeError for the offline probe and fixtures, with optional packet observation.
 * [POS]: Separates transport termination, visible deltas and model completion evidence.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
export class ProbeError extends Error {}

export async function readChatStream(body, onVisible = () => {}, onPacket = () => {}) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pending = '';
  let bytes = 0;
  let visible = '';
  let finish = null;
  let done = false;
  let usage = null;
  let tokensPerSecond = null;

  function event(frame) {
    const lines = frame.split(/\r?\n/);
    const data = lines.filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).replace(/^ /, '')).join('\n');
    if (lines.includes('event: error')) throw new ProbeError('server stream error');
    if (!data) return;
    if (done) throw new ProbeError('data after terminal marker');
    if (data === '[DONE]') {
      if (!finish || !visible.trim()) throw new ProbeError('incomplete generation');
      done = true;
      return;
    }
    let packet;
    try { packet = JSON.parse(data); }
    catch { throw new ProbeError('malformed stream event'); }
    if (packet?.error || !Array.isArray(packet?.choices) || packet.choices.length > 1) {
      throw new ProbeError('invalid or error stream event');
    }
    onPacket(packet);
    const choice = packet.choices[0];
    if (choice) {
      if (finish || choice.index !== 0 || !choice.delta || choice.delta.tool_calls) {
        throw new ProbeError('unexpected stream choice');
      }
      if (choice.finish_reason != null) {
        if (!['stop', 'length'].includes(choice.finish_reason)) throw new ProbeError('unexpected finish reason');
        finish = choice.finish_reason;
      }
      const delta = choice.delta.content;
      if (delta != null && typeof delta !== 'string') throw new ProbeError('invalid visible delta');
      if (delta) {
        const firstVisible = !visible.trim() && Boolean(delta.trim());
        visible += delta;
        if (visible.length > 8192) throw new ProbeError('visible output too large');
        if (/<(?:think|channel)>|<\|channel\|>/i.test(visible)) throw new ProbeError('unexpected reasoning marker');
        if (firstVisible && onVisible() === 'disconnect') {
          if (finish) throw new ProbeError('generation finished before disconnect');
          return 'disconnected';
        }
      }
    }
    if (packet.usage) {
      const { prompt_tokens, completion_tokens, total_tokens } = packet.usage;
      if (![prompt_tokens, completion_tokens, total_tokens].every(n => Number.isSafeInteger(n) && n > 0)
          || total_tokens !== prompt_tokens + completion_tokens) throw new ProbeError('invalid usage');
      usage = { prompt_tokens, completion_tokens, total_tokens };
    }
    const rate = packet.timings?.predicted_per_second;
    if (Number.isFinite(rate) && rate > 0) tokensPerSecond = rate;
  }

  for await (const chunk of body) {
    bytes += chunk.byteLength;
    if (bytes > 1024 * 1024) throw new ProbeError('stream too large');
    pending += decoder.decode(chunk, { stream: true });
    let separator;
    while ((separator = /\r?\n\r?\n/.exec(pending))) {
      const frame = pending.slice(0, separator.index);
      pending = pending.slice(separator.index + separator[0].length);
      if (event(frame) === 'disconnected') return { transport: 'disconnected' };
    }
    if (pending.length > 65536) throw new ProbeError('stream frame too large');
  }
  pending += decoder.decode();
  if (!done || pending.trim()) throw new ProbeError('stream ended without complete terminal sequence');
  return { transport: 'completed', visible, finish, usage, tokensPerSecond };
}
