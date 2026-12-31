'use strict';
/** Response helpers: capture an engine's answer, hold back an early error so another provider can answer, and write a finished text reply. */
const { EventEmitter } = require('events');
const { genId, sendError } = require('./shared');

/** Stands in for the HTTP response while an engine runs; keeps what it wrote so the hub can read it. */
class CaptureRes extends EventEmitter {
  constructor() { super(); this.chunks = []; this.statusCode = 200; this.headers = {}; this.headersSent = false; this.writableEnded = false; this.destroyed = false; }
  writeHead(s, h) { this.statusCode = s; this.headers = h || {}; this.headersSent = true; return this; }
  setHeader() {}
  write(c) { this.headersSent = true; this.chunks.push(String(c)); return true; }
  end(c) { if (c) this.chunks.push(String(c)); this.writableEnded = true; this.emit('close'); }
  text() { return this.chunks.join(''); }
}

function parseSse(raw) {
  const events = [];
  for (const block of String(raw).split(/\n\n+/)) {
    let ev = '', data = '';
    for (const line of block.split('\n')) { if (line.startsWith('event:')) ev = line.slice(6).trim(); else if (line.startsWith('data:')) data += line.slice(5).trim(); }
    if (!data) continue; try { events.push({ event: ev, data: JSON.parse(data) }); } catch (_) { /* not json */ }
  }
  return events;
}
/** Text, usage and any error from a captured streaming answer. */
function readCaptured(cap) {
  const raw = cap.text();
  if (cap.statusCode >= 400 && !/^event:/m.test(raw)) { let m = raw; try { m = JSON.parse(raw).error.message; } catch (_) { /* plain text */ } return { ok: false, status: cap.statusCode, error: String(m).slice(0, 300), text: '' }; }
  let text = '', usage = null, err = '', stop = '';
  for (const { event, data } of parseSse(raw)) {
    if (event === 'error' || data.type === 'error') err = (data.error && data.error.message) || 'error';
    else if (data.type === 'content_block_delta' && data.delta && data.delta.type === 'text_delta') text += data.delta.text;
    else if (data.type === 'message_delta') { usage = data.usage || usage; stop = (data.delta && data.delta.stop_reason) || stop; }
  }
  return { ok: !err && !!text.trim(), status: err ? 502 : 200, error: err, text, usage, stop };
}

/**
 * Forwards to the real response, except that an error which arrives BEFORE any content (429, 5xx ...) is kept back:
 * the hub can then hand the same request to a fallback provider and the client never sees the failure.
 */
class GuardRes {
  constructor(real, carry) { this.real = real; this.failed = null; this.__messageStarted = carry ? carry.__messageStarted : false; this.contentSent = carry ? carry.contentSent : false; this.hold = false; this.errBody = ''; this.errStatus = 0; this.__carryModel = carry ? carry.__model : undefined; }
  get headersSent() { return this.real.headersSent; }
  get writableEnded() { return this.real.writableEnded; }
  get destroyed() { return this.real.destroyed; }
  get statusCode() { return this.real.statusCode; }
  set statusCode(v) { if (!this.hold) this.real.statusCode = v; }
  get headers() { return this.real.headers || {}; }
  on(...a) { return this.real.on(...a); }
  once(...a) { return this.real.once(...a); }
  off(...a) { return this.real.off(...a); }
  removeListener(...a) { return this.real.removeListener(...a); }
  setHeader(...a) { return this.real.setHeader(...a); }
  writeHead(s, h) { if (!this.real.headersSent && (s === 429 || s === 408 || s >= 500)) { this.hold = true; this.errStatus = s; return this; } return this.real.writeHead(s, h); }
  write(c) {
    if (this.hold) { this.errBody += c; return true; }
    const s = String(c);
    if (/^event: error/.test(s) && !this.contentSent) { const m = /"message":"((?:[^"\\]|\\.)*)"/.exec(s); this.hold = true; this.errStatus = /overloaded|rate/i.test(s) ? 529 : 502; this.errBody = m ? JSON.stringify({ error: { message: JSON.parse('"' + m[1] + '"') } }) : s; return true; }
    if (s.includes('event: content_block_start')) this.contentSent = true;
    return this.real.write(c);
  }
  end(c) {
    if (this.hold) { if (c) this.errBody += c; let m = this.errBody; try { m = JSON.parse(this.errBody).error.message; } catch (_) { /* text */ } this.failed = { status: this.errStatus || 502, message: String(m || 'provider error').slice(0, 400) }; return; }
    return this.real.end(c);
  }
  flushError() { if (this.failed) sendError(this.real, this.failed.status, this.failed.message); }
}

/** Writes a finished text answer in Anthropic's message format (streamed in pieces, or one JSON message). */
function sendTextMessage(res, wantsStream, model, text, usage, started) {
  const u = { input_tokens: (usage && usage.input_tokens) || 0, output_tokens: (usage && usage.output_tokens) || Math.ceil(text.length / 3.7), cache_read_input_tokens: (usage && usage.cache_read_input_tokens) || 0, cache_creation_input_tokens: 0 };
  const id = genId('msg_');
  if (!wantsStream) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ id, type: 'message', role: 'assistant', model, content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null, usage: u })); }
  if (!res.headersSent) res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  const w = (ev, d) => res.write(`event: ${ev}\ndata: ${JSON.stringify(d)}\n\n`);
  if (!started) w('message_start', { type: 'message_start', message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { ...u, output_tokens: 1 } } });
  w('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  for (let i = 0; i < text.length; i += 700) w('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: text.slice(i, i + 700) } });
  w('content_block_stop', { type: 'content_block_stop', index: 0 });
  w('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: u });
  w('message_stop', { type: 'message_stop' });
  res.end();
}

module.exports = { CaptureRes, GuardRes, readCaptured, sendTextMessage, parseSse };
