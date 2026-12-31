'use strict';
/** v6: what the proxy knows about context windows, and how it handles Claude Code's compaction. */
const fs = require('fs');

const COMPACT_RE = /your task is to create a detailed summary of (?:the |this )?(?:recent portion of the )?conversation/i;
const isCompactPrompt = (text) => COMPACT_RE.test(String(text || ''));

const num = (v) => { const n = Number(String(v ?? '').replace(/[,_]/g, '')); return Number.isSafeInteger(n) && n >= 1000 && n <= 50e6 ? n : 0; };

/** Context window from one entry of the provider's /models list. 0 when the provider does not say. */
function windowFromEntry(e) {
  if (!e || typeof e !== 'object') return 0;
  for (const o of [e, e.top_provider, e.limits, e.meta, e.model_info, e.capabilities]) {
    if (!o) continue;
    for (const k of ['context_length', 'context_window', 'max_context_length', 'max_context_tokens', 'max_input_tokens', 'context_size', 'max_model_len', 'input_token_limit']) {
      if (num(o[k])) return num(o[k]);
    }
  }
  return 0;
}

/** Context window from a provider's "too long" error. Output-token limits are deliberately not matched. */
function windowFromError(message) {
  const m = String(message || '');
  const patterns = [
    /maximum context length (?:is|of) ([\d,]+)/i,
    /context (?:window|length)(?: limit)?(?: of this model)? (?:is|of) ([\d,]+)/i,
    /context (?:window|length|limit)[^.\d]{0,20}\(([\d,]+)/i,
    /prompt is too long[^>]{0,60}>\s*([\d,]+)/i,
    /(?:maximum|limit) of ([\d,]+) (?:input |prompt )tokens/i,
    /(?:input|prompt)[^.]{0,40}exceeds? (?:the )?(?:maximum|limit)[^\d]{0,30}([\d,]+)/i,
  ];
  for (const re of patterns) { const x = re.exec(m); if (x && num(x[1])) return num(x[1]); }
  return 0;
}

/** Remembers each model's window. Order of trust: your config, the provider's error, the provider's list. */
function createLimits(file, manual = {}) {
  let seen = {};
  try { seen = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch (_) { /* first run */ }
  const save = () => { try { fs.writeFileSync(file, JSON.stringify(seen, null, 2)); } catch (_) { /* read-only folder */ } };
  return {
    get(model) {
      if (num(manual[model])) return { window: num(manual[model]), source: 'your proxy.config.json' };
      return seen[model] || null;
    },
    learn(model, window, source) {
      if (!model || !num(window)) return false;
      if (seen[model]?.window === window || (seen[model]?.source === 'provider error' && source !== 'provider error')) return false;
      seen[model] = { window, source }; save(); return true;
    },
    setManual(m) { manual = m || {}; },
    all() { const out = { ...seen }; for (const [k, v] of Object.entries(manual)) if (num(v)) out[k] = { window: num(v), source: 'your proxy.config.json' }; return out; },
  };
}

const textParts = (c) => (typeof c === 'string' ? [c] : Array.isArray(c) ? c.filter((b) => b?.type === 'text').map((b) => b.text || '') : []);
const clip = (s, n) => { s = String(s || '').trim(); return s.length <= n ? s : `${s.slice(0, Math.ceil(n * 0.7))}\n[… ${s.length - n} characters left out …]\n${s.slice(-Math.floor(n * 0.3))}`; };
const userText = (c) => textParts(c).filter((t) => !/^\s*<(system-reminder|local-command|command-name|command-message)/i.test(t) && !isCompactPrompt(t)).join('\n').trim();

/** Shortens old tool output so that a summary request still fits a small model. Returns a new body. */
function shrinkToolResults(body, keepChars) {
  const last = body.messages.length - 1;
  const cut = (c) => (typeof c === 'string' ? clip(c, keepChars) : Array.isArray(c) ? c.map((b) => (b?.type === 'text' ? { ...b, text: clip(b.text, keepChars) } : b)) : c);
  return { ...body, messages: body.messages.map((m, i) => (i === last || !Array.isArray(m.content) ? m : { ...m, content: m.content.map((b) => (b?.type === 'tool_result' ? { ...b, content: cut(b.content) } : b)) })) };
}

/** A summary built from the conversation itself: no provider call, no tokens. It records; it does not interpret. */
function localSummary(body) {
  const asks = [], notes = [], commands = [], errors = [], results = [], read = new Set(), changed = new Set(), calls = new Map();
  let earlier = '', todos = null;
  const tasks = [];
  for (const m of body.messages || []) {
    const blocks = Array.isArray(m.content) ? m.content : [];
    if (m.role === 'user') {
      const t = userText(m.content);
      if (/^This session is being continued from a previous conversation/i.test(t)) earlier = t;
      else if (t) asks.push(t);
      for (const b of blocks) {
        if (b?.type !== 'tool_result') continue;
        const call = calls.get(b.tool_use_id), out = textParts(b.content).join('\n');
        if (b.is_error) errors.push(`${call?.label || 'tool'} -> ${clip(out, 400)}`);
        else if (out) results.push(`${call?.label || 'tool'} -> ${clip(out, 1200)}`);
      }
    } else if (m.role === 'assistant') {
      const t = textParts(m.content).join('\n').trim();
      if (t) notes.push(t);
      for (const b of blocks) {
        if (b?.type !== 'tool_use') continue;
        const i = b.input || {}, file = i.file_path || i.notebook_path;
        calls.set(b.id, { label: `${b.name} ${clip(file || i.command || i.pattern || '', 160)}`.trim() });
        if (file) (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(b.name) ? changed : read).add(file);
        if (i.command) commands.push(clip(i.command, 300));
        if (Array.isArray(i.todos)) todos = i.todos;
        if (b.name === 'TaskCreate' && (i.subject || i.description)) tasks.push(i.subject || i.description);
      }
    }
  }
  const list = (a) => (a.length ? a.map((x) => `- ${x}`).join('\n') : '- none');
  const keptAsks = asks.length > 25 ? [...asks.slice(0, 3), `(${asks.length - 23} requests in between left out)`, ...asks.slice(-20)] : asks;
  const parts = [
    'This summary was assembled by the proxy from the transcript itself (no model call). Re-read files before editing them.',
    earlier && `## Summary carried over from before the last compaction\n${clip(earlier, 10000)}`,
    `## What the user asked, in order\n${list(keptAsks.map((t) => clip(t, 1500)))}`,
    `## Files changed\n${list([...changed])}`,
    `## Files read\n${list([...read].filter((f) => !changed.has(f)).slice(-60))}`,
    todos && `## Todo list\n${list(todos.map((t) => `[${t.status}] ${t.content}`))}`,
    tasks.length && `## Tasks created\n${list(tasks.slice(-30))}`,
    `## Recent commands\n${list(commands.slice(-20))}`,
    `## Recent errors\n${list(errors.slice(-8))}`,
    `## Latest tool output\n${list(results.slice(-4))}`,
    `## Latest replies from the assistant\n${list(notes.slice(-4).map((t) => clip(t, 2500)))}`,
    `## Where to continue\n${asks.length ? clip(asks[asks.length - 1], 1500) : 'Continue the work described above.'}`,
  ].filter(Boolean);
  return `<summary>\n${parts.join('\n\n')}\n</summary>`;
}

/** A large tool output identical to an earlier one (same file read twice) is sent once; the earlier copy stays, so nothing is lost. */
function dropRepeats(body) {
  const seen = new Set();
  let changed = false;
  const messages = (body.messages || []).map((m) => (!Array.isArray(m.content) ? m : { ...m, content: m.content.map((b) => {
    if (b?.type !== 'tool_result' || b.is_error) return b;
    if (Array.isArray(b.content) && b.content.some((x) => x?.type !== 'text')) return b;
    const text = textParts(b.content).join('\n');
    if (text.length < 2000) return b;
    if (!seen.has(text)) { seen.add(text); return b; }
    changed = true;
    return { ...b, content: `[Same output as an earlier tool call above (${text.length} characters, unchanged).]` };
  }) }));
  return changed ? { ...body, messages } : body;
}

module.exports = { dropRepeats, isCompactPrompt, windowFromEntry, windowFromError, createLimits, shrinkToolResults, localSummary };
