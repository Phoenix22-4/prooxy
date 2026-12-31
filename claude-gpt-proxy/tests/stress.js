'use strict';
// node tests/stress.js  -  speed and memory check: many small and large requests, 8 chats at once. Prints numbers, fails if memory keeps growing.
const http = require('http'), path = require('path'), fs = require('fs'), os = require('os'), { spawn } = require('child_process');
const M = require('./mock-provider');
const post = (port, body) => new Promise((resolve, reject) => { const d = JSON.stringify(body), t0 = process.hrtime.bigint(); let first = 0n; const r = http.request({ host: '127.0.0.1', port, path: '/v1/messages', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(d) } }, (res) => { res.once('data', () => { first = process.hrtime.bigint(); }); res.resume(); res.on('end', () => resolve({ total: Number(process.hrtime.bigint() - t0) / 1e6, first: Number(first - t0) / 1e6 })); }); r.on('error', reject); r.end(d); });
const get = (port, p) => new Promise((resolve) => http.get({ host: '127.0.0.1', port, path: p }, (res) => { let t = ''; res.on('data', (x) => (t += x)); res.on('end', () => resolve(t)); }));
const pct = (a, p) => a.slice().sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))];
(async () => {
  await new Promise((r) => M.server.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-')), cf = path.join(dir, 'c.json'), port = 33000 + Math.floor(Math.random() * 1500);
  fs.writeFileSync(cf, JSON.stringify({ providers: { p: { baseUrl: 'http://127.0.0.1:' + M.server.address().port, format: 'responses', apiKey: 'k', model: 'm', modelCheck: false, concurrency: 8 } } }));
  fs.copyFileSync(path.join(__dirname, '..', 'behavior.md'), path.join(dir, 'behavior.md'));
  const proc = spawn(process.execPath, [path.join(__dirname, '..', 'claude-gpt-proxy.js')], { env: { ...process.env, PROXY_PORT: String(port), PROXY_CONFIG: cf, PROXY_SYNC_SETTINGS: '0', PROXY_OPEN_UI: '0', HOME: dir, USERPROFILE: dir }, stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 1200));
  M.state.mode = { noTool: true, replyText: 'ok' };
  const rss = async () => JSON.parse(await get(port, '/api/state')).hub.mem;
  const bigMsgs = []; for (let i = 0; i < 60; i++) bigMsgs.push({ role: 'user', content: i ? [{ type: 'tool_result', tool_use_id: 'x' + (i - 1), content: 'data line\n'.repeat(900) }] : 'start' }, { role: 'assistant', content: [{ type: 'tool_use', id: 'x' + i, name: 'Read', input: { file_path: '/f' + i } }] });
  bigMsgs.push({ role: 'user', content: 'go on' });
  const tools = [{ name: 'Read', description: 'r', input_schema: { type: 'object', properties: { file_path: { type: 'string' } } } }];
  const small = (i) => ({ model: 'm', max_tokens: 100, stream: true, messages: [{ role: 'user', content: 'hello ' + i }] });
  const big = (i) => ({ model: 'm', max_tokens: 100, stream: true, tools, messages: bigMsgs.map((x, k) => (k === 0 ? { ...x, content: 'start ' + i } : x)) });
  for (let i = 0; i < 20; i++) await post(port, small(i));   // warm up
  const m0 = await rss(); const lat = [], first = [];
  for (let i = 0; i < 200; i++) { const r = await post(port, small(i)); lat.push(r.total); first.push(r.first); }
  const bigBytes = JSON.stringify(big(0)).length, bl = [];
  for (let i = 0; i < 60; i++) { const r = await post(port, big(i)); bl.push(r.total); }
  const t0 = Date.now(); await Promise.all(Array.from({ length: 8 }, async (_, c) => { for (let i = 0; i < 25; i++) await post(port, small(c * 100 + i)); }));
  const par = Date.now() - t0;
  const m1 = await rss();
  for (let i = 0; i < 300; i++) await post(port, i % 5 ? small(i) : big(i));
  const m2 = await rss();
  const rounds = [m2]; for (let k = 0; k < 4; k++) { for (let i = 0; i < 300; i++) await post(port, i % 5 ? small(i) : big(i + 1000 * k)); rounds.push(await rss()); }
  console.log('memory every 300 requests: ' + rounds.join(' -> ') + ' MB');
  console.log(`small request (about 30 tokens):   median ${pct(lat, 0.5).toFixed(1)} ms   p95 ${pct(lat, 0.95).toFixed(1)} ms   first byte ${pct(first, 0.5).toFixed(1)} ms   (includes the fake provider)`);
  console.log(`large request (${(bigBytes / 1024).toFixed(0)} KB, 121 messages): median ${pct(bl, 0.5).toFixed(1)} ms   p95 ${pct(bl, 0.95).toFixed(1)} ms`);
  console.log(`8 chats at once, 200 requests: ${par} ms in total (${(200000 / par).toFixed(0)} requests/second)`);
  console.log(`memory of the proxy: ${m0} MB after warm-up, ${m1} MB after 460 requests, ${m2} MB after 300 more`);
  proc.kill(); M.server.close();
  const grew = rounds[rounds.length - 1] - rounds[1]; if (grew > 30) { console.log(`FAIL: memory kept growing: ${grew} MB over 900 requests`); process.exit(1); }
  console.log('ok: memory is steady'); process.exit(0);
})().catch((e) => { console.error(e); process.exit(2); });
