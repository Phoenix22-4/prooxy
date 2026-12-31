'use strict';
// Small fake provider (Responses + Chat Completions) used only by run-tests.js. It records what the proxy sent.
const http = require('http');
const state = { last: null, all: [], mode: {}, unauthorizedRequests: 0 };
const sse = (res, obj) => res.write('data: ' + JSON.stringify(obj) + '\n\n');
const LONG = 'I need to look at the file first and then decide what to change. '.repeat(8);
function responses(req, res, b) {
  const m = state.mode;
  if (m.rejectInclude && b.include) { res.writeHead(400, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { message: "Unknown parameter: 'include' (encrypted_content not supported)" } })); }
  if (m.rejectReasoningInput && (b.input || []).some((x) => x.type === 'reasoning')) { res.writeHead(400, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'Invalid reasoning item: could not decrypt rs_1' } })); }
  if (m.rejectEffort && b.reasoning?.effort) { res.writeHead(400, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { message: "Unsupported parameter: 'reasoning.effort'" } })); }
  if (m.contextError) { res.writeHead(400, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { code: 'context_length_exceeded', message: 'Input exceeded the model limit.' } })); }
  const usage = { input_tokens: 120, output_tokens: 40,
    input_tokens_details: m.omitCacheUsage ? undefined : { cached_tokens: 100 }, output_tokens_details: { reasoning_tokens: m.noSummary ? 0 : 28 } };
  const progressArg = '__claude_proxy_progress';
  const args = { file_path: 'a.txt', limit: '5' };
  if (b.tools?.[0]?.parameters?.properties?.[progressArg]) args[progressArg] = m.progress;
  const call = { type: 'function_call', call_id: 'call_1', name: 'Read', arguments: JSON.stringify(args) };
  if (m.singleReply) {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ status: 'completed', output_text: m.noTool || !m.progress ? 'All done.' : undefined,
      output: m.progress && !m.noTool ? [call] : undefined, usage: m.omitUsage ? undefined : usage }));
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  if (m.streamContextError) { sse(res, { type: 'response.failed', response: { error: { code: 'context_length_exceeded', message: 'Input exceeded the model limit.' } } }); return res.end(); }
  if (m.stopText) { sse(res, { type: 'response.output_text.delta', output_index: 0, delta: 'Hello wor' }); sse(res, { type: 'response.output_text.delta', output_index: 0, delta: 'ld STOP and more' }); return sse(res, { type: 'response.completed', response: { status: 'completed', usage, output: [] } }), res.end(); }
  const reasoning = { type: 'reasoning', id: 'rs_1', summary: m.noSummary ? [] : [{ text: LONG }], encrypted_content: b.include ? 'ENC123' : undefined };
  if (!m.noSummary && m.summaryDelivery !== 'final') {
    sse(res, { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'rs_1' } });
    sse(res, { type: 'response.reasoning_summary_part.added', output_index: 0, summary_index: 0 });
    sse(res, { type: 'response.reasoning_summary_text.delta', output_index: 0, summary_index: 0, delta: LONG.slice(0, 200) });
    if (m.summaryDelivery === 'part') sse(res, { type: 'response.reasoning_summary_part.done', output_index: 0, summary_index: 0, part: { type: 'summary_text', text: LONG } });
    else sse(res, { type: 'response.reasoning_summary_text.delta', output_index: 0, summary_index: 0, delta: LONG.slice(200) });
    sse(res, { type: 'response.output_item.done', output_index: 0, item: reasoning });
  }
  if (m.noTool) { sse(res, { type: 'response.output_text.delta', output_index: 1, delta: m.replyText ?? 'All done.' }); }
  else if (m.calls) {
    m.calls.forEach((c, i) => { const a = typeof c.args === 'string' ? c.args : JSON.stringify(c.args);
      sse(res, { type: 'response.output_item.added', output_index: i + 1, item: { type: 'function_call', call_id: 'call_c' + i, name: c.name, arguments: '' } });
      sse(res, { type: 'response.function_call_arguments.delta', output_index: i + 1, delta: a });
      sse(res, { type: 'response.output_item.done', output_index: i + 1, item: { type: 'function_call', call_id: 'call_c' + i, name: c.name, arguments: a } }); });
  }
  else {
    sse(res, { type: 'response.output_item.added', output_index: 1, item: { ...call, arguments: '' } });
    sse(res, { type: 'response.function_call_arguments.delta', output_index: 1, delta: call.arguments });
    sse(res, { type: 'response.output_item.done', output_index: 1, item: call });
  }
  sse(res, { type: 'response.completed', response: { status: 'completed', usage, output: [reasoning] } });
  res.end();
}
function chat(req, res, b) {
  const m = state.mode;
  if (m.rejectReasoningContent && (b.messages || []).some((x) => x.reasoning_content !== undefined)) { res.writeHead(400, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'unknown field reasoning_content' } })); }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const ch = (delta, fin) => sse(res, { choices: [{ index: 0, delta, finish_reason: fin || null }] });
  if (m.thinkTag) { ch({ content: '<thi' }); ch({ content: 'nk>plan the ' }); ch({ content: 'answer</th' }); ch({ content: 'ink>\n\nThe answer is 42.' }); ch({}, 'stop'); }
  else {
    ch({ reasoning_content: 'First I should read the file. ' }); ch({ reasoning_content: 'Then answer.' });
    ch({ tool_calls: [{ index: 0, id: 'call_9', function: { name: 'Read', arguments: '{"file_path":' } }] });
    ch({ tool_calls: [{ index: 0, function: { arguments: '"b.txt"}' } }] }); ch({}, 'tool_calls');
  }
  sse(res, { choices: [], usage: { prompt_tokens: 50, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 0 } } });
  res.write('data: [DONE]\n\n'); res.end();
}
const server = http.createServer((req, res) => {
  const c = []; req.on('data', (x) => c.push(x)); req.on('end', () => {
    let b = {}; try { b = JSON.parse(Buffer.concat(c).toString('utf8') || '{}'); } catch (_) { /* ignore */ }
    if (req.method === 'GET' && req.url.endsWith('/models')) {
      if (req.headers.authorization === 'Bearer test-denied-token') { res.writeHead(401); return res.end(); }
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'gpt-test' }, { id: 'deepseek-test' }, { id: 'gpt-6.1-sol' }] }));
    }
    if (state.mode.unauthorizedClient && req.method === 'POST') {
      state.unauthorizedRequests++;
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'unauthorized client detected' } }));
    }
    if (b.model === 'gpt-nope') { res.writeHead(404, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'The model gpt-nope does not exist or you do not have access to it' } })); }
    const rec = { url: req.url, body: b }; state.last = rec; state.all.push(rec);
    if (req.url.endsWith('/responses')) return responses(req, res, b);
    if (req.url.endsWith('/chat/completions')) return chat(req, res, b);
    res.writeHead(404); res.end('{}');
  });
});
module.exports = { server, state, LONG };
