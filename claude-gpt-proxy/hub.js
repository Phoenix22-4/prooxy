#!/usr/bin/env node
'use strict';
/*
 * v6 hub: one address for Claude Code, one engine (claude-gpt-proxy.js) per provider behind it.
 * Pick a provider with the model name:  /model <provider>/<model>. Any other name goes to the default provider.
 * Each engine is its own process, so a slow, rate-limited or crashed provider cannot stall the others.
 */
const http = require('http'), fs = require('fs'), path = require('path'), { spawn } = require('child_process');
const { configFileToRead, dataFile, logDir } = require('./proxy-paths');

const PORT = parseInt(process.env.PROXY_PORT || '8787', 10), HOST = process.env.PROXY_HOST || '127.0.0.1';
const DEFAULT = 'default';
let config;
try { config = JSON.parse(fs.readFileSync(configFileToRead(), 'utf8')); } catch (e) { console.error(`ERROR: cannot read ${configFileToRead()} (${e.code || 'invalid JSON'})`); process.exit(2); }
const { providers: extra = {}, ...base } = config;
const engines = new Map();
let stopping = false;

const freePort = () => new Promise((resolve) => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

function engineEnv(name, own) {
  // The default provider keeps using your real config, so "model", "refresh" and learned sizes behave as before.
  if (name === DEFAULT) return { ...process.env, PROXY_CONFIG: configFileToRead(), PROXY_OPEN_UI: '0', PROXY_SYNC_SETTINGS: '0' };
  const dir = path.join(path.dirname(configFileToRead()), 'engines', name);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'proxy.config.json');
  // keys, models and limits belong to one provider and are never inherited from another
  const { baseUrl, apiKey, apiKeys, model, smallModel, models, aliases, slots, fallbackModels, modelLimits, prices, api, port, ...shared } = base;
  const merged = { ...shared, ...own };
  fs.writeFileSync(file, JSON.stringify(merged, null, 2), { mode: 0o600 });
  try { fs.copyFileSync(dataFile('behavior.md'), path.join(dir, 'behavior.md')); } catch (_) { /* built-in text is used */ }
  const env = { ...process.env, PROXY_CONFIG: file, PROXY_OPEN_UI: '0', PROXY_SYNC_SETTINGS: '0' };
  for (const k of Object.keys(env)) if (/^(CCP_(BASE_URL|API_KEY|MODEL)|(ANTHROPIC|OPENAI|UPSTREAM)_)/.test(k)) delete env[k];
  return env;
}

async function launch(name, own) {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(__dirname, 'claude-gpt-proxy.js')], { env: { ...engineEnv(name, own), PROXY_PORT: String(port), PROXY_HOST: '127.0.0.1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const e = { name, port, child, up: false, model: (name === DEFAULT ? base : own).model || '', restarts: engines.get(name)?.restarts || 0 };
  engines.set(name, e);
  const print = (chunk) => String(chunk).split('\n').filter((l) => /^\d\d:\d\d:\d\d|^ERROR/.test(l)).forEach((l) => console.log(`[${name}] ${l}`));
  child.stdout.on('data', print); child.stderr.on('data', print);
  child.on('exit', (code) => {
    e.up = false;
    if (stopping) return;
    console.log(`[hub] provider "${name}" stopped (exit ${code})${code !== 2 && e.restarts < 3 ? ' - restarting it' : ' - fix its settings and restart the proxy'}`);
    if (code !== 2 && e.restarts < 3) { e.restarts++; setTimeout(() => launch(name, own), 1000); }   // 2 = bad settings: restarting cannot help
  });
  for (let i = 0; i < 100 && child.exitCode === null; i++) {
    if (await ask(e, '/health')) { e.up = true; return; }
    await new Promise((r) => setTimeout(r, 100));
  }
}

function ask(e, p) {
  return new Promise((resolve) => {
    const r = http.get({ host: '127.0.0.1', port: e.port, path: p, timeout: 60000 }, (res) => { let t = ''; res.on('data', (x) => (t += x)); res.on('end', () => resolve(res.statusCode === 200 ? t : null)); });
    r.on('error', () => resolve(null)); r.on('timeout', () => r.destroy());
  });
}

function route(model) {
  const m = String(model || ''), cut = m.indexOf('/');
  const name = cut > 0 ? m.slice(0, cut) : '';
  return name && name !== DEFAULT && Object.prototype.hasOwnProperty.call(extra, name) ? { engine: engines.get(name), model: m.slice(cut + 1) } : { engine: engines.get(DEFAULT), model: m };
}

const fail = (res, status, message) => { if (res.headersSent) return res.end(); res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ type: 'error', error: { type: status === 403 ? 'permission_error' : 'api_error', message } })); };
const isLocal = (req) => /^(::1|127\.|::ffff:127\.)/.test(req.socket.remoteAddress || '');

function forward(req, res, engine, body) {
  if (!engine || !engine.up) return fail(res, 503, `provider "${engine?.name}" is not running - see the proxy window`);
  const headers = { ...req.headers, host: `127.0.0.1:${engine.port}` };
  if (headers.origin) { if (![`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`].includes(headers.origin)) return fail(res, 403, 'cross-site request refused'); headers.origin = `http://127.0.0.1:${engine.port}`; }
  if (body !== undefined) { headers['content-length'] = Buffer.byteLength(body); delete headers['transfer-encoding']; }
  const up = http.request({ host: '127.0.0.1', port: engine.port, method: req.method, path: req.url, headers }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
  up.on('error', (e) => fail(res, 502, `provider "${engine.name}": ${e.message}`));
  res.on('close', () => { if (!res.writableEnded) up.destroy(); });
  if (body !== undefined) up.end(body); else req.pipe(up);
}

const read = (req) => new Promise((resolve, reject) => { const c = []; req.on('data', (x) => c.push(x)); req.on('end', () => resolve(Buffer.concat(c).toString('utf8'))); req.on('error', reject); });
const providerList = () => [...engines.values()].map((e) => ({ name: e.name, model: e.model, up: e.up }));

function quit() { stopping = true; for (const e of engines.values()) e.child.kill(); setTimeout(() => process.exit(0), 200); }

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x'), p = url.pathname;
    if (/^\/(admin|api|ui)(\/|$)/.test(p) && !isLocal(req)) return fail(res, 403, 'local only');
    if (p === '/v1/messages' || p === '/v1/messages/count_tokens') {
      const body = JSON.parse((await read(req)) || '{}'), to = route(body.model);
      return forward(req, res, to.engine, JSON.stringify({ ...body, model: to.model }));
    }
    if (p.startsWith('/admin/')) {
      const cmd = decodeURIComponent(p.slice(7)).split(' ')[0];
      if (cmd === 'quit' || cmd === 'exit') { res.end('Stopping...\n'); return quit(); }
      if (cmd === 'providers') return res.end(providerList().map((x) => `${x.up ? 'up  ' : 'DOWN'}  ${x.name.padEnd(16)} ${x.model}`).join('\n') + '\n');
      if (['status', 'context', 'cost', 'requests', 'chats', 'logs', 'models', 'compact', 'refresh', 'cancel'].includes(cmd)) {
        const out = await Promise.all([...engines.values()].map(async (e) => `== ${e.name} ==\n${(e.up && await ask(e, req.url)) || 'not running'}`));
        return res.end(out.join('\n') + '\n');
      }
    }
    if (p === '/api/state') {
      const main = engines.get(DEFAULT), text = main?.up && await ask(main, '/api/state');
      if (!text) return fail(res, 503, 'default provider is not running');
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ...JSON.parse(text), providers: providerList() }));
    }
    return forward(req, res, engines.get(DEFAULT));
  } catch (e) { fail(res, 400, e.message); }
});
server.requestTimeout = 0; server.keepAliveTimeout = 65000; server.headersTimeout = 66000;
server.on('error', (e) => { console.error('ERROR: ' + (e.code === 'EADDRINUSE' ? `port ${PORT} is already in use` : e.message)); for (const x of engines.values()) x.child.kill(); process.exit(2); });
process.on('SIGINT', quit); process.on('SIGTERM', quit);

(async () => {
  const bad = Object.keys(extra).filter((n) => !/^[a-z0-9_-]+$/i.test(n) || n === DEFAULT);
  if (bad.length) { console.error(`ERROR: bad provider name: ${bad.join(', ')} (use letters, digits, - or _)`); process.exit(2); }
  await Promise.all([launch(DEFAULT, base), ...Object.entries(extra).map(([n, o]) => launch(n, o))]);
  server.listen(PORT, HOST, () => {
    console.log(`\n  CLAUDE CODE PROXY v6 - hub on http://127.0.0.1:${PORT}   dashboard: /ui`);
    for (const x of providerList()) console.log(`  ${x.up ? 'up  ' : 'DOWN'}  ${x.name.padEnd(16)} ${x.model}${x.name === DEFAULT ? '' : `   use:  /model ${x.name}/${x.model}`}`);
    console.log(`  Engine logs are below and in ${logDir}\n`);
  });
})();
