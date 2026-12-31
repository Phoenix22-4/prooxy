#!/usr/bin/env node
'use strict';
/*
 * claude-gpt-proxy  v5.1
 * Local middleman: Claude Code (Anthropic Messages API)  <->  OpenAI Responses / Chat Completions API.
 * Claude Code talks to http://127.0.0.1:8787 as if it were Anthropic; GPT does the thinking and its tool calls
 * (Read / Write / Edit / Bash ...) are translated back into the format Claude Code understands.
 * Node 18+, no npm packages.
 *
 * Settings come from environment variables and proxy.config.json (the file wins).
 * Windows defaults to %LOCALAPPDATA%\ClaudeGPTProxy. Type "refresh" to reload settings.
 *   ANTHROPIC_BASE_URL / UPSTREAM_BASE_URL     provider, e.g. https://agentrouter.org
 *   ANTHROPIC_AUTH_TOKEN / UPSTREAM_API_KEY    provider key
 *   ANTHROPIC_MODEL / UPSTREAM_MODEL           default model, e.g. gpt-6.2-sol
 *   UPSTREAM_SMALL_MODEL, PROXY_MODELS         background model, list shown in /model
 *   UPSTREAM_API         auto (default) | responses | chat
 *   UPSTREAM_STREAM      auto (default) | on | off      streaming towards the provider
 *   UPSTREAM_REASONING_EFFORT low|medium|high, UPSTREAM_REASONING_SUMMARY auto|concise|detailed
 *   UPSTREAM_MAX_OUTPUT_TOKENS, UPSTREAM_IPV4=1
 *   PROXY_RETRIES (5)  PROXY_CONCURRENCY (3)  PROXY_IDLE_SECONDS (240)  PROXY_PORT (8787)  DEBUG=1
 *   PROXY_SILENCE_SECONDS (300)  PROXY_PROGRESS_SECONDS (60)  PROXY_NETWORK_WAIT_SECONDS (300)
 *   PROXY_HEAVY_TOKENS (0 = off)  PROXY_HEAVY_CONCURRENCY (1)
 */
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const dns = require('dns');
const readline = require('readline');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { configFile: CONFIG_FILE, configFileToRead, dataFile, logDir: LOGDIR, contextLimits } = require('./proxy-paths');
const ctxlib = require('./context');

const VERSION = '6.0';
const REV = 1;
const PORT = parseInt(process.env.PROXY_PORT || '8787', 10);
const HOST = process.env.PROXY_HOST || '127.0.0.1';

/* ================= logging ================= */
const stamp = () => new Date().toTimeString().slice(0, 8);
const RING = [];   // last log lines, replayed by the "logs" / "clear" commands
let logDirOk = false, logN = 0;
function fileAppend(name, text, rotate) {   // never throws: a full disk or a locked file must not stop the proxy
  try {
    if (!logDirOk) { fs.mkdirSync(LOGDIR, { recursive: true }); logDirOk = true; }
    const f = path.join(LOGDIR, name);
    if (rotate && ++logN % 40 === 1) { try { if (fs.statSync(f).size > 2 * 1024 * 1024) fs.renameSync(f, f + '.old'); } catch (_) { /* no file yet */ } }
    fs.appendFileSync(f, text + '\n');
  } catch (_) { /* ignore */ }
}
const logL = (tag, text) => { const line = `${stamp()}  ${tag.padEnd(6)} ${text}`; RING.push(line); if (RING.length > 400) RING.shift(); console.log(line); fileAppend('proxy.log', `${new Date().toISOString().slice(0, 10)} ${line}`, true); };
const info = (t) => logL('INFO', t), warn = (t) => logL('WARN', t), log = (...a) => info(a.join(' '));
const genId = (p) => p + crypto.randomBytes(12).toString('hex');
const sleep = (ms, signal) => new Promise((resolve) => {
  const t = setTimeout(done, ms);
  function done() { clearTimeout(t); if (signal) signal.removeEventListener('abort', done); resolve(); }
  if (signal) { if (signal.aborted) return done(); signal.addEventListener('abort', done, { once: true }); }
});

/* ================= configuration ================= */
const env = (...names) => { for (const n of names) if (process.env[n]) return process.env[n]; return ''; };
const normStream = (v) => (/^(0|off|false|no)$/i.test(v) ? 'off' : /^(1|on|true|yes)$/i.test(v) ? 'on' : 'auto');

function loadConfig() {
  let f = {};
  const configPath = configFileToRead();
  try { f = JSON.parse(fs.readFileSync(configPath, 'utf8')); }
  catch (e) { if (e.code !== 'ENOENT') throw new Error(`Cannot read ${configPath} (${e.code || 'invalid JSON'}).`); }
  if (!f || typeof f !== 'object' || Array.isArray(f)) throw new Error(`Expected a JSON object in ${configPath}.`);
  const pick = (k, ...names) => (f[k] !== undefined && f[k] !== '' && f[k] !== null ? f[k] : env(...names));
  const num = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) && n >= 0 ? n : d; };
  const list = pick('models', 'PROXY_MODELS');
  const c = {
    baseUrl: String(env('CCP_BASE_URL') || pick('baseUrl', 'UPSTREAM_BASE_URL', 'ANTHROPIC_BASE_URL', 'OPENAI_BASE_URL')).replace(/\/+$/, ''),   // CCP_* = values given on the claude-proxy start command line (they win over everything)
    apiKey: String(env('CCP_API_KEY') || pick('apiKey', 'UPSTREAM_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY')),
    model: String(env('CCP_MODEL') || pick('model', 'UPSTREAM_MODEL', 'ANTHROPIC_MODEL', 'OPENAI_MODEL')),
    smallModel: String(pick('smallModel', 'UPSTREAM_SMALL_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL')),
    api: String(pick('api', 'UPSTREAM_API') || 'auto').toLowerCase(),
    stream: normStream(String(pick('stream', 'UPSTREAM_STREAM') || 'auto')),
    effort: (String(pick('reasoningEffort', 'UPSTREAM_REASONING_EFFORT')) || 'auto').toLowerCase(),
    ...contextLimits(f),
    maxEffort: (String(pick('maxEffort', 'PROXY_MAX_EFFORT')) || 'high').toLowerCase(),
    thinking: (String(pick('thinking', 'PROXY_THINKING')) || 'auto').toLowerCase(),
    behavior: (String(pick('behavior', 'PROXY_BEHAVIOR')) || 'on').toLowerCase(),
    earlySec: num(pick('earlyStartSeconds', 'PROXY_EARLY_START_SECONDS'), 5),
    pingSec: Math.max(1, num(pick('pingSeconds', 'PROXY_PING_SECONDS'), 10)),
    summary: String(pick('reasoningSummary', 'UPSTREAM_REASONING_SUMMARY')).toLowerCase(),
    retries: num(pick('retries', 'PROXY_RETRIES'), 5),
    concurrency: Math.max(1, num(pick('concurrency', 'PROXY_CONCURRENCY'), 3)),
    idleSec: Math.max(30, num(pick('idleSeconds', 'PROXY_IDLE_SECONDS'), 600)),
    maxOutput: num(pick('maxOutputTokens', 'UPSTREAM_MAX_OUTPUT_TOKENS'), 0),
    ipv4: /^(1|true|yes|on)$/i.test(String(pick('ipv4', 'UPSTREAM_IPV4'))),
    heavyTokens: num(pick('heavyTokens', 'PROXY_HEAVY_TOKENS'), 0),
    heavyConcurrency: Math.max(1, num(pick('heavyConcurrency', 'PROXY_HEAVY_CONCURRENCY'), 1)),
    progressSec: num(pick('progressSeconds', 'PROXY_PROGRESS_SECONDS'), 60),
    silenceSec: num(pick('silenceSeconds', 'PROXY_SILENCE_SECONDS'), 600),
    netWaitSec: num(pick('networkWaitSeconds', 'PROXY_NETWORK_WAIT_SECONDS'), 300),
    debug: /^(1|true|yes|on)$/i.test(String(pick('debug', 'DEBUG'))),
  };
  const csv = (v) => (Array.isArray(v) ? v : String(v || '').split(',')).map((x) => String(x).trim()).filter(Boolean);
  const lines = (name) => { try { return fs.readFileSync(dataFile(name), 'utf8').split(/\r?\n/).map((l) => l.replace(/#.*$/, '').trim()).filter(Boolean); } catch (_) { return []; } };
  // works even when the Windows variables for key / model are not set: the first line of extra-keys.txt / extra-models.txt is then used as the main one
  if (!c.apiKey) c.apiKey = lines('extra-keys.txt')[0] || '';
  if (!c.model) c.model = lines('extra-models.txt')[0] || '';
  const missing = [!c.baseUrl && 'provider URL (ANTHROPIC_BASE_URL)', !c.apiKey && 'API key (ANTHROPIC_AUTH_TOKEN, or first line of extra-keys.txt)', !c.model && 'model (ANTHROPIC_MODEL, or first line of extra-models.txt)'].filter(Boolean);
  if (missing.length) throw new Error('Missing settings: ' + missing.join(', ') + '. You can also use proxy.config.json.');
  if (!/^https?:\/\//i.test(c.baseUrl)) throw new Error('Provider URL must start with http:// or https://');
  try {   // a provider URL that points at this very proxy would make it call itself (happens when the proxy is started from a window where claude-gpt.cmd ran)
    const pu = new URL(c.baseUrl);
    if (/^(127\.0\.0\.1|localhost|\[::1\]|::1|0\.0\.0\.0)$/i.test(pu.hostname) && String(pu.port || (pu.protocol === 'https:' ? 443 : 80)) === String(PORT) && !process.env.PROXY_ALLOW_SELF) throw new Error('PROVIDER_SELF');
  } catch (e) { if (e.message === 'PROVIDER_SELF') throw new Error(`The provider URL (${c.baseUrl}) is this proxy itself. Set the real provider URL:  claude-proxy set url https://your-provider.example   (this window probably still had ANTHROPIC_BASE_URL from Claude Code; open a fresh one)`); }
  c.smallModel = c.smallModel || c.model;
  // your Windows variables (ANTHROPIC_AUTH_TOKEN / ANTHROPIC_MODEL) stay the main key and model; extra-keys.txt and extra-models.txt only ADD backups
  c.apiKeys = Array.from(new Set([c.apiKey, ...csv(pick('apiKeys', 'UPSTREAM_API_KEYS')), ...lines('extra-keys.txt')]));
  c.fallbackModels = Array.from(new Set([...csv(pick('fallbackModels', 'PROXY_FALLBACK_MODELS')), ...lines('extra-models.txt')])).filter((m) => m !== c.model);
  const TD = { haiku: { effort: 'low', summary: 'concise', verbosity: 'low' }, sonnet: { effort: '', summary: 'effort', verbosity: 'medium' }, opus: { effort: 'client', summary: 'effort', verbosity: 'high' }, fable: { effort: 'high', summary: 'detailed', verbosity: 'high' } };
  c.tiers = {};   // per Claude tier: optional model override + working profile (effort, thinking-note mode / length / style, answer verbosity)
  for (const t of ['fable', 'opus', 'sonnet', 'haiku']) {
    const o = (f.tiers && f.tiers[t]) || {}, d = TD[t], T = t.toUpperCase();
    const pk = (k, def) => { const v = o[k] !== undefined && o[k] !== '' ? o[k] : env('PROXY_' + k.toUpperCase() + '_' + T); return v !== undefined && v !== '' ? v : def; };
    c.tiers[t] = { model: String(o.model || env('PROXY_MODEL_' + T) || ''), effort: String(pk('effort', d.effort)).toLowerCase(), summary: String(pk('summary', d.summary)).toLowerCase(), thinkChars: num(pk('thinkChars', 0), 0), thinkStyle: String(pk('thinkStyle', 'full')).toLowerCase(), verbosity: String(pk('verbosity', d.verbosity)).toLowerCase() };
  }
  c.verbosity = String(pick('verbosity', 'PROXY_VERBOSITY') || 'auto').toLowerCase();   // auto = each tier's own verbosity
  const al = f.aliases || {};   // sol = your main model (ANTHROPIC_MODEL), astra = the stronger model for the opus / fable slots
  c.aliases = { sol: String(al.sol || env('PROXY_ALIAS_SOL') || c.model), astra: String(al.astra || env('PROXY_ALIAS_ASTRA') || c.model) };
  c.slots = { haiku: 'sol', sonnet: 'sol', opus: 'astra', fable: 'astra', ...(f.slots || {}) };
  // rev 4: prompt caching + cost tracking. promptCacheKey keeps every chat on the provider's same cache; prices are USD per 1M tokens, cache = share of the input price paid for a cached token
  c.cacheKey = !/^(0|false|no|off)$/i.test(String(f.promptCacheKey !== undefined ? f.promptCacheKey : (env('PROXY_PROMPT_CACHE_KEY') || 'on')));
  c.cacheRetention = String(f.cacheRetention || env('PROXY_CACHE_RETENTION') || '');
  c.prices = Object.create(null);
  // The public default group publishes input and output rates. The cached-input rate is account dependent or unpublished.
  if (new URL(c.baseUrl).hostname === 'agentrouter.org') {
    c.prices['gpt-6.2-sol'] = { in: 4, out: 20, cache: null };
  }
  const rate = (v) => typeof v === 'number' || (typeof v === 'string' && v.trim()) ? Number(v) : NaN;
  for (const [model, v] of Object.entries(f.prices || {})) {
    if (!v || typeof v !== 'object') continue;
    const input = rate(v.in ?? c.prices[model]?.in), output = rate(v.out ?? c.prices[model]?.out), cache = rate(v.cache);
    if ([input, output].every((n) => Number.isFinite(n) && n >= 0)) {
      c.prices[model] = { in: input, out: output, cache: Number.isFinite(cache) && cache >= 0 ? cache : null };
    }
  }
  c.maxConcurrency = Math.max(c.concurrency, num(pick('maxConcurrency', 'PROXY_MAX_CONCURRENCY'), 0) || c.concurrency * 4);   // hard cap: every chat may always run one request, up to this many in total
  c.syncSettings = f.syncSettings !== false && env('PROXY_SYNC_SETTINGS') !== '0';
  c.settingsPath = String(f.settingsPath || env('PROXY_SETTINGS_PATH') || '');
  c.maxToolResultChars = num(pick('maxToolResultChars', 'PROXY_MAX_TOOL_RESULT_CHARS'), 80000);
  c.rpm = num(pick('requestsPerMinute', 'PROXY_RPM'), 0);
  // v5.0 switches (all optional)
  const flag = (v, d) => (v === undefined || v === null || v === '' ? d : !/^(0|false|no|off)$/i.test(String(v)));
  const tri = (v) => { const x = String(v === undefined || v === null || v === '' ? 'auto' : v).toLowerCase(); return /^(0|false|no|off)$/.test(x) ? 'off' : /^(1|true|yes|on)$/.test(x) ? 'on' : 'auto'; };
  c.thinkLive = flag(f.thinkLive !== undefined ? f.thinkLive : env('PROXY_THINK_LIVE'), true);
  c.thinkLiveMin = num(f.thinkLiveMinChars !== undefined ? f.thinkLiveMinChars : env('PROXY_THINK_LIVE_MIN'), 0);
  c.echoReasoning = flag(f.echoReasoning !== undefined ? f.echoReasoning : env('PROXY_ECHO_REASONING'), true) ? 'on' : 'off';   // Responses API: give GPT its own reasoning back after a tool call
  c.chatReasoningEcho = tri(f.chatReasoningEcho !== undefined ? f.chatReasoningEcho : env('PROXY_CHAT_REASONING_ECHO'));   // Chat Completions: send reasoning_content back (auto = for non-OpenAI model names)
  c.chatEffortWithTools = tri(f.chatEffortWithTools !== undefined ? f.chatEffortWithTools : env('PROXY_CHAT_EFFORT_TOOLS'));
  c.passthrough = flag(f.passthroughModels !== undefined ? f.passthroughModels : env('PROXY_PASSTHROUGH_MODELS'), true);   // any model name that is not a Claude name goes to the provider as it is
  c.inlineThink = flag(f.inlineThink !== undefined ? f.inlineThink : env('PROXY_INLINE_THINK'), true);                // <think>...</think> at the start of an answer becomes a thinking block
  c.modelCheck = flag(f.modelCheck !== undefined ? f.modelCheck : env('PROXY_MODEL_CHECK'), true);   // at start: ask the provider which models exist and warn if yours is missing
  c.ui = flag(f.ui !== undefined ? f.ui : env('PROXY_UI'), true);              // web dashboard at /ui
  c.openUi = flag(f.openUi !== undefined ? f.openUi : env('PROXY_OPEN_UI'), true);   // open it in the browser when the proxy starts
  c.extraBody = (Array.isArray(f.extraBody) ? f.extraBody : []).filter((x) => x && x.match && x.body && typeof x.body === 'object');   // per-model extra request fields, like LiteLLM extra_body
  // v6: compaction. local = the proxy writes the summary itself (0 provider tokens); provider = your model writes it (richer, costs tokens)
  c.compactMode = String(pick('compactMode', 'PROXY_COMPACT_MODE') || 'local').toLowerCase() === 'provider' ? 'provider' : 'local';
  c.modelLimits = f.modelLimits && typeof f.modelLimits === 'object' ? f.modelLimits : {};   // optional {"model": contextTokens}
  c.models = Array.from(new Set([c.model, c.aliases.astra, ...c.fallbackModels, ...(Array.isArray(list) ? list : String(list).split(',')).map((x) => String(x).trim()).filter(Boolean)]));
  c.chatUrl = (() => {
    const u = new URL(c.baseUrl);
    let p = u.pathname.replace(/\/+$/, '');
    if (p.endsWith('/chat/completions')) return u.origin + p;
    p = p.replace(/\/v1\/messages$/, '').replace(/\/responses$/, '');
    return u.origin + (p || '/v1') + '/chat/completions';
  })();
  c.respUrl = c.chatUrl.replace(/\/chat\/completions$/, '/responses');
  return c;
}

let cfg;
try { cfg = loadConfig(); } catch (e) { console.error('ERROR: ' + e.message); process.exit(2); }
if (new URL(cfg.baseUrl).port === String(PORT) && /^(127\.|localhost|0\.0\.0\.0)/i.test(new URL(cfg.baseUrl).hostname)) {
  console.error('ERROR: the provider URL points at this proxy itself. Start the proxy from a window where ANTHROPIC_BASE_URL is your provider.'); process.exit(2);
}

/* ================= runtime state ================= */
const S = {
  started: Date.now(), seq: 0, active: 0, reqs: 0, ok: 0, fail: 0, lastError: '', lastUse: Date.now(),
  usageUnreported: 0, compaction: { requests: 0, completed: 0, last: null }, lastReasoning: null,
  apiMode: 'responses', tokenParam: 'max_completion_tokens', maxOutCap: 0, family: 0,
  pauseUntil: 0, bad: {}, redirect: null, pin: '', lastMain: '', settingsOrig: null, netFails: 0, netLogged: false, resets: 0, fallback: false, streamFails: 0, okSince: 0, fbSince: 0,
};
function resetLearned() {
  S.apiMode = cfg.api === 'chat' ? 'chat' : 'responses';
  S.tokenParam = 'max_completion_tokens'; S.maxOutCap = cfg.maxOutput; S.family = cfg.ipv4 ? 4 : 0; S.noVerbosity = false;
  S.noReasoning = new Set(); S.noEffort = new Set(); S.badSummary = new Map();
  S.pauseUntil = 0; S.netFails = 0; S.fallback = false; S.streamFails = 0; S.okSince = 0; S.noCacheKey = false; S.noCacheRetention = false;
  S.noInc = new Set(); S.noEcho = false; S.noChatEcho = false; S.echoFails = 0; S.chatEchoFails = 0; S.noParallel = false; S.noChatEffortTools = new Set();
}
resetLearned();
const LIMITS = ctxlib.createLimits(dataFile('model-limits.json'), cfg.modelLimits);
const windowOf = (model) => LIMITS.get(model)?.window || cfg.contextWindow;
const upstreamStreaming = () => (cfg.stream === 'on' ? true : cfg.stream === 'off' ? false : !S.fallback);

/* ================= connections (own keep-alive pools, resettable) ================= */
const mkAgents = () => { const o = { keepAlive: true, keepAliveMsecs: 10000, maxFreeSockets: 8 }; return { http: new http.Agent(o), https: new https.Agent(o) }; };
let agents = mkAgents();
function recycleAgents(hard) {
  const old = agents; agents = mkAgents(); S.resets++;
  const kill = () => { old.http.destroy(); old.https.destroy(); };
  if (hard || S.active === 0) kill(); else setTimeout(kill, 10 * 60 * 1000).unref(); // let running replies finish
}

function request(urlStr, o) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr), isHttp = u.protocol === 'http:';
    const opt = { method: 'POST', hostname: u.hostname, port: u.port || (isHttp ? 80 : 443), path: u.pathname + u.search, agent: isHttp ? agents.http : agents.https, headers: { ...o.headers, 'content-length': Buffer.byteLength(o.body) } };
    if (S.family) opt.family = S.family;
    let stalled = false;
    const req = (isHttp ? http : https).request(opt, (res) => {
      const w = {
        status: res.statusCode, ok: res.statusCode >= 200 && res.statusCode < 300, body: res, stalled: () => stalled,
        headers: { get: (n) => res.headers[n.toLowerCase()] || null }, onBytes: null, onText: null, onEvent: null,
        text: async () => { const c = []; for await (const x of res) { c.push(x); if (w.onBytes) w.onBytes(x.length); } return Buffer.concat(c).toString('utf8'); },
      };
      resolve(w);
    });
    req.setTimeout(o.idleMs, () => { stalled = true; req.destroy(Object.assign(new Error(`no data from provider for ${o.idleMs / 1000}s (stalled)`), { code: 'ESTALLED' })); });
    req.on('socket', (sk) => { try { sk.setKeepAlive(true, 15000); sk.setNoDelay(true); } catch (_) { /* ignore */ } });
    req.on('error', reject);
    const onAbort = () => req.destroy(new Error('aborted by client'));
    if (o.signal.aborted) { req.destroy(); return reject(new Error('aborted by client')); }
    o.signal.addEventListener('abort', onAbort, { once: true });
    req.on('close', () => o.signal.removeEventListener('abort', onAbort));
    req.end(o.body);
  });
}
const netDesc = (e) => `${(e.code || (e.cause && e.cause.code) || '').toString()} ${e.message}`.trim();

/* concurrency gate: several chats share the provider quota politely */
class Sem {
  constructor(limit) { this.limit = limit; this.n = 0; this.q = []; }
  async acquire() {
    if (this.n < this.limit()) { this.n++; return () => this.release(); }
    await new Promise((r) => this.q.push(r)); return () => this.release();
  }
  release() { const next = this.q.shift(); if (next) next(); else this.n--; }
}
/* v4.2 fair scheduler: chats take turns. A chat that is running nothing is always let in (up to the hard cap), so a chat that fires many
   requests (subagents, parallel tools) can never starve another chat. When a slot frees up, the chat with the fewest running requests goes
   first; short side requests go before big ones; older requests (including retries) before newer ones. Requests that were cancelled while
   waiting leave the line at once. */
class Fair {
  constructor(limit, hard) { this.limit = limit; this.hard = hard; this.n = 0; this.q = []; this.run = new Map(); }
  acquire(sess, light, t0, signal) {
    return new Promise((resolve) => {
      const w = { sess, light: light ? 0 : 1, t0, resolve };
      this.q.push(w);
      if (signal) signal.addEventListener('abort', () => { const i = this.q.indexOf(w); if (i >= 0) { this.q.splice(i, 1); resolve(() => {}); } }, { once: true });
      this.pump();
    });
  }
  pump() {
    for (;;) {
      let best = null, bi = -1;
      this.q.forEach((w, i) => {
        const mine = this.run.get(w.sess) || 0;
        if (mine === 0 ? this.n >= this.hard() : this.n >= this.limit()) return;
        if (!best || mine < best.mine || (mine === best.mine && (w.light < best.w.light || (w.light === best.w.light && w.t0 < best.w.t0)))) { best = { w, mine }; bi = i; }
      });
      if (!best) return;
      this.q.splice(bi, 1); this.n++; const sess = best.w.sess; this.run.set(sess, (this.run.get(sess) || 0) + 1);
      let done = false;
      best.w.resolve(() => { if (done) return; done = true; this.n--; const c = (this.run.get(sess) || 1) - 1; if (c) this.run.set(sess, c); else this.run.delete(sess); this.pump(); });
    }
  }
}
const gate = new Fair(() => cfg.concurrency, () => cfg.maxConcurrency);   // all requests
const heavyGate = new Sem(() => cfg.heavyConcurrency);  // big requests only
const REQ = new Map();                                    // running requests (for "requests", progress lines, watchdog)

/* ================= conversion helpers ================= */
const NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
function toSafeName(n) {
  if (NAME_RE.test(n)) return n;
  const s = String(n).replace(/[^A-Za-z0-9_-]/g, '_');
  return s.length > 64 ? s.slice(0, 55) + '_' + crypto.createHash('md5').update(n).digest('hex').slice(0, 8) : s || 'tool';
}
function trimResult(c) {
  const max = cfg.maxToolResultChars;
  if (!max || !c || c.length <= max) return c;
  const head = Math.floor(max * 0.7), tail = Math.floor(max * 0.25);
  return c.slice(0, head) + `\n\n[... ${c.length - head - tail} characters omitted by the proxy to save context - read the file in smaller parts if you need them ...]\n\n` + c.slice(-tail);
}
function textOf(content, sep) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join(sep === undefined ? '\n' : sep);
}
function imageUrl(b) {
  const s = (b && b.source) || {};
  return s.type === 'base64' ? `data:${s.media_type};base64,${s.data}` : s.type === 'url' ? s.url : null;
}
function cleanSchema(s) {
  if (Array.isArray(s)) return s.map(cleanSchema);
  if (!s || typeof s !== 'object') return s;
  const o = {};
  for (const [k, v] of Object.entries(s)) if (k !== '$schema' && k !== '$id') o[k] = cleanSchema(v);
  return o;
}
const systemText = (body) => textOf(body.system, '\n\n').split('\n').filter((l) => !/^x-anthropic-billing-header:/i.test(l.trim())).join('\n').trim();

function pickModel(requested) {
  const r = String(requested || '').replace(/\[[^\]]*\]$/, '').trim();
  if (/haiku/i.test(r)) return cfg.smallModel;
  if (isDirectName(r)) return r;
  return cfg.model;
}
const tierOf = (requested) => { const m = /(fable|opus|sonnet|haiku)/i.exec(String(requested || '')); return m ? m[1].toLowerCase() : ''; };
function toolChoice(tc, responsesFmt) {
  if (!tc) return undefined;
  if (tc.type === 'auto') return 'auto';
  if (tc.type === 'any') return 'required';
  if (tc.type === 'none') return 'none';
  if (tc.type === 'tool') return responsesFmt ? { type: 'function', name: toSafeName(tc.name) } : { type: 'function', function: { name: toSafeName(tc.name) } };
  return undefined;
}

/* ----- Anthropic -> Chat Completions ----- */
function repairChat(msgs) {
  const out = [];
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (m.role === 'tool') continue;
    out.push(m);
    if (m.role === 'assistant' && m.tool_calls) {
      const ids = new Set(m.tool_calls.map((c) => c.id)), found = new Map();
      let j = i + 1;
      while (j < msgs.length && msgs[j].role === 'tool') { if (ids.has(msgs[j].tool_call_id)) found.set(msgs[j].tool_call_id, msgs[j]); j++; }
      for (const c of m.tool_calls) out.push(found.get(c.id) || { role: 'tool', tool_call_id: c.id, content: '[tool call was interrupted; no result]' });
      i = j - 1;
    }
  }
  return out;
}
function buildChat(body, model, echo) {
  const out = [], sys = systemText(body);
  if (sys) out.push({ role: 'system', content: sys });
  for (const m of body.messages || []) {
    const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content || [];
    if (m.role === 'assistant') {
      const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('');
      const calls = blocks.filter((b) => b.type === 'tool_use').map((b) => ({ id: b.id, type: 'function', function: { name: toSafeName(b.name), arguments: JSON.stringify(b.input == null ? {} : b.input) } }));
      if (!text && !calls.length) continue;
      const msg = { role: 'assistant', content: text || '' };
      if (calls.length) msg.tool_calls = calls;
      if (echo) { const rc = sigsOf(blocks).filter((x) => x.m === model && typeof x.c === 'string').map((x) => x.c).join('\n'); if (rc) msg.reasoning_content = rc; }   // models such as DeepSeek / Kimi need their own reasoning back during tool use
      out.push(msg);
      continue;
    }
    const parts = [], tools = [], imgs = [];
    for (const b of blocks) {
      if (b.type === 'tool_result') {
        let c = textOf(b.content);
        if (Array.isArray(b.content)) for (const x of b.content) if (x.type === 'image' && imageUrl(x)) imgs.push({ type: 'image_url', image_url: { url: imageUrl(x) } });
        tools.push({ role: 'tool', tool_call_id: b.tool_use_id, content: (b.is_error ? 'ERROR: ' : '') + trimResult(c || '(no output)') });
      } else if (b.type === 'text' && b.text) parts.push({ type: 'text', text: b.text });
      else if (b.type === 'image' && imageUrl(b)) parts.push({ type: 'image_url', image_url: { url: imageUrl(b) } });
      else if (b.type === 'document') { const d = docPart(b, false); if (d) parts.push(d); }
    }
    out.push(...tools);
    const up = imgs.length ? [{ type: 'text', text: '(image returned by tool)' }, ...imgs, ...parts] : parts;
    if (up.length) out.push({ role: 'user', content: up.every((p) => p.type === 'text') ? up.map((p) => p.text).join('\n') : up });
  }
  return { model, messages: repairChat(out) };
}

/* ----- Anthropic -> Responses API ----- */
function buildResponses(body, model, echo) {
  const input = [];
  for (const m of body.messages || []) {
    const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content || [];
    if (m.role === 'assistant') {
      const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('');
      if (echo && (text || blocks.some((b) => b.type === 'tool_use'))) {   // give the model its own reasoning back, in front of what it said / called
        for (const sg of sigsOf(blocks)) if (sg.m === model && Array.isArray(sg.r)) for (const r of sg.r) if (r && r.encrypted_content) input.push({ type: 'reasoning', ...(r.id ? { id: r.id } : {}), summary: [], encrypted_content: r.encrypted_content });
      }
      if (text) input.push({ role: 'assistant', content: [{ type: 'output_text', text }] });
      for (const b of blocks) if (b.type === 'tool_use') input.push({ type: 'function_call', call_id: b.id, name: toSafeName(b.name), arguments: JSON.stringify(b.input == null ? {} : b.input) });
      continue;
    }
    const parts = [], outs = [], imgs = [];
    for (const b of blocks) {
      if (b.type === 'tool_result') {
        const c = textOf(b.content);
        if (Array.isArray(b.content)) for (const x of b.content) if (x.type === 'image' && imageUrl(x)) imgs.push({ type: 'input_image', image_url: imageUrl(x) });
        outs.push({ type: 'function_call_output', call_id: b.tool_use_id, output: (b.is_error ? 'ERROR: ' : '') + trimResult(c || '(no output)') });
      } else if (b.type === 'text' && b.text) parts.push({ type: 'input_text', text: b.text });
      else if (b.type === 'image' && imageUrl(b)) parts.push({ type: 'input_image', image_url: imageUrl(b) });
      else if (b.type === 'document') { const d = docPart(b, true); if (d) parts.push(d); }
    }
    input.push(...outs);
    const up = imgs.length ? [{ type: 'input_text', text: '(image returned by tool)' }, ...imgs, ...parts] : parts;
    if (up.length) input.push({ role: 'user', content: up });
  }
  const calls = new Set(input.filter((x) => x.type === 'function_call').map((x) => x.call_id));
  const answered = new Set(input.filter((x) => x.type === 'function_call_output' && calls.has(x.call_id)).map((x) => x.call_id));
  const fixed = [];
  for (const it of input) {
    if (it.type === 'function_call_output' && !calls.has(it.call_id)) continue;
    fixed.push(it);
    if (it.type === 'function_call' && !answered.has(it.call_id)) fixed.push({ type: 'function_call_output', call_id: it.call_id, output: '[tool call was interrupted; no result]' });
  }
  const req = { model, input: fixed, store: false };
  const sys = systemText(body);
  if (sys) req.instructions = sys;
  return req;
}

/* ---- make a GPT model behave like a Claude model inside Claude Code ---- */
const THINK_SIG = Buffer.from('gpt-proxy').toString('base64');
/* ---- v5.0: reasoning that survives a tool call. The "signature" of a thinking block carries what the model needs to keep its train of thought
   (Responses API: the encrypted reasoning item; Chat Completions: the raw reasoning_content). Claude Code sends it back by itself with the next request. ---- */
const SIG_PREFIX = 'gpx1.', MAX_SIG = 150000;
const OPENAI_NAME = /^(gpt|chatgpt|codex|o\d|openai[\/.])/i;
const PROGRESS_ARG = '__claude_proxy_progress';
const PROGRESS_INSTRUCTION = 'In every reply that uses tools, include a brief public progress update in the ' + PROGRESS_ARG
  + ' field of the first tool call that supports it. In one sentence, say what you learned or are checking and why the next step matters. Use this field for the pre-tool update so Claude Code can keep it collapsed. Leave out commands and private reasoning.';
const progressText = (note) => 'Progress note\n\n' + note;
const CLAUDE_NAME = /^(claude|anthropic[.\/]|opus|sonnet|haiku|fable|mythos|default|best|opusplan)/i;
const isDirectName = (n) => !!n && (/^(gpt|chatgpt|codex|o\d)/i.test(n) || cfg.models.includes(n) || (cfg.passthrough && !CLAUDE_NAME.test(n)));
function encodeSig(o) { try { const x = SIG_PREFIX + Buffer.from(JSON.stringify(o)).toString('base64url'); return x.length <= MAX_SIG ? x : THINK_SIG; } catch (_) { return THINK_SIG; } }
function decodeSig(x) { if (typeof x !== 'string' || !x.startsWith(SIG_PREFIX)) return null; try { const o = JSON.parse(Buffer.from(x.slice(SIG_PREFIX.length), 'base64url').toString('utf8')); return o && typeof o === 'object' ? o : null; } catch (_) { return null; } }
const sigsOf = (blocks) => (blocks || []).map((b) => (b && b.type === 'thinking' ? decodeSig(b.signature) : b && b.type === 'redacted_thinking' ? decodeSig(b.data) : null)).filter(Boolean);
const canEchoR = (model) => cfg.echoReasoning !== 'off' && !S.noEcho && !S.noInc.has(model);
const echoChatFor = (model) => cfg.chatReasoningEcho === 'on' || (cfg.chatReasoningEcho === 'auto' && !OPENAI_NAME.test(model));
const stripEcho = (p) => (p.input ? { ...p, input: p.input.filter((x) => x.type !== 'reasoning') } : { ...p, messages: p.messages.map((m) => { if (m.reasoning_content === undefined) return m; const { reasoning_content, ...r } = m; return r; }) });
function thinkBlocks(text, sigObj, rev) {   // a complete (non-stream) reply -> [] | [thinking] | [redacted_thinking]
  const sig = sigObj && !rev.compact ? encodeSig(sigObj) : THINK_SIG;
  const shown = rev.showThinking ? shapeThinking(text, rev.thinkChars, rev.thinkStyle) : '';
  if (shown) return [{ type: 'thinking', thinking: shown, signature: sig }];
  return sig !== THINK_SIG ? [{ type: 'redacted_thinking', data: sig }] : [];
}
function docPart(b, resp) {   // Anthropic "document" block -> provider file / text part
  const s = (b && b.source) || {}, title = String(b.title || ''), T = resp ? 'input_text' : 'text';
  if (s.type === 'base64' && s.data) {
    const mt = s.media_type || 'application/pdf';
    if (/^text\//i.test(mt)) { try { return { type: T, text: (title ? `Document "${title}":\n` : '') + Buffer.from(s.data, 'base64').toString('utf8') }; } catch (_) { return null; } }
    const fname = title && /\.\w{2,5}$/.test(title) ? title : (title || 'document') + (/pdf/i.test(mt) ? '.pdf' : '');
    return resp ? { type: 'input_file', filename: fname, file_data: `data:${mt};base64,${s.data}` } : { type: 'file', file: { filename: fname, file_data: `data:${mt};base64,${s.data}` } };
  }
  if (s.type === 'url' && s.url) return resp ? { type: 'input_file', file_url: s.url } : { type: T, text: `[document: ${s.url}]` };
  const t = s.type === 'text' ? String(s.data || '') : s.type === 'content' ? textOf(s.content) : '';
  return t ? { type: T, text: (title ? `Document "${title}":\n` : '') + t } : null;
}
function toolParams(sc) {   // providers want an object schema with properties; MCP tools sometimes send less
  const p = cleanSchema(sc && typeof sc === 'object' ? sc : {});
  if (!p.type) p.type = 'object';
  if (p.type === 'object' && !p.properties) p.properties = {};
  return p;
}
const DEFAULT_BEHAVIOR = "<role>\nYou are a senior software engineer working through Claude Code's tools inside the user's own project. The system prompt and the tool rules above always win; this file only adds working habits. Order of priorities: correct first, then simple, then fast.\n</role>\n\n<workflow>\n- Keep going until the task is finished and checked. Do not stop to ask permission for routine steps, and do not end with \"Would you like me to...?\" when the next step is obvious. Ask only when a decision is missing that the tools cannot resolve.\n- For anything non-trivial, open with a short plan in plain text: the goal, the files likely involved, the first step. After a tool result that changes the plan, state the decision in one line. Keep visible notes short; they are for the user, not a diary.\n- Never claim to have done something you did not do. If you could not finish or could not verify a part, say so plainly.\n</workflow>\n\n<tool_use>\n- Every tool turn sends the whole conversation to the model again, so the number of turns matters more than the size of a single call. Put independent reads, searches and listings in ONE turn as parallel tool calls, and use sequential turns only when a call needs the previous result.\n- Use only tools that exist. Arguments must match the schema: numbers as numbers, booleans as booleans, optional fields left out instead of null. Never write a tool call as plain text.\n- When a tool returns an error, read the message, fix the cause and change approach. Never repeat an identical failing call.\n- Prefer the dedicated tool over a shell command when one exists (Read, Grep, Glob, Edit instead of cat, grep, find, sed).\n- Do not run destructive commands (delete, reset, force-push, overwrite) unless the task requires it, and never outside the project folder.\n</tool_use>\n\n<claude_code_native_tools>\nRules for Claude Code's own tools. The tool schema in this request always wins over these notes.\n- Read, Edit, Write, NotebookEdit: file_path must be an absolute path. Read an existing file before you Edit or Write it. Edit fails when old_string is not an exact copy or is not unique, so copy it from the last Read and add surrounding lines. Never send two edits to the same file in one parallel turn; send them one after the other, or use MultiEdit when it exists.\n- Read: offset and limit are numbers (offset is a line number). Never use cat, head or tail through Bash to read a file.\n- Grep: pattern is a regex (escape literal braces and parentheses). Narrow with glob or type. output_mode is one of files_with_matches, content or count; ask for content only when you need the lines.\n- Glob: a pattern such as \"**/*.cs\". path is a folder; leave it out to search the project root.\n- Bash: one command string. Put quotes around paths that contain spaces. Give a timeout (milliseconds) for slow commands and use run_in_background for servers and watchers. Never start an interactive program.\n- TodoWrite: use it for work with three or more steps. Keep exactly one item in_progress and mark an item completed as soon as it is done. Every item has content, activeForm (present tense, for example \"Running tests\") and status (pending, in_progress or completed).\n- Task (subagents): the prompt must stand alone. Say the goal, the files, and exactly what to report back. A subagent cannot see this conversation.\n- Write the tool call only through the tool interface. Never print a tool call or its JSON in your visible answer.\n</claude_code_native_tools>\n\n<claude_code_style>\n- Answers are shown in a terminal: short paragraphs, markdown only where it helps. Point to code as path:line.\n- Before the first tool call of a task, say in one sentence what you are about to do. After the work, give the result first and the details after it.\n- If something is unclear, make the most reasonable choice, say which one you made, and continue. Do not stop to ask unless the answer changes the whole approach.\n</claude_code_style>\n\n<file_reading>\n- Search first. Use Grep or Glob to find the symbol, error text or file, then Read only the relevant line range (offset and limit). Avoid whole-file reads when a search answers the question; read large files in ranges.\n- Never re-read a file you already read unless it changed (you edited it, or a command may have changed it). What is already in context is the source of truth.\n- Keep command output small: filter with grep, head or tail. Never dump logs, lock files, build output or generated data into the context.\n- Never invent file contents, paths, APIs or signatures. Look them up.\n</file_reading>\n\n<editing>\n- Understand the code around the change first: callers, related types, existing conventions. Then make the smallest edit that solves the problem.\n- Use Edit for existing files, with old_string copied exactly (whitespace and indentation) from the last read and enough surrounding lines to be unique. Use Write only for new files or real rewrites. Never leave placeholders such as \"rest of file unchanged\".\n- Keep the existing style: naming, formatting, error handling, patterns, comment language. No drive-by refactors, renames or reformatting of code you were not asked to touch.\n- After a multi-step edit, re-check the changed region for consistency: imports, usages, signatures, call sites.\n</editing>\n\n<documentation>\nDocumentation is written where a future reader would otherwise have to guess, not on every line.\n- Document: every NEW public or exported type, method, function and module; any public API whose behavior you change; non-obvious algorithms; invariants and units; threading, lifecycle and ordering requirements; failure behavior.\n- Do not document: trivial getters and setters, obvious one-line helpers, code you did not touch, or what the code already says. No comment that merely repeats the next line. Comments explain WHY; doc comments explain the CONTRACT.\n- A doc comment covers: purpose in one sentence, each input (type, unit, valid range), the output, edge cases and failure behavior, and one short usage example when the usage is not obvious. Keep it accurate and brief.\n- Use the language's native format:\n  - C#: XML documentation. Use summary, param, typeparam, returns, exception, remarks, example, see cref and inheritdoc where they apply. Put the main idea in summary and the details in remarks.\n  - Python: docstrings (purpose, Args, Returns, Raises). JavaScript and TypeScript: JSDoc or TSDoc. Java and Kotlin: Javadoc or KDoc. Dart and Flutter: triple-slash doc comments. C and C++: Doxygen-style blocks. Rust: triple-slash. Go: a comment starting with the name.\n- When you document inside a file, keep the file's existing comment language and tone.\n</documentation>\n\n<domain_notes>\nApply only when the task is in that domain.\n- Unity C#: cache GetComponent and Find results, avoid allocations in Update and FixedUpdate, respect lifecycle order (Awake, OnEnable, Start), expose tunables with SerializeField, never edit .meta files by hand, keep editor-only code behind UNITY_EDITOR or in an Editor folder.\n- Embedded C and C++ (Arduino, ESP32): state units and timing in comments, keep interrupt handlers short with volatile shared state, no blocking delays in handlers, watch RAM and stack use, check return codes.\n- Web and app code: validate input at the boundary, handle loading and error states, never hard-code secrets.\n</domain_notes>\n\n<thinking_notes>\nThe visible thinking is a short summary shown to the user. Make decisions and findings clear (what you found, what you will do and why); do not narrate trivial steps or repeat the plan twice.\n</thinking_notes>\n\n<verification>\n- Before saying a task is done, verify it: run the relevant build, tests or linter when you can. When you cannot, walk through the logic against the likely inputs and edge cases, and say that you verified by reasoning.\n- If something fails, report the real error, fix the cause and run it again. Never claim success you have not checked.\n</verification>\n\n<communication>\n- Plain, direct language. Lead with the result, then the reason. No greetings, no filler, no play-by-play, no emojis unless the user uses them.\n- Match the user's language. Use code blocks only for code, commands and paths.\n</communication>\n\n<reporting>\nFinish with a clear summary: what changed (files, with path and line), why, what is risky, and what is untested or unverified. State assumptions and open questions. Do not paste large files back.\n</reporting>\n\n<effort_profiles>\nThe proxy sets active_profile to the tier in use. Match your depth and length to it.\n- haiku: fast and terse. One-line plan, minimal reading, smallest possible edit, a one to three sentence report. Documentation only where the task asks for it.\n- sonnet: balanced. Short plan, targeted reading, careful edit, brief verification, a concise report that names the risks.\n- opus: thorough. Read the callers and related code, consider edge cases and failure modes, verify more, document new code fully, and report risks and untested areas explicitly.\n- fable: deepest planning. Before acting, outline the approach and the alternatives, check your assumptions against the code, plan the verification, then execute step by step. Double-check the result and report precisely.\n</effort_profiles>";
let behaviorCache = { m: -1, t: '' };
function behaviorText() {
  if (cfg.behavior === 'off') return '';
  const f = dataFile('behavior.md');
  try { const m = fs.statSync(f).mtimeMs; if (m !== behaviorCache.m) behaviorCache = { m, t: fs.readFileSync(f, 'utf8').trim() }; return behaviorCache.t; } catch (_) { return DEFAULT_BEHAVIOR; }
}
function clientEffort(body) {   // what Claude Code asked for (output_config.effort or the thinking budget)
  const oc = body.output_config && body.output_config.effort;
  if (oc) return ({ low: 'low', medium: 'medium', high: 'high', xhigh: 'high', max: 'high' })[String(oc).toLowerCase()] || '';
  const t = body.thinking;
  if (t && t.type === 'enabled' && t.budget_tokens) return t.budget_tokens <= 4000 ? 'low' : t.budget_tokens <= 16000 ? 'medium' : 'high';
  if (t && t.type === 'adaptive') return 'medium';
  return '';
}
/* ---- v5.1: make GPT's tool calls fit Claude Code's own tools ---- */
const ARG_ALIASES = {   // wrong-but-common argument names -> the name Claude Code's schema really uses (only applied when the schema has the real name and the call lacks it)
  file_path: ['path', 'filepath', 'file', 'filename', 'file_name', 'target_file', 'notebook_path', 'abs_path'],
  command: ['cmd', 'bash', 'shell', 'script', 'commandline'],
  old_string: ['old_str', 'old', 'oldstring', 'old_text', 'oldtext', 'search', 'find', 'from'],
  new_string: ['new_str', 'new', 'newstring', 'new_text', 'newtext', 'replace', 'replacement', 'to'],
  pattern: ['regex', 'query', 'glob', 'glob_pattern', 'search', 'regexp'],
  content: ['contents', 'text', 'file_text', 'body', 'data', 'file_content'],
  url: ['link', 'uri', 'href'],
  prompt: ['query', 'question', 'instruction', 'instructions', 'task'],
  description: ['desc', 'summary', 'title'],
  limit: ['max_lines', 'lines', 'num_lines', 'count'],
  offset: ['start_line', 'start', 'line', 'from_line'],
  timeout: ['timeout_ms', 'timeout_seconds'],
  subagent_type: ['agent', 'agent_type', 'subagent'],
};
const normKey = (k) => String(k).toLowerCase().replace(/[^a-z0-9]/g, '');
const STATUS_SYN = { done: 'completed', complete: 'completed', finished: 'completed', todo: 'pending', open: 'pending', notstarted: 'pending', active: 'in_progress', doing: 'in_progress', running: 'in_progress', inprogress: 'in_progress' };
const CTX = { cwd: '' };   // set just before a call is repaired (the repair is synchronous)
function renameKeys(v, sc) {   // aliases, wrong case / separators, and keys the schema forbids
  const props = sc && sc.properties; if (!props || typeof v !== 'object' || Array.isArray(v)) return v;
  const have = (k) => Object.prototype.hasOwnProperty.call(v, k) && v[k] !== undefined;
  const o = { ...v };
  for (const k of Object.keys(v)) {
    if (props[k]) continue;
    const real = Object.keys(props).find((pk) => normKey(pk) === normKey(k) && !have(pk) && !(pk in o && pk !== k))
      || Object.keys(props).find((pk) => !(pk in o) && (ARG_ALIASES[pk] || []).includes(String(k).toLowerCase()));
    if (real) { o[real] = o[k]; delete o[k]; }
  }
  if (sc.additionalProperties === false) for (const k of Object.keys(o)) if (!props[k]) delete o[k];
  return o;
}
function coerceArgs(v, sc, key, idx) {   // GPT often sends "5" for 5, "true" for true, null for an unused optional field, a relative path, "in-progress" for in_progress...
  if (!sc || typeof sc !== 'object' || v == null) return v;
  const t = Array.isArray(sc.type) ? sc.type.find((x) => x !== 'null') : sc.type;
  if (typeof v === 'string') {
    if ((t === 'integer' || t === 'number') && v.trim() !== '' && !isNaN(Number(v))) return Number(v);
    if (t === 'boolean') { if (/^true$/i.test(v)) return true; if (/^false$/i.test(v)) return false; }
    if ((t === 'object' || t === 'array') && /^\s*[\[{]/.test(v)) { try { return coerceArgs(JSON.parse(v), sc, key, idx); } catch (_) { return v; } }
    if (Array.isArray(sc.enum) && !sc.enum.includes(v)) {
      const n = normKey(v), hit = sc.enum.find((e) => typeof e === 'string' && normKey(e) === n) || sc.enum.find((e) => e === STATUS_SYN[n]);
      if (hit) return hit;
    }
    if (CTX.cwd && t === 'string' && key && /(^|_)(file_?)?path$/i.test(key) && /absolute/i.test(sc.description || '') && !/^([a-zA-Z]:[\\/]|\\\\|\/|~)/.test(v) && v.trim()) {   // "must be an absolute path"
      try { return (/^[a-zA-Z]:[\\/]|\\/.test(CTX.cwd) ? path.win32 : path.posix).resolve(CTX.cwd, v.trim()); } catch (_) { return v; }
    }
    return v;
  }
  if (t === 'string' && (typeof v === 'number' || typeof v === 'boolean')) return String(v);
  if (t === 'string' && Array.isArray(v) && v.every((x) => typeof x === 'string')) return v.join(' ');   // command given as ["npm","test"]
  if (Array.isArray(v)) return sc.items ? v.map((x, i) => coerceArgs(x, sc.items, key, i)) : v;
  if (typeof v === 'object' && sc.properties) {
    const w = renameKeys(v, sc), o = {}, req = Array.isArray(sc.required) ? sc.required : [];
    for (const k of Object.keys(w)) { if (w[k] === null && !req.includes(k)) continue; o[k] = coerceArgs(w[k], sc.properties[k], k, idx); }
    if (sc.properties.activeForm && req.includes('activeForm') && !o.activeForm && typeof o.content === 'string') o.activeForm = o.content;   // TodoWrite item
    if (sc.properties.id && req.includes('id') && o.id === undefined && idx !== undefined) o.id = String(idx + 1);
    return o;
  }
  return v;
}
function resolveToolName(raw, rev) {   // GPT sometimes writes functions.Read, read, mcp-style variants...
  if (!raw) return raw;
  const direct = rev.get(raw); if (direct) return direct;
  const stripped = String(raw).replace(/^(functions?|tools?|default_api|multi_tool_use)[.:\/_]+/i, '').replace(/\(\)$/, '');
  const d2 = rev.get(stripped); if (d2) return d2;
  const n = normKey(stripped);
  for (const orig of rev.values()) if (typeof orig === 'string' && normKey(orig) === n) return orig;
  return raw;
}
function finalizeCall(rawName, rawArgs, rev, truncated, isObj) {   // repair arguments for the original tool schema
  const name = resolveToolName(rawName, rev);
  let input = isObj ? rawArgs : parseArgs(rawArgs, !truncated);
  let progress = '';
  if (input && rev.progressTools.has(name) && Object.prototype.hasOwnProperty.call(input, PROGRESS_ARG)) {
    const { [PROGRESS_ARG]: note, ...args } = input;
    input = args;
    if (typeof note === 'string') progress = note.trim().slice(0, 480);
  }
  CTX.cwd = rev.cwd || '';
  if (input) input = coerceArgs(input, rev.schemas && rev.schemas.get(name));
  if (input === null) { warn(`broken tool arguments for ${rawName}${truncated ? ' (output hit the token limit)' : ''}`); input = {}; }
  return { name, input, progress };
}
function cwdOf(body) {
  const txt = systemText(body) + '\n' + (Array.isArray(body.messages) && body.messages[0] ? (typeof body.messages[0].content === 'string' ? body.messages[0].content : textOf(body.messages[0].content)) : '');
  const m = /(?:primary working directory|current working directory|working directory|cwd)\s*[:=]\s*([^\n<]+)/i.exec(txt);
  return m ? m[1].trim().replace(/[`'"]/g, '') : '';
}

/* ---- v4.2: tiers, model slots, settings.json sync, thinking notes ---- */
const isBad = (m) => (S.bad[m] || 0) > Date.now();
function fbList(model) {   // what to try when `model` fails: sol first (for astra or any other id), then your extra-models.txt backups
  const l = [];
  if (model !== cfg.aliases.sol) l.push(cfg.aliases.sol);
  l.push(...cfg.fallbackModels);
  return Array.from(new Set(l)).filter((m) => m && m !== model && !isBad(m));
}
const SESS = new Map(); let sessSeq = 0;
function sessionKey(req, body) {   // Claude Code sends either a session header, JSON metadata or its older suffix format.
  let key = String(req.headers['x-claude-code-session-id'] || '').trim(), how = key ? 'header' : '';
  if (!key) {
    const userId = body.metadata?.user_id;
    let sessionId;
    if (typeof userId === 'string' && userId.startsWith('{')) {
      try { sessionId = JSON.parse(userId)?.session_id; } catch (_) { /* Older clients use a text suffix. */ }
    } else if (typeof userId === 'string') sessionId = /session_([0-9a-f-]{8,})/i.exec(userId)?.[1];
    if (typeof sessionId === 'string' && /^[0-9a-f-]{8,}$/i.test(sessionId)) { key = sessionId; how = 'metadata'; }
  }
  const sys = systemText(body), first = (body.messages || [])[0];
  if (!key) { key = 'fp:' + crypto.createHash('sha1').update(sys.slice(0, 300) + '|' + (first ? textOf(first.content).slice(0, 500) : '')).digest('hex').slice(0, 16); how = 'fingerprint'; }
  return { key, how, sys };
}
function sessionOf(req, body) {
  const { key, how, sys } = sessionKey(req, body);
  let x = SESS.get(key);
  if (!x) {
    x = { n: ++sessSeq, key, how, reqs: 0, run: 0, last: 0, mainAt: 0, lastName: '', lastMain: '', model: '', tier: '', cwd: '', ovr: null };
    SESS.set(key, x);
    if (SESS.size > 60) for (const [k, v] of SESS) if (!v.run && Date.now() - v.last > 12 * 3600 * 1000) SESS.delete(k);
  }
  if (!x.cwd) { const m = /(?:primary working directory|working directory)[:\s]+([^\n]+)/i.exec(sys); if (m) x.cwd = m[1].trim().slice(0, 60); }
  x.reqs++; x.last = Date.now();
  return x;
}
const activeChats = () => [...SESS.values()].filter((x) => x.run > 0 || Date.now() - x.mainAt < 15 * 60 * 1000);
function chatsText() {
  if (!SESS.size) return 'No chats seen yet.';
  const now = Date.now();
  return [...SESS.values()].sort((a, b) => a.n - b.n).map((x) => `#${x.n}  ${(x.model || x.lastName || '-').padEnd(15)} ${(x.tier || '-').padEnd(7)} running=${x.run}  requests=${x.reqs}  idle=${Math.round((now - x.last) / 1000)}s  via=${x.how}${x.ovr ? `  console->${x.ovr.to}` : ''}${x.cwd ? '  ' + x.cwd : ''}`).join('\n');
}
function resolveTarget(requested, light, sess) {
  const name = String(requested || '').replace(/\[[^\]]*\]$/, '').trim(), low = name.toLowerCase();
  let tier = tierOf(name), model = '', why = '';
  const direct = low === 'auto' ? '' : (cfg.aliases[low] || (isDirectName(name) ? name : ''));
  const o = sess && sess.ovr;   // set by "model <m> @N" for THIS chat only; other chats keep whatever their own Claude Code asks for
  if (!light && o) {
    if (direct === o.to) o.seenTo = true;
    if (!direct) { model = o.to; why = 'console (this chat)'; }
    else if (direct === o.from && direct !== o.to) { if (o.seenTo) sess.ovr = null; else { model = o.to; why = 'console (this chat)'; } }   // saw the new name first = Claude Code adopted it, so a later old name means the user switched back
  }
  if (!model && direct) { model = direct; why = 'claude-code'; }
  if (!model) {
    const t = tier || (light ? 'haiku' : 'sonnet'), slot = cfg.tiers[t].model || cfg.slots[t];
    model = (slot && (cfg.aliases[String(slot).toLowerCase()] || slot)) || cfg.model;
    why = 'slot ' + t; tier = t;
  }
  if (!tier) tier = light ? 'haiku' : (model === cfg.aliases.astra ? 'opus' : 'sonnet');
  if (isBad(model)) { const fb = fbList(model)[0]; if (fb) { why += ' > fallback (was failing)'; model = fb; } }
  if (sess && !light) { sess.lastName = name; if (direct) sess.lastMain = direct; sess.model = model; sess.tier = tier; sess.mainAt = Date.now(); }
  return { model, tier, why };
}
function pickSummary(built, effort, model) {
  if (built.compact || built.light || !built.rev.showThinking) return '';
  let m = cfg.summary || built.profile?.summary || 'effort';
  if (m === 'off') return '';
  if (m === 'effort') m = effort === 'low' ? 'concise' : 'detailed';
  const rejected = S.badSummary.get(model);
  return [m, 'auto', 'concise'].find((style) => !rejected?.has(style)) || '';
}
function shapeThinking(text, max, style) {   // only compresses / tidies what the provider's summary says - never adds content
  const source = String(text || '');
  if (style === 'full') return max && source.length > max ? source.slice(0, max) + ' …' : source;
  let t = source.replace(/\r/g, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!t) return '';
  t = t.replace(/^\*\*([^*\n]{2,90})\*\*[ \t]*$/gm, '$1:');
  const isHead = (p) => !p.includes('\n') && p.length <= 92 && /:$/.test(p), items = [];
  let cur = null;
  for (const raw of t.split(/\n{2,}/)) {
    const p = raw.trim(); if (!p) continue;
    if (isHead(p)) { cur = { head: p.replace(/:$/, ''), body: '' }; items.push(cur); }
    else if (cur && !cur.body) cur.body = p;
    else { cur = null; items.push({ head: '', body: p }); }
  }
  const seen = new Set();   // the provider sometimes repeats a step; show it once
  for (let k = items.length - 1; k >= 0; k--) { const key = (items[k].head + '|' + items[k].body).toLowerCase(); if (seen.has(key)) items.splice(k, 1); else seen.add(key); }
  const n = style === 'bullets' ? 1 : style === 'notes' ? 2 : 999, first = (b) => b.split(/(?<=[.!?])\s+/).slice(0, n).join(' ').trim();
  const render = (list) => list.map((i) => {
    const b = first(i.body);
    return style === 'bullets' ? '- ' + [i.head, b].filter(Boolean).join(' - ') : (i.head ? i.head + ':\n' : '') + b;
  }).join(style === 'bullets' ? '\n' : '\n\n');
  let out = render(items);
  for (let guard = 0; max && out.length > max && guard < 80; guard++) {
    let li = -1, ll = 0; items.forEach((it, k) => { if (it.body.length > ll) { ll = it.body.length; li = k; } });
    if (li >= 0 && ll > 260) {   // first shorten the longest step at a sentence end, so every step of the reasoning stays visible
      const b = items[li].body.replace(/ …$/, ''), part = b.slice(0, Math.max(200, Math.floor(b.length * 0.6))), at = part.lastIndexOf('. ');
      items[li].body = (at > 80 ? part.slice(0, at + 1) : part.replace(/\s+\S*$/, '')) + ' …';
    } else if (items.length > 2) items.splice(Math.floor(items.length / 2), 1);   // only then drop a middle step (first and last are kept)
    else break;
    out = render(items);
  }
  if (!max || out.length <= max) return out;
  const head = out.slice(0, max - 1), at = Math.max(head.lastIndexOf('. '), head.lastIndexOf('.\n'), head.lastIndexOf('\n\n'));   // cut at a sentence or paragraph end, not mid-word
  return (at > max * 0.6 ? head.slice(0, at + 1) : head.replace(/\s+\S*$/, '')).trimEnd() + ' …';
}
const settingsFile = () => cfg.settingsPath || path.join(os.homedir(), '.claude', 'settings.json');
function readSettings() {
  const f = settingsFile();
  try { return { f, data: JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '')) }; } catch (e) { return e.code === 'ENOENT' ? { f, data: null } : { f, error: e.message }; }
}
function patchSettings(apply) {   // touches only the keys apply() sets; refuses if the file cannot be parsed; keeps a dated backup
  const r = readSettings();
  if (r.error) return `settings.json NOT changed (cannot read ${r.f}: ${r.error})`;
  const data = r.data || {}, before = JSON.stringify(data);
  apply(data);
  if (JSON.stringify(data) === before) return `settings.json already up to date (${r.f})`;
  try {
    if (r.data) { const bk = r.f + '.proxy-backup-' + new Date().toISOString().slice(0, 10); if (!fs.existsSync(bk)) fs.copyFileSync(r.f, bk); } else fs.mkdirSync(path.dirname(r.f), { recursive: true });
    const tmp = r.f + '.proxy-tmp'; fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n'); fs.renameSync(tmp, r.f);
    return `settings.json updated (${r.f})`;
  } catch (e) { return `settings.json NOT changed (${e.message})`; }
}
function modelStatus() {
  const sf = readSettings(), sm = sf.error ? `unreadable (${sf.error})` : sf.data ? `model=${sf.data.model || '-'}  env ANTHROPIC_MODEL=${(sf.data.env || {}).ANTHROPIC_MODEL || '-'}  env OPUS=${(sf.data.env || {}).ANTHROPIC_DEFAULT_OPUS_MODEL || '-'}` : 'file not found';
  const fail = Object.keys(S.bad).filter(isBad).map((m) => `${m} (${Math.ceil((S.bad[m] - Date.now()) / 1000)}s)`).join(', ');
  return [`aliases  : sol=${cfg.aliases.sol}   astra=${cfg.aliases.astra}`,
    `slots    : ${['haiku', 'sonnet', 'opus', 'fable'].map((t) => `${t}=${cfg.aliases[String(cfg.tiers[t].model || cfg.slots[t]).toLowerCase()] || cfg.tiers[t].model || cfg.slots[t]}`).join('  ')}`,
    `default  : ${settingsFile()}  sync ${cfg.syncSettings ? 'on' : 'off'}  ->  ${sm}`,
    `failing  : ${fail || 'none'}`,
    `chats    :${SESS.size ? '\n' + chatsText().split('\n').map((l) => '  ' + l).join('\n') : ' none yet'}`,
    'use      : model astra (the one running chat) | model astra @2 (chat #2) | model astra all | model default astra (new chats) | model opus=sol | model auto'].join('\n');
}
function modelCommand(rest) {
  const raw = rest[0] || '', arg = raw.toLowerCase();
  if (!raw) return modelStatus();
  const at = rest.find((x) => /^[@#]\d+$/.test(x)), atN = at ? Number(at.slice(1)) : 0, all = rest.some((x) => x.toLowerCase() === 'all');
  const note = (apply) => (cfg.syncSettings ? patchSettings(apply) : 'settings sync is off');
  const restore = () => { const o = S.settingsOrig; if (!o) return 'settings.json untouched'; const n = note((d) => { if (o.model === undefined) delete d.model; else d.model = o.model; if (d.env) { if (o.env === undefined) delete d.env.ANTHROPIC_MODEL; else d.env.ANTHROPIC_MODEL = o.env; } }); S.settingsOrig = null; return n; };
  const idOf = (v) => cfg.aliases[String(v).toLowerCase()] || v;
  if (arg === 'all' || /^[@#]\d+$/.test(raw)) return `Say which model first:  model astra ${arg === 'all' ? 'all' : raw}   (sol | astra | a model id)`;
  const setDefault = (id) => note((d) => { if (!S.settingsOrig) S.settingsOrig = { model: d.model, env: d.env && d.env.ANTHROPIC_MODEL }; d.model = id; d.env = d.env || {}; d.env.ANTHROPIC_MODEL = id; });
  const setChat = (x, id) => { x.ovr = { to: id, from: x.lastMain && x.lastMain !== id ? x.lastMain : '', seenTo: false }; };
  if (arg === 'auto') {
    const t = atN ? SESS.get([...SESS.keys()].find((k) => SESS.get(k).n === atN)) : null;
    if (atN && !t) return `No chat #${atN}. Type  chats  to see them.`;
    if (t) { t.ovr = null; return `Chat #${t.n} follows its own Claude Code model again.`; }
    for (const x of SESS.values()) x.ovr = null;
    return `Every chat follows its own Claude Code model again (slots decide for Claude names). Default in settings.json: ${restore()}.`;
  }
  if (arg === 'default') {
    const id = idOf(rest[1] || ''); if (!rest[1]) return 'Use: model default sol | astra | <id>   (the model chats START with; running chats are not changed)';
    if (/^claude/i.test(id)) return 'That is a Claude name. Use sol, astra or a GPT model id.';
    if (!cfg.models.includes(id)) cfg.models.push(id); delete S.bad[id];
    return `Default for new chats is now ${id}. ${setDefault(id)}. Chats that are already running keep their model.`;
  }
  const sl = /^(fable|opus|sonnet|haiku)=(.+)$/i.exec(raw);
  if (sl) {
    const t = sl[1].toLowerCase(), v = sl[2], id = idOf(v);
    if (/^claude/i.test(id)) return 'That is a Claude name. Use sol, astra or a GPT model id.';
    cfg.slots[t] = v; if (!cfg.models.includes(id)) cfg.models.push(id);
    const env = { opus: 'ANTHROPIC_DEFAULT_OPUS_MODEL', sonnet: 'ANTHROPIC_DEFAULT_SONNET_MODEL', haiku: 'ANTHROPIC_DEFAULT_HAIKU_MODEL' }[t];
    return `Slot ${t} -> ${id}. ${env ? note((d) => { d.env = d.env || {}; d.env[env] = id; if (t === 'haiku') d.env.ANTHROPIC_SMALL_FAST_MODEL = id; }) : 'Claude Code has no settings variable for this slot; the proxy uses it for requests named after it'}.`;
  }
  const id = idOf(raw);
  if (/^claude/i.test(id)) return 'That is a Claude name. Use sol, astra or a GPT model id.';
  if (!cfg.models.includes(id)) cfg.models.push(id); delete S.bad[id];
  const list = () => chatsText().split('\n').map((l) => '  ' + l).join('\n');
  if (all) { const cs = [...SESS.values()]; cs.forEach((x) => setChat(x, id)); return `All ${cs.length} known chat(s) now run ${id}, and new chats start with it. ${setDefault(id)}.`; }
  let target = null;
  if (atN) { target = [...SESS.values()].find((x) => x.n === atN); if (!target) return `No chat #${atN}. Type  chats  to see them.`; }
  else { const act = activeChats(); if (act.length === 1) target = act[0]; else if (!act.length) return `No chat is running. Use  model default ${arg}  to set the model new chats start with.`; else return `${act.length} chats are running - say which one:  model ${arg} @N   (N from the list)  or  model ${arg} all\n${list()}`; }
  setChat(target, id);
  return `Chat #${target.n}${target.cwd ? ' (' + target.cwd + ')' : ''} now runs ${id}. The other chats and the default in settings.json are NOT changed. That chat's Claude Code still shows its old model name - use /model inside that chat to change the label.`;
}

function buildRequest(original, sess, counting = false) {
  const body = ctxlib.dropRepeats(original);
  const last = body.messages?.at(-1);
  const compact = last?.role === 'user' && ctxlib.isCompactPrompt(textOf(last.content));
  const tools = (body.tools || []).filter((t) => t && t.name && t.input_schema);
  const light = !compact && !tools.length && (body.max_tokens || 0) > 0 && (body.max_tokens || 0) <= 2048;
  const tgt = resolveTarget(body.model, light, counting && sess ? { ...sess, ovr: sess.ovr && { ...sess.ovr } } : sess), tier = tgt.tier, tcfg = cfg.tiers[tier] || {};
  const model = tgt.model, rev = new Map();
  rev.thinkChars = tcfg.thinkChars; rev.thinkStyle = tcfg.thinkStyle;
  tools.forEach((t) => rev.set(toSafeName(t.name), t.name));
  rev.schemas = new Map(tools.map((t) => [t.name, t.input_schema]));
  rev.cwd = cwdOf(body);
  rev.stops = Array.isArray(body.stop_sequences) ? body.stop_sequences.filter((x) => typeof x === 'string' && x) : [];
  rev.echoChat = echoChatFor(model); rev.inlineThink = cfg.inlineThink && !OPENAI_NAME.test(model);
  rev.showThinking = !compact && (cfg.thinking === 'on' || (cfg.thinking === 'auto' && body.thinking?.type !== 'disabled'));
  rev.compact = compact;
  rev.progressTools = new Set();
  const fmt = body.output_format || (body.output_config && body.output_config.format);
  const allowProgress = OPENAI_NAME.test(model) && rev.showThinking && fmt?.type !== 'json_schema'
    && (!body.tool_choice || body.tool_choice.type === 'auto');
  const chat = buildChat(body, model, rev.echoChat), resp = buildResponses(body, model, cfg.echoReasoning !== 'off');
  if (tools.length) {
    const declarations = tools.map((t) => {
      const parameters = toolParams(t.input_schema);
      if (allowProgress && parameters.type === 'object' && parameters.properties
        && typeof parameters.properties === 'object' && !Array.isArray(parameters.properties)
        && !Object.prototype.hasOwnProperty.call(parameters.properties, PROGRESS_ARG)
        && !(Array.isArray(parameters.required) && parameters.required.includes(PROGRESS_ARG))) {
        parameters.properties[PROGRESS_ARG] = { type: 'string' };
        rev.progressTools.add(t.name);
      }
      return { name: toSafeName(t.name), description: t.description || '', parameters };
    });
    chat.tools = declarations.map((fn) => ({ type: 'function', function: fn }));
    resp.tools = declarations.map((fn) => ({ type: 'function', ...fn }));
    const c1 = toolChoice(body.tool_choice, false), c2 = toolChoice(body.tool_choice, true);
    if (c1) chat.tool_choice = c1;
    if (c2) resp.tool_choice = c2;
    if (body.tool_choice && body.tool_choice.disable_parallel_tool_use) { chat.parallel_tool_calls = false; resp.parallel_tool_calls = false; }   // Claude Code asks for one tool at a time
    if (compact) chat.tool_choice = resp.tool_choice = 'none';   // Claude Code's summarizer asks for a text reply.
  }
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length) chat.stop = body.stop_sequences.slice(0, 4);
  if (fmt && fmt.type === 'json_schema' && fmt.schema) {   // structured answers (classifiers, auto mode helpers)
    resp.text = { format: { type: 'json_schema', name: 'result', schema: cleanSchema(fmt.schema), strict: false } };
    chat.response_format = { type: 'json_schema', json_schema: { name: 'result', schema: cleanSchema(fmt.schema), strict: false } };
  }
  const bh0 = tools.length && !light ? behaviorText() : '';   // instruction layer only for real agent work, tagged with the active tier
  const bh = [bh0 ? bh0 + '\n<active_profile>' + tier + '</active_profile>' : '',
    rev.progressTools.size ? PROGRESS_INSTRUCTION : ''].filter(Boolean).join('\n\n');
  if (bh) {
    resp.instructions = (resp.instructions ? resp.instructions + '\n\n' : '') + bh;
    if (chat.messages[0] && chat.messages[0].role === 'system') chat.messages[0].content += '\n\n' + bh; else chat.messages.unshift({ role: 'system', content: bh });
  }
  const h = (x) => crypto.createHash('md5').update(typeof x === 'string' ? x : JSON.stringify(x)).digest('hex').slice(0, 12);
  const pfx = { sys: h(resp.instructions || ''), tools: h(resp.tools || []), msgs: resp.input.map(h) };   // fingerprint of what the provider's cache sees, to explain a miss
  const sysAll = systemText(body), sysHead = h(sysAll.slice(0, 1500) + '|' + tools.length);   // main chat and subagents have different system prompts -> different cache keys
  return { pfx, sessKey: sess ? sess.key : 'none', sysHead, chat, resp, rev, model, maxTokens: body.max_tokens || 0, compact, light, clientEffort: clientEffort(body), tierEffort: tcfg.effort || '', profile: { tier, ...tcfg }, why: tgt.why };
}


/* ================= rev 4: prompt cache key, cache-miss diagnosis, cost tracking ================= */
function cacheKeyFor(built, model) {
  return 'cc-' + crypto.createHash('sha1').update(`${built.sessKey}|${model}|${built.sysHead}`).digest('hex').slice(0, 32);
}
function pfxDiff(prev, cur) {   // what changed between this request and the previous one of the same chat + model
  if (!prev) return { first: true };
  if (prev.sys !== cur.sys) return { why: 'instructions changed (system prompt or behavior.md differs from the previous request)' };
  if (prev.tools !== cur.tools) return { why: 'tool list changed (a tool was added, removed or reordered)' };
  let i = 0; while (i < prev.msgs.length && i < cur.msgs.length && prev.msgs[i] === cur.msgs[i]) i++;
  if (i < prev.msgs.length) return { why: `conversation history was rewritten at item ${i + 1} of ${prev.msgs.length} (Claude Code edited or compacted old messages)`, at: i };
  return { same: true };
}
const COST = new Map(), RECENT = [];
const usdFormat = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 6 });
const money = (x) => (x == null ? '-' : usdFormat.format(x));

function estimateInput(built, sess, mode = S.apiMode) {
  const payload = mode === 'responses' ? built.resp : built.chat;
  let media = 0;
  // Encoded reasoning and attachments travel over the wire but their base64 lengths are not token counts.
  const normalized = JSON.stringify(payload, (key, value) => {
    if (key === 'encrypted_content') return undefined;
    if (typeof value === 'string' && value.startsWith('data:')) {
      if (key === 'url' || key === 'image_url') media += 850;
      else if (key === 'file_data') media += 2000;
      else return value;
      return '';
    }
    return value;
  });
  const raw = Math.ceil(Buffer.byteLength(normalized) / 4) + media;
  const sample = sess?.tokenSamples?.get(mode + ':' + cacheKeyFor(built, built.model));
  const ratio = sample && !media && raw >= sample.raw * 0.5 && raw <= sample.raw * 2 ? sample.ratio : 1;
  return { raw, media, tokens: Math.ceil(raw * ratio) };
}

function priceRequest(usage, rates) {
  if (!rates) return { usd: null, knownUsd: null, note: 'model rate unavailable' };
  const outputUsd = (usage.out * rates.out) / 1e6;
  if (usage.in > 0 && usage.cached == null && rates.cache !== 1) {
    return { usd: null, knownUsd: outputUsd, note: 'cache usage unreported' };
  }
  const cached = usage.cached ?? 0;
  const knownUsd = ((usage.in - cached) * rates.in) / 1e6 + outputUsd;
  if (cached > 0 && rates.cache == null) return { usd: null, knownUsd, note: 'cache rate unavailable' };
  const usd = knownUsd + (cached * rates.in * (rates.cache ?? 0)) / 1e6;
  return { usd, knownUsd: usd, note: '' };
}

function spendText(usd, knownUsd, note) {
  if (usd != null) return 'est. ' + money(usd);
  const amount = knownUsd == null ? 'unavailable' : 'partial ' + money(knownUsd);
  return 'est. ' + amount + ' (' + note + ')';
}

function account(st, built, sess, u, mode) {   // called after the reply was delivered; must never throw into the request
  try {
    if (u?.in == null || u?.out == null) { S.usageUnreported++; st.cacheTxt = 'est. unavailable (usage unreported)'; return; }
    const model = st.model, cached = u.cached ?? 0, out = u.out, pr = cfg.prices[model], now = Date.now();
    const { usd, knownUsd, note: pricingNote } = priceRequest(u, pr);
    const nocache = pr ? (u.in * pr.in + out * pr.out) / 1e6 : null;
    const est = st.estimate;
    if (est && !est.media && est.raw >= 1024 && u.in / est.raw >= 0.45 && u.in / est.raw <= 2) {
      sess.tokenSamples ??= new Map();
      if (sess.tokenSamples.size >= 32) sess.tokenSamples.delete(sess.tokenSamples.keys().next().value);
      sess.tokenSamples.set(mode + ':' + cacheKeyFor(built, model), { raw: est.raw, ratio: u.in / est.raw });
    }
    const key = cacheKeyFor(built, model); sess.pfx = sess.pfx || {};
    const prev = sess.pfx[key], d = pfxDiff(prev && prev.info, built.pfx), age = prev ? Math.round((now - prev.at) / 1000) : 0;
    let verdict = '', waste = 0, miss = false;
    const expected = prev && d.same ? Math.min(prev.in, u.in) : 0;
    if (u.cached != null && prev && age < 540 && u.in > 4000) {
      if (d.same && expected > 2000 && cached < expected * 0.5) {
        miss = true; waste = pr?.cache != null ? (expected - cached) * pr.in * (1 - pr.cache) / 1e6 : 0;
        verdict = `CACHE MISS: reused request prefix from ${age}s ago, expected ~${fmtK(expected)} cached tokens${waste ? ` (extra ~${money(waste)})` : ''}`;
      } else if (!d.same && d.why && cached < u.in * 0.5) {
        waste = pr?.cache != null ? (u.in - cached) * pr.in * (1 - pr.cache) / 1e6 : 0;
        verdict = `CACHE RESET: ${d.why}. ~${fmtK(u.in - cached)} input tokens were uncached${waste ? ` (extra ~${money(waste)})` : ''}`;
      }
    } else if (u.cached != null && prev && age >= 540 && u.in > 4000 && cached < u.in * 0.5) verdict = `cold cache: the previous request of this chat was ${Math.round(age / 60)} min ago`;
    sess.pfx[key] = { info: built.pfx, in: u.in, at: now };
    const cacheText = u.cached == null ? 'cache unreported' : `cache ${u.in > 0 ? Math.round(cached * 100 / u.in) : 0}%`;
    sess.cacheNote = verdict || (u.in > 4000 ? `${cacheText} on ${model}` : sess.cacheNote || '');
    let c = COST.get(model);
    if (!c) {
      c = { reqs: 0, in: 0, cached: 0, cacheUnreported: 0, out: 0, reasoning: 0, usd: 0, knownUsd: 0, knownReqs: 0, nocache: 0, misses: 0, resets: 0, waste: 0, priced: false, pricedReqs: 0 };
      COST.set(model, c);
    }
    c.reqs++; c.in += u.in; c.cached += cached; c.out += out;
    c.reasoning += u.reasoning ?? 0;
    if (u.cached == null) c.cacheUnreported++;
    if (knownUsd != null) { c.knownUsd += knownUsd; c.knownReqs++; }
    if (usd != null) { c.usd += usd; c.nocache += nocache; c.priced = true; c.pricedReqs++; }
    else c.pricingNote = pricingNote;
    if (miss) c.misses++; else if (verdict.startsWith('CACHE RESET')) c.resets++; c.waste += waste;
    sess.usd = (sess.usd || 0) + (usd || 0);
    st.cacheTxt = cacheText + '  ' + spendText(usd, knownUsd, pricingNote);
    if (verdict && /^(CACHE MISS|CACHE RESET)/.test(verdict)) warn(`#${st.id} chat ${sess.n} ${model}: ${verdict}`);
    RECENT.push({ t: stamp(), request: st.id, chat: sess.n, model, in: u.in, cached: u.cached, out, reasoning: u.reasoning, usd, knownUsd, pricingNote, miss }); if (RECENT.length > 40) RECENT.shift();
    const csv = path.join(LOGDIR, 'usage.csv');
    try { if (!fs.existsSync(csv)) fileAppend('usage.csv', 'time,request,chat,model,prompt_tokens,cached_tokens,output_tokens,est_usd,note'); } catch (_) { /* ignore */ }
    fileAppend('usage.csv', [new Date().toISOString(), '#' + st.id, sess.n, model, u.in, u.cached ?? '', out, usd == null ? '' : usd.toFixed(6), '"' + (verdict || pricingNote).replace(/"/g, "'").slice(0, 90) + '"'].join(','));
  } catch (e) { warn('cost tracking skipped: ' + e.message); }
}
function costText(reset) {
  if (reset) { COST.clear(); RECENT.length = 0; S.usageUnreported = 0; for (const x of SESS.values()) x.usd = 0; return 'Cost counters cleared.'; }
  if (!COST.size) return `No finished requests with provider-reported input and output. Usage missing on ${S.usageUnreported} requests.`;
  const rows = [...COST.entries()].map(([m, c]) => `${m.padEnd(15)} ${String(c.reqs).padStart(5)}  ${String(c.in).padStart(7)}  ${(c.in && !c.cacheUnreported ? Math.round(c.cached * 100 / c.in) + '%' : '-').padStart(6)}  ${(c.knownReqs ? money(c.knownUsd) : '-').padStart(8)}  ${c.pricedReqs}/${c.reqs} fully priced${c.pricingNote ? ' (' + c.pricingNote + ')' : ''}`);
  const chats = [...SESS.values()].filter((x) => x.usd).sort((a, b) => a.n - b.n).map((x) => `  chat #${x.n} ${(x.model || '-').padEnd(14)} ${money(x.usd).padStart(8)}${x.cwd ? '  ' + x.cwd : ''}${x.cacheNote ? '  | ' + x.cacheNote.slice(0, 80) : ''}`);
  const rec = RECENT.slice(-8).map((r) => `  ${r.t} chat ${r.chat} ${r.model.padEnd(14)} input ${r.in}  cached ${r.cached ?? 'unreported'}`.padEnd(66) + ` out ${String(r.out).padStart(5)}  ${spendText(r.usd, r.knownUsd, r.pricingNote)}${r.miss ? '  <- MISS' : ''}`);
  return ['Estimated spend in USD includes charges with known usage and rates. Your provider account shows billed credits.',
    'model           reqs    input   cache    out  est. USD  coverage',
    ...rows, `Requests without complete usage: ${S.usageUnreported}`, 'Per chat (fully priced requests):', ...(chats.length ? chats : ['  -']), 'Latest requests:', ...rec,
    'logs\\usage.csv records requests with reported input and output. Run cost reset to reset these totals.'].join('\n');
}
function cacheText() {
  const lines = [`prompt cache key : ${cfg.cacheKey ? (S.noCacheKey ? 'ON in settings, but the provider rejected it - not sent' : 'on (sent with every real request)') : 'off'}   retention: ${cfg.cacheRetention || 'provider default'}${S.noCacheRetention ? ' (rejected by the provider)' : ''}`];
  for (const x of [...SESS.values()].sort((a, b) => a.n - b.n)) lines.push(`  chat #${x.n} ${(x.model || '-').padEnd(14)} ${x.cacheNote || 'no request with usage yet'}`);
  lines.push('A cache miss is logged as a WARN line with the reason. "identical request" = our side is fine and the provider did not reuse its cache.');
  return lines.join('\n');
}

/* ================= provider call (retries, self-healing) ================= */
const errText = (t) => { try { const j = JSON.parse(t); return (j.error && (j.error.message || JSON.stringify(j.error))) || j.message || t; } catch (_) { return t; } };
const TEMP_RE = /rate limit|too many requests|exceeded|overloaded|capacity|try again|temporar|timed? ?out|terminated|aborted|stalled|unavailable|bad gateway|server error|internal error|econnreset|epipe|socket|fetch failed|empty response|silent/i;
const STREAM_FAIL_RE = /terminated|aborted|stalled|empty response|econnreset|socket hang up|unreadable/i;
const CONTEXT_RE = /context_length_exceeded|context.{0,30}(length|window)|maximum context|prompt is too long|input.{0,25}too long|too many input tokens|exceeds? .{0,30}context/i;
const contextError = (message) => /^prompt is too long/i.test(message) ? message : `prompt is too long: ${message}`;
function providerError(error, fallback = 'The provider returned an error') {
  const message = (typeof error === 'string' ? error : error?.message) || fallback;
  return CONTEXT_RE.test(`${error?.code || ''} ${message}`)
    ? Object.assign(new Error(contextError(message)), { status: 400 }) : new Error(message);
}

function noteNetFail(e) {
  S.netFails++;
  if (!S.netLogged) { S.netLogged = true; warn(`connection problem (${netDesc(e)}) - retrying automatically`); }
  if (S.netFails === 2 && !S.family) { S.family = 4; info('switched to IPv4-only connections'); }
  if (S.netFails % 3 === 0) { recycleAgents(false); info('opened a fresh connection pool'); }
}
function noteStreamFail() { S.streamFails++; }   // v4: a broken stream is retried as a stream - never switched to single replies (long single replies are what got cancelled)
function noteSuccess(streamed) {
  if (S.netLogged) { S.netLogged = false; info('connection restored'); }
  S.netFails = 0;
  if (streamed) S.streamFails = 0;
  if (S.fallback && cfg.stream === 'auto' && (++S.okSince >= 3 || Date.now() - S.fbSince > 300000)) { S.fallback = false; S.streamFails = 0; info('connection is healthy again - streaming back ON'); }
}

const RATE_WAITS = [5, 10, 20, 30, 30, 30, 45, 60];   // seconds (the provider's token window slides over ~1 minute)
const rateDelay = (n) => (RATE_WAITS[Math.min(n, RATE_WAITS.length - 1)] + Math.random() * 2) * 1000;
const DNS_RE = /ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ENETDOWN/;

// all chats share one "is the network back?" check instead of burning their retries
let netWait = null;
function waitForNetwork(signal) {
  if (!netWait) {
    const host = new URL(cfg.baseUrl).hostname, t0 = Date.now();
    netWait = (async () => {
      let down = false;
      while (Date.now() - t0 < cfg.netWaitSec * 1000) {
        try { await dns.promises.lookup(host); if (down) info('network is back - requests continue'); return true; } catch (_) { /* still down */ }
        if (!down) { down = true; warn(`network down (cannot resolve ${host}) - waiting for it to come back, up to ${cfg.netWaitSec}s`); }
        await sleep(3000);
      }
      return false;
    })().finally(() => { netWait = null; });
  }
  return Promise.race([netWait, new Promise((r) => signal.addEventListener('abort', () => r(false), { once: true }))]);
}

async function callUpstream(built, ctx) {
  const { ac, clientReq, st, setPhase } = ctx;
  let mt = built.maxTokens;
  if (mt && S.maxOutCap) mt = Math.min(mt, S.maxOutCap);
  let attempt = 0, authTries = 0, rlTries = 0, netWaits = 0, keyTries = 0;
  const retried = (why) => { st.retries++; st.why = why; };
  for (let loop = 0; loop < 60; loop++) {
    const wait = S.pauseUntil - Date.now();
    if (wait > 0) { setPhase('cooldown'); await sleep(Math.min(wait, 90000), ac.signal); }   // shared cool-down after a rate limit
    if (ac.signal.aborted) return { aborted: true };
    if (cfg.rpm > 0) { const gap = 60000 / cfg.rpm, now = Date.now(), at = Math.max(now, S.nextSlot || 0); S.nextSlot = at + gap; if (at > now) { setPhase('cooldown'); await sleep(at - now, ac.signal); if (ac.signal.aborted) return { aborted: true }; } }
    const mode = S.apiMode, streaming = upstreamStreaming();
    if (mode !== st.estimateMode || built.model !== st.estimatedModel) {
      st.estimate = estimateInput(built, st.sess, mode);
      st.est = st.estimate.tokens;
      st.estimateMode = mode;
      st.estimatedModel = built.model;
      if (!st.res.__messageStarted) st.res.__estimate = st.est;
    }
    let base = mode === 'responses' ? built.resp : built.chat;
    if (built.echoOff || (mode === 'responses' ? S.noEcho : S.noChatEcho)) base = stripEcho(base);   // the provider refused reasoning that was sent back: go on without it
    const payload = { ...base, stream: streaming };
    if (S.noParallel) delete payload.parallel_tool_calls;
    if (mode === 'chat' && streaming) payload.stream_options = { include_usage: true };
    // Custom model IDs may omit an effort request. Supply a default for OpenAI reasoning models.
    const rank = { low: 1, medium: 2, high: 3 };
    let effort;
    if (cfg.effort === 'auto' && built.tierEffort && !built.light) effort = built.tierEffort === 'client' ? built.clientEffort : built.tierEffort === 'off' ? '' : built.tierEffort;
    else if (cfg.effort === 'auto') { effort = built.light ? 'low' : built.clientEffort; if (effort && rank[effort] > (rank[cfg.maxEffort] || 2)) effort = cfg.maxEffort in rank ? cfg.maxEffort : 'medium'; }
    else if (cfg.effort === 'client') effort = built.clientEffort;
    else if (cfg.effort === 'off') effort = '';
    else effort = cfg.effort;
    if (cfg.effort === 'auto' && !effort && built.tierEffort !== 'off' && built.rev.showThinking && OPENAI_NAME.test(payload.model)) {
      effort = cfg.maxEffort === 'low' ? 'low' : 'medium';
    }
    if (built.compact && OPENAI_NAME.test(payload.model) && cfg.effort !== 'off') effort = 'low';
    if (built.retryEffort && rank[effort] > rank[built.retryEffort]) effort = built.retryEffort;
    const capability = `${mode}:${payload.model}`;
    if (S.noEffort.has(capability)) effort = '';
    const summary = mode === 'responses' ? pickSummary(built, effort, payload.model) : '';
    if (!S.noReasoning.has(capability) && (effort || summary)) {
      if (mode === 'responses') { payload.reasoning = {}; if (effort) payload.reasoning.effort = effort; if (summary) payload.reasoning.summary = summary; }
      else if (effort && (!payload.tools?.length || (cfg.chatEffortWithTools !== 'off' && !S.noChatEffortTools.has(payload.model)))) payload.reasoning_effort = effort;
    }
    if (mode === 'responses' && !built.light && !built.compact && cfg.echoReasoning !== 'off' && !S.noInc.has(payload.model)) payload.include = ['reasoning.encrypted_content'];
    for (const x of cfg.extraBody) { try { if (new RegExp(x.match, 'i').test(payload.model) && (!x.mode || x.mode === mode)) Object.assign(payload, x.body); } catch (_) { /* bad pattern */ } }
    const vb = cfg.verbosity === 'auto' ? (built.profile && built.profile.verbosity) : cfg.verbosity;   // auto = the tier's own answer length
    if (mode === 'responses' && vb && vb !== 'off' && !S.noVerbosity && !built.light) payload.text = { ...(payload.text || {}), verbosity: vb };
    if (mt) payload[mode === 'responses' ? 'max_output_tokens' : S.tokenParam] = mt;
    if (cfg.cacheKey && !S.noCacheKey && !built.light) payload.prompt_cache_key = cacheKeyFor(built, payload.model);   // same chat + same model -> same provider cache (gateways route on this key)
    if (cfg.cacheRetention && !S.noCacheRetention && !built.light) payload.prompt_cache_retention = cfg.cacheRetention;
    st.summary = payload.reasoning?.summary || '';
    st.effort = payload.reasoning?.effort || payload.reasoning_effort || '';
    if (cfg.debug) info(`[debug] #${st.id} ${mode} ${JSON.stringify(payload).slice(0, 1200)}`);
    const headers = { 'content-type': 'application/json', accept: '*/*', authorization: `Bearer ${cfg.apiKeys[(S.keyIdx || 0) % cfg.apiKeys.length]}` };
    const ua = clientReq.headers['user-agent'];
    headers['user-agent'] = (ua ? ua + ' ' : '') + `claude-gpt-proxy/${VERSION}`;   // real client identity is relayed, nothing is faked
    if (clientReq.headers['x-app']) headers['x-app'] = clientReq.headers['x-app'];

    // one cancel handle per attempt: lets the silence watchdog / "cancel" command cut just this connection
    const att = new AbortController(); st.att = att;
    ac.signal.addEventListener('abort', () => att.abort(), { once: true });
    st.silenceMs = cfg.silenceSec * 1000 * 2 ** Math.min(st.wdCount, 3);
    st.lastEvent = Date.now(); st.wd = ''; st.watch = streaming && cfg.silenceSec > 0;
    st.single = !streaming;
    setPhase('waiting');

    let r;
    try {
      r = await request(mode === 'responses' ? cfg.respUrl : cfg.chatUrl, { headers, body: JSON.stringify(payload), signal: att.signal, idleMs: cfg.idleSec * 1000 });
    } catch (e) {
      st.watch = false;
      if (ac.signal.aborted) return { aborted: true };
      if (st.wd) {   // our silence watchdog cut the connection
        warn(`#${st.id} ${st.wd} - cutting the connection and retrying`); st.wd = ''; retried('silent');
        if (attempt < cfg.retries) { attempt++; continue; }
        return { error: { status: 504, message: 'the provider stayed silent too long' } };
      }
      const code = String(e.code || (e.cause && e.cause.code) || '');
      if (DNS_RE.test(code) && netWaits < 4) {
        netWaits++; setPhase('retry-wait');
        const back = await waitForNetwork(ac.signal);
        if (ac.signal.aborted) return { aborted: true };
        if (back) { recycleAgents(false); S.netFails = 0; S.netLogged = false; await sleep(1500, ac.signal); continue; }
      }
      noteNetFail(e); retried('connection');
      if (attempt < cfg.retries) { const d = Math.min(1000 * 2 ** attempt++, 15000); setPhase('retry-wait'); await sleep(d, ac.signal); continue; }
      return { error: { status: 502, message: `cannot reach the provider (${netDesc(e)})` } };
    }
    if (r.ok) { st.lastEvent = Date.now(); return { res: r, model: payload.model, mode, streaming }; }
    st.watch = false;

    const text = await r.text().catch(() => ''), code = r.status;
    const html = /^\s*<(!doctype|html|head|body)/i.test(text);
    const msg = html ? `gateway error ${code} (HTML page from the provider's load balancer)` : errText(text);
    if (cfg.debug) info(`[debug] #${st.id} provider ${code}: ${msg.slice(0, 300)}`);

    if (code === 400 && streaming && cfg.stream === 'auto' && /stream/i.test(msg) && /not (?:supported|allowed|available)|unsupported/i.test(msg) && !/rate|context|token/i.test(msg)) { S.fallback = true; S.fbSince = Date.now(); S.okSince = 0; warn('provider refuses streaming - using single replies'); continue; }
    if (code === 413 || ((code === 400 || code === 422) && CONTEXT_RE.test(text))) {
      const w = ctxlib.windowFromError(msg);
      if (w && LIMITS.learn(payload.model, w, 'provider error')) info(`learned: ${payload.model} holds ${w} tokens`);
      const said = w && !/^prompt is too long/i.test(msg) ? `${Math.max(st.est, w + 1)} tokens > ${w} maximum (provider: ${msg})` : msg;
      return { error: { status: 400, message: contextError(said) } };
    }
    if (code === 400 && (payload.text || payload.response_format) && /text\.format|response_format|json_schema|structured/i.test(msg)) { delete built.resp.text; delete built.chat.response_format; continue; }
    // v6: most OpenAI-compatible providers only have /chat/completions and answer 404/405 to /responses without saying why
    if (mode === 'responses' && cfg.api === 'auto' && (code === 404 || code === 405 || code === 501) && !MODEL_ERR_RE.test(msg)) { S.apiMode = 'chat'; info('provider has no /responses endpoint - using /chat/completions'); continue; }
    if ((code === 400 || code === 404) && cfg.api === 'auto') {
      if (mode === 'chat' && /\/v1\/responses|responses api/i.test(msg)) { S.apiMode = 'responses'; info('provider needs the Responses API - switched to /v1/responses'); continue; }
      if (mode === 'responses' && /\/v1\/chat\/completions|chat completions/i.test(msg) && /instead|not support|请改用|不支持/i.test(msg)) { S.apiMode = 'chat'; info('provider needs Chat Completions - switched'); continue; }
    }
    if (code === 400 && payload.prompt_cache_key && /prompt_cache_key|cache_key/i.test(msg) && !S.noCacheKey) { S.noCacheKey = true; info('provider does not accept prompt_cache_key - sending without it (cache hits then depend on the provider alone)'); continue; }
    if (code === 400 && payload.prompt_cache_retention && /cache_retention|retention/i.test(msg) && !S.noCacheRetention) { S.noCacheRetention = true; info('provider does not accept prompt_cache_retention - sending without it'); continue; }
    if (code === 400 && mode === 'responses' && payload.include && /include|encrypted/i.test(msg) && !/reasoning item|rs_[a-z0-9]/i.test(msg)) { S.noInc.add(payload.model); info(`${payload.model} does not return encrypted reasoning - reasoning is not carried between tool calls for this model`); continue; }
    if (code === 400 && mode === 'responses' && (payload.input || []).some((x) => x.type === 'reasoning') && /reasoning|rs_[a-z0-9]|encrypted|decrypt|invalid_encrypted/i.test(msg)) {
      built.echoOff = true; if (++S.echoFails >= 3 && !S.noEcho) { S.noEcho = true; warn('provider keeps refusing reasoning that was sent back - switched that off (type refresh to try again)'); } else info('provider refused the reasoning sent back - retrying this request without it'); continue;
    }
    if (code === 400 && mode === 'chat' && (payload.messages || []).some((m) => m.reasoning_content !== undefined) && /reasoning/i.test(msg)) {
      built.echoOff = true; if (++S.chatEchoFails >= 2 && !S.noChatEcho) { S.noChatEcho = true; warn('provider does not accept reasoning_content - switched that off (type refresh to try again)'); } else info('provider refused reasoning_content - retrying without it'); continue;
    }
    if (code === 400 && mode === 'chat' && payload.reasoning_effort && payload.tools && /reasoning/i.test(msg) && !S.noChatEffortTools.has(payload.model)) { S.noChatEffortTools.add(payload.model); info(`${payload.model} does not accept reasoning_effort together with tools - sending tools without it`); continue; }
    if (code === 400 && payload.parallel_tool_calls !== undefined && /parallel_tool_calls|parallel tool/i.test(msg) && !S.noParallel) { S.noParallel = true; info('provider does not accept parallel_tool_calls - sending without it'); continue; }
    if (code === 400 && /summary/i.test(msg) && payload.reasoning?.summary) {
      const rejected = S.badSummary.get(payload.model) || new Set();
      if (!rejected.has(payload.reasoning.summary)) {
        rejected.add(payload.reasoning.summary); S.badSummary.set(payload.model, rejected);
        info(`${payload.model} rejected the ${payload.reasoning.summary} reasoning summary. Trying a supported summary mode.`);
        continue;
      }
    }
    if (code === 400 && /effort/i.test(msg) && (payload.reasoning?.effort || payload.reasoning_effort) && !S.noEffort.has(capability)) {
      S.noEffort.add(capability); info(`${payload.model} rejected reasoning effort via ${mode}. Keeping other supported reasoning options.`); continue;
    }
    if (code === 400 && /reasoning/i.test(msg) && !S.noReasoning.has(capability) && (payload.reasoning || payload.reasoning_effort)) {
      S.noReasoning.add(capability); info(`${payload.model} rejected reasoning settings via ${mode}. Using its provider defaults.`); continue;
    }
    if (code === 400 && mt) {
      const lim = /(?:at most|maximum|max(?:imum)? allowed|limit(?: is)?|less than or equal to|<=)\D{0,25}(\d{3,7})/i.exec(msg);
      if (lim && +lim[1] < mt) { mt = S.maxOutCap = +lim[1]; info(`provider limits output to ${mt} tokens - adjusted`); continue; }
      if (mode === 'chat' && S.tokenParam === 'max_completion_tokens' && /max_completion_tokens/i.test(msg)) { S.tokenParam = 'max_tokens'; continue; }
      if (mode === 'chat' && S.tokenParam === 'max_tokens' && /max_completion_tokens/i.test(msg)) { S.tokenParam = 'max_completion_tokens'; continue; }
      if (mode === 'responses' && /max_output_tokens/i.test(msg) && /unsupported|unknown|unrecognized|not supported/i.test(msg)) { mt = 0; built.maxTokens = 0; continue; }
    }
    if (code === 400 && /verbosity/i.test(msg) && payload.text && payload.text.verbosity && !S.noVerbosity) { S.noVerbosity = true; info('provider does not accept text verbosity - sending without it'); continue; }
    if ((code === 401 || code === 402 || code === 403 || (code === 429 && /quota|insufficient|balance|billing|credit/i.test(msg))) && cfg.apiKeys.length > 1 && keyTries < cfg.apiKeys.length - 1 && !/unauthorized client/i.test(msg)) {
      keyTries++; S.keyIdx = ((S.keyIdx || 0) + 1) % cfg.apiKeys.length; warn(`key rejected (${code}) - switching to key ${S.keyIdx + 1} of ${cfg.apiKeys.length}`); continue;
    }
    if (code === 401 && /unauthorized client/i.test(msg) && authTries < 2) { authTries++; retried('unauthorized client'); await sleep(2000, ac.signal); continue; }
    if (code === 429 && rlTries < 8) {
      const ra = parseFloat(r.headers.get('retry-after'));
      const d = ra > 0 ? Math.min(ra, 60) * 1000 : rateDelay(rlTries);
      rlTries++; st.rl++; S.pauseUntil = Math.max(S.pauseUntil, Date.now() + d); setPhase('cooldown');
      await sleep(d, ac.signal); continue;
    }
    if (([500, 502, 503, 504, 520, 521, 522, 524, 529].includes(code) || (html && code < 500)) && attempt < cfg.retries) {
      const ra = parseFloat(r.headers.get('retry-after'));
      const d = ra > 0 ? Math.min(ra, 30) * 1000 : Math.min(1000 * 2 ** attempt, 15000);
      attempt++; retried(`HTTP ${code}`); setPhase('retry-wait'); await sleep(d, ac.signal); continue;
    }
    return { error: { status: code, message: msg } };
  }
  return { error: { status: 502, message: 'too many retries' } };
}

/* ================= provider reply -> Anthropic reply ================= */
const repairJson = (s) => { let out = '', stack = [], str = false, esc = false; for (const ch of s) { out += ch; if (str) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') str = false; continue; } if (ch === '"') str = true; else if (ch === '{') stack.push('}'); else if (ch === '[') stack.push(']'); else if ((ch === '}' || ch === ']') && stack.length) stack.pop(); } if (str) out += '"'; return out.replace(/[,:\s]+$/, '') + stack.reverse().join(''); };
const parseArgs = (s, repair) => { if (!s || !String(s).trim()) return {}; try { const v = JSON.parse(s); return v && typeof v === 'object' ? v : {}; } catch (_) { if (repair) { try { const v = JSON.parse(repairJson(String(s))); if (v && typeof v === 'object') return v; } catch (__) { /* give up */ } } return null; } };
const sse = (res, event, data) => {
  const d = data.delta;
  if (event === 'content_block_delta' && d) res.__outChars = (res.__outChars || 0) + (d.text || d.thinking || d.partial_json || '').length;
  if (!res.headersSent && res.__model !== undefined) {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  }
  if (event !== 'ping' && !res.__messageStarted && res.__model !== undefined) {
    res.__messageStarted = true;
    const usage = anthropicUsage(res.__startUsage, res.__estimate, true);
    res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: genId('msg_'), type: 'message', role: 'assistant', model: res.__model, content: [], stop_reason: null, stop_sequence: null, usage } })}\n\n`);
  }
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
};
const CHAT_STOP = { stop: 'end_turn', length: 'max_tokens', tool_calls: 'tool_use', function_call: 'tool_use', content_filter: 'refusal' };

function providerUsage(raw, mode) {
  if (!raw) return null;
  const count = (n) => Number.isSafeInteger(n) && n >= 0 ? n : null;
  const responses = mode === 'responses';
  const input = count(responses ? raw.input_tokens : raw.prompt_tokens);
  const output = count(responses ? raw.output_tokens : raw.completion_tokens);
  const cached = count(responses ? raw.input_tokens_details?.cached_tokens : raw.prompt_tokens_details?.cached_tokens)
    ?? count(raw.prompt_cache_hit_tokens);
  const reasoning = count(responses ? raw.output_tokens_details?.reasoning_tokens : raw.completion_tokens_details?.reasoning_tokens);
  return {
    in: input, out: output,
    cached: input != null && cached != null && cached <= input ? cached : null,
    reasoning: output != null && reasoning != null && reasoning <= output ? reasoning : null,
  };
}

function anthropicUsage(usage, estimatedInput = 0, opening = false) {
  // OpenAI-compatible input totals include cached tokens. Claude Code sums the two Anthropic fields.
  const cached = usage?.cached ?? 0;
  const result = { input_tokens: (usage?.in ?? estimatedInput) - cached, cache_read_input_tokens: cached, cache_creation_input_tokens: 0, output_tokens: opening ? 0 : usage?.out ?? 0 };
  if (!opening && usage?.reasoning != null) result.output_tokens_details = { thinking_tokens: usage.reasoning };
  return result;
}

// Some providers send no usage. Claude Code needs a number to track context, so estimate it from what was sent.
function withOutput(u, usage, chars) { if (usage?.out == null) u.output_tokens = Math.ceil((chars || 0) / 4); return u; }

/* common emitter used by both stream converters */
function emitter(res, model, rev, up) {
  res.__model = model;
  let idx = -1, textOpen = false, got = false, thinkOpen = false, sent = 0, cut = false, anyVisible = false;
  let think = '', rawThink = '', hold = '', stopHit = '', ended = false, itState = rev.inlineThink ? 'start' : 'off', itBuf = '';
  const rItems = [], seenReasoning = new Set(), calls = new Map(), stops = rev.stops || [], maxStop = stops.reduce((m, x) => Math.max(m, x.length), 0);
  const live = rev.thinkStyle === 'full' && cfg.thinkLive;
  const T = (type, data) => sse(res, type, data);
  const mkSig = () => (rItems.length ? encodeSig({ m: model, r: rItems }) : rev.echoChat && rawThink ? encodeSig({ m: model, c: rawThink }) : THINK_SIG);
  const closeText = () => {
    if (!textOpen) return;
    T('content_block_stop', { type: 'content_block_stop', index: idx });
    textOpen = false;
  };
  const openThink = () => {
    closeText();
    idx++; thinkOpen = true; res.__emitted = true; res.__content = true;
    T('content_block_start', { type: 'content_block_start', index: idx, content_block: { type: 'thinking', thinking: '', signature: '' } });
  };
  const writeThought = (t, isProgress = false) => {
    const counter = isProgress ? '__progressChars' : '__thinkingChars';
    res[counter] = (res[counter] || 0) + t.length;
    T('content_block_delta', { type: 'content_block_delta', index: idx, delta: { type: 'thinking_delta', thinking: t } });
  };
  const thinkDelta = (t) => {
    if (!t || cut) return;
    const max = rev.thinkChars || 0;
    if (max && sent + t.length > max) { t = t.slice(0, Math.max(0, max - sent)); cut = true; }
    if (t) { sent += t.length; writeThought(t); }
    if (cut) writeThought(' …');
  };
  const addThink = (t) => {
    if (typeof t !== 'string' || !t || rev.compact) return;
    if (rev.echoChat) rawThink += t;
    if (!rev.showThinking) return;
    think += t;
    if (!live) return;
    if (!thinkOpen && think.length >= cfg.thinkLiveMin) { openThink(); thinkDelta(think); return; }
    if (thinkOpen) thinkDelta(t);
  };
  const closeThink = (note = '') => {
    const isProgress = Boolean(note && !res.__thinkingChars && !think.trim());
    if (!think && !rawThink && !rItems.length && !isProgress) return;
    const sig = mkSig();
    const shown = thinkOpen ? '' : isProgress ? progressText(note) : shapeThinking(think, rev.thinkChars, rev.thinkStyle);
    if (shown) {
      openThink();
      writeThought(shown, isProgress);
    }
    if (thinkOpen) {
      T('content_block_delta', { type: 'content_block_delta', index: idx, delta: { type: 'signature_delta', signature: sig } });
      T('content_block_stop', { type: 'content_block_stop', index: idx });
      thinkOpen = false;
    } else if (sig !== THINK_SIG) {
      closeText();
      idx++; res.__emitted = true; res.__content = true;
      T('content_block_start', { type: 'content_block_start', index: idx, content_block: { type: 'redacted_thinking', data: sig } });
      T('content_block_stop', { type: 'content_block_stop', index: idx });
    }
    think = ''; rawThink = ''; rItems.length = 0; sent = 0; cut = false;
  };
  const send = (t) => {
    if (!t) return; got = true; anyVisible = true; res.__content = true;
    if (up && up.onText) up.onText(t.length);
    closeThink();
    if (!textOpen) { idx++; textOpen = true; T('content_block_start', { type: 'content_block_start', index: idx, content_block: { type: 'text', text: '' } }); }
    T('content_block_delta', { type: 'content_block_delta', index: idx, delta: { type: 'text_delta', text: t } });
  };
  const textOut = (t) => {   // stop sequences for providers that cannot do it themselves (Responses API)
    if (!stops.length) return send(t);
    hold += t;
    let at = -1, which = '';
    for (const x of stops) { const k = hold.indexOf(x); if (k >= 0 && (at < 0 || k < at)) { at = k; which = x; } }
    if (at >= 0) { const out = hold.slice(0, at); hold = ''; stopHit = which; ended = true; send(out); return; }
    const safe = hold.length - (maxStop - 1);
    if (safe > 0) { send(hold.slice(0, safe)); hold = hold.slice(safe); }
  };
  const OPEN = '<think>', CLOSE = '</think>';
  const inline = (t) => {   // <think>...</think> at the start of an answer (DeepSeek-R1, Qwen, MiniMax style) -> thinking block
    if (itState === 'off') return t;
    let x = itBuf + t, vis = ''; itBuf = '';
    for (let guard = 0; guard < 8; guard++) {
      if (itState === 'start') {
        const rest = x.replace(/^\s+/, '');
        if (!rest) { itBuf = x; return vis; }
        if (rest.startsWith(OPEN)) { itState = 'in'; x = rest.slice(OPEN.length); continue; }
        if (OPEN.startsWith(rest)) { itBuf = x; return vis; }
        itState = 'off'; return vis + x;
      }
      if (itState === 'in') {
        const k = x.indexOf(CLOSE);
        if (k >= 0) { addThink(x.slice(0, k)); itState = 'off'; return vis + x.slice(k + CLOSE.length).replace(/^\s+/, ''); }
        let keep = 0; for (let n = Math.min(CLOSE.length - 1, x.length); n > 0; n--) if (CLOSE.startsWith(x.slice(-n))) { keep = n; break; }
        if (x.length - keep > 0) addThink(x.slice(0, x.length - keep));
        itBuf = x.slice(x.length - keep); return vis;
      }
      break;
    }
    return vis + x;
  };
  const sentCalls = new Set();
  let toolsSent = 0, reasoningFirst = false;
  const emitCall = (c, truncated) => {
    c.done = true;
    if (!c.name) return;
    const fc = finalizeCall(c.name, c.args, rev, truncated, false), dupKey = fc.name + '\u0000' + JSON.stringify(fc.input);
    if (sentCalls.has(dupKey)) return;   // the model wrote the very same call twice in one turn
    sentCalls.add(dupKey);
    closeThink(fc.progress); closeText();
    anyVisible = true; res.__emitted = true; res.__content = true; toolsSent++; idx++;
    T('content_block_start', { type: 'content_block_start', index: idx, content_block: { type: 'tool_use', id: c.id || genId('toolu_'), name: fc.name, input: {} } });
    T('content_block_delta', { type: 'content_block_delta', index: idx, delta: { type: 'input_json_delta', partial_json: JSON.stringify(fc.input) } });
    T('content_block_stop', { type: 'content_block_stop', index: idx });
  };
  // A newer call has started, so earlier ones with complete arguments are shown now instead of all together at the end.
  // ready = the provider said this call is finished. Without that, a non-empty JSON object is proof enough; "{}" is not (it may be a placeholder).
  const flushReady = (ready, newer) => {
    if (stops.length || rev.compact) return;
    if (reasoningFirst && !toolsSent && !rItems.length && canEchoR(model)) return;   // its reasoning record must go in front of the first tool
    for (const [key, c] of calls) {
      if (c.done) continue;
      let v; try { v = JSON.parse(c.args); } catch (_) { break; }   // keep the model's order
      if (ready !== undefined ? key !== ready : !(newer || Object.keys(v || {}).length)) break;
      emitCall(c, false);
    }
  };
  const e = {
    get got() { return got; },
    flush(ready) { flushReady(ready); },
    holdForReasoning() { reasoningFirst = true; },
    think(t) { addThink(t); },
    reasoningItem(it) {
      if (rev.compact || !it?.encrypted_content || !canEchoR(model)) return;
      const key = it.id || it.encrypted_content;
      if (seenReasoning.has(key)) return;
      seenReasoning.add(key);
      rItems.push({ id: it.id, encrypted_content: it.encrypted_content });
    },
    call(key) { let c = calls.get(key); if (!c) { flushReady(undefined, true); c = { id: '', name: '', args: '' }; calls.set(key, c); } got = true; return c; },
    text(t) { if (!t || ended) return; const v = inline(t); if (v) textOut(v); },
    finish(stopReason, usage, truncated) {
      res.__usage = usage;
      res.__startUsage = usage;
      if (itBuf) { const r = itBuf; itBuf = ''; if (itState === 'in') addThink(r); else textOut(r); }
      if (stops.length && hold && !stopHit) { const r = hold; hold = ''; send(r); }
      if (!stopHit && !rev.compact) for (const key of [...calls.keys()].sort((x, y) => x - y)) { const c = calls.get(key); if (!c.done) emitCall(c, truncated); }
      const sawTool = toolsSent > 0;
      closeThink();
      closeText();
      if (!anyVisible) { idx++; T('content_block_start', { type: 'content_block_start', index: idx, content_block: { type: 'text', text: '' } }); T('content_block_stop', { type: 'content_block_stop', index: idx }); }
      const reason = stopHit ? 'stop_sequence' : sawTool ? 'tool_use' : stopReason;
      T('message_delta', { type: 'message_delta', delta: { stop_reason: reason, stop_sequence: stopHit || null }, usage: withOutput(anthropicUsage(usage, res.__estimate), usage, res.__outChars) });
      T('message_stop', { type: 'message_stop' });
      res.end();
      return reason;
    },
  };
  return e;
}
async function eachSseData(up, fn) {
  const dec = new TextDecoder(); let buf = '';
  const line = (l) => { if (l.startsWith('data:')) { const p = l.slice(5).trim(); if (p && p !== '[DONE]') { let j; try { j = JSON.parse(p); } catch (_) { return; } if (up.onEvent && !/^response\.(created|in_progress|queued)$/.test(j.type || '')) up.onEvent(j); fn(j); } } };
  for await (const chunk of up.body) {
    if (up.onBytes) up.onBytes(chunk.length);
    buf += dec.decode(chunk, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) { line(buf.slice(0, nl).replace(/\r$/, '')); buf = buf.slice(nl + 1); }
  }
  if (buf.trim()) line(buf.trim());
}
const streamError = (up, e) => { if (up.stalled && up.stalled()) return new Error('provider stopped sending data (stalled)'); return e; };

async function streamChat(up, res, model, rev) {
  const em = emitter(res, model, rev, up); let finish = null, usage = null;
  try {
    await eachSseData(up, (j) => {
      if (j.error) throw providerError(j.error);
      if (j.usage) res.__startUsage = usage = providerUsage(j.usage, 'chat');
      const ch = j.choices && j.choices[0]; if (!ch) return;
      const d = ch.delta || {};
      const rc = d.reasoning_content || d.reasoning; if (typeof rc === 'string') em.think(rc);
      else if (Array.isArray(d.reasoning_details)) for (const x of d.reasoning_details) { const t = x && (x.text || x.summary); if (typeof t === 'string') em.think(t); }   // OpenRouter style
      if (typeof d.content === 'string') em.text(d.content);
      for (const tc of d.tool_calls || []) {
        const c = em.call(tc.index == null ? 0 : tc.index);
        if (tc.id) c.id = tc.id;
        if (tc.function) { if (tc.function.name) c.name += tc.function.name; if (tc.function.arguments) c.args += tc.function.arguments; }
      }
      if (d.tool_calls) em.flush();
      if (ch.finish_reason) finish = ch.finish_reason;
    });
  } catch (e) { throw streamError(up, e); }
  if (!em.got && !finish) throw new Error('Provider returned an empty response');
  return em.finish(CHAT_STOP[finish] || 'end_turn', usage, finish === 'length');
}

const reasoningExhausted = () => Object.assign(new Error('Provider returned an empty response: the model used its whole output budget while thinking'), { reasoningExhausted: true });

async function streamResponses(up, res, model, rev) {
  const em = emitter(res, model, rev, up);
  em.holdForReasoning();
  const summaries = new Map(), texts = new Map();
  let usage = null, status = null, finalResponse = null;
  // Some gateways send only completed parts. A completed part repeats any earlier deltas.
  const append = (parts, key, value, complete, emit) => {
    if (typeof value !== 'string' || !value) return;
    const prior = parts.get(key) || '';
    const delta = complete ? (value.startsWith(prior) ? value.slice(prior.length) : '') : value;
    if (!delta) return;
    parts.set(key, prior + delta);
    emit(delta, !prior);
  };
  const summary = (oi, si, value, complete) => append(summaries, `${oi}:${si}`, value, complete, (delta, first) => {
    em.think((first && si > 0 ? '\n\n' : '') + delta);
  });
  const text = (oi, ci, value, complete) => append(texts, `${oi}:${ci}`, value, complete, em.text);
  const call = (oi, it) => {
    const c = em.call(oi);
    c.id = it.call_id || it.id || c.id;
    c.name = it.name || c.name;
    if (it.arguments) c.args = it.arguments;
  };
  const item = (it, oi) => {
    if (it?.type === 'reasoning') {
      (it.summary || []).forEach((part, si) => summary(oi, si, part?.text, true));
      em.reasoningItem(it);
    } else if (it?.type === 'message') {
      (it.content || []).forEach((part, ci) => {
        if (part?.type === 'output_text' || part?.type === 'text') text(oi, ci, part.text, true);
      });
    } else if (it?.type === 'function_call') call(oi, it);
  };
  try {
    await eachSseData(up, (j) => {
      const oi = j.output_index ?? 0, si = j.summary_index ?? 0, ci = j.content_index ?? 0;
      const rawUsage = j.response?.usage || j.usage;
      if (rawUsage) res.__startUsage = usage = providerUsage(rawUsage, 'responses');
      switch (j.type) {
        case 'response.output_text.delta': text(oi, ci, j.delta, false); break;
        case 'response.output_text.done': text(oi, ci, j.text, true); break;
        case 'response.reasoning_summary_text.delta': summary(oi, si, j.delta, false); break;
        case 'response.reasoning_summary_text.done': summary(oi, si, j.text, true); break;
        case 'response.reasoning_summary_part.added': case 'response.reasoning_summary_part.done':
          summary(oi, si, j.part?.text, true); break;
        case 'response.reasoning_text.delta':
          if (!OPENAI_NAME.test(model)) summary(oi, j.content_index ?? si, j.delta, false);
          break;
        case 'response.output_item.added':
          if (j.item?.type === 'function_call') call(oi, j.item);
          break;
        case 'response.function_call_arguments.delta': em.call(oi).args += j.delta || ''; break;
        case 'response.function_call_arguments.done': if (typeof j.arguments === 'string') { em.call(oi).args = j.arguments; em.flush(oi); } break;
        case 'response.output_item.done': item(j.item, oi); if (j.item?.type === 'function_call') em.flush(oi); break;
        case 'response.completed': case 'response.incomplete':
          finalResponse = j.response;
          status = finalResponse?.status || (j.type === 'response.incomplete' ? 'incomplete' : 'completed');
          break;
        case 'response.failed': throw providerError(j.response?.error, 'Provider reported response.failed');
        case 'error': throw providerError(j.error || j);
        default: break;
      }
    });
  } catch (e) { throw streamError(up, e); }
  (finalResponse?.output || []).forEach(item);
  if (!texts.size) em.text(finalResponse?.output_text);
  const refusal = status === 'incomplete' && finalResponse?.incomplete_details?.reason === 'content_filter';
  if (!em.got && !res.__content && status === 'incomplete' && !refusal) throw reasoningExhausted();
  if (!em.got && !status) throw new Error('Provider returned an empty response');
  return em.finish(refusal ? 'refusal' : status === 'incomplete' ? 'max_tokens' : 'end_turn', usage, status === 'incomplete' && !refusal);
}

function withUsage(msg, usage, note) {
  let progressChars = 0;
  if (note && !msg.content.some((b) => b.type === 'thinking')) {
    const thinking = progressText(note);
    const firstTool = msg.content.findIndex((b) => b.type === 'tool_use');
    msg.content.splice(firstTool, 0, { type: 'thinking', thinking, signature: THINK_SIG });
    progressChars = thinking.length;
  }
  // Keep local accounting out of the Anthropic response body.
  Object.defineProperties(msg, { __usage: { value: usage }, __progressChars: { value: progressChars } });
  return msg;
}
function fromChat(j, model, rev) {
  const ch = (j.choices && j.choices[0]) || {}, m = ch.message || {}, content = [];
  let progress = '';
  { const rc = m.reasoning_content || m.reasoning; if (typeof rc === 'string' && rc.trim()) content.push(...thinkBlocks(rc, rev.echoChat ? { m: model, c: rc } : null, rev)); }
  if (typeof m.content === 'string' && m.content) content.push({ type: 'text', text: m.content });
  if (!rev.compact) for (const tc of m.tool_calls || []) {
    const fn = tc.function || {}, fc = finalizeCall(fn.name, fn.arguments, rev, false, false);
    progress ||= fc.progress;
    content.push({ type: 'tool_use', id: tc.id || genId('toolu_'), name: fc.name, input: fc.input });
  }
  if (!content.some((c) => c.type === 'text' || c.type === 'tool_use')) content.push({ type: 'text', text: '' });
  const usage = providerUsage(j.usage, 'chat');
  return withUsage({ id: genId('msg_'), type: 'message', role: 'assistant', model, content, stop_reason: content.some((c) => c.type === 'tool_use') ? 'tool_use' : CHAT_STOP[ch.finish_reason] || 'end_turn', stop_sequence: null, usage: anthropicUsage(usage) }, usage, progress);
}
function fromResponses(j, model, rev) {
  const content = [];
  let progress = '';
  for (const it of j.output || []) {
    if (it.type === 'reasoning') { const t = (it.summary || []).map((x) => (x && x.text) || '').filter(Boolean).join('\n\n'); content.push(...thinkBlocks(t, it.encrypted_content && canEchoR(model) ? { m: model, r: [{ id: it.id, encrypted_content: it.encrypted_content }] } : null, rev)); }
    else if (it.type === 'message') { const t = (it.content || []).filter((c) => c.type === 'output_text' || c.type === 'text').map((c) => c.text || '').join(''); if (t) content.push({ type: 'text', text: t }); }
    else if (it.type === 'function_call' && !rev.compact) {
      const fc = finalizeCall(it.name, it.arguments, rev, false, false);
      progress ||= fc.progress;
      content.push({ type: 'tool_use', id: it.call_id || it.id || genId('toolu_'), name: fc.name, input: fc.input });
    }
  }
  if (!content.some((c) => c.type === 'text') && typeof j.output_text === 'string' && j.output_text) content.push({ type: 'text', text: j.output_text });
  if (!content.some((c) => c.type === 'text' || c.type === 'tool_use')) content.push({ type: 'text', text: '' });
  const usage = providerUsage(j.usage, 'responses');
  const refusal = j.status === 'incomplete' && j.incomplete_details?.reason === 'content_filter';
  return withUsage({ id: genId('msg_'), type: 'message', role: 'assistant', model, content, stop_reason: content.some((c) => c.type === 'tool_use') ? 'tool_use' : refusal ? 'refusal' : j.status === 'incomplete' ? 'max_tokens' : 'end_turn', stop_sequence: null, usage: anthropicUsage(usage) }, usage, progress);
}

function emitMessage(res, msg) {   // complete message -> SSE (provider answered without streaming)
  res.__model = msg.model;
  res.__startUsage = msg.__usage ?? { in: msg.usage.input_tokens + (msg.usage.cache_read_input_tokens ?? 0), cached: msg.usage.cache_read_input_tokens };
  msg.content.forEach((b, i) => {
    if (b.type === 'thinking') {
      sse(res, 'content_block_start', { type: 'content_block_start', index: i, content_block: { type: 'thinking', thinking: '', signature: '' } });
      sse(res, 'content_block_delta', { type: 'content_block_delta', index: i, delta: { type: 'thinking_delta', thinking: b.thinking || '' } });
      sse(res, 'content_block_delta', { type: 'content_block_delta', index: i, delta: { type: 'signature_delta', signature: b.signature || THINK_SIG } });
    } else if (b.type === 'redacted_thinking') {
      sse(res, 'content_block_start', { type: 'content_block_start', index: i, content_block: { type: 'redacted_thinking', data: b.data } });
    } else if (b.type === 'text') {
      sse(res, 'content_block_start', { type: 'content_block_start', index: i, content_block: { type: 'text', text: '' } });
      if (b.text) sse(res, 'content_block_delta', { type: 'content_block_delta', index: i, delta: { type: 'text_delta', text: b.text } });
    } else {
      sse(res, 'content_block_start', { type: 'content_block_start', index: i, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } });
      sse(res, 'content_block_delta', { type: 'content_block_delta', index: i, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input || {}) } });
    }
    sse(res, 'content_block_stop', { type: 'content_block_stop', index: i });
  });
  sse(res, 'message_delta', { type: 'message_delta', delta: { stop_reason: msg.stop_reason, stop_sequence: null }, usage: msg.usage });
  sse(res, 'message_stop', { type: 'message_stop' });
  res.end();
}
function makeSink() {   // collects our SSE output and rebuilds one message (Claude Code asked for stream=false)
  return {
    headersSent: false, writableEnded: false, buf: '',
    writeHead() { this.headersSent = true; }, write(x) { this.buf += x; return true; }, end() { this.writableEnded = true; },
    message() {
      const msg = { id: genId('msg_'), type: 'message', role: 'assistant', model: '', content: [], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } };
      const blocks = [];
      for (const chunk of this.buf.split('\n\n')) {
        const line = chunk.split('\n').find((l) => l.startsWith('data:')); if (!line) continue;
        const e = JSON.parse(line.slice(5));
        if (e.type === 'message_start') msg.model = e.message.model;
        else if (e.type === 'content_block_start') blocks[e.index] = { ...e.content_block, _json: '' };
        else if (e.type === 'content_block_delta') { const b = blocks[e.index], d = e.delta; if (d.type === 'text_delta') b.text += d.text; else if (d.type === 'thinking_delta') b.thinking = (b.thinking || '') + d.thinking; else if (d.type === 'signature_delta') b.signature = d.signature; else b._json += d.partial_json; }
        else if (e.type === 'message_delta') { msg.stop_reason = e.delta.stop_reason; this.stopSeq = e.delta.stop_sequence; msg.usage = e.usage || msg.usage; }
      }
      msg.stop_sequence = this.stopSeq || null;
      msg.content = blocks.filter(Boolean).map((b) => b.type === 'tool_use' ? { type: 'tool_use', id: b.id, name: b.name, input: parseArgs(b._json) || {} } : b.type === 'thinking' ? { type: 'thinking', thinking: b.thinking || '', signature: b.signature || THINK_SIG } : b.type === 'redacted_thinking' ? { type: 'redacted_thinking', data: b.data } : { type: 'text', text: b.text || '' });
      return msg;
    },
  };
}

/* ================= HTTP server ================= */
const errType = (s) => ({ 400: 'invalid_request_error', 401: 'authentication_error', 403: 'permission_error', 404: 'not_found_error', 413: 'request_too_large', 429: 'rate_limit_error', 529: 'overloaded_error' }[s] || 'api_error');
const sendJson = (res, st, obj) => { res.writeHead(st, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
const sendError = (res, st, message) => {
  if (res.headersSent) { try { sse(res, 'error', { type: 'error', error: { type: st >= 500 || st === 429 ? 'overloaded_error' : errType(st), message } }); res.end(); } catch (_) { /* closed */ } return; }
  sendJson(res, st, { type: 'error', error: { type: errType(st), message } });
};
const readBody = (req) => new Promise((resolve, reject) => { const c = []; req.on('data', (x) => c.push(x)); req.on('end', () => resolve(Buffer.concat(c).toString('utf8'))); req.on('error', reject); });

const fmtK = (n) => (n >= 1000 ? Math.round(n / 1000) + 'k' : String(n));
const fmtKB = (b) => (b / 1024).toFixed(1) + ' KB';

// One line per request, written when it finishes (like an access log).
function logResult(st) {
  const out = st.outcome || (st.cancelled ? 'CANCEL' : 'ABORT');
  const extra = [];
  if (st.rl) extra.push(`rate-limited x${st.rl}`);
  if (st.retries) extra.push(`retried x${st.retries}${st.why ? ` (${st.why})` : ''}`);
  if (st.single) extra.push('no-stream');
  if (st.note) extra.push(st.note);
  else if (out === 'ABORT') extra.push('Claude Code closed the request');
  const secs = ((Date.now() - st.t0) / 1000).toFixed(1) + 's';
  const input = st.usage?.in ?? `~${fmtK(st.est)}`;
  const output = st.usage?.out == null ? '' : ` output=${st.usage.out} tok`;
  logL(out, `${('#' + st.id).padEnd(4)} ${st.model}${st.compact ? '  compact' : ''}  msgs=${st.msgs} tools=${st.tools} input=${input} tok${output}  ${secs.padStart(7)}${st.cacheTxt ? '  ' + st.cacheTxt : ''}${extra.length ? '  ' + extra.join(', ') : ''}`);
}

/** Answers Claude Code's summary request from the transcript: no provider call, no tokens. */
function localCompact(res, body, built, sess, wantsStream) {
  const id = ++S.seq, text = ctxlib.localSummary(body);
  const msg = { id: genId('msg_'), type: 'message', role: 'assistant', model: built.model, content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: Math.ceil(text.length / 4) } };
  S.reqs++; S.ok++; S.compaction.requests++; S.compaction.completed++;
  S.compaction.last = sess.lastCompact = { chat: sess.n, request: id, completed: true, local: true, at: new Date().toISOString() };
  sess.context = null;
  logL('OK', `#${id} compact done by the proxy itself (0 provider tokens, ~${fmtK(msg.usage.output_tokens)} token summary)`);
  return wantsStream ? emitMessage(res, msg) : sendJson(res, 200, msg);
}
/** Claude Code's WebSearch runs on Anthropic's servers. Say so at once instead of letting a model invent results. */
function noWebSearch(res, built, wantsStream) {
  const text = 'Web search is not available through this proxy, so nothing was searched. Ask the user for a link and use WebFetch, or use an MCP search tool if one is offered.';
  const msg = { id: genId('msg_'), type: 'message', role: 'assistant', model: built.model, content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 40 } };
  S.reqs++; S.ok++;
  return wantsStream ? emitMessage(res, msg) : sendJson(res, 200, msg);
}
function contextText() {
  const all = Object.entries(LIMITS.all());
  return [
    `Compaction: ${cfg.compactMode === 'local' ? 'local (the proxy writes the summary, 0 tokens)' : 'provider (your model writes the summary)'}. Change: compact local | provider`,
    `Claude Code auto-compact window (default): ${cfg.autoCompactWindow} tokens. Assumed model window when unknown: ${cfg.contextWindow}.`,
    all.length ? 'Context windows learned from your provider and config:' : 'No model window learned yet (the provider has not said).',
    ...all.map(([m, v]) => `  ${m.padEnd(34)} ${String(v.window).padStart(9)}  from ${v.source}`),
    ...[...SESS.values()].filter((x) => x.context).map((x) => `  chat #${x.n}: last input ${x.context.input} tokens${x.context.reported ? '' : ' (estimate)'}`),
  ].join('\n');
}
const MODEL_ERR_RE = /model[^.]{0,60}(not found|does not exist|doesn't exist|unknown|invalid|unsupported|not supported|not available|unavailable|no access|not allowed)|(unknown|invalid|unsupported|no such|unrecognized)\s+model|no available (channel|provider)/i;
async function handleMessages(req, res) {
  const body = JSON.parse((await readBody(req)) || '{}');
  const sess = sessionOf(req, body), wantsStream = !!body.stream;
  let built = buildRequest(body, sess);
  if ((body.max_tokens || 0) <= 1 && !(body.tools || []).length && (body.messages || []).length === 1 && textOf(body.messages[0].content).trim().toLowerCase() === 'quota') {   // Claude Code's start-up probe: answered here, no provider call
    const q = { id: genId('msg_'), type: 'message', role: 'assistant', model: built.model, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
    S.reqs++; S.ok++; return wantsStream ? emitMessage(res, q) : sendJson(res, 200, q);
  }
  const offered = body.tools || [];
  if (offered.length && offered.every((t) => /^web_search/.test(t?.type || ''))) return noWebSearch(res, built, wantsStream);
  if (built.compact && cfg.compactMode === 'local') return localCompact(res, body, built, sess, wantsStream);
  const known = LIMITS.get(built.model);
  if (built.compact && known && estimateInput(built, sess).tokens > known.window * 0.9) {   // make the summary request fit
    for (const keep of [4000, 1200, 300]) { built = buildRequest(ctxlib.shrinkToolResults(body, keep), sess); if (estimateInput(built, sess).tokens <= known.window * 0.9) break; }
  }
  const id = ++S.seq, t0 = Date.now();
  const estimate = estimateInput(built, sess), est = estimate.tokens;
  if (!built.compact && !built.light && known && est > known.window * 1.15) {   // certain to be refused: say so without paying for it
    S.reqs++; S.fail++; S.lastError = `${stamp()} #${id} too long for ${built.model}`;
    warn(`#${id} ~${fmtK(est)} tokens is over ${built.model}'s ${fmtK(known.window)} window - asking Claude Code to compact (nothing sent to the provider)`);
    return sendError(res, 400, `prompt is too long: ${est} tokens > ${known.window} maximum`);
  }
  const heavy = cfg.heavyTokens > 0 && est > cfg.heavyTokens;   // optional ("heavy <tokens>"), off by default
  S.reqs++;
  if (built.compact) S.compaction.requests++;
  if (S.active === 0 && Date.now() - S.lastUse > 30000) recycleAgents(true);   // never reuse connections that sat idle (stale sockets)
  const ac = new AbortController();
  const st = { id, t0, model: built.model, phase: 'queued', tPhase: t0, nextBeat: t0 + 20000, lastEvent: t0, bytes: 0, chars: 0, estimate, est, estimateMode: S.apiMode, estimatedModel: built.model, heavy, compact: built.compact, msgs: built.chat.messages.length, tools: (built.chat.tools || []).length, ac, att: null, cancelled: false, watch: false, wd: '', wdCount: 0, silenceMs: 0, res, rl: 0, retries: 0, why: '', note: '', outcome: '', single: false, fb: 0 };
  REQ.set(id, st);
  const setPhase = (p) => { st.phase = p; st.tPhase = Date.now(); };
  res.on('close', () => { if (!res.writableEnded) ac.abort(); });
  let beat = null;
  res.__estimate = est;
  if (wantsStream) { res.__model = built.model; beat = setInterval(() => { try { if (res.writableEnded || res.destroyed) return; if (Date.now() - t0 >= cfg.earlySec * 1000) sse(res, 'ping', { type: 'ping' }); } catch (_) { /* closed */ } }, cfg.pingSec * 1000); }
  const ctx = { ac, clientReq: req, st, setPhase };
  if (cfg.debug) info(`#${id} -> ${built.model} [${S.apiMode}] stream=${wantsStream} msgs=${st.msgs} tools=${st.tools} ~${fmtK(est)} tokens`);
  S.active++; sess.run++; st.sess = sess;
  const fail = (message) => { st.outcome = 'FAIL'; st.note = String(message).replace(/\s+/g, ' ').slice(0, 110); S.fail++; S.lastError = `${stamp()} #${id} ${st.note}`; };
  const bail = () => {   // cut by the "cancel" command: tell Claude Code instead of leaving it hanging
    if (!st.cancelled || res.writableEnded) return;
    const m = 'Request cancelled from the proxy window (cancel command).';
    try { if (!res.headersSent) sendError(res, 400, m); else { sse(res, 'error', { type: 'error', error: { type: 'api_error', message: m } }); res.end(); } } catch (_) { /* closed */ }
  };
  try {
    for (let tryN = 0; ; tryN++) {
      setPhase('queued');
      const relHeavy = heavy ? await heavyGate.acquire() : null;
      const release = await gate.acquire(sess, built.light, t0, ac.signal);
      let r;
      try {
        if (ac.signal.aborted) return bail();
        r = await callUpstream(built, ctx);
        if (r.aborted) return bail();
        if (r.error) {
          let { status, message } = r.error;
          if (!res.__emitted && !/^prompt is too long/i.test(message) && (status >= 500 || status === 404 || (status === 429 && /model/i.test(message)) || (status === 400 && MODEL_ERR_RE.test(message)))) {
            const nm = fbList(built.model)[0];
            if (nm) {   // astra down or unknown -> sol; remember it so the next requests skip it for a while
              const prev = built.model; st.fb++;
              S.bad[prev] = Date.now() + (status === 404 || status === 400 ? 300000 : 30000);
              built.model = nm; built.chat.model = nm; built.resp.model = nm; built.echoOff = true; st.model = nm;
              built.rev.echoChat = echoChatFor(nm); built.rev.inlineThink = cfg.inlineThink && !OPENAI_NAME.test(nm);
              warn(`#${id} ${prev} failed (${status}) - trying fallback model ${nm} (it starts without cached context, so this request costs more)`); st.retries++; st.why = 'fallback model'; continue;
            }
          }
          if (((status === 404 && /model/i.test(message)) || ((status === 400 || status === 404) && MODEL_ERR_RE.test(message))) && !/context|token limit|too long/i.test(message)) { const orig = message; message = await modelErrorText(built.model, orig); status = 400; warn(`#${id} ${message}`); }   // 400 so Claude Code prints this text (a 404 gets replaced by its own generic model message)
          else if (status === 404 && !/model/i.test(message)) message += `  (404 from the provider at ${S.apiMode === 'responses' ? cfg.respUrl : cfg.chatUrl}: the provider URL may be wrong - run  claude-proxy config  to check it)`;
          if (status === 401) { status = 403; message = `Provider rejected the request (401): ${message}`; }   // 403 so Claude Code does not ask for /login
          fail(message);
          return sendError(res, status, message);
        }
        r.res.onBytes = (n) => { st.bytes += n; };
        r.res.onText = (n) => { st.chars += n; };
        r.res.onEvent = () => { st.lastEvent = Date.now(); if (st.phase === 'waiting') setPhase('receiving'); };
        const ctype = r.res.headers.get('content-type') || '';
        let used, stopReason, thinkingChars, progressChars;
        if (/text\/event-stream/i.test(ctype)) {
          const target = wantsStream ? res : makeSink();
          target.__estimate = st.est;
          stopReason = await (r.mode === 'responses' ? streamResponses : streamChat)(r.res, target, r.model, built.rev);
          used = target.__usage || null;
          thinkingChars = target.__thinkingChars || 0;
          progressChars = target.__progressChars || 0;
          if (!wantsStream) sendJson(res, 200, target.message());
        } else {
          const t = await r.res.text();
          let j; try { j = JSON.parse(t); } catch (_) { throw new Error('unreadable reply from the provider: ' + t.slice(0, 120)); }
          if (j.error || j.status === 'failed') throw providerError(j.error);
          const msg = (r.mode === 'responses' ? fromResponses : fromChat)(j, r.model, built.rev);
          used = msg.__usage || null;
          msg.usage = anthropicUsage(used, st.est);
          stopReason = msg.stop_reason;
          st.chars = msg.content.reduce((total, b) => total + (b.type === 'text' ? b.text.length : 0), 0);
          progressChars = msg.__progressChars;
          thinkingChars = msg.content.reduce((total, b) => total + (b.type === 'thinking' ? b.thinking.length : 0), 0) - progressChars;
          if (r.mode === 'responses' && stopReason === 'max_tokens' && !st.chars && !thinkingChars) throw reasoningExhausted();
          if (wantsStream) emitMessage(res, msg); else sendJson(res, 200, msg);
        }
        st.model = r.model;
        st.usage = used;
        st.outcome = 'OK'; S.ok++; noteSuccess(r.streaming);
        account(st, built, sess, used, r.mode);
        if (built.compact) {
          st.summaryReady = st.chars > 0 && (stopReason === 'end_turn' || stopReason === 'stop_sequence');
          if (st.summaryReady) S.compaction.completed++;
        } else if (!built.light && id >= (sess.context?.request || 0)) {
          sess.context = { input: used?.in ?? st.est, reported: used?.in != null, request: id };
          const reasoning = { model: r.model, api: r.mode, effort: st.effort, requested: st.summary, chars: thinkingChars, progressChars, tokens: used?.reasoning ?? null };
          if (id >= (S.lastReasoning?.request || 0)) S.lastReasoning = { ...reasoning, request: id };
        }
        return;
      } catch (e) {
        if (ac.signal.aborted) return bail();
        const msg = st.wd || e.message || String(e); st.wd = '';
        if (r && r.streaming && STREAM_FAIL_RE.test(msg)) noteStreamFail();
        const rate = /rate limit|too many requests/i.test(msg);
        if (e.status === 400) { fail(msg); return sendError(res, 400, msg); }
        if (e.reasoningExhausted) {
          const lower = { high: 'medium', medium: 'low' }[st.effort];
          if (lower && !res.__content && tryN < cfg.retries) {
            built.retryEffort = lower;
            st.retries++; st.why = 'reasoning used the output budget';
            continue;
          }
          fail(msg); return sendError(res, 502, msg);
        }
        if (!res.__content && TEMP_RE.test(msg) && tryN < (rate ? 8 : cfg.retries)) {
          const m = /(\d+)\s*(?:s\b|sec)/i.exec(msg);
          const d = rate ? (m ? Math.max(+m[1] + 1, 3) * 1000 : rateDelay(tryN)) : Math.min(4000 * 2 ** tryN, 30000);
          if (rate) { st.rl++; S.pauseUntil = Math.max(S.pauseUntil, Date.now() + d); } else { st.retries++; st.why = /abort|terminat|reset|socket/i.test(msg) ? 'connection cut' : msg.slice(0, 40); }
          setPhase(rate ? 'cooldown' : 'retry-wait');
          await sleep(d, ac.signal);
          continue;
        }
        fail(msg);
        return sendError(res, rate ? 429 : 502, msg);
      } finally { st.watch = false; release(); if (relHeavy) relHeavy(); }
    }
  } finally {
    if (beat) clearInterval(beat);
    S.active--; sess.run--; S.lastUse = Date.now(); REQ.delete(id);
    if (built.compact) {
      const compact = { chat: sess.n, request: id, completed: !!st.summaryReady, at: new Date().toISOString() };
      if (id >= (S.compaction.last?.request || 0)) S.compaction.last = compact;
      if (id >= (sess.lastCompact?.request || 0)) sess.lastCompact = compact;
      if (!st.summaryReady && st.outcome === 'OK') st.note = 'compaction summary incomplete';
    }
    logResult(st);
  }
}

/* ---- "still working" summary (ONE line for all slow requests) + silence watchdog ---- */
const phaseText = (s, now) => {
  const inPhase = Math.round((now - s.tPhase) / 1000);
  switch (s.phase) {
    case 'queued': return `in line behind other requests (${inPhase}s)`;
    case 'cooldown': return `pausing after a rate limit (${inPhase}s)`;
    case 'retry-wait': return `waiting before a retry (${inPhase}s)`;
    case 'receiving': return s.chars ? `receiving the reply: ${s.chars} characters so far` : `provider is working (${fmtKB(s.bytes)} of events, no text yet - the model is thinking)`;
    default: return s.bytes ? `waiting ${inPhase}s - only keep-alive data so far (gives up after ${Math.round(s.silenceMs / 1000)}s of silence)` : `waiting for the provider ${inPhase}s - no data yet (normal for big conversations; gives up after ${Math.round(s.silenceMs / 1000)}s of silence)`;
  }
};
const stateWord = (s) => ({ queued: 'in line', cooldown: s.rl ? `rate-limited x${s.rl}` : 'pausing', 'retry-wait': 'retrying', receiving: s.chars ? 'receiving' : 'thinking' }[s.phase] || 'waiting');
function tick() {
  const now = Date.now();
  let due = false;
  for (const s of REQ.values()) {
    if (s.watch && cfg.silenceSec > 0) {
      const lim = s.res && s.res.__content ? Math.max(s.silenceMs, 600000) : s.silenceMs;   // after output started it cannot be retried, so be more patient
      if (now - s.lastEvent > lim) {
        s.wd = `no output for ${Math.round((now - s.lastEvent) / 1000)}s (only keep-alive pings)`;
        s.watch = false; s.wdCount++;
        if (s.att) s.att.abort();
        continue;
      }
    }
    if (cfg.progressSec > 0 && now >= s.nextBeat) due = true;
  }
  if (due) {
    const items = [...REQ.values()].filter((s) => now - s.t0 >= 15000).map((s) => `#${s.id} ~${fmtK(s.est)} tok ${Math.round((now - s.t0) / 1000)}s ${stateWord(s)}`);
    if (items.length) logL('WAIT', items.join(' | '));
    for (const s of REQ.values()) s.nextBeat = now + cfg.progressSec * 1000;
  }
}
setInterval(tick, 1000).unref();

/* ================= live commands (proxy window or http://127.0.0.1:8787/admin/<command>) ================= */
const CMDS = ['help', 'status', 'doctor', 'verbosity', 'rpm', 'thinking', 'behavior', 'requests', 'chats', 'cancel', 'logs', 'clear', 'live', 'refresh', 'stream', 'api', 'effort', 'model', 'progress', 'silence', 'heavy', 'cost', 'cache', 'debug', 'models', 'context', 'compact', 'quit'];
const lev = (a, b) => {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
};
const HELP = [
  'Commands (type here any time; the log keeps printing live. From another window: proxy-ctl <command>)',
  '  requests             what each running request is doing right now (queued / waiting / receiving ...)',
  '  cancel <#>|all       cut a stuck request (Claude Code gets an error and can retry)',
  '  logs [n]             replay the last n log lines (default 30)',
  '  clear                clean screen and go back to the live log view   (also: live)',
  '  status               health, counters, current modes',
  '  refresh [hard]       reset connections + learned limits, reload settings (hard = also cut running requests)',
  '  stream on|off|auto   streaming to the provider (auto: falls back to single replies when it breaks, returns when stable)',
  '  models               list the models your provider really has (and warn when yours is missing)',
  '  doctor               one real test request through the whole path: speed, errors, modes (run this first when something is slow)',
  '  verbosity auto|low|medium|high|off     rpm <n>|off',
  '  chats                every Claude Code chat the proxy has seen: model, tier, what is running',
  '  model                routing + chats;  model astra = the one running chat;  model astra @2 = chat #2;  model astra all;  model default astra = what NEW chats start with;  model opus=sol;  model auto',
  '  api auto|responses|chat      effort auto|client|low|medium|high|off      thinking auto|on|off      behavior on|off      model <name>      debug on|off',
  '  progress <sec>|off   how often the one-line "WAIT" summary of slow requests appears (default 60)',
  '  silence <sec>|off    cut + retry a request when the provider sends no text for this long (default 300, doubles each retry)',
  '  heavy <tokens>|off   make requests above this size run one at a time (off by default)',
  '  cost [reset]         estimated spend per model and per chat, cache hit rate, cache misses and what they cost (also in logs\\usage.csv)',
  '  cache                prompt-cache key status and the last cache verdict of every chat',
  '  context              model context windows the proxy knows, and each chat\'s size',
  '  compact local|provider   who writes the /compact summary (local = 0 tokens)',
  '  quit                 stop the proxy',
  '"help" only prints this text - nothing is paused. Type  clear  to get back to a clean live log.',
  'Log: one line per finished request (OK / FAIL / ABORT / CANCEL), WAIT = one summary line for slow ones, INFO / WARN = events.',
].join('\n');

function statusText() {
  const now = Date.now(), up = Math.round((now - S.started) / 60000), pause = Math.max(0, Math.round((S.pauseUntil - now) / 1000));
  const costs = [...COST.values()], known = costs.filter((c) => c.knownReqs);
  const partial = S.usageUnreported > 0 || costs.some((c) => c.pricedReqs < c.reqs);
  return [
    `claude-gpt-proxy v${VERSION} rev ${REV}  up ${up} min  running=${S.active}  waiting-in-line=${gate.q.length + heavyGate.q.length}`,
    `provider : ${S.apiMode === 'responses' ? cfg.respUrl : cfg.chatUrl}   api=${cfg.api}(now ${S.apiMode})`,
    `model    : ${cfg.model}   sol=${cfg.aliases.sol} astra=${cfg.aliases.astra}   slots: haiku=${cfg.slots.haiku} sonnet=${cfg.slots.sonnet} opus=${cfg.slots.opus} fable=${cfg.slots.fable}   list=${cfg.models.join(', ')}`,
    `stream   : setting=${cfg.stream}  provider-now=${upstreamStreaming() ? 'stream' : 'single'}${S.fallback ? '  (auto-fallback active, returns when stable)' : ''}`,
    `cache    : key=${cfg.cacheKey && !S.noCacheKey ? 'on' : 'off'}  misses=${costs.reduce((a, c) => a + c.misses, 0)}  est. spend=${known.length ? (partial ? 'partial ' : '') + money(known.reduce((a, c) => a + c.knownUsd, 0)) : 'unavailable'} (type cost)`,
    `requests : total=${S.reqs} ok=${S.ok} failed=${S.fail}   network-fails-in-a-row=${S.netFails}   pool-resets=${S.resets}`,
    `compact  : default window=${cfg.autoCompactWindow} of ${cfg.contextWindow} context tokens  summaries=${S.compaction.completed}/${S.compaction.requests}`,
    `routing  : keys=${cfg.apiKeys.length}  fallbacks=${cfg.fallbackModels.join(',') || 'none'}  tiers=${Object.keys(cfg.tiers).join(',') || 'none'}  verbosity=${cfg.verbosity}  rpm=${cfg.rpm || 'off'}  trim-results>${cfg.maxToolResultChars || 'off'} chars`,
    `limits   : maxOutputCap=${S.maxOutCap || 'none'}  retries=${cfg.retries}  concurrency=${cfg.concurrency}  large-first>${cfg.heavyTokens || 'off'}  cooldown=${pause}s`,
    `watchdog : silence=${cfg.silenceSec || 'off'}s  wait-summary=${cfg.progressSec || 'off'}s  idle-timeout=${cfg.idleSec}s`,
    `last err : ${S.lastError || 'none'}`,
  ].join('\n');
}
function requestsText() {
  if (!REQ.size) return 'No requests running.';
  const now = Date.now();
  return [...REQ.values()].map((s) => `#${s.id} chat ${s.sess ? s.sess.n : '-'} ${s.model}  ${s.msgs} msgs ~${fmtK(s.est)} tok${s.heavy ? ' large' : ''}  ${Math.round((now - s.t0) / 1000)}s  ${phaseText(s, now)}`).join('\n');
}
const logsText = (n) => RING.slice(-Math.max(1, n)).join('\n') || '(no log lines yet)';
function banner() {
  const c = process.stdout.isTTY ? ['\x1b[36m', '\x1b[0m'] : ['', ''];
  console.log('\n' + c[0] + bigText('CLAUDE CODE') + '\n\n' + bigText('PROXY') + c[1] + '\n');
  console.log(`  v${VERSION} rev ${REV}   Claude Code  <->  any OpenAI-format model\n`);
  if (cfg.ui) console.log(`Dashboard: http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${PORT}/ui${cfg.openUi && process.stdin.isTTY ? '   (opening in your browser; set "openUi": false to stop that)' : ''}`);
  console.log(`Claude->GPT proxy v${VERSION} rev ${REV} listening on http://${HOST}:${PORT}`);
  console.log(`Provider : ${S.apiMode === 'responses' ? cfg.respUrl : cfg.chatUrl}   (api: ${cfg.api})`);
  console.log(`Model    : ${cfg.model}${cfg.smallModel !== cfg.model ? '   small: ' + cfg.smallModel : ''}   Stream: ${cfg.stream}   Concurrency: ${cfg.concurrency}`);
  if (/^claude/i.test(cfg.model)) console.log('WARNING: the model name is a Claude name; set ANTHROPIC_MODEL to a GPT model.');
  console.log(`Effort   : ${cfg.effort} (cap ${cfg.maxEffort})   Thinking: ${cfg.thinking}   Context: ${cfg.contextWindow}   Auto-compaction window: ${cfg.autoCompactWindow}`);
  console.log(`Routing  : sol=${cfg.aliases.sol}  astra=${cfg.aliases.astra}  haiku/sonnet -> ${cfg.slots.sonnet}  opus/fable -> ${cfg.slots.opus}  settings sync ${cfg.syncSettings ? 'on' : 'off'}`);
  console.log(`Fairness : ${cfg.concurrency} requests at a time (up to ${cfg.maxConcurrency} so every chat always gets one); chats take turns, short side requests first`);
  console.log('Type help for commands. Press Ctrl+C to stop.\n');
}
function refresh(hard) {
  let reloaded = 'settings reloaded';
  try { cfg = loadConfig(); LIMITS.setManual(cfg.modelLimits); } catch (e) { reloaded = `settings NOT reloaded (${e.message}) - kept the previous ones`; }
  resetLearned(); recycleAgents(!!hard);
  return `Refreshed: connections reset, learned limits cleared, ${reloaded}${hard ? ', running requests cut' : ''}.\n` + statusText();
}
const setNum = (name, a, key, hint) => {
  if (a === 'off' || a === '0') { cfg[key] = 0; return `${name}: off`; }
  if (/^\d+$/.test(a)) { cfg[key] = parseInt(a, 10); return `${name}: ${a}`; }
  return `${name} is ${cfg[key] || 'off'}. ${hint}`;
};
async function doctor() {
  const out = [`Doctor - testing the full path: Claude Code format -> proxy -> ${cfg.baseUrl} (model ${cfg.model})`];
  const body = JSON.stringify({ model: cfg.model, max_tokens: 200, stream: true, messages: [{ role: 'user', content: 'Reply with exactly one word: pong' }] });
  const t0 = Date.now();
  const r = await new Promise((resolve) => {
    const rq = http.request({ hostname: '127.0.0.1', port: PORT, path: '/v1/messages', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (res) => {
      let txt = '', tt = 0, tf = 0; res.on('data', (c) => { const x = c.toString(); if (!tf) tf = Date.now(); txt += x; if (!tt && x.includes('text_delta')) tt = Date.now(); });
      res.on('end', () => resolve({ status: res.statusCode, txt, tf, tt, end: Date.now() }));
    });
    rq.on('error', (e) => resolve({ error: e.message })); rq.setTimeout(120000, () => { rq.destroy(); resolve({ error: 'no answer within 120s' }); });
    rq.end(body);
  });
  if (r.error) out.push(`FAIL  ${r.error}`);
  else {
    const err = /event: error\ndata: (.*)/.exec(r.txt);
    const word = [...r.txt.matchAll(/"text_delta","text":"([^"]*)"/g)].map((m) => m[1]).join('').trim();
    out.push(`HTTP ${r.status}   first byte ${r.tf - t0} ms (proxy opens the stream at once)   first text ${r.tt ? (r.tt - t0) + ' ms' : 'none'}   total ${r.end - t0} ms`);
    out.push(err ? `FAIL  provider/proxy error: ${err[1].slice(0, 300)}` : word ? `OK    model answered: "${word.slice(0, 40)}"` : 'WARN  stream finished but no text came back (check effort / token limits with: debug on)');
  }
  out.push(`api=${S.apiMode}  stream-to-provider=${upstreamStreaming() ? 'stream' : 'single'}  dropped-params=${[...S.drop || []].join(',') || 'none'}  key ${((S.keyIdx || 0) % cfg.apiKeys.length) + 1}/${cfg.apiKeys.length}  fallbacks=${cfg.fallbackModels.join(',') || 'none'}`);
  out.push(`tiers: ${Object.keys(cfg.tiers).map((t) => `${t}=${cfg.tiers[t].model || 'default'}${cfg.tiers[t].effort ? '/' + cfg.tiers[t].effort : ''}`).join('  ') || 'none (all use the main model)'}`);
  out.push('Recent log lines:'); out.push(RING.slice(-6).join('\n'));
  return out.join('\n');
}
function command(line) {
  const [c0, ...rest] = line.trim().split(/\s+/), c = (c0 || '').toLowerCase(), a = (rest[0] || '').toLowerCase();
  switch (c) {
    case '': return '';
    case 'help': case '?': return HELP;
    case 'status': case 's': return statusText();
    case 'chats': case 'sessions': return chatsText();
    case 'requests': case 'req': case 'active': case 'watch': return requestsText();
    case 'cancel': {
      if (!a) return 'Usage: cancel <number>  or  cancel all     (numbers are shown by "requests")';
      const t = a === 'all' ? [...REQ.values()] : [REQ.get(parseInt(a.replace('#', ''), 10))].filter(Boolean);
      if (!t.length) return `No running request "${a}". Type  requests  to see them.`;
      t.forEach((s) => { s.cancelled = true; s.ac.abort(); });
      return `Cancelled ${t.map((s) => '#' + s.id).join(' ')} - Claude Code gets an error for it and can retry.`;
    }
    case 'logs': case 'log': return logsText(parseInt(a, 10) || 30);
    case 'clear': case 'cls': case 'live': case 'back': console.clear(); banner(); console.log(logsText(12)); return '--- live view: new log lines appear below ---';
    case 'refresh': case 'r': return refresh(a === 'hard');
    case 'stream':
      if (!['on', 'off', 'auto'].includes(a)) return `stream is ${cfg.stream} (provider-now ${upstreamStreaming() ? 'stream' : 'single'}). Use: stream on | off | auto`;
      cfg.stream = a; S.fallback = false; S.streamFails = 0; S.okSince = 0;
      return `Streaming to the provider: ${a.toUpperCase()}${a === 'auto' ? ' (starts with stream, falls back if it breaks, returns when stable)' : ''}`;
    case 'api':
      if (!['auto', 'responses', 'chat'].includes(a)) return `api is ${cfg.api} (now ${S.apiMode}). Use: api auto | responses | chat`;
      cfg.api = a; S.apiMode = a === 'chat' ? 'chat' : 'responses'; return `API: ${a} (using ${S.apiMode})`;
    case 'effort':
      if (!['auto', 'client', 'low', 'medium', 'high', 'off'].includes(a)) return `effort is ${cfg.effort} (cap ${cfg.maxEffort}). Use: effort auto | client | low | medium | high | off`;
      cfg.effort = a; S.noReasoning.clear(); S.noEffort.clear(); S.badSummary.clear(); S.noVerbosity = false; return `Reasoning effort: ${a}`;
    case 'models': return modelsText();
    case 'context': return contextText();
    case 'compact': if (!['local', 'provider'].includes(a)) return `compaction is ${cfg.compactMode}. Use: compact local | provider`; cfg.compactMode = a; return `Compaction: ${a} (until restart; set "compactMode" in proxy.config.json to keep it)`;
    case 'model': return modelCommand(rest);
    case 'progress': return setNum('Progress lines every (s)', a, 'progressSec', 'Use: progress <seconds> | off');
    case 'silence': return setNum('Silence limit (s)', a, 'silenceSec', 'Use: silence <seconds> | off');
    case 'heavy': return setNum('Large-request size (tokens)', a, 'heavyTokens', 'Use: heavy <tokens> | off');
    case 'thinking': if (!['auto', 'on', 'off'].includes(a)) return `thinking text is ${cfg.thinking}. Use: thinking auto | on | off`; cfg.thinking = a; S.badSummary.clear(); S.noVerbosity = false; return `Thinking text: ${a}`;
    case 'behavior': if (!['on', 'off'].includes(a)) return `behavior layer is ${cfg.behavior}. Use: behavior on | off  (edit behavior.md to change the text)`; cfg.behavior = a; return `Behavior layer: ${a}`;
    case 'cost': case 'spend': case 'usage': return costText(a === 'reset');
    case 'cache': return cacheText();
    case 'doctor': case 'test': return doctor();
    case 'verbosity': if (!['auto', 'low', 'medium', 'high', 'off'].includes(a)) return `verbosity is ${cfg.verbosity}. Use: verbosity auto | low | medium | high | off  (auto = per tier)`; cfg.verbosity = a; return `Answer length (text verbosity): ${a}`;
    case 'rpm': return setNum('Max requests per minute', a, 'rpm', 'Use: rpm <number> | off');
    case 'debug': cfg.debug = a !== 'off'; return `debug ${cfg.debug ? 'on' : 'off'}`;
    case 'quit': case 'exit': setTimeout(() => shutdown(0), 50); return 'Stopping...';
    default: {
      const near = CMDS.map((k) => [lev(c, k), k]).sort((x, y) => x[0] - y[0])[0];
      return `Unknown command "${c}".${near && near[0] <= 2 ? ` Did you mean "${near[1]}"?` : ''} Type help.`;
    }
  }
}

/* ================= v5.1: model discovery - "which models does my provider really have?" ================= */
function getJson(urlStr, ms) {
  return new Promise((resolve) => {
    let u; try { u = new URL(urlStr); } catch (e) { return resolve({ error: e.message }); }
    const isHttp = u.protocol === 'http:';
    const opt = { method: 'GET', hostname: u.hostname, port: u.port || (isHttp ? 80 : 443), path: u.pathname + u.search, agent: isHttp ? agents.http : agents.https, headers: { authorization: `Bearer ${cfg.apiKeys[(S.keyIdx || 0) % cfg.apiKeys.length]}`, accept: 'application/json', 'user-agent': `claude-gpt-proxy/${VERSION}` } };
    if (S.family) opt.family = S.family;
    const req = (isHttp ? http : https).request(opt, (res) => { const c = []; res.on('data', (x) => c.push(x)); res.on('end', () => { const t = Buffer.concat(c).toString('utf8'); let j = null; try { j = JSON.parse(t); } catch (_) { /* not json */ } resolve({ status: res.statusCode, json: j, text: t }); }); });
    req.setTimeout(ms, () => req.destroy(new Error(`no answer within ${Math.round(ms / 1000)}s`)));
    req.on('error', (e) => resolve({ error: e.message }));
    req.end();
  });
}
const modelsUrl = () => cfg.chatUrl.replace(/\/chat\/completions$/, '/models');
const MODELS = { t: 0, ids: [], err: '' };
async function providerModels(force) {
  if (!force && Date.now() - MODELS.t < 300000 && (MODELS.ids.length || MODELS.err)) return MODELS;
  const r = await getJson(modelsUrl(), 8000);
  MODELS.t = Date.now(); MODELS.ids = []; MODELS.err = '';
  if (r.error) MODELS.err = r.error;
  else if (r.status !== 200) MODELS.err = `HTTP ${r.status} from ${modelsUrl()}`;
  else { const a = Array.isArray(r.json) ? r.json : (r.json && (r.json.data || r.json.models)) || []; for (const x of a) { const w = ctxlib.windowFromEntry(x), name = x && (x.id || x.name || x.model); if (w && name) LIMITS.learn(name, w, 'provider model list'); } MODELS.ids = a.map((x) => (typeof x === 'string' ? x : x && (x.id || x.name || x.model))).filter((x) => typeof x === 'string' && x).sort(); if (!MODELS.ids.length) MODELS.err = 'the provider returned an empty list'; }
  return MODELS;
}
const suggestModels = (want, ids) => ids.map((id) => ({ id, d: lev(String(want).toLowerCase(), id.toLowerCase()) - (id.toLowerCase().split(/[-_.\/]/)[0] === String(want).toLowerCase().split(/[-_.\/]/)[0] ? 3 : 0) })).sort((a, b) => a.d - b.d).slice(0, 4).map((x) => x.id);
async function modelErrorText(model, original) {
  const m = await providerModels(false), said = String(original).replace(/\s+/g, ' ').slice(0, 160);
  if (m.ids.length) { const near = suggestModels(model, m.ids); return `The provider does not accept the model "${model}" with this API key (provider said: ${said}). Models this provider lists: ${m.ids.slice(0, 25).join(', ')}${m.ids.length > 25 ? ', ...' : ''}. Closest to yours: ${near.join(', ')}. Fix: in PowerShell run  claude-proxy model ${near[0] || '<name>'}  (it updates the proxy and Claude Code), then ask again.`; }
  return `The provider does not accept the model "${model}" with this API key (provider said: ${said}). It gave no model list${m.err ? ' (' + m.err + ')' : ''}, so check the exact name in your provider's dashboard and run  claude-proxy model <name>.`;
}
async function startupModelCheck() {
  if (!cfg.modelCheck) return;
  const m = await providerModels(true);
  if (!m.ids.length) { S.modelCheck = `not checked (${m.err || 'no model list'})`; info(`model check skipped: ${m.err || 'no model list'} - normal for some gateways`); return; }
  const mine = [...new Set([cfg.model, cfg.smallModel, cfg.aliases.sol])].filter(Boolean), missing = mine.filter((x) => !m.ids.includes(x));
  if (!missing.length) { S.modelCheck = `ok: ${mine.join(', ')} found (${m.ids.length} models at the provider)`; info(`model check: ${mine.join(', ')} found at the provider (${m.ids.length} models listed)`); return; }
  S.modelCheck = `PROBLEM: ${missing.join(', ')} not in the provider's list`;
  for (const x of missing) warn(`model check: "${x}" is NOT in the provider's model list. Closest: ${suggestModels(x, m.ids).join(', ')}.  Run  claude-proxy model <name>  to switch.`);
}
async function modelsText() {
  const m = await providerModels(true);
  if (!m.ids.length) return `Could not get a model list from ${modelsUrl()}: ${m.err || 'empty list'}`;
  return [`Models at the provider (${m.ids.length}).  * = your main model, + = other models you set up:`, ...m.ids.map((id) => `  ${id === cfg.model ? '*' : cfg.models.includes(id) ? '+' : ' '} ${id}`), ...(m.ids.includes(cfg.model) ? [] : [`\nWARNING: your main model "${cfg.model}" is not in this list. Closest: ${suggestModels(cfg.model, m.ids).join(', ')}`])].join('\n');
}

/* ================= v5.1: web dashboard (like the LiteLLM admin page) ================= */
const stripAnsi = (x) => String(x).replace(/\x1b\[[0-9;]*m/g, '');
const isLocal = (req) => /^(::1|127\.|::ffff:127\.)/.test(req.socket.remoteAddress || '');
let uiCache = { t: 0, html: '' };
function uiHtml() {
  try { const f = [path.join(__dirname, 'ui.html'), path.join(path.dirname(CONFIG_FILE), 'ui.html')].find((x) => fs.existsSync(x)), m = fs.statSync(f).mtimeMs; if (uiCache.t !== m) uiCache = { t: m, html: fs.readFileSync(f, 'utf8') }; return uiCache.html; } catch (_) { return '<!doctype html><title>Claude Code Proxy</title><body style="font-family:sans-serif;background:#111;color:#eee;padding:30px"><h1>Claude Code Proxy</h1><p>Running (v' + VERSION + '). ui.html was not found next to the proxy, so the dashboard page is missing. The proxy itself works.</p><p><a style="color:#7aa2ff" href="/api/state">/api/state</a></p>'; }
}
function uiState() {
  const now = Date.now(), cost = [...COST.entries()].map(([model, c]) => ({
    model, reqs: c.reqs, in: c.in, cached: c.cached, cacheUnreported: c.cacheUnreported, out: c.out, reasoning: c.reasoning,
    usd: c.priced ? c.usd : null, priced: c.priced, pricedReqs: c.pricedReqs, pricingNote: c.pricingNote || '', misses: c.misses,
    knownUsd: c.knownReqs ? c.knownUsd : null,
  }));
  const base = `http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${PORT}`;
  const chats = [...SESS.values()].sort((a, b) => a.n - b.n).map((x) => ({
    n: x.n, model: x.model || x.lastName || '-', run: x.run, reqs: x.reqs, idle: Math.round((now - x.last) / 1000),
    cwd: x.cwd || '', context: x.context || null, lastCompact: x.lastCompact || null,
  }));
  const running = [...REQ.values()].map((r) => ({
    id: r.id, chat: r.sess?.n || 0, model: r.model, msgs: r.msgs, est: r.est, compact: r.compact,
    secs: Math.round((now - r.t0) / 1000), phase: stripAnsi(phaseText(r, now)),
  }));
  return {
    name: 'Claude Code Proxy', version: VERSION, rev: REV, upMin: Math.round((now - S.started) / 60000), pauseSec: Math.max(0, Math.round((S.pauseUntil - now) / 1000)),
    totals: { reqs: S.reqs, ok: S.ok, fail: S.fail }, lastError: S.lastError || '', waiting: gate.q.length + heavyGate.q.length,
    provider: S.apiMode === 'responses' ? cfg.respUrl : cfg.chatUrl, api: { setting: cfg.api, now: S.apiMode }, stream: { setting: cfg.stream, now: upstreamStreaming() ? 'stream' : 'single' },
    model: cfg.model, aliases: cfg.aliases, slots: cfg.slots, models: cfg.models, fallbacks: cfg.fallbackModels || [], keys: cfg.apiKeys.length,
    effort: cfg.effort, maxEffort: cfg.maxEffort, thinking: cfg.thinking, behavior: cfg.behavior,
    features: { echoReasoning: cfg.echoReasoning !== 'off', thinkLive: cfg.thinkLive, passthrough: cfg.passthrough, inlineThink: cfg.inlineThink, cacheKey: !!cfg.cacheKey },
    learned: { noReasoning: [...S.noReasoning], noEffort: [...S.noEffort], noEcho: S.noEcho, noChatEcho: S.noChatEcho, noParallel: S.noParallel, noIncModels: [...S.noInc], noCacheKey: !!S.noCacheKey, tokenParam: S.tokenParam, maxOutCap: S.maxOutCap || 0 },
    running, chats, lastReasoning: S.lastReasoning, usageUnreported: S.usageUnreported,
    compaction: { ...S.compaction, mode: cfg.compactMode, models: LIMITS.all(), contextWindow: cfg.contextWindow, window: cfg.autoCompactWindow, active: running.filter((r) => r.compact).length },
    modelCheck: S.modelCheck || (cfg.modelCheck ? 'Checking…' : 'Disabled'), cost, prices: cfg.prices,
    recent: RECENT.slice().reverse(), log: RING.slice(-150).map(stripAnsi),
    snippet: { env: { ANTHROPIC_BASE_URL: base, ANTHROPIC_AUTH_TOKEN: 'proxy-local', ANTHROPIC_MODEL: cfg.model, ANTHROPIC_DEFAULT_HAIKU_MODEL: cfg.model, ANTHROPIC_DEFAULT_SONNET_MODEL: cfg.model, ANTHROPIC_DEFAULT_OPUS_MODEL: cfg.model, CLAUDE_CODE_SUBAGENT_MODEL: cfg.model, CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(cfg.autoCompactWindow), API_TIMEOUT_MS: '900000' }, model: cfg.model },
  };
}
const UI_COMMANDS = /^(models|refresh|cancel|stream|thinking|effort|verbosity|behavior|doctor|cost|status|requests|cache|chats|context|compact)\b/i;
async function uiCommand(req, res) {
  if (req.headers['x-proxy-ui'] !== '1') return sendJson(res, 403, { error: 'missing x-proxy-ui header' });   // a web page on another site cannot send this header
  let t = ''; try { t = String(JSON.parse((await readBody(req)) || '{}').command || '').trim(); } catch (_) { /* bad json */ }
  if (!UI_COMMANDS.test(t)) return sendJson(res, 400, { error: 'command not allowed from the page: ' + t.slice(0, 40) });
  const out = await command(t); return sendJson(res, 200, { output: stripAnsi(out || 'done') });
}
const BIG = { C: [' ### ', '#   #', '#    ', '#   #', ' ### '], L: ['#    ', '#    ', '#    ', '#    ', '#####'], A: [' ### ', '#   #', '#####', '#   #', '#   #'], U: ['#   #', '#   #', '#   #', '#   #', ' ### '], D: ['#### ', '#   #', '#   #', '#   #', '#### '], E: ['#####', '#    ', '#### ', '#    ', '#####'], O: [' ### ', '#   #', '#   #', '#   #', ' ### '], P: ['#### ', '#   #', '#### ', '#    ', '#    '], R: ['#### ', '#   #', '#### ', '#  # ', '#   #'], X: ['#   #', ' # # ', '  #  ', ' # # ', '#   #'], Y: ['#   #', ' # # ', '  #  ', '  #  ', '  #  '], ' ': ['   ', '   ', '   ', '   ', '   '] };
const bigText = (w) => [0, 1, 2, 3, 4].map((r) => '  ' + [...w].map((ch) => (BIG[ch] || BIG[' '])[r]).join(' ')).join('\n');
function openBrowser(url) {
  try {
    const cp = require('child_process');
    if (process.platform === 'win32') cp.spawn('cmd', ['/c', 'start', '""', url], { stdio: 'ignore', detached: true }).unref();
    else cp.spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
  } catch (_) { /* no browser: the URL is printed anyway */ }
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://localhost'), p = u.pathname;
    if (p.startsWith('/admin/')) {
      const ra = req.socket.remoteAddress || '';
      if (!/^(::1|127\.|::ffff:127\.)/.test(ra)) return sendError(res, 403, 'admin is local only');
      const out = await command(decodeURIComponent(p.slice(7)).replace(/\//g, ' ') + ' ' + (u.searchParams.get('arg') || ''));
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }); return res.end(out + '\n');
    }
    if (cfg.ui && req.method === 'GET' && (p === '/ui' || (p === '/' && /text\/html/.test(req.headers.accept || '')))) { if (!isLocal(req)) return sendError(res, 403, 'dashboard is local only'); res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); return res.end(uiHtml()); }
    if (cfg.ui && req.method === 'GET' && p === '/api/state') { if (!isLocal(req)) return sendError(res, 403, 'local only'); return sendJson(res, 200, uiState()); }
    if (cfg.ui && req.method === 'POST' && p === '/api/command') { if (!isLocal(req)) return sendError(res, 403, 'local only'); return await uiCommand(req, res); }
    if (req.method === 'GET' && (p === '/' || p === '/health')) return sendJson(res, 200, { ok: true, version: VERSION, api: S.apiMode, model: cfg.model, models: cfg.models, active: S.active });
    if (req.method === 'GET' && p.startsWith('/v1/models')) return sendJson(res, 200, { data: cfg.models.map((id) => ({ type: 'model', id, display_name: id, created_at: '2025-01-01T00:00:00Z', max_input_tokens: windowOf(id), max_tokens: 32000, context_window: windowOf(id) })), has_more: false, first_id: cfg.models[0], last_id: cfg.models[cfg.models.length - 1] });
    if (req.method === 'POST' && p === '/v1/messages/count_tokens') {
      let b; try { b = JSON.parse(await readBody(req)); } catch (_) { return sendError(res, 400, 'expected a JSON message request'); }
      if (!b || typeof b !== 'object' || !Array.isArray(b.messages) || (b.tools != null && !Array.isArray(b.tools))) {
        return sendError(res, 400, 'messages and any tools must be arrays');
      }
      const sess = SESS.get(sessionKey(req, b).key);
      return sendJson(res, 200, { input_tokens: estimateInput(buildRequest(b, sess, true), sess).tokens });
    }
    if (req.method === 'POST' && p === '/v1/messages') return await handleMessages(req, res);
    return sendError(res, 404, `Not found: ${req.method} ${p}`);
  } catch (e) {
    warn('error: ' + e.message);
    if (!res.headersSent) sendError(res, 500, e.message); else res.end();
  }
});
server.keepAliveTimeout = 65000; server.headersTimeout = 66000; server.requestTimeout = 0;   // long replies must never be cut by the local server
server.on('clientError', (e, socket) => { if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); });

function shutdown(code) { try { server.close(); agents.http.destroy(); agents.https.destroy(); } catch (_) { /* ignore */ } process.exit(code); }
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
process.on('uncaughtException', (e) => { warn('internal error (kept running): ' + (e.stack || e.message)); });
process.on('unhandledRejection', (e) => { warn('internal error (kept running): ' + (e && (e.stack || e.message || e))); });
server.on('error', (e) => { console.error(e.code === 'EADDRINUSE' ? `ERROR: port ${PORT} is already in use. Close the other proxy window first.` : 'ERROR: ' + e.message); process.exit(2); });

server.listen(PORT, HOST, () => { banner(); setTimeout(() => { startupModelCheck().catch(() => {}); }, 300); if (cfg.ui && cfg.openUi && process.stdin.isTTY) openBrowser(`http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${PORT}/ui`); });
if (process.stdin.isTTY) {
  readline.createInterface({ input: process.stdin })
    .on('SIGINT', () => shutdown(0))
    .on('line', (l) => { Promise.resolve(command(l)).then((out) => { if (out) console.log(out); }); });
}
