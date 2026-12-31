#!/usr/bin/env node
'use strict';
/*
 * claude-gpt-proxy  v6.0
 * Local middleman: Claude Code (Anthropic Messages API)  <->  any provider (OpenAI Responses, OpenAI Chat Completions, Anthropic Messages).
 * Claude Code talks to http://127.0.0.1:8787 as if it were Anthropic. The hub picks the provider for each request from proxy.config.json
 * (explicit routes - no guessing from model names) and one engine per provider does the translating, queueing and retrying.
 * Node 18+, no npm packages.  Settings: proxy.config.json  (see README.md and proxy.config.json.example)
 */
const http = require('http');
const readline = require('readline');
const fs = require('fs');
const path = require('path');
const shared = require('./lib/shared');
const prov = require('./lib/providers');
const createEngine = require('./lib/engine');
const createPassthrough = require('./lib/passthrough');
const { configFile: CONFIG_FILE, configFileToRead, dataFile } = require('./proxy-paths');
const comp = require('./lib/compaction');
const adaptive = require('./lib/adaptive');
const { CaptureRes, GuardRes, readCaptured, sendTextMessage } = require('./lib/capture');
const { stamp, RING, fileAppend, logL, info, warn, genId, sleep, stripAnsi, isLocal, sendJson, sendError, readBody, LOGDIR } = shared;

const VERSION = '6.0';
const REV = 1;
const START = Date.now();
const PORT = parseInt(process.env.PROXY_PORT || '8787', 10);
const HOST = process.env.PROXY_HOST || '127.0.0.1';

/* ================= providers and engines ================= */
const engines = new Map();   // name -> engine
const disabled = [];         // providers that could not start: { name, reason }
let providers = [], rawConf = {}, selected = '';   // selected = provider that console commands act on
const G = { stamp, RING, fileAppend, logL, genId, sleep, stripAnsi, VERSION, REV, PORT, HOST, LOGDIR, dataFile, CONFIG_FILE, providerConf: prov.providerConf, sendError, multi: () => engines.size + disabled.length > 1, banner: () => banner(), shutdown: (c) => shutdown(c) };

function loadEngines(first) {
  rawConf = prov.readConfigFile();
  providers = prov.buildProviders(rawConf);
  loadHubSettings();
  disabled.length = 0;
  const keep = new Set();
  for (const P of providers) {
    keep.add(P.name);
    const old = engines.get(P.name);
    if (old) { Object.assign(old.P, P); try { old.command('refresh'); } catch (e) { warn(`provider ${P.name}: ${e.message}`); } continue; }
    try { const e = (P.format === 'anthropic' ? createPassthrough : createEngine)(P, G); engines.set(P.name, e); }
    catch (e) { const why = e.message + (P.keyNotes && P.keyNotes.length ? ' (' + P.keyNotes.join('; ') + ')' : ''); if (first && P.legacy) { console.error('ERROR: ' + why); process.exit(2); } disabled.push({ name: P.name, reason: why }); warn(`provider ${P.name} is OFF: ${why}`); }
  }
  for (const [n, e] of [...engines]) if (!keep.has(n)) { e.destroy(); engines.delete(n); }
  if (!engines.size) { console.error('ERROR: no provider could start.\n' + disabled.map((d) => `  ${d.name}: ${d.reason}`).join('\n') + '\nAdd one with:  claude-proxy provider add   (or see proxy.config.json.example)'); if (first) process.exit(2); }
  const def = providers.find((p) => p.isDefault && engines.has(p.name)) || providers.find((p) => engines.has(p.name));
  if (!selected || !engines.has(selected)) selected = def ? def.name : '';
}
const defaultEngine = () => { const p = providers.find((x) => x.isDefault && engines.has(x.name)); return engines.get(p ? p.name : [...engines.keys()][0]); };
const modelsOf = (P) => { const e = engines.get(P.name); const c = e ? e.cfg : null; const own = ((rawConf.providers || {})[P.name] || {}).models; return [...new Set([...(c ? c.models : []), ...(Array.isArray(own) ? own : [])])]; };

/** Which engine serves this request, and under which model name. */
function pickEngine(body) {
  const live = providers.filter((p) => engines.has(p.name));
  const r = prov.route(body.model, live, rawConf, modelsOf);
  const P = r.P || live[0];
  if (/^route/.test(r.why)) { const t = prov.tierOfName(body.model); if (t) body.__tier = t; }   // keeps the Claude tier's working profile (effort, thinking, verbosity) when the route names a real model
  return { engine: engines.get(P.name), model: r.model, why: r.why };
}
const aggregate = () => { const t = { reqs: 0, ok: 0, fail: 0, running: 0, waiting: 0 }; for (const e of engines.values()) { t.reqs += e.S.reqs; t.ok += e.S.ok; t.fail += e.S.fail; t.running += e.S.active; t.waiting += e.gate.q.length + e.heavyGate.q.length; } return t; };

/* ================= hub settings and what the hub saved you ================= */
const hubStats = { compaction: { local: 0, condensed: 0, passthrough: 0, fallback: 0, savedTokens: 0, last: '' }, saver: {}, adaptive: {}, failover: 0, rejected: 0 };
let hubSet = { compaction: 'condensed', maxChars: 60000, proxyKey: '', maxBodyMb: 64, ...adaptive.settings({}) };
function loadHubSettings() {
  const f = rawConf, c = f.compaction;
  const mode = String((c && typeof c === 'object' ? c.mode : c) || process.env.PROXY_COMPACTION || 'condensed').toLowerCase();
  hubSet = { compaction: ['condensed', 'local', 'model', 'off'].includes(mode) ? mode : 'condensed', maxChars: Math.max(8000, +(c && c.maxChars) || 60000), proxyKey: String(f.proxyKey || process.env.PROXY_KEY || ''), maxBodyMb: Math.max(1, +f.maxBodyMb || 64), ...adaptive.settings(f) };
}
const readLimited = (req, mb) => new Promise((resolve, reject) => { const c = []; let n = 0; req.on('data', (x) => { n += x.length; if (n > mb * 1048576) { req.destroy(); return reject(Object.assign(new Error(`request is larger than ${mb} MB`), { status: 413 })); } c.push(x); }); req.on('end', () => resolve(Buffer.concat(c).toString('utf8'))); req.on('error', reject); });
const authOk = (req) => { if (!hubSet.proxyKey) return true; const k = String(req.headers['x-api-key'] || (/^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || '')) || [])[1] || ''); return k === hubSet.proxyKey; };

/* ---- compaction: Claude Code's summary request, without paying for the whole history ---- */
async function handleCompaction(req, res, body, pk, mode) {
  const wantsStream = body.stream !== false, st = hubStats.compaction;
  const estFull = Math.round(JSON.stringify(body.messages || []).length / 3.7), model = pk.model || body.model || pk.engine.cfg.model;
  let started = false, ping = null;
  const msgStart = () => { if (!wantsStream || started || res.headersSent) return; res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' }); res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: genId('msg_'), type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 1 } } })}\n\n`); started = true; ping = setInterval(() => { try { res.write('event: ping\ndata: {"type": "ping"}\n\n'); } catch (_) { /* closed */ } }, 8000); };
  const finish = (text, usage, why) => { if (ping) clearInterval(ping); if (res.destroyed || res.writableEnded) return; st.last = `${stamp()} ${why}`; sendTextMessage(res, wantsStream, model, text, usage, started); };
  if (mode === 'local') { st.local++; st.savedTokens += estFull; info(`Claude Code is compacting (${(body.messages || []).length} messages, ~${Math.round(estFull / 1000)}k tokens): summary built locally, 0 tokens used`); return finish(comp.localSummary(body), null, 'local'); }
  const cond = comp.condensedBody(body, hubSet.maxChars); st.condensed++;
  info(`Claude Code is compacting (${(body.messages || []).length} messages, ~${Math.round(estFull / 1000)}k tokens): asking ${pk.engine.name} to summarise a ${Math.round(cond.stats.chars / 1000)}k-character transcript instead`);
  msgStart();
  const cap = new CaptureRes(), onClose = () => { if (!cap.writableEnded) cap.emit('close'); };
  res.on('close', onClose);
  try { await pk.engine.handleMessages(req, cap, { ...cond.body, stream: true, model: pk.model || body.model }); } catch (e) { cap.statusCode = 500; cap.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { message: e.message } })}\n\n`); }
  res.off('close', onClose);
  const r = readCaptured(cap);
  if (r.ok && r.text.trim().length >= 200) { st.savedTokens += Math.max(0, estFull - comp.tokens(cond.stats.chars)); return finish(comp.wrap(r.text), r.usage, 'condensed'); }
  st.fallback++; st.savedTokens += estFull; warn(`compaction by the model failed (${r.error || 'empty answer'}) - using the local summary so /compact still works`);
  return finish(comp.localSummary(body), null, 'local (model failed)');
}

/* ---- sending a request, with another provider standing by if this one is down ---- */
const fallbacksOf = (engine) => { const pc = (rawConf.providers || {})[engine.name]; return pc ? [].concat(pc.fallback || []).map(String) : []; };
async function dispatch(req, res, body, pk) {
  const fb = fallbacksOf(pk.engine);
  if (!fb.length) return pk.engine.handleMessages(req, res, body);
  let guard = new GuardRes(res, null);
  await pk.engine.handleMessages(req, guard, body);
  let from = pk.engine.name;
  for (const t of fb) {
    if (!guard.failed || res.destroyed) break;
    const [pn, ...rest] = t.split('/'), e2 = engines.get(pn);
    if (!e2 || e2.name === from) continue;
    hubStats.failover++; warn(`provider ${from} failed (${guard.failed.status}: ${guard.failed.message.slice(0, 80)}) - trying ${t}`);
    const g2 = new GuardRes(res, guard);
    await e2.handleMessages(req, g2, { ...body, model: rest.join('/') || e2.cfg.model });
    from = e2.name; guard = g2;
  }
  if (guard.failed) guard.flushError();
}

/* ================= dashboard + console helpers ================= */
let uiCache = { t: 0, html: '' };
function uiHtml() {
  try { const f = [path.join(__dirname, 'ui.html'), path.join(path.dirname(CONFIG_FILE), 'ui.html')].find((x) => fs.existsSync(x)), m = fs.statSync(f).mtimeMs; if (uiCache.t !== m) uiCache = { t: m, html: fs.readFileSync(f, 'utf8') }; return uiCache.html; } catch (_) { return '<!doctype html><title>Claude Code Proxy</title><body style="font-family:sans-serif;background:#111;color:#eee;padding:30px"><h1>Claude Code Proxy</h1><p>Running (v' + VERSION + '). ui.html was not found next to the proxy, so the dashboard page is missing. The proxy itself works.</p><p><a style="color:#7aa2ff" href="/api/state">/api/state</a></p>'; }
}

async function uiCommand(req, res) {
  if (req.headers['x-proxy-ui'] !== '1') return sendJson(res, 403, { error: 'missing x-proxy-ui header' });   // a web page on another site cannot send this header
  let t = '', who = ''; try { const j = JSON.parse((await readBody(req)) || '{}'); t = String(j.command || '').trim(); who = String(j.provider || ''); } catch (_) { /* bad json */ }
  if (!UI_COMMANDS.test(t)) return sendJson(res, 400, { error: 'command not allowed from the page: ' + t.slice(0, 40) });
  const out = await command(who && engines.has(who) ? `@${who} ${t}` : t); return sendJson(res, 200, { output: stripAnsi(out || 'done') });
}
const UI_COMMANDS = /^(models|refresh|cancel|stream|thinking|effort|verbosity|behavior|doctor|cost|status|requests|cache|chats|providers|compaction|use)\b/i;
const BIG = { C: [' ### ', '#   #', '#    ', '#   #', ' ### '], L: ['#    ', '#    ', '#    ', '#    ', '#####'], A: [' ### ', '#   #', '#####', '#   #', '#   #'], U: ['#   #', '#   #', '#   #', '#   #', ' ### '], D: ['#### ', '#   #', '#   #', '#   #', '#### '], E: ['#####', '#    ', '#### ', '#    ', '#####'], O: [' ### ', '#   #', '#   #', '#   #', ' ### '], P: ['#### ', '#   #', '#### ', '#    ', '#    '], R: ['#### ', '#   #', '#### ', '#  # ', '#   #'], X: ['#   #', ' # # ', '  #  ', ' # # ', '#   #'], Y: ['#   #', ' # # ', '  #  ', '  #  ', '  #  '], ' ': ['   ', '   ', '   ', '   ', '   '] };
const bigText = (w) => [0, 1, 2, 3, 4].map((r) => '  ' + [...w].map((ch) => (BIG[ch] || BIG[' '])[r]).join(' ')).join('\n');
function openBrowser(url) {
  try {
    const cp = require('child_process');
    if (process.platform === 'win32') cp.spawn('cmd', ['/c', 'start', '""', url], { stdio: 'ignore', detached: true }).unref();
    else cp.spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
  } catch (_) { /* no browser: the URL is printed anyway */ }
}


function uiState(name) {
  const e = engines.get(name) || engines.get(selected) || defaultEngine();
  const st = e ? e.state() : {};
  const now = Date.now();
  st.name = 'Claude Code Proxy'; st.version = VERSION; st.rev = REV;
  st.hub = { compaction: { mode: hubSet.compaction, ...hubStats.compaction }, saver: { on: !!hubSet.saver.trim, ...hubStats.saver }, adaptive: { on: hubSet.adaptive.mode !== 'off', ...hubStats.adaptive }, failover: hubStats.failover, authKey: !!hubSet.proxyKey, multi: engines.size + disabled.length > 1, selected: e ? e.name : '', mem: Math.round(process.memoryUsage().rss / 1048576), upMin: Math.round(process.uptime() / 60), ...aggregate() };
  st.providers = [...engines.values()].map((x) => x.summary());
  st.disabledProviders = disabled.slice();
  st.routes = rawConf.routes || {};
  st.log = RING.slice(-150).map(stripAnsi);
  return st;
}

function metricsText() {
  const L = [];
  const g = (name, help, rows) => { L.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`); for (const [lab, v] of rows) L.push(`${name}${lab} ${v}`); };
  const sums = [...engines.values()].map((e) => e.summary());
  g('claude_proxy_requests_total', 'requests by provider and outcome', sums.flatMap((s) => [[`{provider="${s.name}",outcome="ok"}`, s.ok], [`{provider="${s.name}",outcome="failed"}`, s.fail]]));
  g('claude_proxy_running', 'requests running now', sums.map((s) => [`{provider="${s.name}"}`, s.running]));
  g('claude_proxy_waiting', 'requests waiting in line', sums.map((s) => [`{provider="${s.name}"}`, s.waiting]));
  g('claude_proxy_tokens_total', 'tokens by provider', sums.flatMap((s) => [[`{provider="${s.name}",kind="input"}`, s.in], [`{provider="${s.name}",kind="cached"}`, s.cached], [`{provider="${s.name}",kind="output"}`, s.out]]));
  g('claude_proxy_compactions_total', 'compactions by mode', [['{mode="condensed"}', hubStats.compaction.condensed], ['{mode="local"}', hubStats.compaction.local], ['{mode="fallback"}', hubStats.compaction.fallback]]);
  g('claude_proxy_tokens_saved', 'estimated tokens kept out of requests', [['{by="compaction"}', hubStats.compaction.savedTokens], ['{by="trim"}', Math.round((hubStats.saver.trimmedChars || 0) / 3.7)]]);
  g('claude_proxy_failovers_total', 'requests moved to another provider', [['', hubStats.failover]]);
  g('claude_proxy_memory_bytes', 'resident memory of the proxy', [['', process.memoryUsage().rss]]);
  return L.join('\n') + '\n';
}
function providersText() {
  const rows = [...engines.values()].map((e) => { const s = e.summary(); return `${s.isDefault ? '*' : ' '} ${s.name.padEnd(14)} ${s.format.padEnd(10)} ${s.model.padEnd(24)} keys=${s.keys}  running=${s.running} waiting=${s.waiting}  ok=${s.ok} fail=${s.fail}  ${s.url}`; });
  for (const d of disabled) rows.push(`! ${d.name.padEnd(14)} OFF: ${d.reason}`);
  return ['Providers  (* = default, console commands act on "' + selected + '"; add @name to a command, or "use <name>")', ...rows, '', 'Routes: ' + (Object.keys(rawConf.routes || {}).length ? JSON.stringify(rawConf.routes) : 'none (every model name goes to the default provider unless a provider lists it in "models")')].join('\n');
}
const HELP_HUB = [
  'Proxy window commands (provider commands act on the selected provider; use  @name  or  use <name>):',
  '  providers            all providers, which is default, how each is doing',
  '  use <name>           make <name> the provider the commands below act on',
  '  status [all]         one provider (or all)',
  '  refresh [hard]       re-read proxy.config.json and the token files / variables, reset learned limits',
  '  logs [n]  quit',
].join('\n');

async function command(line) {
  let text = String(line || '').trim();
  let target = selected;
  const m = /(?:^|\s)@([A-Za-z0-9_.-]+)/.exec(text);
  if (m) { if (!engines.has(m[1])) return `No provider named "${m[1]}". Type  providers.`; target = m[1]; text = text.replace(m[0], ' ').trim(); }
  const [c0, ...rest] = text.split(/\s+/), c = (c0 || '').toLowerCase(), a = (rest[0] || '').toLowerCase();
  switch (c) {
    case '': return '';
    case 'help': case '?': { const e = engines.get(target); return HELP_HUB + '\n\n' + (e ? await e.command('help') : ''); }
    case 'providers': case 'provs': return providersText();
    case 'use': if (!rest[0]) return `Selected provider: ${selected}`; if (!engines.has(rest[0])) return `No provider named "${rest[0]}". Type  providers.`; selected = rest[0]; return `Console commands now act on "${selected}".`;
    case 'status': case 's': if (a === 'all' || (engines.size > 1 && !m && !a)) { const t = aggregate(); return [`claude-gpt-proxy v${VERSION} rev ${REV}  providers=${engines.size}  running=${t.running}  waiting=${t.waiting}  requests=${t.reqs} ok=${t.ok} failed=${t.fail}  memory=${Math.round(process.memoryUsage().rss / 1048576)} MB`, providersText(), '', `--- ${target} ---`, engines.get(target).statusText()].join('\n'); } return engines.get(target).statusText();
    case 'logs': case 'log': return RING.slice(-Math.max(1, parseInt(a, 10) || 30)).join('\n') || '(no log lines yet)';
    case 'refresh': case 'r': try { loadEngines(false); } catch (e) { return `NOT reloaded: ${e.message}`; } for (const e of engines.values()) { try { await e.command('refresh' + (a === 'hard' ? ' hard' : '')); } catch (_) { /* reported by the engine */ } } return `Refreshed ${engines.size} provider(s).\n` + providersText();
    case 'compaction': { if (a) { if (!['condensed', 'local', 'model', 'off'].includes(a)) return 'Use: compaction condensed | local | model'; hubSet.compaction = a; } const c = hubStats.compaction; return [`Compaction mode: ${hubSet.compaction}${a ? '  (this run only - set "compaction" in proxy.config.json to keep it; claude-proxy compaction ' + a + ' does that)' : ''}`, '  condensed = the model summarises a short transcript (about 80-90 % fewer tokens)', '  local     = the proxy writes the summary itself (0 tokens)', '  model     = Claude Code\'s own way (whole history sent)', `Seen: ${c.condensed} condensed, ${c.local} local, ${c.fallback} fell back to local; about ${c.savedTokens} tokens not sent.${c.last ? ' Last: ' + c.last : ''}`].join('\n'); }
    case 'savings': { const sv = hubStats.saver, ad = hubStats.adaptive, cp = hubStats.compaction; return [`Tokens kept out of requests since start (estimates):`, `  compaction : ~${cp.savedTokens} (${cp.condensed} condensed, ${cp.local} local)`, `  old tool results trimmed : ~${Math.round((sv.trimmedChars || 0) / 3.7)} tokens over ${sv.requests || 0} requests`, `  steps that ran at lower effort : ${ad.lowered || 0}`, `  failovers to another provider : ${hubStats.failover}`].join('\n'); }
    case 'quit': case 'exit': setTimeout(() => shutdown(0), 50); return 'Stopping...';
    default: { const e = engines.get(target); return e ? e.command(text) : 'No provider is running.'; }
  }
}

function banner() {
  const c = process.stdout.isTTY ? ['\x1b[36m', '\x1b[0m'] : ['', ''];
  console.log('\n' + c[0] + bigText('CLAUDE CODE') + '\n\n' + bigText('PROXY') + c[1] + '\n');
  console.log(`  v${VERSION} rev ${REV}   Claude Code  <->  any provider (OpenAI Responses / Chat, Anthropic)\n`);
  const ui = defaultEngine() ? defaultEngine().cfg.ui : true, openUi = defaultEngine() ? defaultEngine().cfg.openUi : false;
  if (ui) console.log(`Dashboard: http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${PORT}/ui${openUi && process.stdin.isTTY ? '   (opening in your browser; set "openUi": false to stop that)' : ''}`);
  console.log(`Listening on http://${HOST}:${PORT}   providers: ${engines.size}${disabled.length ? ' (+' + disabled.length + ' off)' : ''}   default: ${defaultEngine() ? defaultEngine().name : '-'}`);
  for (const e of engines.values()) { const s = e.summary(), c2 = e.cfg; console.log(`  ${s.isDefault ? '*' : ' '} ${s.name}: ${s.format}  ${s.url}  model ${s.model}  keys ${s.keys}${s.keyNotes.length ? ' (' + s.keyNotes.join('; ') + ')' : ''}  concurrency ${c2.concurrency}`); }
  for (const d of disabled) console.log(`  ! ${d.name}: OFF - ${d.reason}`);
  const d = defaultEngine(); if (d) { const c3 = d.cfg; console.log(`Effort   : ${c3.effort} (cap ${c3.maxEffort})   Thinking: ${c3.thinking}   Context: ${c3.contextWindow}   Auto-compaction window: ${c3.autoCompactWindow}`); }
  console.log('Type help for commands. Press Ctrl+C to stop.\n');
}

/* ================= HTTP server ================= */
const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://localhost'), p = u.pathname;
    const ui = defaultEngine() ? defaultEngine().cfg.ui : true;
    if (p.startsWith('/admin/')) {
      if (!isLocal(req)) return sendError(res, 403, 'admin is local only');
      const out = await command(decodeURIComponent(p.slice(7)).replace(/\//g, ' ') + ' ' + (u.searchParams.get('arg') || '') + (u.searchParams.get('provider') ? ' @' + u.searchParams.get('provider') : ''));
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }); return res.end(out + '\n');
    }
    if (ui && req.method === 'GET' && (p === '/ui' || (p === '/' && /text\/html/.test(req.headers.accept || '')))) { if (!isLocal(req)) return sendError(res, 403, 'dashboard is local only'); res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); return res.end(uiHtml()); }
    if (ui && req.method === 'GET' && p === '/api/state') { if (!isLocal(req)) return sendError(res, 403, 'local only'); return sendJson(res, 200, uiState(u.searchParams.get('provider') || '')); }
    if (ui && req.method === 'POST' && p === '/api/command') { if (!isLocal(req)) return sendError(res, 403, 'local only'); return await uiCommand(req, res); }
    if (p === '/metrics' && req.method === 'GET') { if (!isLocal(req)) return sendError(res, 403, 'local only'); res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' }); return res.end(metricsText()); }
    if (p.startsWith('/v1/') && !authOk(req)) return sendError(res, 401, 'missing or wrong proxy key (proxyKey in proxy.config.json)');
    if (req.method === 'GET' && (p === '/' || p === '/health')) { const d = defaultEngine(); const t = aggregate(); return sendJson(res, 200, { ok: true, version: VERSION, api: d.S.apiMode, model: d.cfg.model, models: [...new Set([...engines.values()].flatMap((e) => e.cfg.models))], active: t.running, providers: [...engines.keys()], default: d.name }); }
    if (req.method === 'GET' && p.startsWith('/v1/models')) {
      const seen = new Set(), data = [];
      for (const e of engines.values()) for (const m of e.modelsList()) { const id = seen.has(m.id) ? `${e.name}/${m.id}` : m.id; seen.add(m.id); data.push({ ...m, id, display_name: id }); }
      return sendJson(res, 200, { data, has_more: false, first_id: data[0] && data[0].id, last_id: data.length ? data[data.length - 1].id : undefined });
    }
    if (req.method === 'POST' && p === '/v1/messages/count_tokens') {
      let b; try { b = JSON.parse(await readBody(req)); } catch (_) { return sendError(res, 400, 'expected a JSON message request'); }
      if (!b || typeof b !== 'object' || !Array.isArray(b.messages) || (b.tools != null && !Array.isArray(b.tools))) return sendError(res, 400, 'messages and any tools must be arrays');
      const pk = pickEngine(b); if (pk.model) b.model = pk.model;
      return sendJson(res, 200, { input_tokens: pk.engine.countTokens(req, b) });
    }
    if (req.method === 'POST' && p === '/v1/messages') {
      let body; try { body = JSON.parse((await readLimited(req, hubSet.maxBodyMb)) || '{}'); } catch (e) { return sendError(res, e.status || 400, e.status ? e.message : 'expected a JSON message request'); }
      const pk = pickEngine(body), orig = body.model; if (pk.model) body.model = pk.model;   // the provider prefix, if any, is not part of the model name
      if (hubSet.compaction !== 'model' && hubSet.compaction !== 'off' && comp.isCompactRequest(body)) return await handleCompaction(req, res, { ...body, model: orig }, pk, hubSet.compaction);
      adaptive.trimOld(body, hubSet.saver, hubStats.saver); adaptive.adaptEffort(body, hubSet.adaptive, hubStats.adaptive);
      return await dispatch(req, res, body, pk);
    }
    return sendError(res, 404, `Not found: ${req.method} ${p}`);
  } catch (e) {
    warn('error: ' + e.message);
    if (!res.headersSent) sendError(res, 500, e.message); else res.end();
  }
});
server.keepAliveTimeout = 65000; server.headersTimeout = 66000; server.requestTimeout = 0;   // long replies must never be cut by the local server
server.on('clientError', (e, socket) => { if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); });

function shutdown(code) { try { server.close(); for (const e of engines.values()) e.destroy(); } catch (_) { /* ignore */ } process.exit(code); }
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
process.on('uncaughtException', (e) => { warn('internal error (kept running): ' + (e.stack || e.message)); });
process.on('unhandledRejection', (e) => { warn('internal error (kept running): ' + (e && (e.stack || e.message || e))); });
server.on('error', (e) => { console.error(e.code === 'EADDRINUSE' ? `ERROR: port ${PORT} is already in use. Close the other proxy window first.` : 'ERROR: ' + e.message); process.exit(2); });

try { loadEngines(true); } catch (e) { console.error('ERROR: ' + e.message); process.exit(2); }
let reloadTimer = null;
try { fs.watchFile(configFileToRead(), { interval: 2000, persistent: false }, () => { clearTimeout(reloadTimer); reloadTimer = setTimeout(() => { try { loadEngines(false); info('proxy.config.json changed - providers reloaded'); } catch (e) { warn('config changed but NOT reloaded: ' + e.message); } }, 600); }); } catch (_) { /* no watcher: "refresh" still works */ }
server.listen(PORT, HOST, () => {
  banner();
  if (!['127.0.0.1', 'localhost', '::1'].includes(HOST) && !hubSet.proxyKey) warn(`the proxy listens on ${HOST}, so other computers can use it. Set "proxyKey" in proxy.config.json so only clients with that key can.`);
  for (const e of engines.values()) e.start();
  const d = defaultEngine();
  if (d && d.cfg.ui && d.cfg.openUi && process.stdin.isTTY) openBrowser(`http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${PORT}/ui`);
});
if (process.stdin.isTTY) {
  readline.createInterface({ input: process.stdin })
    .on('SIGINT', () => shutdown(0))
    .on('line', (l) => { Promise.resolve(command(l)).then((out) => { if (out) console.log(out); }); });
}
