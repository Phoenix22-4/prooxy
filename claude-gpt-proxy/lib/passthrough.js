'use strict';
/**
 * Engine for providers that already speak the Anthropic Messages API (DeepSeek /anthropic, other gateways, Anthropic itself).
 * Nothing is translated: the request goes on with the model name swapped and the key added, the answer streams back unchanged.
 * You still get: provider routing and failover, token sources, a request queue with a limit, retries with back-off, usage and cost, the dashboard.
 */
const http = require('http');
const https = require('https');
const { PLACEHOLDER_KEYS, tierOfName } = require('./providers');

module.exports = function createPassthrough(P, G) {
  const { VERSION, REV, PORT, HOST, genId, sleep } = G;
  const ptag = () => (G.multi() ? `[${P.name}] ` : '');
  const info = (t) => G.logL('INFO', ptag() + t), warn = (t) => G.logL('WARN', ptag() + t);
  const num = (v, d) => (Number.isFinite(+v) && v !== '' && v !== null && v !== undefined ? +v : d);

  function load() {
    const f = G.providerConf(P);
    const base = String(f.baseUrl || '').replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(base)) throw new Error(`Provider "${P.name}": baseUrl must start with http:// or https://`);
    const keys = Array.isArray(f.apiKeys) && f.apiKeys.length ? f.apiKeys : [f.apiKey || ''];
    if (!keys[0] && !P.fromRequest) throw new Error(`Provider "${P.name}" is missing a token (apiKeyEnv / apiKeyFile / apiKey, or apiKeyFrom: "request")`);
    if (!f.model) throw new Error(`Provider "${P.name}" is missing "model"`);
    const exact = (Array.isArray(f.models) ? f.models : []).map(String).filter((m) => !m.includes('*'));
    return {
      baseUrl: base, url: /\/v1\/messages$/.test(base) ? base : base.replace(/\/v1$/, '') + '/v1/messages',
      apiKeys: keys, model: String(f.model), models: [...new Set([String(f.model), ...exact])], slots: f.slots && typeof f.slots === 'object' ? f.slots : {},
      concurrency: Math.max(1, num(f.concurrency, 8)), retries: Math.max(0, num(f.retries, 3)), idleSec: Math.max(30, num(f.idleSeconds, 300)),
      authHeader: f.authHeader ? String(f.authHeader).toLowerCase() : '', authScheme: f.authScheme !== undefined ? String(f.authScheme) : 'Bearer',
      headers: f.headers && typeof f.headers === 'object' ? f.headers : {}, forwardBeta: f.forwardBeta !== false, maxOutput: num(f.maxOutput, 0),
      stripFields: Array.isArray(f.stripFields) ? f.stripFields : [], extraBody: (Array.isArray(f.extraBody) ? f.extraBody : []).filter((x) => x && x.match && x.body),
      prices: f.prices && typeof f.prices === 'object' ? f.prices : {}, contextWindow: num(f.contextWindow, 200000), autoCompactWindow: num(f.autoCompactWindow, 160000),
      ui: f.ui !== false, openUi: f.openUi !== false, effort: 'client', maxEffort: 'high', thinking: 'client (sent as is)', behavior: 'off (the model is told nothing extra)',
    };
  }
  let cfg = load();
  const S = { reqs: 0, ok: 0, fail: 0, active: 0, apiMode: 'anthropic', pauseUntil: 0, keyIdx: 0, lastError: '', modelCheck: 'not needed (Anthropic-format provider)', conc: cfg.concurrency, started: Date.now() };
  const COST = new Map(), REQ = new Map(), RECENT = [];
  let seq = 0;
  const agents = { http: new http.Agent({ keepAlive: true, maxSockets: 64 }), https: new https.Agent({ keepAlive: true, maxSockets: 64 }) };
  const gate = { q: [], run: 0 }, heavyGate = { q: [] };
  const acquire = () => new Promise((r) => { if (gate.run < cfg.concurrency) { gate.run++; r(); } else gate.q.push(r); });
  const release = () => { const n = gate.q.shift(); if (n) n(); else gate.run--; };

  const requestKey = (r) => { const x = String(r.headers['x-api-key'] || (/^Bearer\s+(.+)$/i.exec(String(r.headers.authorization || '')) || [])[1] || '').trim(); return PLACEHOLDER_KEYS.test(x) ? '' : x; };
  function headersFor(clientReq, wantsStream) {
    const key = (P.fromRequest ? requestKey(clientReq) : '') || cfg.apiKeys[S.keyIdx % cfg.apiKeys.length];
    const h = { 'content-type': 'application/json', accept: wantsStream ? 'text/event-stream' : 'application/json', 'anthropic-version': clientReq.headers['anthropic-version'] || '2023-06-01', 'user-agent': (clientReq.headers['user-agent'] ? clientReq.headers['user-agent'] + ' ' : '') + `claude-gpt-proxy/${VERSION}` };
    if (cfg.forwardBeta && clientReq.headers['anthropic-beta']) h['anthropic-beta'] = clientReq.headers['anthropic-beta'];
    if (key) { if (cfg.authHeader) h[cfg.authHeader] = cfg.authScheme ? `${cfg.authScheme} ${key}` : key; else { h['x-api-key'] = key; h.authorization = `Bearer ${key}`; } }   // Anthropic style and gateway style; set authHeader to send only one
    for (const [k, v] of Object.entries(cfg.headers)) h[String(k).toLowerCase()] = String(v);
    return h;
  }
  const chooseModel = (requested, hint) => {
    const name = String(requested || '').replace(/\[[^\]]*\]$/, '').trim();
    if (name && cfg.models.includes(name)) return name;
    const tier = hint || tierOfName(name);
    if (tier) return cfg.slots[tier] || cfg.model;
    if (name && !/^claude/i.test(name)) return name;
    return cfg.model;
  };

  function account(model, u) {
    let c = COST.get(model); if (!c) { c = { reqs: 0, in: 0, cached: 0, out: 0, usd: 0, priced: false, knownReqs: 0, knownUsd: 0 }; COST.set(model, c); }
    c.reqs++; c.in += u.in + u.cached; c.cached += u.cached; c.out += u.out;
    const pr = cfg.prices[model];
    if (pr && pr.in != null && pr.out != null) { const group = pr.group ?? 1, usd = (u.in * pr.in + u.cached * pr.in * (pr.cache ?? 1) + u.out * pr.out) * group / 1e6; c.usd += usd; c.priced = true; c.knownReqs++; c.knownUsd += usd; }
  }

  function once(url, headers, payload, ac, onResponse) {
    return new Promise((resolve) => {
      const u = new URL(url), isHttp = u.protocol === 'http:';
      const r = (isHttp ? http : https).request({ method: 'POST', hostname: u.hostname, port: u.port || (isHttp ? 80 : 443), path: u.pathname + u.search, headers: { ...headers, 'content-length': Buffer.byteLength(payload) }, agent: isHttp ? agents.http : agents.https, signal: ac.signal }, (resp) => onResponse(resp, resolve));
      r.setTimeout(cfg.idleSec * 1000, () => r.destroy(new Error(`no data from the provider for ${cfg.idleSec}s`)));
      r.on('error', (e) => resolve({ netError: e.message }));
      r.end(payload);
    });
  }

  async function handleMessages(req, res, body) {
    const id = ++seq, t0 = Date.now();
    const model = chooseModel(body.model, body.__tier), out = { ...body, model }; delete out.__tier;
    if (cfg.maxOutput && out.max_tokens > cfg.maxOutput) out.max_tokens = cfg.maxOutput;
    for (const x of cfg.extraBody) { try { if (new RegExp(x.match, 'i').test(model)) Object.assign(out, x.body); } catch (_) { /* bad pattern */ } }
    for (const k of cfg.stripFields) delete out[k];
    const wantsStream = out.stream === true, payload = JSON.stringify(out);
    const st = { id, model, t0, msgs: (body.messages || []).length, est: Math.round(payload.length / 3.7), phase: 'queued', sess: null };
    REQ.set(id, st); S.reqs++;
    const ac = new AbortController(); const onClose = () => { if (!res.writableEnded) ac.abort(); }; res.on('close', onClose);
    let status = 0, failMsg = '', usage = { in: 0, cached: 0, out: 0 };
    await acquire(); st.phase = 'waiting for provider';
    try {
      for (let attempt = 0; ; attempt++) {
        if (ac.signal.aborted) { failMsg = 'client left'; break; }
        const headers = headersFor(req, wantsStream);
        const result = await once(cfg.url, headers, payload, ac, (resp, resolve) => {
          const code = resp.statusCode, ct = String(resp.headers['content-type'] || '');
          if (code >= 400 || (!/json|event-stream/.test(ct) && code !== 204)) {   // an error: read it whole, decide about a retry
            const c = []; resp.on('data', (x) => c.push(x)); resp.on('end', () => resolve({ code, headers: resp.headers, text: Buffer.concat(c).toString('utf8').slice(0, 20000) })); resp.on('error', (e) => resolve({ netError: e.message })); return;
          }
          const fwd = { 'content-type': ct || 'application/json', 'cache-control': 'no-cache' };
          for (const [k, v] of Object.entries(resp.headers)) if (/^(request-id|x-request-id|retry-after|anthropic-ratelimit-)/i.test(k)) fwd[k] = v;
          res.writeHead(code, fwd); st.phase = 'answering';
          let buf = '', whole = '';
          const watch = (d) => {
            if (!wantsStream || !/event-stream/.test(ct)) { if (whole.length < 4 * 1048576) whole += d; return; }
            buf += d; let i;
            while ((i = buf.indexOf('\n\n')) >= 0) {
              const blk = buf.slice(0, i); buf = buf.slice(i + 2);
              const m = /^data: (.*)$/m.exec(blk); if (!m) continue;
              try { const j = JSON.parse(m[1]); const us = (j.message && j.message.usage) || j.usage || {};
                if (j.type === 'message_start') { usage.in = us.input_tokens || 0; usage.cached = us.cache_read_input_tokens || 0; }
                else if (j.type === 'message_delta') { if (us.input_tokens) usage.in = us.input_tokens; if (us.cache_read_input_tokens != null) usage.cached = us.cache_read_input_tokens; if (us.output_tokens != null) usage.out = us.output_tokens; } } catch (_) { /* not json */ }
            }
            if (buf.length > 262144) buf = buf.slice(-4096);
          };
          resp.setEncoding('utf8');
          resp.on('data', (d) => { watch(d); if (!res.write(d)) { resp.pause(); res.once('drain', () => resp.resume()); } });   // never pile up bytes for a slow client
          resp.on('end', () => {
            if (!wantsStream && whole) { try { const j = JSON.parse(whole), us = j.usage || {}; usage = { in: us.input_tokens || 0, cached: us.cache_read_input_tokens || 0, out: us.output_tokens || 0 }; } catch (_) { /* ignore */ } }
            res.end(); resolve({ code, done: true });
          });
          resp.on('error', (e) => { try { res.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'provider connection broke: ' + e.message } })}\n\n`); res.end(); } catch (_) { /* closed */ } resolve({ code, done: true, broke: e.message }); });
        });
        if (result.done) { status = result.code; if (result.broke) failMsg = result.broke; break; }
        const code = result.code || 0, text = result.text || '', retryAfter = parseFloat(result.headers && result.headers['retry-after']);
        const rate = code === 429 || code === 529, transient = rate || [500, 502, 503, 504, 520, 521, 522, 523, 524].includes(code) || !!result.netError;
        if ((code === 401 || code === 403) && cfg.apiKeys.length > 1 && attempt < cfg.apiKeys.length - 1) { S.keyIdx = (S.keyIdx + 1) % cfg.apiKeys.length; warn(`key rejected (${code}) - switching to key ${S.keyIdx + 1} of ${cfg.apiKeys.length}`); continue; }
        if (transient && attempt < cfg.retries && !ac.signal.aborted) {
          const d = (retryAfter > 0 ? Math.min(retryAfter, 60) : rate ? [5, 10, 20, 30][Math.min(attempt, 3)] : Math.min(1 + 2 ** attempt, 20)) * 1000;
          if (rate) S.pauseUntil = Math.max(S.pauseUntil, Date.now() + d); st.phase = rate ? 'cooldown' : 'retry-wait';
          info(`#${id} ${result.netError || 'HTTP ' + code} - retry ${attempt + 1}/${cfg.retries} in ${Math.round(d / 1000)}s`); await sleep(d, ac.signal); st.phase = 'waiting for provider'; continue;
        }
        status = code || 502; failMsg = result.netError || `HTTP ${code}`;
        if (!res.headersSent) {
          let j = null; try { j = JSON.parse(text); } catch (_) { /* not json */ }
          if (j && j.type === 'error') { res.writeHead(status, { 'content-type': 'application/json' }); res.end(text); }
          else G.sendError(res, status >= 400 ? status : 502, result.netError ? `cannot reach ${P.name}: ${result.netError}` : `${P.name} answered HTTP ${code}: ${text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200)}`);
        }
        break;
      }
    } finally { release(); res.off('close', onClose); REQ.delete(id); }
    const ok = status >= 200 && status < 300 && !failMsg;
    if (ok) { S.ok++; account(model, usage); } else if (failMsg !== 'client left') { S.fail++; S.lastError = `${G.stamp()} #${id} ${failMsg}`; }
    RECENT.push({ t: Date.now(), model, in: usage.in + usage.cached, cached: usage.cached, out: usage.out, ok, ms: Date.now() - t0 }); if (RECENT.length > 50) RECENT.shift();
    info(`${ok ? 'OK  ' : 'FAIL'} #${id} ${model} msgs=${st.msgs} ~${Math.round(st.est / 1000)}k tok  ${((Date.now() - t0) / 1000).toFixed(1)}s  in ${usage.in + usage.cached} (cache ${usage.in + usage.cached ? Math.round(usage.cached * 100 / (usage.in + usage.cached)) : 0}%) out ${usage.out}${ok ? '' : '  ' + failMsg}`);
  }

  const summary = () => {
    const c = [...COST.values()];
    return { name: P.name, format: 'anthropic', isDefault: !!P.isDefault, url: cfg.url, api: 'anthropic', model: cfg.model, models: cfg.models, keys: cfg.apiKeys.filter(Boolean).length, keyNotes: P.keyNotes || [], fromRequest: !!P.fromRequest,
      running: REQ.size - gate.q.length, waiting: gate.q.length, reqs: S.reqs, ok: S.ok, fail: S.fail, pauseSec: Math.max(0, Math.round((S.pauseUntil - Date.now()) / 1000)), lastError: S.lastError, modelCheck: S.modelCheck,
      in: c.reduce((a, x) => a + x.in, 0), cached: c.reduce((a, x) => a + x.cached, 0), out: c.reduce((a, x) => a + x.out, 0), usd: c.some((x) => x.knownReqs) ? c.reduce((a, x) => a + x.knownUsd, 0) : null, concurrency: cfg.concurrency };
  };
  const state = () => {
    const now = Date.now(), base = `http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${PORT}`;
    return { name: 'Claude Code Proxy', version: VERSION, rev: REV, upMin: Math.round((now - S.started) / 60000), pauseSec: Math.max(0, Math.round((S.pauseUntil - now) / 1000)), totals: { reqs: S.reqs, ok: S.ok, fail: S.fail }, lastError: S.lastError, waiting: gate.q.length,
      provider: cfg.url, api: { setting: 'anthropic', now: 'anthropic' }, stream: { setting: 'as the client asks', now: 'stream' }, model: cfg.model, aliases: { sol: cfg.model, astra: cfg.model }, slots: { haiku: cfg.slots.haiku || 'sol', sonnet: cfg.slots.sonnet || 'sol', opus: cfg.slots.opus || 'sol', fable: cfg.slots.fable || 'sol' },
      models: cfg.models, fallbacks: [], keys: cfg.apiKeys.filter(Boolean).length, effort: cfg.effort, maxEffort: cfg.maxEffort, thinking: cfg.thinking, behavior: cfg.behavior,
      features: { echoReasoning: false, thinkLive: false, passthrough: true, inlineThink: false, cacheKey: false }, learned: { noReasoning: [], noEffort: [], noEcho: false, noChatEcho: false, noParallel: false, noIncModels: [], noCacheKey: false, tokenParam: '-', maxOutCap: cfg.maxOutput },
      running: [...REQ.values()].map((r) => ({ id: r.id, chat: 0, model: r.model, msgs: r.msgs, est: r.est, secs: Math.round((now - r.t0) / 1000), phase: r.phase })), chats: [], lastReasoning: null, usageUnreported: 0,
      compaction: { requests: 0, completed: 0, last: null, contextWindow: cfg.contextWindow, window: cfg.autoCompactWindow, active: 0 }, modelCheck: S.modelCheck,
      cost: [...COST.entries()].map(([model, c]) => ({ model, reqs: c.reqs, in: c.in, cached: c.cached, out: c.out, usd: c.usd, priced: c.priced })), prices: cfg.prices, recent: RECENT.slice(-12),
      log: [], snippet: { env: { ANTHROPIC_BASE_URL: base, ANTHROPIC_AUTH_TOKEN: 'proxy-local' }, model: cfg.model } };
  };
  const statusText = () => [`provider ${P.name} (Anthropic format)  ${cfg.url}`, `model=${cfg.model}  keys=${cfg.apiKeys.filter(Boolean).length}  concurrency=${cfg.concurrency}  running=${REQ.size - gate.q.length} waiting=${gate.q.length}`, `requests=${S.reqs} ok=${S.ok} failed=${S.fail}  last error: ${S.lastError || 'none'}`].join('\n');
  const requestsText = () => (REQ.size ? [...REQ.values()].map((r) => `#${r.id} ${r.model} ${r.msgs} msgs ~${Math.round(r.est / 1000)}k tok ${Math.round((Date.now() - r.t0) / 1000)}s ${r.phase}`).join('\n') : 'No requests running.');

  async function getJson(url) {
    return new Promise((resolve) => {
      const u = new URL(url), isHttp = u.protocol === 'http:';
      const h = headersFor({ headers: {} }, false); delete h['content-type'];
      const r = (isHttp ? http : https).request({ method: 'GET', hostname: u.hostname, port: u.port || (isHttp ? 80 : 443), path: u.pathname + u.search, headers: h, agent: isHttp ? agents.http : agents.https, timeout: 8000 }, (resp) => { const c = []; resp.on('data', (x) => c.push(x)); resp.on('end', () => { let j = null; try { j = JSON.parse(Buffer.concat(c).toString('utf8')); } catch (_) { /* no json */ } resolve({ status: resp.statusCode, json: j }); }); });
      r.on('timeout', () => r.destroy(new Error('timed out'))); r.on('error', (e) => resolve({ error: e.message })); r.end();
    });
  }
  async function command(line) {
    const [c0, ...rest] = String(line || '').trim().split(/\s+/), c = (c0 || '').toLowerCase();
    if (c === 'status' || c === 's' || c === '') return statusText();
    if (c === 'requests' || c === 'req') return requestsText();
    if (c === 'models') { const r = await getJson(cfg.url.replace(/\/messages$/, '/models')); const ids = r.json && (r.json.data || []).map((x) => x.id); return ids && ids.length ? `Models at ${P.name} (${ids.length}):\n` + ids.map((i) => `  ${i === cfg.model ? '*' : ' '} ${i}`).join('\n') : `Could not list models: ${r.error || 'HTTP ' + r.status}`; }
    if (c === 'cost') return [...COST.entries()].map(([m, x]) => `${m}: ${x.reqs} requests, in ${x.in} (cached ${x.cached}), out ${x.out}${x.priced ? ', $' + x.usd.toFixed(4) : ''}`).join('\n') || 'No requests yet.';
    if (c === 'refresh' || c === 'r') { try { cfg = load(); S.keyIdx = 0; S.conc = cfg.concurrency; return `reloaded: ${cfg.url}  model ${cfg.model}`; } catch (e) { return `NOT reloaded: ${e.message}`; } }
    if (c === 'doctor') {
      const t = Date.now(), body = JSON.stringify({ model: cfg.model, max_tokens: 16, messages: [{ role: 'user', content: 'Reply with the single word: ok' }] });
      const r = await new Promise((resolve) => { const ac = new AbortController(); once(cfg.url, headersFor({ headers: {} }, false), body, ac, (resp, done) => { const ch = []; resp.on('data', (x) => ch.push(x)); resp.on('end', () => done({ code: resp.statusCode, text: Buffer.concat(ch).toString('utf8') })); }).then(resolve); });
      return r.netError ? `FAILED: ${r.netError}` : `${r.code >= 200 && r.code < 300 ? 'OK' : 'FAILED'}: HTTP ${r.code} in ${Date.now() - t} ms  ${String(r.text).slice(0, 160)}`;
    }
    if (c === 'help') return 'Anthropic-format provider commands: status, requests, models, cost, refresh, doctor';
    return `"${c}" is not available for an Anthropic-format provider (it sends requests as they are). Try: status, requests, models, cost, refresh, doctor`;
  }
  const countTokens = (req, b) => Math.ceil(JSON.stringify(b.messages || []).length / 3.7 + JSON.stringify(b.tools || []).length / 3.7 + String(typeof b.system === 'string' ? b.system : JSON.stringify(b.system || '')).length / 3.7);
  const modelsList = () => cfg.models.map((id) => ({ type: 'model', id, display_name: id, created_at: '2025-01-01T00:00:00Z', max_input_tokens: cfg.contextWindow, max_tokens: 32000, context_window: cfg.contextWindow }));
  return { name: P.name, P, get cfg() { return cfg; }, S, REQ, SESS: new Map(), COST, gate, heavyGate, handleMessages, command, state, summary, countTokens, modelsList, statusText, requestsText, sessionKey: () => ({ key: 'x' }), tick() {}, refresh: () => command('refresh'), start() {}, destroy() { try { agents.http.destroy(); agents.https.destroy(); } catch (_) { /* ignore */ } } };
};
