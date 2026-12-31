'use strict';
/* Tool calls must reach Claude Code one by one; repeated output must be sent once; web search must not be faked. */
const http = require('http'), fs = require('fs'), os = require('os'), path = require('path'), { spawn } = require('child_process');
let passed = 0, failed = 0, seen = '';
const ok = (c, n, x) => { if (c) { passed++; console.log('  ok    ' + n); } else { failed++; console.log('  FAIL  ' + n + '  ' + String(x || '').slice(0, 500)); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sse = (o) => `data: ${JSON.stringify(o)}\n\n`;
const call = (index, file) => sse({ choices: [{ delta: { tool_calls: [{ index, id: 'c' + index, function: { name: 'Read', arguments: JSON.stringify({ file_path: file }) } }] } }] });
const provider = http.createServer((q, w) => { let t = ''; q.on('data', (x) => (t += x)); q.on('end', async () => {
  if (!q.url.endsWith('/chat/completions')) { w.writeHead(404, { 'content-type': 'application/json' }); return w.end('{"error":{"message":"Not Found"}}'); }
  seen = t; w.writeHead(200, { 'content-type': 'text/event-stream' });
  w.write(call(0, '/a')); await sleep(100); w.write(call(1, '/b')); await sleep(800);
  w.end(call(2, '/c') + sse({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }));
}); });
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));
(async () => {
  const mport = await listen(provider), probe = http.createServer(), port = await listen(probe); probe.close();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccp6x-')), config = path.join(dir, 'proxy.config.json');
  fs.writeFileSync(config, JSON.stringify({ baseUrl: 'http://127.0.0.1:' + mport, apiKey: 'k', model: 'm1', api: 'chat' }));
  const proxy = spawn(process.execPath, [path.join(__dirname, '..', 'claude-gpt-proxy.js')], { env: { PATH: process.env.PATH, HOME: dir, PROXY_CONFIG: config, PROXY_PORT: String(port), PROXY_OPEN_UI: '0' }, stdio: 'ignore' });
  const base = 'http://127.0.0.1:' + port;
  for (let i = 0; i < 50; i++) { try { await fetch(base + '/health'); break; } catch (_) { await sleep(100); } }
  const send = (body) => fetch(base + '/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'claude-sonnet-5-6', max_tokens: 4000, stream: true, ...body }) });
  const tools = [{ name: 'Read', description: 'read a file', input_schema: { type: 'object', properties: { file_path: { type: 'string' } } } }];
  const res = await send({ tools, messages: [{ role: 'user', content: 'read three files' }] });
  const t0 = Date.now(), at = []; let text = '';
  for await (const chunk of res.body) { text += Buffer.from(chunk).toString(); const n = (text.match(/"type":"tool_use"/g) || []).length; while (at.length < n) at.push(Date.now() - t0); }
  ok(at.length === 3 && at[2] - at[0] > 500, `first tool call arrives before the model finishes (at ${at.join(', ')} ms)`, text);
  const long = []; for (let i = 0; i < 250; i++) long.push({ role: 'user', content: 'step ' + i + ' ' + 'x'.repeat(4000) }, { role: 'assistant', content: 'done ' + 'y'.repeat(4000) });
  long.push({ role: 'user', content: 'go on' }); const a = Date.now();
  await (await send({ messages: long })).text();
  console.log(`        2 MB chat history, whole round trip including the 0.9 s the fake model takes: ${Date.now() - a} ms`);
  const big = 'line of file\n'.repeat(400);
  const use = (id) => ({ role: 'assistant', content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: '/a' } }] });
  const result = (id) => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: big }] });
  await (await send({ tools, messages: [{ role: 'user', content: 'go' }, use('t1'), result('t1'), use('t2'), result('t2')] })).text();
  ok(seen.split('line of file').length - 1 === 400 && seen.includes('Same output as an earlier tool call'), 'an identical file read twice is sent once', seen.length);
  seen = '';
  const web = await (await send({ tools: [{ type: 'web_search_20250305', name: 'web_search' }], messages: [{ role: 'user', content: 'search news' }] })).text();
  ok(web.includes('Web search is not available') && seen === '', 'web search says it is unavailable and costs nothing', web);
  proxy.kill(); provider.close(); fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
})();
