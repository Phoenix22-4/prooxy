'use strict';
/**
 * Claude Code compaction (/compact and auto-compact) without paying for the whole history again.
 *
 * Claude Code sends the WHOLE conversation plus a "write a detailed summary" prompt. Through a paid provider that is the most expensive
 * request of a session (and its prompt cache never matches, because the system prompt differs). Three modes:
 *   condensed  (default) the proxy turns the history into a short transcript (all your messages, tool calls in one line each, tool results clipped)
 *              and asks the model to summarise THAT: usually 80-90 % fewer tokens. If the model fails, the local summary below is used.
 *   local      no model call at all: the summary is built from the transcript by the proxy. Zero tokens, a little less insight.
 *   model      untouched: the full history goes to the model (Claude Code's own behaviour).
 */
const MARK_RE = /CRITICAL:\s*Respond with TEXT ONLY|Your task is to create a detailed summary of (?:the |this )?(?:conversation so far|RECENT portion|conversation)|tasked with summarizing conversations/i;
const MAX_SUMMARY_TOKENS = 4096;

const clip = (s, n) => { s = String(s == null ? '' : s); return s.length <= n ? s : s.slice(0, n).replace(/\s+\S*$/, '') + '…'; };
const oneLine = (s, n) => clip(String(s || '').replace(/\s+/g, ' ').trim(), n);
const blocks = (m) => (typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : (m.content || []).filter(Boolean));
const isReminder = (t) => /^\s*<(system-reminder|local-command|command-name|command-message|command-args|user-prompt-submit-hook)/.test(t);
function textOfResult(c) { return typeof c === 'string' ? c : (c || []).map((b) => (b && b.type === 'text' ? b.text : b && b.type === 'image' ? '[image]' : '')).join('\n'); }

function isCompactRequest(body) {
  const msgs = body.messages || [], last = msgs[msgs.length - 1];
  const lastText = last && last.role === 'user' ? blocks(last).filter((b) => b.type === 'text').map((b) => b.text).join('\n') : '';
  const sys = typeof body.system === 'string' ? body.system : (body.system || []).map((b) => (b && b.text) || '').join('\n');
  return MARK_RE.test(lastText) || /tasked with summarizing conversations/i.test(sys);
}

/** Reads the conversation into plain lists (everything except the final summary prompt). */
function parse(body) {
  const msgs = (body.messages || []).slice();
  const last = msgs[msgs.length - 1];
  const prompt = last && last.role === 'user' ? blocks(last).filter((b) => b.type === 'text').map((b) => b.text).join('\n') : '';
  if (last && last.role === 'user' && MARK_RE.test(prompt)) msgs.pop();
  const names = new Map(), items = [];
  msgs.forEach((m, i) => {
    for (const b of blocks(m)) {
      if (m.role === 'user') {
        if (b.type === 'text') { if (!isReminder(b.text) && b.text.trim()) items.push({ k: 'user', i, text: b.text.trim() }); }
        else if (b.type === 'tool_result') { const t = textOfResult(b.content); items.push({ k: 'result', i, id: b.tool_use_id, name: names.get(b.tool_use_id) || '', text: t, err: !!b.is_error || /^(error|failed|exception|traceback)\b/i.test(t.trim()) }); }
        else if (b.type === 'image') items.push({ k: 'user', i, text: '[image]' });
        else if (b.type === 'document') items.push({ k: 'user', i, text: '[document ' + (b.title || '') + ']' });
      } else if (b.type === 'text') { if (b.text.trim()) items.push({ k: 'asst', i, text: b.text.trim() }); }
      else if (b.type === 'tool_use') { names.set(b.id, b.name); items.push({ k: 'call', i, name: b.name, input: b.input || {}, id: b.id }); }
    }
  });
  const extra = /Additional Instructions:\s*([\s\S]*)$/i.exec(prompt);
  return { items, prompt, extra: extra ? extra[1].trim() : '', count: msgs.length };
}

function callLine(c) {
  const i = c.input || {}, n = c.name;
  const path = i.file_path || i.path || i.notebook_path || '';
  if (n === 'Bash') return `Bash: ${oneLine(i.command, 200)}`;
  if (n === 'Read') return `Read ${path}${i.offset ? ' from line ' + i.offset : ''}${i.limit ? ' (' + i.limit + ' lines)' : ''}`;
  if (n === 'Write') return `Write ${path} (${String(i.content || '').length} chars)`;
  if (n === 'Edit') return `Edit ${path}: "${oneLine(i.old_string, 90)}" -> "${oneLine(i.new_string, 90)}"`;
  if (n === 'MultiEdit') return `MultiEdit ${path} (${(i.edits || []).length} edits)`;
  if (n === 'Grep') return `Grep "${oneLine(i.pattern, 80)}"${i.path ? ' in ' + i.path : ''}${i.glob ? ' glob ' + i.glob : ''}`;
  if (n === 'Glob') return `Glob ${i.pattern || ''}`;
  if (n === 'TodoWrite') return `TodoWrite: ${(i.todos || []).map((t) => `[${t.status === 'completed' ? 'x' : t.status === 'in_progress' ? '~' : ' '}] ${oneLine(t.content, 60)}`).join('; ')}`;
  if (n === 'Task' || n === 'Agent') return `${n}: ${oneLine(i.description || i.prompt, 120)}`;
  if (n === 'WebFetch' || n === 'WebSearch') return `${n}: ${oneLine(i.url || i.query, 120)}`;
  const first = Object.entries(i).find(([, v]) => typeof v === 'string');
  return `${n}${first ? `: ${first[0]}=${oneLine(first[1], 100)}` : ''}`;
}

const LEVELS = [
  { user: 3000, asst: 1200, head: 300, tail: 120 },
  { user: 2000, asst: 600, head: 160, tail: 60 },
  { user: 1200, asst: 300, head: 80, tail: 0 },
  { user: 800, asst: 160, head: 0, tail: 0 },
];
function resultLine(it, L) {
  const t = String(it.text || '').trim();
  const body = !L.head ? oneLine(t, 50) : t.length <= L.head + L.tail + 20 ? t.replace(/\s+/g, ' ') : `${oneLine(t.slice(0, L.head), L.head)} […${t.length - L.head - L.tail} chars…] ${L.tail ? oneLine(t.slice(-L.tail), L.tail) : ''}`;
  return `${it.err ? 'ERROR' : 'result'}${it.name ? ' (' + it.name + ')' : ''}: ${body}`;
}

/** The conversation as a short transcript. Every user message is kept; the rest is clipped until it fits maxChars. */
function transcript(body, maxChars = 60000) {
  const p = parse(body);
  let out = '', lvl = 0;
  const render = (L) => p.items.map((it) => {
    if (it.k === 'user') return `[user] ${clip(it.text, L.user)}`;
    if (it.k === 'asst') return `[assistant] ${clip(it.text, L.asst)}`;
    if (it.k === 'call') return `[tool] ${callLine(it)}`;
    return `   -> ${resultLine(it, L)}`;
  });
  let lines = [];
  for (lvl = 0; lvl < LEVELS.length; lvl++) { lines = render(LEVELS[lvl]); out = lines.join('\n'); if (out.length <= maxChars) break; }
  if (out.length > maxChars) {   // still too long: keep the start and the end, drop the middle (user messages inside the middle are listed first)
    const head = lines.slice(0, Math.floor(lines.length * 0.15)), tail = [];
    let size = head.join('\n').length;
    for (let i = lines.length - 1; i >= head.length && size < maxChars; i--) { size += lines[i].length + 1; tail.unshift(lines[i]); }
    const dropped = lines.length - head.length - tail.length;
    const users = lines.slice(head.length, lines.length - tail.length).filter((l) => l.startsWith('[user]')).map((l) => clip(l, 400));
    out = [...head, `[... ${dropped} steps omitted; your messages from that part: ...]`, ...users, ...tail].join('\n');
  }
  return { text: out, level: lvl, chars: out.length, messages: p.count, extra: p.extra, prompt: p.prompt };
}

/** The summary request that goes to the model instead of the whole history. */
function condensedBody(body, maxChars) {
  const t = transcript(body, maxChars);
  const nb = { ...body };
  nb.max_tokens = Math.min(Number.isSafeInteger(body.max_tokens) && body.max_tokens > 0 ? body.max_tokens : MAX_SUMMARY_TOKENS, MAX_SUMMARY_TOKENS);
  nb.messages = [{ role: 'user', content: [{ type: 'text', text: `The conversation so far is given below as a condensed transcript (every user message is complete; tool calls are one line each; long tool results are clipped).\n\n<conversation_transcript>\n${t.text}\n</conversation_transcript>\n\n${t.prompt}` }] }];
  delete nb.tools; delete nb.tool_choice; nb.thinking = { type: 'disabled' }; delete nb.output_config; delete nb.context_management;
  return { body: nb, stats: t };
}

/** A summary built without any model. Deterministic: same conversation, same summary. */
function localSummary(body) {
  const p = parse(body), items = p.items;
  const users = items.filter((x) => x.k === 'user'), asst = items.filter((x) => x.k === 'asst'), calls = items.filter((x) => x.k === 'call'), results = items.filter((x) => x.k === 'result');
  const files = new Map();
  for (const c of calls) { const f = (c.input || {}).file_path || (c.input || {}).path || (c.input || {}).notebook_path; if (!f || !['Read', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit'].includes(c.name)) continue; const e = files.get(f) || { read: 0, edit: 0, write: 0, at: 0 }; if (c.name === 'Read') e.read++; else if (c.name === 'Write') e.write++; else e.edit++; e.at = c.i; files.set(f, e); }
  const fileLines = [...files.entries()].sort((a, b) => b[1].at - a[1].at).slice(0, 25).map(([f, e]) => `   - ${f}  (${[e.read && `read ${e.read}x`, e.edit && `edited ${e.edit}x`, e.write && `written ${e.write}x`].filter(Boolean).join(', ')})`);
  const edits = calls.filter((c) => ['Edit', 'MultiEdit', 'Write'].includes(c.name)).slice(-6).map((c) => `   - ${callLine(c)}`);
  const errs = []; items.forEach((it, idx) => { if (it.k === 'result' && it.err && errs.length < 8) { const nx = items.slice(idx + 1).find((x) => x.k === 'asst'); errs.push(`   - ${it.name || 'tool'} failed: ${oneLine(it.text, 260)}${nx ? `\n     then: ${oneLine(nx.text, 200)}` : ''}`); } });
  let todos = null; for (const c of calls) if (c.name === 'TodoWrite' && Array.isArray((c.input || {}).todos)) todos = c.input.todos;
  const pending = (todos || []).filter((t) => t.status !== 'completed'), doneN = (todos || []).filter((t) => t.status === 'completed').length;
  const first = users[0], lastU = users[users.length - 1];
  let ulist = users.map((u, i) => `   ${i + 1}. ${clip(u.text, 1500)}`);
  if (ulist.join('\n').length > 14000) ulist = [...users.slice(0, 2).map((u, i) => `   ${i + 1}. ${clip(u.text, 1500)}`), `   … ${Math.max(0, users.length - 8)} earlier messages shortened …`, ...users.slice(2, -6).map((u, i) => `   ${i + 3}. ${clip(u.text, 250)}`).slice(-12), ...users.slice(-6).map((u, i) => `   ${users.length - 5 + i}. ${clip(u.text, 1500)}`)];
  const lastAsst = asst.slice(-2).map((a) => `   - ${clip(a.text, 900)}`);
  const lastCalls = calls.slice(-6).map((c) => `   - ${callLine(c)}`);
  const lastRes = results[results.length - 1];
  const cmds = calls.filter((c) => c.name === 'Bash').slice(-8).map((c) => `   - ${oneLine((c.input || {}).command, 140)}`);
  const parts = [
    '<analysis>This summary was built by the proxy from the transcript without calling a model (no tokens were used). It keeps every user message, the files touched, errors, the to-do list and the latest work. It does not contain the model\'s private reasoning, so re-read a file before relying on a detail.</analysis>',
    '<summary>',
    '1. Primary Request and Intent:',
    first ? `   First request: ${clip(first.text, 2500)}` : '   (no user text found)',
    lastU && lastU !== first ? `   Latest request: ${clip(lastU.text, 2500)}` : '',
    p.extra ? `   Extra instructions given with /compact: ${clip(p.extra, 600)}` : '',
    '',
    '2. Key Technical Concepts:',
    '   - Not extracted in local mode. See sections 1, 3 and 6.',
    '',
    '3. Files and Code Sections:',
    ...(fileLines.length ? fileLines : ['   - none']),
    ...(edits.length ? ['   Latest changes:', ...edits] : []),
    '',
    '4. Errors and fixes:',
    ...(errs.length ? errs : ['   - none recorded']),
    '',
    '5. Problem Solving:',
    ...(asst.length ? asst.slice(-6, -2).map((a) => `   - ${clip(a.text, 350)}`) : ['   - none']),
    ...(cmds.length ? ['   Commands run recently:', ...cmds] : []),
    '',
    '6. All user messages:',
    ...(ulist.length ? ulist : ['   none']),
    '',
    '7. Pending Tasks:',
    ...(pending.length ? pending.map((t) => `   - [${t.status === 'in_progress' ? 'in progress' : 'pending'}] ${t.content}`) : ['   - no open to-do items recorded' + (doneN ? ` (${doneN} done)` : '')]),
    '',
    '8. Current Work:',
    ...(lastAsst.length ? lastAsst : ['   - (no assistant text)']),
    '   Latest tool calls:', ...(lastCalls.length ? lastCalls : ['   - none']),
    lastRes ? `   Latest tool result: ${lastRes.err ? 'ERROR ' : ''}${oneLine(lastRes.text, 500)}` : '',
    '',
    '9. Optional Next Step:',
    pending.length ? `   - ${pending[0].content}` : '   - Continue from "Current Work" and the latest user request above.',
    '</summary>',
  ];
  return parts.filter((l, i) => l !== '' || parts[i - 1] !== '').join('\n');
}

const tokens = (chars) => Math.ceil(chars / 3.7);
const wrap = (text) => (/<summary>/i.test(text) ? text : `<analysis>Summary written by the model from a condensed transcript.</analysis>\n<summary>\n${text.trim()}\n</summary>`);

module.exports = { isCompactRequest, transcript, condensedBody, localSummary, wrap, tokens, parse };
