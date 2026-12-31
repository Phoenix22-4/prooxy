'use strict';
// node tests/v6-tests.js  -  providers, routing, token sources, failover, compaction modes, savings. Fake providers only, no internet.
const http = require('http'), path = require('path'), fs = require('fs'), os = require('os'), { spawn } = require('child_process');
const fresh = () => { delete require.cache[require.resolve('./mock-provider')]; return require('./mock-provider'); };
const A = fresh(), B = fresh(), C = fresh();
let pass = 0, fail = 0;
const ok = (c, name, extra) => { if (c) { pass++; console.log('  ok    ' + name); } else { fail++; console.log('  FAIL  ' + name + (extra ? '  -> ' + extra : '')); } };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const req = (port, method, p, body, headers) => new Promise((resolve, reject) => {
  const d = body === undefined ? null : (typeof body === 'string' ? body : JSON.stringify(body));
  const r = http.request({ host: '127.0.0.1', port, path: p, method, headers: { ...(d ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(d) } : {}), ...(headers || {}) } }, (res) => { let t = ''; res.on('data', (x) => (t += x)); res.on('end', () => resolve({ status: res.statusCode, text: t })); });
  r.on('error', reject); r.end(d);
});
const events = (t) => t.split('\n\n').map((c) => { const l = c.split('\n').find((x) => x.startsWith('data:')); try { return l ? JSON.parse(l.slice(5)) : null; } catch (_) { return null; } }).filter(Boolean);
const textOf = (t) => events(t).filter((e) => e.delta && e.delta.type === 'text_delta').map((e) => e.delta.text).join('');
const msg = (model, extra) => ({ model, max_tokens: 1000, stream: true, messages: [{ role: 'user', content: 'hello there' }], ...extra });

(async () => {
  for (const m of [A, B, C]) await new Promise((r) => m.server.listen(0, '127.0.0.1', r));
  const [pa, pb, pc] = [A, B, C].map((m) => m.server.address().port);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v6-')), cf = path.join(dir, 'proxy.config.json'), keyFile = path.join(dir, 'beta.key');
  fs.writeFileSync(keyFile, 'sk-beta-file\n');
  fs.copyFileSync(path.join(__dirname, '..', 'behavior.md'), path.join(dir, 'behavior.md'));
  const conf = {
    providers: {
      alpha: { baseUrl: 'http://127.0.0.1:' + pa, format: 'responses', apiKeyEnv: 'ALPHA_KEY', model: 'alpha-1', models: ['alpha-*'], fallback: ['beta'], retries: 0, modelCheck: false },
      beta: { baseUrl: 'http://127.0.0.1:' + pb, format: 'chat', apiKeyFile: keyFile, model: 'beta-1', models: ['beta-1'], modelCheck: false },
      gamma: { baseUrl: 'http://127.0.0.1:' + pc, format: 'anthropic', apiKey: 'sk-gamma', model: 'gamma-1', models: ['gamma-1'], slots: { haiku: 'gamma-small' } },
      delta: { baseUrl: 'http://127.0.0.1:' + pa, format: 'responses', apiKeyFrom: 'request', model: 'delta-1', modelCheck: false },
    },
    defaultProvider: 'alpha', routes: { haiku: 'gamma', opus: 'beta/beta-1' }, compaction: 'condensed',
  };
  fs.writeFileSync(cf, JSON.stringify(conf));
  const port = 32000 + Math.floor(Math.random() * 2000);
  const proc = spawn(process.execPath, [path.join(__dirname, '..', 'claude-gpt-proxy.js')], { env: { ...process.env, PROXY_PORT: String(port), PROXY_CONFIG: cf, PROXY_SYNC_SETTINGS: '0', PROXY_OPEN_UI: '0', ALPHA_KEY: 'sk-alpha-env', HOME: dir, USERPROFILE: dir, ANTHROPIC_BASE_URL: '', ANTHROPIC_AUTH_TOKEN: '', ANTHROPIC_MODEL: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; proc.stdout.on('data', (x) => (log += x)); proc.stderr.on('data', (x) => (log += x));
  await wait(1200);
  const state = async () => JSON.parse((await req(port, 'GET', '/api/state')).text);
  B.state.mode = { thinkTag: true }; A.state.mode = { noTool: true, replyText: 'alpha says hi' };

  console.log('1. Providers, token sources and routing');
  let r = await req(port, 'GET', '/health'); let h = JSON.parse(r.text);
  ok(['alpha', 'beta', 'gamma', 'delta'].every((n) => h.providers.includes(n)) && h.default === 'alpha', '/health lists all four providers, alpha is the default', r.text.slice(0, 200));
  r = await req(port, 'POST', '/v1/messages', msg('alpha-1'));
  ok(A.state.last.headers.authorization === 'Bearer sk-alpha-env' && A.state.last.body.model === 'alpha-1', 'token read from the environment variable named in the config', JSON.stringify(A.state.last.headers.authorization));
  r = await req(port, 'POST', '/v1/messages', msg('beta/beta-1'));
  ok(B.state.last.headers.authorization === 'Bearer sk-beta-file' && B.state.last.body.model === 'beta-1' && /chat\/completions/.test(B.state.last.url), '"beta/beta-1" goes to beta (chat format) with the token read from its key file', B.state.last && B.state.last.url);
  r = await req(port, 'POST', '/v1/messages', msg('gamma-1'));
  ok(C.state.last.headers['x-api-key'] === 'sk-gamma' && C.state.last.body.model === 'gamma-1' && textOf(r.text) === 'native hello', 'Anthropic-format provider: sent as it is, answer streams back unchanged');
  r = await req(port, 'POST', '/v1/messages', msg('gamma-1', { stream: false })); ok(JSON.parse(r.text).content[0].text === 'native hello', 'Anthropic-format provider: non-streaming answer too');
  r = await req(port, 'POST', '/v1/messages', msg('claude-haiku-5-5'));
  ok(C.state.last.body.model === 'gamma-small', 'route haiku -> gamma, and gamma\'s own haiku slot picks the model', C.state.last.body.model);
  r = await req(port, 'POST', '/v1/messages', msg('claude-opus-5-6'));
  ok(/chat\/completions/.test(B.state.last.url) && B.state.last.body.model === 'beta-1', 'route opus -> beta/beta-1');
  r = await req(port, 'POST', '/v1/messages', msg('delta/delta-1'), { 'x-api-key': 'sk-client-123' });
  ok(A.state.last.headers.authorization === 'Bearer sk-client-123', 'apiKeyFrom "request": the token Claude Code sent is used');
  await req(port, 'POST', '/v1/messages', msg('delta/delta-1'), { 'x-api-key': 'proxy-local' });
  ok(!A.state.last.headers.authorization, 'a placeholder token (proxy-local) is never sent on');
  const nA = A.state.all.length; r = await req(port, 'POST', '/v1/messages', msg('some-unlisted-model'));
  ok(A.state.all.length === nA + 1 && A.state.last.body.model === 'some-unlisted-model', 'an unlisted model name goes to the default provider unchanged');
  r = await req(port, 'GET', '/v1/models'); const ids = JSON.parse(r.text).data.map((x) => x.id);
  ok(['alpha-1', 'beta-1', 'gamma-1', 'delta-1'].every((x) => ids.includes(x)), '/v1/models lists the models of every provider', ids.join(','));
  const st = await state(); const gs = st.providers.find((p) => p.name === 'gamma');
  ok(gs && gs.format === 'anthropic' && gs.in >= 25, 'dashboard state has every provider, with usage read from the Anthropic stream', JSON.stringify(gs && { f: gs.format, in: gs.in }));
  ok(!JSON.stringify(st).includes('sk-alpha-env') && !JSON.stringify(st).includes('sk-beta-file') && !JSON.stringify(st).includes('sk-gamma'), 'no token appears in the dashboard state');

  console.log('2. Failover');
  A.state.mode = { failStatus: 503 };
  r = await req(port, 'POST', '/v1/messages', msg('alpha-1'));
  ok(r.status === 200 && textOf(r.text) === 'The answer is 42.', 'alpha is down (503) -> beta answers, the client sees no error', r.status + ' ' + r.text.slice(0, 120));
  ok((await state()).hub.failover >= 1, 'the failover is counted');
  A.state.mode = { noTool: true, replyText: 'alpha says hi' };

  console.log('3. Compaction: condensed, local, and the fallback');
  const big = []; for (let i = 0; i < 40; i++) { big.push({ role: 'user', content: i === 0 ? 'Build the login page, then fix auth.js' : [{ type: 'tool_result', tool_use_id: 't' + (i - 1), content: 'line of file content\n'.repeat(400) }] }, { role: 'assistant', content: [{ type: 'text', text: 'step ' + i }, { type: 'tool_use', id: 't' + i, name: 'Read', input: { file_path: '/p/file' + i + '.js' } }] }); }
  const prompt = { role: 'user', content: [{ type: 'text', text: 'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\n\nYour task is to create a detailed summary of the conversation so far.' }] };
  const compactReq = () => ({ model: 'alpha-1', max_tokens: 20000, stream: true, thinking: { type: 'disabled' }, system: 'You are a helpful AI assistant tasked with summarizing conversations.', tools: [{ name: 'Read', description: 'r', input_schema: { type: 'object', properties: { file_path: { type: 'string' } } } }], messages: [...big, prompt] });
  const origChars = JSON.stringify(compactReq().messages).length;
  A.state.mode = { noTool: true, replyText: 'The user wants a login page and a fix in auth.js. '.repeat(8) };
  r = await req(port, 'POST', '/v1/messages', compactReq());
  const sent = A.state.last.body, sentChars = JSON.stringify(sent.input).length;
  ok(sent.max_output_tokens === 4096, 'condensed summary output is capped at 4096 tokens', String(sent.max_output_tokens));
  ok(/<conversation_transcript>/.test(JSON.stringify(sent.input)) && sentChars < origChars / 4, `condensed: the provider got a short transcript (${sentChars} chars instead of ${origChars})`, sentChars);
  ok(/<summary>/.test(textOf(r.text)) && /login page/.test(textOf(r.text)), 'condensed: Claude Code receives the summary in <summary> form');
  A.state.mode = { noTool: true, replyText: 'ok' };
  r = await req(port, 'POST', '/v1/messages', compactReq());
  ok(/without calling a model/.test(textOf(r.text)) && /Build the login page/.test(textOf(r.text)), 'a failed or empty model summary falls back to the local summary, so /compact still works');
  r = await req(port, 'POST', '/api/command', { command: 'compaction local' }, { 'x-proxy-ui': '1' });
  const before = A.state.all.length; r = await req(port, 'POST', '/v1/messages', compactReq());
  ok(A.state.all.length === before && /Build the login page/.test(textOf(r.text)) && /All user messages/.test(textOf(r.text)), 'local mode: no provider call at all, the summary has your messages');
  const md = events(r.text).find((e) => e.type === 'message_delta'); ok(md && md.delta.stop_reason === 'end_turn', 'local summary ends like a normal answer');
  await req(port, 'POST', '/api/command', { command: 'compaction condensed' }, { 'x-proxy-ui': '1' });
  ok((await state()).hub.compaction.savedTokens > 1000, 'the tokens kept out of requests are counted');

  console.log('4. Saving credits and time');
  A.state.mode = { noTool: true, replyText: 'ok' };
  const conv = []; for (let i = 0; i < 20; i++) conv.push({ role: 'user', content: i === 0 ? 'start' : [{ type: 'tool_result', tool_use_id: 'u' + (i - 1), content: 'OLDDATA'.repeat(900) }] }, { role: 'assistant', content: [{ type: 'tool_use', id: 'u' + i, name: 'Read', input: { file_path: '/f' + i } }] });
  conv.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'u19', content: 'NEWDATA'.repeat(900) }] });
  await req(port, 'POST', '/v1/messages', msg('alpha-1', { messages: conv }));
  const inp = JSON.stringify(A.state.last.body.input);
  ok(/removed by the proxy/.test(inp) && inp.includes('NEWDATA'.repeat(300)), 'old tool results are cut, the newest one is complete');
  const tools = [{ name: 'Grep', description: 'g', input_schema: { type: 'object', properties: { pattern: { type: 'string' } } } }];
  const loop = (err) => [{ role: 'user', content: 'find foo' }, { role: 'assistant', content: [{ type: 'tool_use', id: 'g1', name: 'Grep', input: { pattern: 'foo' } }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'g1', content: err ? 'Error: bad regex' : 'a.js:3: foo', ...(err ? { is_error: true } : {}) }] }];
  await req(port, 'POST', '/v1/messages', msg('alpha-1', { thinking: { type: 'enabled', budget_tokens: 30000 }, tools, messages: loop(false) }));
  ok(A.state.last.body.reasoning && A.state.last.body.reasoning.effort === 'low', 'a routine step (after a search) runs at low effort', JSON.stringify(A.state.last.body.reasoning));
  await req(port, 'POST', '/v1/messages', msg('alpha-1', { thinking: { type: 'enabled', budget_tokens: 30000 }, tools, messages: loop(true) }));
  ok(A.state.last.body.reasoning && A.state.last.body.reasoning.effort === 'high', 'after an error the full effort stays', JSON.stringify(A.state.last.body.reasoning));

  console.log('5. Safety, limits, metrics, live reload');
  r = await req(port, 'GET', '/metrics'); ok(/claude_proxy_requests_total\{provider="alpha"/.test(r.text) && /claude_proxy_memory_bytes/.test(r.text), '/metrics answers in Prometheus text');
  fs.writeFileSync(cf, JSON.stringify({ ...conf, providers: { ...conf.providers, epsilon: { baseUrl: 'http://127.0.0.1:' + pb, format: 'chat', apiKey: 'sk-eps', model: 'eps-1', modelCheck: false } }, proxyKey: 'secret-key', maxBodyMb: 1 }));
  await wait(4500);
  h = JSON.parse((await req(port, 'GET', '/health')).text);
  ok(h.providers.includes('epsilon'), 'a provider added to proxy.config.json appears without a restart', h.providers.join(','));
  r = await req(port, 'POST', '/v1/messages', msg('alpha-1')); ok(r.status === 401, 'with proxyKey set, a request without the key is refused');
  r = await req(port, 'POST', '/v1/messages', msg('alpha-1'), { 'x-api-key': 'secret-key' }); ok(r.status === 200, 'and accepted with it');
  r = await req(port, 'POST', '/v1/messages', JSON.stringify({ model: 'alpha-1', messages: [{ role: 'user', content: 'x'.repeat(2 * 1048576) }] }), { 'x-api-key': 'secret-key', 'content-type': 'application/json' }).catch((e) => ({ status: 'reset ' + e.code }));
  ok(r.status === 413 || /reset/.test(String(r.status)), 'a request over maxBodyMb is refused (413)', String(r.status));
  ok(!/sk-alpha-env|sk-beta-file|sk-gamma|secret-key/.test(log), 'no token appears in the proxy log');

  proc.kill(); for (const m of [A, B, C]) m.server.close();
  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) console.log('--- proxy log ---\n' + log.slice(-2500));
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
