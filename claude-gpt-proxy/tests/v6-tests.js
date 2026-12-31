'use strict';
/* v6 checks: a fake Chat-Completions-only provider with a 30k window. */
const http = require('http'), fs = require('fs'), os = require('os'), path = require('path'), { spawn, spawnSync } = require('child_process');
const root = path.join(__dirname, '..');
let passed = 0, failed = 0, calls = 0, delay = 0;
const ok = (c, name, extra) => { if (c) { passed++; console.log('  ok    ' + name); } else { failed++; console.log('  FAIL  ' + name + (extra ? '  -> ' + String(extra).slice(0, 600) : '')); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const provider = http.createServer((req, res) => {
  let t = ''; req.on('data', (x) => (t += x)); req.on('end', async () => {
    const json = (s, o) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url.endsWith('/models')) return json(200, { data: [{ id: 'deepseek-test', context_length: 30000 }, { id: 'other-model' }] });
    if (!req.url.endsWith('/chat/completions')) return json(404, { error: { message: 'Not Found' } });
    calls++; const b = JSON.parse(t);
    if (b.model === 'other-model') return json(400, { error: { message: "This model's maximum context length is 8192 tokens. However, your messages resulted in 9000 tokens." } });
    await sleep(delay);
    const tag = /TAG-\d+/.exec(t)?.[0] || 'pong';
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'answer ' + tag } }] })}\n\n`);
    res.end(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);   // no usage on purpose
  });
});
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const freePort = async () => { const s = http.createServer(); const p = await listen(s); s.close(); return p; };
const post = async (base, body, p = '/v1/messages') => { const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, text: await r.text() }; };
const msg = (content, extra) => ({ model: 'claude-opus-5-6', max_tokens: 8000, stream: false, messages: [{ role: 'user', content }], ...extra });

(async () => {
  const mport = await listen(provider), port = await freePort(), base = 'http://127.0.0.1:' + port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccp6-'));
  const env = { PATH: process.env.PATH, HOME: dir, PROXY_CONFIG: path.join(dir, 'proxy.config.json'), PROXY_PORT: String(port), PROXY_OPEN_UI: '0' };
  fs.writeFileSync(env.PROXY_CONFIG, JSON.stringify({ baseUrl: 'http://127.0.0.1:' + mport, apiKey: 'sk-test', model: 'deepseek-test' }));
  const proxy = spawn(process.execPath, [path.join(root, 'claude-gpt-proxy.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; proxy.stdout.on('data', (x) => (log += x)); proxy.stderr.on('data', (x) => (log += x));
  for (let i = 0; i < 50; i++) { try { await fetch(base + '/health'); break; } catch (_) { await sleep(100); } }
  await sleep(700);

  console.log('A. Chat-only provider and missing usage');
  let r = await post(base, msg('hello TAG-1'));
  let j = JSON.parse(r.text);
  ok(r.status === 200 && r.text.includes('answer TAG-1'), 'a 404 on /responses switches to /chat/completions', r.text + log);
  ok(j.usage.output_tokens > 0 && j.usage.input_tokens > 0, 'token counts are estimated when the provider sends none', r.text);

  console.log('B. Context windows');
  let before = calls;
  r = await post(base, msg('x'.repeat(200000)));
  ok(r.status === 400 && /prompt is too long: \d+ tokens > 30000 maximum/.test(r.text) && calls === before, 'window read from the model list; oversize request refused without a paid call', r.text);
  r = await post(base, msg('hi', { model: 'other-model' }));
  ok(r.status === 400 && /prompt is too long: \d+ tokens > 8192 maximum/.test(r.text), 'window read from the provider error', r.text);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'model-limits.json')));
  ok(saved['other-model']?.window === 8192 && saved['deepseek-test']?.window === 30000, 'learned windows are saved for next start', JSON.stringify(saved));

  console.log('C. Compaction');
  before = calls;
  const history = [{ role: 'user', content: 'Fix the login bug in app.js' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: '/p/app.js', old_string: 'a', new_string: 'b' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'edited' }] },
    { role: 'assistant', content: 'Fixed the token check.' },
    { role: 'user', content: [{ type: 'text', text: 'Your task is to create a detailed summary of the conversation so far, paying close attention.' }] }];
  const t0 = Date.now();
  r = await post(base, msg('', { messages: history, stream: true }));
  ok(r.status === 200 && calls === before && r.text.includes('message_stop'), `local compaction calls the provider 0 times (${Date.now() - t0} ms)`, r.text);
  ok(['Fix the login bug', '/p/app.js', 'Fixed the token check', '<summary>'].every((s) => r.text.includes(s)), 'the summary keeps the request, the changed file and the outcome', r.text);
  r = await post(base, msg('', { messages: [...history.slice(0, -1), { role: 'user', content: 'Your task is to create a detailed summary of the RECENT portion of the conversation' }] }));
  ok(calls === before && r.text.includes('<summary>'), 'partial compaction is recognised too');
  await fetch(base + '/admin/compact?arg=provider');
  r = await post(base, msg('', { messages: history }));
  ok(calls === before + 1, 'compact provider hands the summary to the model', r.text);

  console.log('D. Many chats at once');
  delay = 500; const start = Date.now();
  const many = await Promise.all(Array.from({ length: 10 }, (_, i) => post(base, msg('TAG-' + (100 + i), { metadata: { user_id: `user_x_account__session_${String(i).padStart(8, '0')}-0000-0000-0000-000000000000` } }))));
  const ms = Date.now() - start;
  ok(many.every((x, i) => x.status === 200 && x.text.includes('TAG-' + (100 + i))), '10 chats all get their own reply');
  console.log(`        10 requests of 500 ms each finished in ${ms} ms`);
  delay = 0; const times = [];
  for (let i = 0; i < 30; i++) { const a = Date.now(); await post(base, msg('quick')); times.push(Date.now() - a); }
  times.sort((a, b) => a - b); console.log(`        proxy round trip with an instant provider: median ${times[15]} ms`);
  if (process.platform === 'linux') console.log(`        proxy RSS: ${/VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${proxy.pid}/status`, 'utf8'))?.[1]} kB`);
  else console.log('        proxy RSS: not measured on this platform');
  proxy.kill(); await sleep(300);

  console.log('E. Settings and uninstall');
  const settings = path.join(dir, 'settings.json');
  const cenv = { ...env, CCP_SETTINGS_PATH: settings };
  const cli = (...a) => spawnSync(process.execPath, [path.join(root, 'cli.js'), ...a], { env: cenv, encoding: 'utf8' });
  fs.writeFileSync(settings, JSON.stringify({ theme: 'dark', env: { MY_VAR: '1' } }));
  let c = cli('settings');
  let s = JSON.parse(fs.readFileSync(settings));
  ok(+s.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW >= 100000, 'settings set the auto-compact window', c.stdout + c.stderr);
  c = cli('uninstall');
  s = JSON.parse(fs.readFileSync(settings));
  ok(c.status === 0 && s.theme === 'dark' && s.env.MY_VAR === '1' && !s.env.ANTHROPIC_BASE_URL && !s.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW && !s.model && fs.existsSync(env.PROXY_CONFIG), 'uninstall removes only the proxy entries and keeps your keys', c.stdout + c.stderr + JSON.stringify(s));
  c = cli('uninstall', '--purge');
  ok(c.status === 0 && !fs.existsSync(env.PROXY_CONFIG), '--purge also deletes keys', c.stdout + c.stderr);
  ok(cli('version').stdout.includes('6.0.0'), 'version');

  console.log('G. Hub with two providers');
  const second = http.createServer((q, w) => { let t = ''; q.on('data', (x) => (t += x)); q.on('end', () => {
    if (!q.url.endsWith('/chat/completions')) { w.writeHead(404, { 'content-type': 'application/json' }); return w.end('{"error":{"message":"Not Found"}}'); }
    w.writeHead(200, { 'content-type': 'text/event-stream' });
    w.end(`data: ${JSON.stringify({ choices: [{ delta: { content: `B got ${JSON.parse(t).model} ${q.headers.authorization}` }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`); }); });
  const bport = await listen(second), hport = await freePort(), hbase = 'http://127.0.0.1:' + hport;
  const henv = { PATH: process.env.PATH, HOME: dir, PROXY_CONFIG: path.join(dir, 'hub.json'), PROXY_PORT: String(hport), PROXY_OPEN_UI: '0' };
  fs.writeFileSync(henv.PROXY_CONFIG, JSON.stringify({ baseUrl: 'http://127.0.0.1:' + mport, apiKey: 'sk-main', model: 'deepseek-test' }));
  const hcli = (...a) => spawnSync(process.execPath, [path.join(root, 'cli.js'), ...a], { env: { ...henv, CCP_SETTINGS_PATH: settings }, encoding: 'utf8' });
  const added = hcli('provider', 'add', 'beta', 'http://127.0.0.1:' + bport, 'beta-model', '--token', 'sk-beta');
  ok(added.status === 0, 'provider add', added.stdout + added.stderr);
  const hub = spawn(process.execPath, [path.join(root, 'hub.js')], { env: henv, stdio: 'ignore' });
  for (let i = 0; i < 100; i++) { try { if ((await fetch(hbase + '/health')).ok) break; } catch (_) { /* starting */ } await sleep(100); }
  const one = await post(hbase, msg('TAG-7', { model: 'claude-sonnet-5-6' })), two = await post(hbase, msg('hi', { model: 'beta/beta-model', stream: true }));
  ok(one.text.includes('answer TAG-7'), 'a Claude name goes to the default provider', one.text);
  ok(two.text.includes('B got beta-model Bearer sk-beta'), 'provider/model goes to that provider with its own key, streaming', two.text);
  const state = await (await fetch(hbase + '/api/state')).json();
  ok(state.providers?.length === 2 && state.providers.every((x) => x.up), 'dashboard data lists both providers', JSON.stringify(state.providers));
  ok((await (await fetch(hbase + '/admin/context')).text()).includes('== beta =='), 'context command covers every provider');
  const cross = await fetch(hbase + '/api/command', { method: 'POST', headers: { origin: 'http://evil.example', 'content-type': 'application/json' }, body: '{}' });
  ok(cross.status === 403, 'cross-site dashboard commands are refused');
  const switched = await new Promise((resolve) => { let out = ''; const c = spawn(process.execPath, [path.join(root, 'cli.js'), 'model', 'other-model'], { env: { ...henv, CCP_SETTINGS_PATH: settings } }); c.stdout.on('data', (x) => (out += x)); c.stderr.on('data', (x) => (out += x)); c.on('close', (code) => resolve({ code, out })); });
  const now = await (await fetch(hbase + '/api/state')).json();
  ok(switched.code === 0 && now.model === 'other-model', 'switching the model works through the hub', switched.out + now.model);
  await fetch(hbase + '/admin/quit'); await sleep(600);
  ok(await fetch(hbase + '/health').then(() => false, () => true), 'stop shuts the hub down');
  hub.kill(); second.close();

  console.log('F. npm install');
  const prefix = path.join(dir, 'prefix');
  const npmOptions = { encoding: 'utf8', shell: process.platform === 'win32' };
  const n = spawnSync('npm', ['pack', path.join(root, '..'), '--pack-destination', dir], npmOptions);
  const tarball = n.stdout?.trim().split(/\r?\n/).pop();
  const inst = tarball ? spawnSync('npm', ['install', '-g', '--prefix', prefix, path.join(dir, tarball)], npmOptions) : null;
  const home = path.join(dir, 'home'); fs.mkdirSync(home);
  const launcher = path.join(prefix, process.platform === 'win32' ? 'claude-proxy.cmd' : path.join('bin', 'claude-proxy'));
  const run = spawnSync(launcher, ['set', 'model', 'abc'], { env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, LOCALAPPDATA: path.join(home, 'AppData', 'Local') }, encoding: 'utf8', shell: process.platform === 'win32' });
  const savedConfig = process.platform === 'win32'
    ? path.join(home, 'AppData', 'Local', 'ClaudeGPTProxy', 'proxy.config.json')
    : path.join(home, '.claude-gpt-proxy', 'proxy.config.json');
  ok(n.status === 0 && inst?.status === 0 && run.status === 0 && fs.existsSync(savedConfig), 'npm install -g works and keeps settings outside the program folder', n.error?.message || n.stderr || inst?.stderr || run.stdout + run.stderr);

  provider.close(); fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
