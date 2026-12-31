'use strict';
/** Things every part of the proxy shares: logging, ids, small HTTP helpers. */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { logDir: LOGDIR } = require('../proxy-paths');

const stamp = () => new Date().toTimeString().slice(0, 8);
const RING = [];   // last log lines, replayed by the "logs" command and shown on the dashboard
let logDirOk = false, logN = 0;
function fileAppend(name, text, rotate) {   // never throws: a full disk or a locked file must not stop the proxy
  try {
    if (!logDirOk) { fs.mkdirSync(LOGDIR, { recursive: true }); logDirOk = true; }
    const f = path.join(LOGDIR, name);
    if (rotate && ++logN % 40 === 1) { try { if (fs.statSync(f).size > 2 * 1024 * 1024) fs.renameSync(f, f + '.old'); } catch (_) { /* no file yet */ } }
    fs.appendFileSync(f, text + '\n');
  } catch (_) { /* ignore */ }
}
const logL = (tag, text) => {
  const line = `${stamp()}  ${tag.padEnd(6)} ${text}`;
  RING.push(line); if (RING.length > 400) RING.shift();
  console.log(line);
  fileAppend('proxy.log', `${new Date().toISOString().slice(0, 10)} ${line}`, true);
};
const info = (t) => logL('INFO', t), warn = (t) => logL('WARN', t);
const genId = (p) => p + crypto.randomBytes(12).toString('hex');
const sleep = (ms, signal) => new Promise((resolve) => {
  const t = setTimeout(done, ms);
  function done() { clearTimeout(t); if (signal) signal.removeEventListener('abort', done); resolve(); }
  if (signal) { if (signal.aborted) return done(); signal.addEventListener('abort', done, { once: true }); }
});
const errType = (s) => ({ 400: 'invalid_request_error', 401: 'authentication_error', 403: 'permission_error', 404: 'not_found_error', 413: 'request_too_large', 429: 'rate_limit_error', 529: 'overloaded_error' }[s] || 'api_error');
const sendJson = (res, st, obj) => { res.writeHead(st, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
const sendError = (res, st, message) => {
  if (res.headersSent) { try { res.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: st >= 500 || st === 429 ? 'overloaded_error' : errType(st), message } })}\n\n`); res.end(); } catch (_) { /* closed */ } return; }
  sendJson(res, st, { type: 'error', error: { type: errType(st), message } });
};
const readBody = (req) => new Promise((resolve, reject) => { const c = []; req.on('data', (x) => c.push(x)); req.on('end', () => resolve(Buffer.concat(c).toString('utf8'))); req.on('error', reject); });
const stripAnsi = (x) => String(x).replace(/\x1b\[[0-9;]*m/g, '');
const isLocal = (req) => /^(::1|127\.|::ffff:127\.)/.test(req.socket.remoteAddress || '');

module.exports = { stamp, RING, fileAppend, logL, info, warn, genId, sleep, errType, sendJson, sendError, readBody, stripAnsi, isLocal, LOGDIR };
