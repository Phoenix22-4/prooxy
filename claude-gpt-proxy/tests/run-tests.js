'use strict';
// node tests\run-tests.js starts a fake provider and the proxy on spare ports. No internet needed.
const http = require('http'), path = require('path'), fs = require('fs'), os = require('os'), { spawn, spawnSync } = require('child_process');
const { server: mock, state, LONG } = require('./mock-provider');
let pass = 0, fail = 0;
const ok = (c, name, extra) => { if (c) { pass++; console.log('  ok    ' + name); } else { fail++; console.log('  FAIL  ' + name + (extra ? '  -> ' + extra : '')); } };
const post = (port, p, body) => new Promise((resolve, reject) => {
  const d = JSON.stringify(body), r = http.request({ host: '127.0.0.1', port, path: p, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(d) } }, (res) => { let t = ''; res.on('data', (x) => (t += x)); res.on('end', () => resolve({ status: res.statusCode, text: t })); });
  r.on('error', reject); r.end(d);
});
const get = (port, p, headers) => new Promise((resolve, reject) => { http.get({ host: '127.0.0.1', port, path: p, headers: headers || {} }, (res) => { let t = ''; res.on('data', (x) => (t += x)); res.on('end', () => resolve({ status: res.statusCode, text: t, type: res.headers['content-type'] || '' })); }).on('error', reject); });
const postH = (port, p, body, headers) => new Promise((resolve, reject) => { const d = JSON.stringify(body), r = http.request({ host: '127.0.0.1', port, path: p, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(d), ...(headers || {}) } }, (res) => { let t = ''; res.on('data', (x) => (t += x)); res.on('end', () => resolve({ status: res.statusCode, text: t })); }); r.on('error', reject); r.end(d); });
const events = (t) => t.split('\n\n').map((c) => { const l = c.split('\n').find((x) => x.startsWith('data:')); try { return l ? JSON.parse(l.slice(5)) : null; } catch (_) { return null; } }).filter(Boolean);
const decode = (sig) => JSON.parse(Buffer.from(sig.slice(5), 'base64url').toString('utf8'));
const READ = { name: 'Read', description: 'read', input_schema: { type: 'object', properties: { file_path: { type: 'string' }, limit: { type: 'integer' } }, required: ['file_path'] } };
function startProxy(port, mport, extraEnv, cfgObj) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-')), cf = path.join(dir, 'proxy.config.json'); fs.writeFileSync(cf, JSON.stringify(cfgObj || {}));
  fs.copyFileSync(path.join(__dirname, '..', 'behavior.md'), path.join(dir, 'behavior.md'));
  const p = spawn(process.execPath, [path.join(__dirname, '..', 'claude-gpt-proxy.js')], { env: { ...process.env, ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + mport, ANTHROPIC_AUTH_TOKEN: 'sk-test', PROXY_COMPACT_MODE: 'provider', ANTHROPIC_MODEL: 'gpt-test', PROXY_PORT: String(port), PROXY_CONFIG: cf, PROXY_SYNC_SETTINGS: '0', HOME: dir, USERPROFILE: dir, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; p.stdout.on('data', (x) => (out += x)); p.stderr.on('data', (x) => (out += x));
  const h = { p, out: () => out }; (global.__procs = global.__procs || []).push(h); return h;
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  const mport = mock.address().port, base = 31000 + Math.floor(Math.random() * 2000);
  const live = { prices: { 'gpt-test': { in: 2, out: 10, cache: 0.1 }, 'gpt-test-full-rate': { in: 4, out: 20 } } };
  const A = startProxy(base, mport, {}, live); await wait(900);
  const msg = (extra) => ({ model: 'gpt-test', max_tokens: 4000, stream: true, thinking: { type: 'enabled', budget_tokens: 8000 }, tools: [READ], messages: [{ role: 'user', content: 'read a.txt' }], ...extra });

  console.log('1. Responses: reasoning is captured and streamed live');
  state.mode = {};
  let r = await post(base, '/v1/messages', msg({ thinking: undefined })), ev = events(r.text);
  ok(r.status === 200, 'status 200', r.text.slice(0, 200));
  const starts = ev.filter((e) => e.type === 'content_block_start').map((e) => e.content_block.type);
  ok(starts[0] === 'thinking' && starts.includes('tool_use'), 'thinking block first, then tool_use', starts.join(','));
  const thinkDeltas = ev.filter((e) => e.delta && e.delta.type === 'thinking_delta');
  ok(state.last.body.reasoning?.summary === 'detailed', 'Responses requests a detailed summary for a GPT model with thinking on');
  ok(thinkDeltas.length === 2 && thinkDeltas.map((e) => e.delta.thinking).join('') === LONG,
    'default thinking streams every provider delta without shortening it');
  const sigEv = ev.find((e) => e.delta && e.delta.type === 'signature_delta');
  const sig = sigEv && sigEv.delta.signature, dec = sig && sig.startsWith('gpx1.') ? decode(sig) : null;
  ok(dec && dec.r && dec.r[0].encrypted_content === 'ENC123' && dec.m === 'gpt-test', 'signature carries the encrypted reasoning item');
  ok(state.last.body.include && state.last.body.include[0] === 'reasoning.encrypted_content' && state.last.body.store === false, 'request asked for encrypted reasoning (store=false)');
  const tu = ev.find((e) => e.content_block && e.content_block.type === 'tool_use'), tj = ev.filter((e) => e.delta && e.delta.type === 'input_json_delta').map((e) => e.delta.partial_json).join('');
  ok(tu && JSON.parse(tj).limit === 5, 'tool argument "5" repaired to number 5', tj);
  const usageLog = await get(base, '/admin/logs?arg=1');
  ok(usageLog.text.includes('input=120 tok output=40 tok') && usageLog.text.includes('est. $0.00046'),
    'completed request log uses inclusive provider input, output and the cache-discounted estimate', usageLog.text);
  const measured = JSON.parse((await get(base, '/api/state')).text).cost.find((row) => row.model === 'gpt-test');
  ok(measured?.in === 120 && measured.cached === 100 && measured.out === 40 && measured.priced
    && measured.pricedReqs === 1 && measured.reasoning === 28
    && Math.abs(measured.usd - 0.00046) < 1e-10 && measured.knownUsd === measured.usd,
    'dashboard uses the same reported counts and estimated spend');
  r = await post(base, '/v1/messages', msg({ model: 'auto' }));
  ok(r.status === 200 && state.last.body.model === 'gpt-test',
    'Claude Code Auto model selection routes to the configured default instead of sending "auto" upstream',
    `status=${r.status}, upstream model=${state.last.body.model}`);

  console.log('2. Responses: reasoning is sent back after the tool result');
  const second = msg({ messages: [{ role: 'user', content: 'read a.txt' }, { role: 'assistant', content: [{ type: 'thinking', thinking: 'x', signature: sig }, { type: 'tool_use', id: 'call_1', name: 'Read', input: { file_path: 'a.txt' } }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'hello' }] }], tool_choice: { type: 'auto', disable_parallel_tool_use: true } });
  r = await post(base, '/v1/messages', second);
  const inp = state.last.body.input, ri = inp.findIndex((x) => x.type === 'reasoning'), fi = inp.findIndex((x) => x.type === 'function_call');
  ok(ri >= 0 && fi === ri + 1 && inp[ri].encrypted_content === 'ENC123' && inp[ri].id === 'rs_1', 'reasoning item sits right before its function_call', JSON.stringify(inp).slice(0, 300));
  ok(state.last.body.parallel_tool_calls === false, 'disable_parallel_tool_use -> parallel_tool_calls:false');
  const other = JSON.parse(JSON.stringify(second)); other.messages[1].content[0].signature = encSigFor('other-model');
  function encSigFor(m) { return 'gpx1.' + Buffer.from(JSON.stringify({ m, r: [{ id: 'rs_9', encrypted_content: 'ZZZ' }] })).toString('base64url'); }
  await post(base, '/v1/messages', other);
  ok(!state.last.body.input.some((x) => x.type === 'reasoning'), 'reasoning from a different model is not sent');

  console.log('3. Provider problems are handled');
  const authAttempts = state.unauthorizedRequests;
  state.mode = { unauthorizedClient: true };
  r = await post(base, '/v1/messages', msg({ tools: undefined, thinking: undefined }));
  ok(r.status === 403 && state.unauthorizedRequests === authAttempts + 1,
    'provider unauthorized-client errors fail immediately without retrying the paid request',
    `status=${r.status}, provider attempts=${state.unauthorizedRequests - authAttempts}`);
  state.mode = { rejectReasoningInput: true };
  r = await post(base, '/v1/messages', second);
  ok(r.status === 200 && !state.last.body.input.some((x) => x.type === 'reasoning'), 'reasoning refused by provider -> retried without it', 'status ' + r.status);
  state.mode = {};
  const B = startProxy(base + 1, mport, {}, live); await wait(900);
  state.mode = { rejectInclude: true };
  r = await post(base + 1, '/v1/messages', msg());
  ok(r.status === 200 && !state.last.body.include, 'include refused by provider -> retried without it', 'status ' + r.status);
  ev = events(r.text); ok(ev.some((e) => e.content_block && e.content_block.type === 'tool_use'), 'tool call still delivered');
  B.p.kill();

  console.log('4. Final reasoning, documents, stop sequences, non-stream client');
  for (const summaryDelivery of ['part', 'final']) {
    state.mode = { summaryDelivery, noTool: true, rejectEffort: summaryDelivery === 'final' };
    r = await post(base, '/v1/messages', msg({ model: summaryDelivery === 'final' ? 'gpt-summary' : 'gpt-6.2-sol' }));
    ev = events(r.text);
    const visible = ev.filter((e) => e.delta?.type === 'thinking_delta').map((e) => e.delta.thinking).join('');
    const signed = ev.filter((e) => e.delta?.type === 'signature_delta').map((e) => e.delta.signature);
    const lastReasoning = JSON.parse((await get(base, '/api/state')).text).lastReasoning;
    ok(r.status === 200 && visible === LONG && signed.length === 1 && decode(signed[0]).r.length === 1
      && lastReasoning.chars === LONG.length && lastReasoning.tokens === 28, `${summaryDelivery} summary is delivered once with continuation state`);
    if (summaryDelivery === 'final') ok(!!state.last.body.reasoning?.summary && !state.last.body.reasoning?.effort,
      'retry after rejected effort preserves the visible summary request');
  }
  const progressArg = '__claude_proxy_progress';
  const progress = 'I will check the file before deciding whether it needs an edit.';
  const noteText = 'Progress note\n\n' + progress;
  state.mode = { noSummary: true, progress };
  r = await post(base, '/v1/messages', msg());
  ev = events(r.text);
  const withNote = ev.filter((e) => e.type === 'content_block_start').map((e) => e.content_block.type);
  const note = ev.find((e) => e.delta?.type === 'thinking_delta')?.delta.thinking;
  const argsFromEvents = () => JSON.parse(ev.find((e) => e.delta?.type === 'input_json_delta').delta.partial_json);
  const recorded = JSON.parse((await get(base, '/api/state')).text).lastReasoning;
  ok(state.last.body.tools[0].parameters.properties[progressArg].type === 'string'
    && state.last.body.instructions.includes(progressArg), 'GPT tool schema asks for a public progress note');
  ok(r.status === 200 && withNote.join(',') === 'thinking,tool_use' && note === noteText
    && !(progressArg in argsFromEvents()) && argsFromEvents().limit === 5
    && recorded.chars === 0 && recorded.progressChars === noteText.length && recorded.tokens === 0,
    'with no provider summary, a labeled note appears before tools and stays out of executable arguments and reasoning usage');
  state.mode = { ...state.mode, singleReply: true };
  const noteReply = JSON.parse((await post(base, '/v1/messages', msg({ stream: false }))).text);
  ok(noteReply.content[0].type === 'thinking' && noteReply.content[0].thinking === noteText
    && noteReply.content[1].type === 'tool_use' && !(progressArg in noteReply.content[1].input),
    'complete provider replies produce the same progress and tool blocks');
  state.mode = { progress };
  r = await post(base, '/v1/messages', msg());
  ev = events(r.text);
  ok(ev.filter((e) => e.delta?.type === 'thinking_delta').map((e) => e.delta.thinking).join('') === LONG
    && !(progressArg in argsFromEvents()), 'provider summaries take precedence and tool arguments stay clean');
  state.mode = { noSummary: true, progress };
  r = await post(base, '/v1/messages', msg({ thinking: { type: 'disabled' } }));
  ev = events(r.text);
  ok(!state.last.body.tools[0].parameters.properties[progressArg] && !ev.some((e) => e.delta?.type === 'thinking_delta'),
    'disabling thinking skips the progress extension');
  const reservedTool = { ...READ, input_schema: { ...READ.input_schema, properties: {
    ...READ.input_schema.properties, [progressArg]: { type: 'string' },
  } } };
  r = await post(base, '/v1/messages', msg({ tools: [reservedTool] }));
  ev = events(r.text);
  ok(argsFromEvents()[progressArg] === progress && !state.last.body.instructions.includes(progressArg),
    'a tool can use an argument with the same name without the proxy intercepting it');
  state.mode = {};
  await post(base, '/v1/messages', msg({ messages: [{ role: 'user', content: [{ type: 'document', title: 'spec', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0x' } }, { type: 'text', text: 'summarise' }] }] }));
  const part = state.last.body.input[0].content[0];
  ok(part.type === 'input_file' && part.filename === 'spec.pdf' && part.file_data.startsWith('data:application/pdf;base64,'), 'PDF document block -> input_file');
  state.mode = { stopText: true };
  r = await post(base, '/v1/messages', msg({ stop_sequences: ['STOP'], tools: undefined, thinking: undefined }));
  ev = events(r.text);
  const txt = ev.filter((e) => e.delta && e.delta.type === 'text_delta').map((e) => e.delta.text).join(''), md = ev.find((e) => e.type === 'message_delta');
  ok(txt === 'Hello world ' && md.delta.stop_reason === 'stop_sequence' && md.delta.stop_sequence === 'STOP', 'stop sequence cut the text and was reported', JSON.stringify(txt) + ' ' + JSON.stringify(md.delta));
  ok(md.usage.input_tokens === 20 && md.usage.cache_read_input_tokens === 100 && md.usage.output_tokens === 40
    && md.usage.output_tokens_details?.thinking_tokens === 28,
    'Claude Code receives cached and uncached input plus output and thinking counts');
  state.mode = { noTool: true };
  r = await post(base, '/v1/messages', msg({ stream: false }));
  let j = JSON.parse(r.text);
  ok(j.content[0].type === 'thinking' && j.content[0].thinking === LONG && j.content[0].signature.startsWith('gpx1.') && j.content.some((c) => c.type === 'text' && c.text === 'All done.'), 'stream:false client gets the full thinking and text', r.text.slice(0, 200));
  state.mode = { singleReply: true, omitUsage: true };
  r = await post(base, '/v1/messages', msg({ stream: false }));
  const estimated = await get(base, '/admin/logs?arg=1');
  ok(r.status === 200 && /input=~\d+/.test(estimated.text) && !estimated.text.includes('est. $'),
    'missing provider usage leaves a labeled input estimate and no price', estimated.text);
  state.mode = { singleReply: true, omitCacheUsage: true };
  r = await post(base, '/v1/messages', msg({ stream: false }));
  const unknownCache = await get(base, '/admin/logs?arg=1');
  ok(r.status === 200 && JSON.parse(r.text).usage.input_tokens === 120
    && unknownCache.text.includes('input=120 tok output=40 tok') && unknownCache.text.includes('est. partial $0.0004 (cache usage unreported)'),
    'JSON replies keep provider counts and price output when the cache breakdown is absent', unknownCache.text);
  state.mode = { singleReply: true };
  r = await post(base, '/v1/messages', msg({ stream: false, model: 'gpt-test-full-rate' }));
  const rateState = JSON.parse((await get(base, '/api/state')).text);
  const fullRate = rateState.cost.find((row) => row.model === 'gpt-test-full-rate');
  ok(r.status === 200 && fullRate?.cached === 100 && fullRate.usd === null && fullRate.pricedReqs === 0
    && Math.abs(fullRate.knownUsd - 0.00088) < 1e-10 && fullRate.pricingNote === 'cache rate unavailable'
    && rateState.recent[0].knownUsd === fullRate.knownUsd && rateState.prices['gpt-test-full-rate'].cache === null,
    'dashboard shows the uncached input and output subtotal when the cached-input rate is missing');

  console.log('4a. Claude Code compaction');
  const retiredDetail = 'Fixture detail to remove after compaction.';
  const summaryText = '<summary>The project is Oak.</summary>';
  state.mode = { noTool: true, replyText: summaryText };
  r = await post(base, '/v1/messages', msg({ model: 'gpt-6.2-sol', stream: false, messages: [
    { role: 'user', content: retiredDetail },
    { role: 'assistant', content: 'Understood.' },
    { role: 'user', content: 'Your task is to create a detailed summary of the conversation so far.' },
  ] }));
  const summary = JSON.parse(r.text).content?.find((c) => c.type === 'text')?.text;
  const compact = JSON.parse((await get(base, '/api/state')).text).compaction;
  ok(r.status === 200 && summary === summaryText && JSON.parse(r.text).content.length === 1
    && state.last.body.tool_choice === 'none' && state.last.body.reasoning?.effort === 'low' && !state.last.body.reasoning?.summary
    && compact.requests === 1 && compact.completed === 1 && compact.last.completed,
    'native compaction produces a text-only summary and updates the dashboard');
  state.mode = { noTool: true };
  await post(base, '/v1/messages', msg({ messages: [
    { role: 'user', content: summary || '' },
    { role: 'assistant', content: 'Ready.' },
    { role: 'user', content: 'Continue with the project.' },
  ] }));
  const compactedInput = JSON.stringify(state.last.body.input);
  ok(compactedInput.includes(summaryText) && !compactedInput.includes(retiredDetail),
    'the next provider request uses the compacted conversation');
  for (const errorMode of ['contextError', 'streamContextError']) {
    state.mode = { [errorMode]: true };
    r = await post(base, '/v1/messages', msg());
    const error = r.status === 400 ? JSON.parse(r.text).error : events(r.text).find((e) => e.type === 'error')?.error;
    ok(error?.type === 'invalid_request_error' && /^prompt is too long/.test(error.message),
      `${errorMode} reaches Claude Code as a recognizable context error`, r.status + ' ' + r.text.slice(0, 180));
  }

  console.log('4b. Claude Code native tools: calls are repaired');
  const NATIVE = [
    { name: 'Read', description: 'r', input_schema: { type: 'object', additionalProperties: false, properties: { file_path: { type: 'string', description: 'The absolute path to the file to read' }, offset: { type: 'integer' }, limit: { type: 'integer' } }, required: ['file_path'] } },
    { name: 'Grep', description: 'g', input_schema: { type: 'object', additionalProperties: false, properties: { pattern: { type: 'string' }, output_mode: { type: 'string', enum: ['content', 'files_with_matches', 'count'] }, '-i': { type: 'boolean' } }, required: ['pattern'] } },
    { name: 'Bash', description: 'b', input_schema: { type: 'object', additionalProperties: false, properties: { command: { type: 'string' }, timeout: { type: 'number' } }, required: ['command'] } },
    { name: 'TodoWrite', description: 't', input_schema: { type: 'object', properties: { todos: { type: 'array', items: { type: 'object', properties: { content: { type: 'string' }, activeForm: { type: 'string' }, status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] } }, required: ['content', 'activeForm', 'status'] } } }, required: ['todos'] } },
  ];
  state.mode = { calls: [
    { name: 'read', args: { path: 'src/a.txt', limit: '5', bogus: 1 } },
    { name: 'functions.Grep', args: { regex: 'foo', output_mode: 'Files_With_Matches', '-i': 'true' } },
    { name: 'Bash', args: { cmd: ['npm', 'test'], timeout: '30000' } },
    { name: 'Bash', args: { cmd: ['npm', 'test'], timeout: '30000' } },
    { name: 'TodoWrite', args: { todos: [{ content: 'Run tests', status: 'in-progress' }, { content: 'Fix', status: 'done' }] } },
  ] };
  const sysP = [{ type: 'text', text: 'You are Claude Code.\n Primary working directory: /work/proj\n' }];
  r = await post(base, '/v1/messages', msg({ tools: NATIVE, system: sysP })); ev = events(r.text);
  const tus = ev.filter((e) => e.content_block && e.content_block.type === 'tool_use').map((e) => e.content_block.name);
  const inputs = []; ev.forEach((e) => { if (e.delta && e.delta.type === 'input_json_delta') inputs.push(JSON.parse(e.delta.partial_json)); });
  ok(tus.join(',') === 'Read,Grep,Bash,TodoWrite', 'names fixed (read, functions.Grep) and the duplicate Bash call dropped', tus.join(','));
  ok(inputs[0].file_path === '/work/proj/src/a.txt' && inputs[0].limit === 5 && Object.keys(inputs[0]).length === 2, 'Read: path->file_path, relative->absolute, "5"->5, unknown key dropped', JSON.stringify(inputs[0]));
  ok(inputs[1].pattern === 'foo' && inputs[1].output_mode === 'files_with_matches' && inputs[1]['-i'] === true, 'Grep: regex->pattern, enum case fixed, "true"->true', JSON.stringify(inputs[1]));
  ok(inputs[2].command === 'npm test' && inputs[2].timeout === 30000, 'Bash: cmd array -> command string, timeout number', JSON.stringify(inputs[2]));
  const td = inputs[3].todos; ok(td[0].status === 'in_progress' && td[1].status === 'completed' && td[0].activeForm === 'Run tests', 'TodoWrite: status words fixed, activeForm filled', JSON.stringify(td));
  state.mode = {};
  A.p.kill();

  console.log('5. Any OpenAI-format model (Chat Completions, reasoning_content, <think> tags)');
  const C = startProxy(base + 2, mport, { UPSTREAM_API: 'chat' }, {}); await wait(900);
  state.mode = {};
  const cm = msg({ model: 'deepseek-test', thinking: { type: 'enabled', budget_tokens: 8000 } });
  r = await post(base + 2, '/v1/messages', cm); ev = events(r.text);
  ok(state.last.url.endsWith('/chat/completions') && state.last.body.model === 'deepseek-test', 'unknown model name goes to the provider as it is', state.last.body.model);
  const th = ev.filter((e) => e.delta && e.delta.type === 'thinking_delta').map((e) => e.delta.thinking).join('');
  ok(th.includes('read the file'), 'reasoning_content becomes a thinking block', th);
  const cs = ev.find((e) => e.delta && e.delta.type === 'signature_delta').delta.signature;
  ok(decode(cs).c.startsWith('First I should read'), 'signature holds the raw reasoning for the next turn');
  const tj2 = ev.filter((e) => e.delta && e.delta.type === 'input_json_delta').map((e) => e.delta.partial_json).join('');
  ok(JSON.parse(tj2).file_path === 'b.txt', 'streamed tool call assembled', tj2);
  await post(base + 2, '/v1/messages', { ...cm, messages: [{ role: 'user', content: 'go' }, { role: 'assistant', content: [{ type: 'thinking', thinking: 'x', signature: cs }, { type: 'tool_use', id: 'call_9', name: 'Read', input: { file_path: 'b.txt' } }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_9', content: 'ok' }] }] });
  const am = state.last.body.messages.find((x) => x.role === 'assistant');
  ok(am && am.reasoning_content && am.reasoning_content.startsWith('First I should read') && am.tool_calls.length === 1, 'reasoning_content echoed back with the tool call');
  ok(state.last.body.reasoning_effort !== undefined, 'reasoning_effort is sent together with tools for non-OpenAI names', JSON.stringify(state.last.body.reasoning_effort));
  state.mode = { rejectReasoningContent: true };
  r = await post(base + 2, '/v1/messages', { ...cm, stream: true, messages: [{ role: 'user', content: 'go' }, { role: 'assistant', content: [{ type: 'thinking', thinking: 'x', signature: cs }, { type: 'tool_use', id: 'call_9', name: 'Read', input: { file_path: 'b.txt' } }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_9', content: 'ok' }] }] });
  ok(r.status === 200 && !state.last.body.messages.some((x) => x.reasoning_content !== undefined), 'provider refuses reasoning_content -> retried without it');
  state.mode = { thinkTag: true };
  r = await post(base + 2, '/v1/messages', { ...cm, tools: undefined }); ev = events(r.text);
  const th2 = ev.filter((e) => e.delta && e.delta.type === 'thinking_delta').map((e) => e.delta.thinking).join(''), tx2 = ev.filter((e) => e.delta && e.delta.type === 'text_delta').map((e) => e.delta.text).join('');
  ok(th2 === 'plan the answer' && tx2 === 'The answer is 42.', '<think> tags split into thinking + text', JSON.stringify([th2, tx2]));

  console.log('6. Dashboard');
  let g = await get(base + 2, '/ui');
  ok(g.status === 200 && /text\/html/.test(g.type) && g.text.includes('Claude Code'), 'GET /ui serves the Claude Code Proxy page');
  g = await get(base + 2, '/', { accept: 'text/html' }); ok(g.status === 200 && /<html/i.test(g.text), 'browser visit to / shows the page');
  g = await get(base + 2, '/'); ok(g.status === 200 && JSON.parse(g.text).ok === true, 'plain GET / is still the JSON health answer (Claude Code health checks)');
  g = await get(base + 2, '/api/state'); const st = JSON.parse(g.text);
  ok(st.name === 'Claude Code Proxy' && st.totals.reqs > 0 && Array.isArray(st.log) && st.snippet.env.ANTHROPIC_BASE_URL.startsWith('http://127.0.0.1:'), '/api/state has status, counters, log and the settings snippet');
  ok(st.cost.length > 0 && st.cost.every((row) => !row.priced && row.knownUsd === null), 'models without a rate are excluded from estimated spend');
  ok(!g.text.includes('sk-test'), 'no API key appears in /api/state');
  let pc = await postH(base + 2, '/api/command', { command: 'status' }); ok(pc.status === 403, 'command without the x-proxy-ui header is refused (other websites cannot drive it)');
  pc = await postH(base + 2, '/api/command', { command: 'status' }, { 'x-proxy-ui': '1' }); ok(pc.status === 200 && /claude-gpt-proxy/.test(pc.text), 'status command works from the page');
  pc = await postH(base + 2, '/api/command', { command: 'quit' }, { 'x-proxy-ui': '1' }); ok(pc.status === 400, 'quit is not allowed from the page');

  console.log('7. claude-proxy command, model discovery and the model error');
  const cliHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ccp-')), cliPort = base + 5, settingsPath = path.join(cliHome, 'claude-settings.json');
  const windows = process.platform === 'win32';
  const cliProfile = path.join(cliHome, 'test profile');
  const cliInstall = windows ? path.join(cliProfile, 'Programs', 'ClaudeGPTProxy') : path.join(cliHome, 'installed proxy');
  fs.writeFileSync(settingsPath, JSON.stringify({ permissions: { allow: ['Bash(echo hi)'] }, model: 'gpt-old', env: { ANTHROPIC_BASE_URL: 'https://old.example', MY_VAR: '1' }, theme: 'light' }));
  const providerUrl = 'http://127.0.0.1:' + mport;
  const configDir = windows ? path.join(cliProfile, 'ClaudeGPTProxy') : cliInstall;
  const configPath = path.join(configDir, 'proxy.config.json');
  const legacyPath = path.join(cliInstall, 'proxy.config.json');
  const legacy = JSON.stringify({ model: 'gpt-test', contextWindow: 65536 });
  const cenv = { ...process.env, LOCALAPPDATA: cliProfile, CCP_PORT: String(cliPort), CCP_SETTINGS_PATH: settingsPath, PROXY_SYNC_SETTINGS: '0', HOME: cliHome, USERPROFILE: cliHome, UPSTREAM_BASE_URL: providerUrl, UPSTREAM_API_KEY: 'test-previous-token', UPSTREAM_MODEL: 'gpt-test' };
  delete cenv.CCP_HOME;
  delete cenv.PROXY_CONFIG;
  const pathKey = Object.keys(cenv).find((key) => key.toLowerCase() === 'path') || 'Path';
  const pathLog = path.join(cliHome, 'test-user-path.txt');
  if (windows) {
    // Capture the registry write request in the fake profile.
    const pathMock = path.join(cliHome, 'mock-user-path.js');
    fs.writeFileSync(pathMock, `
const cp = require('child_process');
const spawnSync = cp.spawnSync;
cp.spawnSync = (file, args, options) => {
  if (file !== 'powershell.exe' || !options.env?.CCP_REGISTER_PATH) return spawnSync(file, args, options);
  require('fs').writeFileSync(process.env.CCP_TEST_PATH_LOG, options.env.CCP_REGISTER_PATH + options.env.CCP_INSTALL_DIR);
  return { status: 0 };
};`);
    // NODE_OPTIONS treats backslashes in quoted values as escapes.
    cenv.NODE_OPTIONS = `--require "${pathMock.split(path.sep).join('/')}"`;
    cenv.CCP_TEST_PATH_LOG = pathLog;
    const installed = spawnSync(process.execPath, [path.join(__dirname, '..', 'cli.js'), 'install'], {
      cwd: cliHome, env: { ...cenv, PROXY_CONFIG: configPath }, encoding: 'utf8',
    });
    ok(installed.status === 0 && fs.existsSync(pathLog) && fs.readFileSync(pathLog, 'utf8') === '1' + cliInstall
      && fs.existsSync(path.join(cliInstall, 'claude-proxy.cmd')), 'Windows install copies the CLI and registers it on user PATH', installed.stderr);
    fs.writeFileSync(legacyPath, legacy);
    cenv[pathKey] = cliInstall + path.delimiter + (cenv[pathKey] || '');
  } else {
    fs.mkdirSync(cliInstall);
    for (const f of ['cli.js', 'claude-proxy.cmd', 'claude-gpt-proxy.js', 'proxy-paths.js', 'context.js', 'behavior.md', 'ui.html', 'start-proxy.cmd', 'extra-models.txt']) fs.copyFileSync(path.join(__dirname, '..', f), path.join(cliInstall, f));
  }
  const runCli = (args, input, launcher = 'claude-proxy.cmd') => new Promise((resolve, reject) => {
    const exe = windows ? process.env.ComSpec || 'cmd.exe' : process.execPath;
    const command = windows ? ['/d', '/c', launcher, ...args] : [path.join(cliInstall, 'cli.js'), ...args];
    const ch = spawn(exe, command, { cwd: cliHome, env: cenv, windowsHide: true });
    let out = '';
    ch.stdout.on('data', (x) => (out += x)); ch.stderr.on('data', (x) => (out += x));
    ch.on('error', reject); ch.on('close', (code) => resolve({ code, out }));
    ch.stdin.end(input);
  });
  const cli = (...args) => runCli(args);
  const setupToken = 'test-setup-token';
  let c = await runCli(['start', '--background'], `${providerUrl}/\r\n${setupToken}\r\ndeepseek-test\r\n`);
  const savedSetup = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '{}';
  const setup = JSON.parse(savedSetup);
  ok(c.code === 0 && setup.baseUrl === providerUrl && setup.apiKey === setupToken && setup.model === 'deepseek-test' && /Models at the provider/.test(c.out) && /visible as you type/.test(c.out) && !c.out.includes(setupToken), 'start saves provider answers and shows the visible key prompt');
  const firstSettings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  ok(/Proxy is up/.test(c.out) && firstSettings.model === 'deepseek-test' && JSON.parse((await get(cliPort, '/health')).text).model === 'deepseek-test', 'first start configures Claude Code and starts the server');
  ok(firstSettings.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS === (windows ? '65536' : '120000'), 'setup caps the client context within the configured window');
  if (windows) ok(setup.contextWindow === 65536 && fs.readFileSync(legacyPath, 'utf8') === legacy && c.out.includes(configPath), 'Windows start saves under LocalAppData and preserves existing options');
  const runningConfig = fs.readFileSync(configPath, 'utf8'), runningSettings = fs.readFileSync(settingsPath, 'utf8');
  c = await runCli(['start']);
  ok(c.code === 0 && /already running/.test(c.out) && !/Press Enter to keep|Provider base URL/.test(c.out)
    && fs.readFileSync(configPath, 'utf8') === runningConfig && fs.readFileSync(settingsPath, 'utf8') === runningSettings,
  'start detects an existing proxy before prompting or rewriting settings', c.out);
  const compactWindow = firstSettings.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
  firstSettings.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(Number(compactWindow) + 1000);
  fs.writeFileSync(settingsPath, JSON.stringify(firstSettings));
  const oldSyncSetting = cenv.PROXY_SYNC_SETTINGS;
  cenv.PROXY_SYNC_SETTINGS = '1';
  c = await runCli(['start', '--no-prompt']);
  cenv.PROXY_SYNC_SETTINGS = oldSyncSetting;
  const preservedSettings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  ok(/WARNING: Claude Code's saved auto-compact window/.test(c.out)
    && preservedSettings.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW === firstSettings.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW,
  'start warns when an existing auto-compact override exceeds the proxy target without overwriting it', c.out);
  firstSettings.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = compactWindow;
  fs.writeFileSync(settingsPath, JSON.stringify(firstSettings));
  await cli('stop');
  c = await runCli(['setup'], `${providerUrl}\r\ntest-other-token\r\ngpt-test\r\n`);
  ok(c.code === 1 && /Input ended/.test(c.out) && fs.existsSync(configPath) && fs.readFileSync(configPath, 'utf8') === savedSetup, 'setup with missing confirmation leaves the saved configuration intact');
  await cli('set', 'url', providerUrl); await cli('set', 'token', 'sk-test-123456'); await cli('set', 'model', 'gpt-test');
  const cf = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  ok(cf.baseUrl === 'http://127.0.0.1:' + mport && cf.apiKey === 'sk-test-123456' && cf.model === 'gpt-test', 'set url / token / model are saved');
  c = await cli('config'); ok(!c.out.includes('sk-test-123456') && /proxy\.config\.json/.test(c.out) && c.out.includes('gpt-test'), 'config shows values with the token hidden');
  const before = fs.readFileSync(settingsPath, 'utf8'); c = await cli('settings', '--dry-run'); ok(fs.readFileSync(settingsPath, 'utf8') === before && /dry run/.test(c.out), 'settings --dry-run changes nothing');
  c = await cli('settings'); const ns = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  ok(ns.model === 'gpt-test' && ns.env.ANTHROPIC_BASE_URL === 'http://127.0.0.1:' + cliPort && ns.env.ANTHROPIC_DEFAULT_OPUS_MODEL === 'gpt-test' && ns.env.MY_VAR === '1' && ns.permissions.allow[0] === 'Bash(echo hi)' && ns.theme === 'light', 'settings merges proxy keys and keeps your other settings');
  ok(fs.readdirSync(cliHome).some((x) => x.startsWith('claude-settings.json.backup-')), 'settings made a backup first');
  const currentSettings = fs.readFileSync(settingsPath, 'utf8');
  const backupsBeforeNoop = fs.readdirSync(cliHome).filter((x) => x.startsWith('claude-settings.json.backup-')).length;
  c = await cli('settings');
  ok(/already up to date/.test(c.out) && !/new file/.test(c.out)
    && fs.readFileSync(settingsPath, 'utf8') === currentSettings
    && fs.readdirSync(cliHome).filter((x) => x.startsWith('claude-settings.json.backup-')).length === backupsBeforeNoop,
  'settings does not rewrite or back up an already-current file', c.out);
  const configTime = fs.statSync(configPath).mtimeMs;
  const settingsTime = fs.statSync(settingsPath).mtimeMs;
  c = await runCli(['start', '--background'], '\r\n\r\n\r\n');
  ok(c.code === 0 && /Proxy is up/.test(c.out), 'blank prompts start the proxy with saved values', c.out.slice(0, 300));
  ok(fs.statSync(configPath).mtimeMs === configTime && fs.statSync(settingsPath).mtimeMs === settingsTime && !c.out.includes('sk-test-123456'), 'resuming preserves both files and keeps the saved key out of the prompt');
  await wait(800);
  const hl = await get(cliPort, '/health'); ok(hl.status === 200 && JSON.parse(hl.text).model === 'gpt-test', 'proxy answers on its port with the saved model');
  const lg = fs.readFileSync(path.join(configDir, 'logs', 'proxy-background.log'), 'utf8'); ok(/model check: gpt-test found/.test(lg), 'start-up model check found the model at the provider', lg.slice(-300));
  const rejectedToken = 'test-denied-token';
  c = await runCli(['setup'], `${providerUrl}\r\n${rejectedToken}\r\ndeepseek-test\r\ny\r\n`);
  ok(c.code === 0 && /HTTP 401/.test(c.out) && /exact model ID/.test(c.out) && !/Models at the provider/.test(c.out) && !c.out.includes(rejectedToken), 'setup explains a rejected credential and offers manual model entry');
  ok(JSON.parse(fs.readFileSync(configPath, 'utf8')).model === 'deepseek-test' && JSON.parse(fs.readFileSync(settingsPath, 'utf8')).model === 'deepseek-test', 'setup saves the manual model to the proxy and Claude Code');
  c = await cli('models'); ok(c.code === 1 && /HTTP 401/.test(c.out), 'models reports 401 while the running proxy still has its previous token');
  await cli('set', 'token', 'sk-test-123456');
  c = await cli('models'); ok(/deepseek-test/.test(c.out) && /gpt-6\.1-sol/.test(c.out), 'models lists what the provider has');
  c = await cli('model', 'nothing-like-it'); ok(c.code === 1 && /not in your provider/.test(c.out), 'model <unknown> exits with status 1 and the real list');
  c = await cli('model', 'deepseek-test'); const st2 = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  ok(JSON.parse(fs.readFileSync(configPath, 'utf8')).model === 'deepseek-test' && st2.model === 'deepseek-test' && st2.modelSettings['deepseek-test'] && !st2.modelSettings['gpt-test'], 'model <name> updates proxy.config.json and Claude Code settings together');
  await wait(300); const hl2 = await get(cliPort, '/health'); ok(JSON.parse(hl2.text).model === 'deepseek-test', 'the running proxy reloaded the new model');
  await cli('model', 'gpt-nope', '--force'); await wait(300);
  r = await postH(cliPort, '/v1/messages', { model: 'gpt-nope', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] });
  const em = JSON.parse(r.text);
  ok(r.status === 400 && /gpt-nope/.test(em.error.message) && /gpt-test|gpt-6\.1-sol/.test(em.error.message) && /claude-proxy model/.test(em.error.message), 'provider "model does not exist" becomes a readable 400 with the list and the fix', r.status + ' ' + r.text.slice(0, 300));
  c = await cli('stop'); await wait(500); ok(/stopped/i.test(c.out) && !(await get(cliPort, '/health').catch(() => null)), 'claude-proxy stop stops it');
  if (windows) {
    const behaviorPath = path.join(cliInstall, 'behavior.md');
    const savedConfig = fs.readFileSync(configPath, 'utf8');
    const savedSettings = fs.readFileSync(settingsPath, 'utf8');
    fs.writeFileSync(behaviorPath, 'Fixture behavior override\n');
    c = await runCli(['uninstall'], undefined, 'cproxy.cmd');
    ok(c.code === 0 && /Uninstalled/.test(c.out) && !/batch file cannot be found/i.test(c.out)
      && fs.readFileSync(pathLog, 'utf8') === '0' + cliInstall
      && ['claude-proxy.cmd', 'cproxy.cmd', 'cli.js', 'claude-gpt-proxy.js'].every((name) => !fs.existsSync(path.join(cliInstall, name))),
    'Windows uninstall removes the installed CLI, server and user PATH entry', c.out.slice(0, 300));
    const remainingSettings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    ok(fs.readFileSync(configPath, 'utf8') === savedConfig
      && remainingSettings.theme === 'light'
      && JSON.stringify(remainingSettings.permissions) === JSON.stringify(JSON.parse(savedSettings).permissions)
      && remainingSettings.env.MY_VAR === '1'
      && !remainingSettings.env.ANTHROPIC_BASE_URL
      && !remainingSettings.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW
      && !remainingSettings.model
      && fs.readFileSync(behaviorPath, 'utf8') === 'Fixture behavior override\n',
    'uninstall removes proxy settings but preserves provider data and custom behavior');
  }
  try { fs.rmSync(cliHome, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  C.p.kill(); mock.close();
  console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); for (const h of global.__procs || []) console.error('--- proxy log ---\n' + h.out().slice(-4000)); process.exit(2); });
