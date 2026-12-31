'use strict';
/** Two small request rewrites that save time and credits. Both work on the Anthropic-format request, before any provider sees it. */

const EFFORT_RANK = { '': 0, low: 1, medium: 2, high: 3 };
const clientEffort = (body) => {
  const oc = body.output_config && body.output_config.effort;
  if (oc) return ({ low: 'low', medium: 'medium', high: 'high', xhigh: 'high', max: 'high' })[String(oc).toLowerCase()] || '';
  const t = body.thinking;
  if (t && t.type === 'enabled' && t.budget_tokens) return t.budget_tokens <= 4000 ? 'low' : t.budget_tokens <= 16000 ? 'medium' : 'high';
  if (t && t.type === 'adaptive') return 'medium';
  return '';
};
const blocksOf = (m) => (typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : (m.content || []).filter(Boolean));
const isReminder = (t) => /^\s*<(system-reminder|local-command|command-)/.test(t);

/**
 * Anthropic's models "think less" on routine steps of a tool loop. GPT-style models keep their full effort on every step, which is slow and costs credits.
 * Here the effort is lowered for steps that only continue the work: right after a search/list or after a successful edit. A step after a Read
 * (where the next move needs understanding) gets at most "medium". After an error, or on a new user message, the client's effort stays.
 */
function adaptEffort(body, o, stats) {
  if (!o || o.mode === 'off') return;
  const msgs = body.messages || [], last = msgs[msgs.length - 1], prev = msgs[msgs.length - 2];
  if (!last || last.role !== 'user' || !prev || prev.role !== 'assistant') return;
  const lb = blocksOf(last), results = lb.filter((b) => b.type === 'tool_result');
  if (!results.length || lb.some((b) => b.type === 'text' && b.text.trim() && !isReminder(b.text)) || lb.some((b) => b.type === 'image')) return;   // a person wrote something: full effort
  if (results.some((r) => r.is_error || /^(error|failed|exception|traceback)\b/i.test(typeof r.content === 'string' ? r.content.trim() : ''))) return;
  const names = new Map(blocksOf(prev).filter((b) => b.type === 'tool_use').map((b) => [b.id, b.name]));
  const low = new Set(o.lowAfter), mid = new Set(o.mediumAfter);
  let hint = 'low';
  for (const r of results) { const n = names.get(r.tool_use_id) || ''; if (low.has(n)) continue; if (mid.has(n)) { hint = 'medium'; continue; } return; }   // unknown tool: leave the client's effort alone
  const cur = clientEffort(body);
  if (EFFORT_RANK[hint] >= EFFORT_RANK[cur] && cur) return;
  body.output_config = { ...(body.output_config || {}), effort: hint };
  if (stats) stats.lowered = (stats.lowered || 0) + 1;
}

/**
 * Old tool results (big file reads, long command output) are the bulk of a long conversation and are rarely needed again.
 * Results in messages older than the last `keepRecent` are cut to their start and end. The cut point moves in steps of `step` messages,
 * so the same old message is cut the same way on every request in between and the provider's prompt cache keeps working.
 */
function trimOld(body, o, stats) {
  if (!o || !o.trim) return;
  const msgs = body.messages || [], n = msgs.length;
  if (n < o.minMessages) return;
  const boundary = Math.floor((n - o.keepRecent) / o.step) * o.step;
  let saved = 0;
  const cut = (s) => { if (s.length <= o.over) return s; const keepH = Math.floor(o.over * 0.6), keepT = Math.floor(o.over * 0.25); saved += s.length - keepH - keepT; return `${s.slice(0, keepH)}\n[… ${s.length - keepH - keepT} characters removed by the proxy to save tokens; run the tool again if you need them …]\n${s.slice(-keepT)}`; };
  for (let i = 0; i < boundary && i < n; i++) {
    const m = msgs[i]; if (m.role !== 'user' || !Array.isArray(m.content)) continue;
    for (const b of m.content) {
      if (!b || b.type !== 'tool_result') continue;
      if (typeof b.content === 'string') b.content = cut(b.content);
      else if (Array.isArray(b.content)) for (const c of b.content) if (c && c.type === 'text' && typeof c.text === 'string') c.text = cut(c.text);
    }
  }
  if (saved && stats) { stats.trimmedChars = (stats.trimmedChars || 0) + saved; stats.requests = (stats.requests || 0) + 1; stats.lastSaved = Math.round(saved / 3.7); }
}

const DEFAULTS = {
  adaptive: { mode: 'on', lowAfter: ['Glob', 'Grep', 'LS', 'TodoWrite', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'ExitPlanMode'], mediumAfter: ['Read', 'Bash', 'WebFetch', 'WebSearch', 'Task', 'Agent', 'Skill'] },
  saver: { trim: true, over: 3000, minMessages: 24, keepRecent: 14, step: 10 },
};
function settings(f) {
  const a = f.adaptive === false || f.adaptive === 'off' ? { mode: 'off' } : { ...DEFAULTS.adaptive, ...(typeof f.adaptive === 'object' && f.adaptive ? f.adaptive : {}) };
  const s = f.saver === false ? { trim: false } : { ...DEFAULTS.saver, ...(typeof f.saver === 'object' && f.saver ? f.saver : {}) };
  return { adaptive: a, saver: s };
}
module.exports = { adaptEffort, trimOld, settings, clientEffort };
