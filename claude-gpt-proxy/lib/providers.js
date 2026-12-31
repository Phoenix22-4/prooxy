'use strict';
/**
 * Provider registry.
 * Nothing about a provider is built into the code: URL, token source, models and options all come from proxy.config.json.
 *
 *   "providers": {
 *     "myrouter": {
 *       "baseUrl": "https://router.example",
 *       "format": "auto",                       auto | responses | chat | anthropic
 *       "apiKeyEnv": "MYROUTER_KEY",            the NAME of an environment variable that holds the token
 *       "apiKeyFile": "C:\\keys\\myrouter.txt", a file with the token (first line) - re-read on "refresh"
 *       "apiKey": "sk-...",                     a literal token (works, but the two above keep it out of the config)
 *       "apiKeyFrom": "request",                use the token Claude Code sends instead (per chat)
 *       "model": "gpt-x",  "models": ["gpt-x", "gpt-*"],
 *       "authHeader": "authorization",  "authScheme": "Bearer",  "headers": { "x-team": "abc" }
 *     }
 *   },
 *   "defaultProvider": "myrouter",
 *   "routes": { "haiku": "other/small-model", "sonnet": "myrouter/gpt-x" }
 */
const fs = require('fs');
const { configFileToRead } = require('../proxy-paths');

const META = new Set(['apiKeyEnv', 'apiKeysEnv', 'apiKeyFile', 'apiKeyFrom', 'default', 'format']);
const PLACEHOLDER_KEYS = /^(proxy-local|proxy|local|none|dummy|sk-ant-.*)?$/i;   // what Claude Code sends when you gave it no real key

function readConfigFile() {
  const p = configFileToRead();
  let f = {};
  try { f = JSON.parse(fs.readFileSync(p, 'utf8')); }
  catch (e) { if (e.code !== 'ENOENT') throw new Error(`Cannot read ${p} (${e.code || 'invalid JSON'}).`); }
  if (!f || typeof f !== 'object' || Array.isArray(f)) throw new Error(`Expected a JSON object in ${p}.`);
  return f;
}

const splitKeys = (s) => String(s || '').split(/[\r\n,;]+/).map((x) => x.replace(/#.*$/, '').trim()).filter(Boolean);

/** Reads the token(s) of one provider from the places its config names. Returns { keys, notes } - notes explain what could not be read. */
function resolveKeys(pc) {
  const keys = [], notes = [];
  const add = (list, from) => { for (const k of list) if (k && !keys.includes(k)) keys.push(k); if (!list.length && from) notes.push(from); };
  if (pc.apiKeyEnv) { const v = process.env[pc.apiKeyEnv]; add(splitKeys(v), `environment variable ${pc.apiKeyEnv} is not set`); }
  for (const n of [].concat(pc.apiKeysEnv || [])) add(splitKeys(process.env[n]), `environment variable ${n} is not set`);
  if (pc.apiKeyFile) {
    try { add(splitKeys(fs.readFileSync(String(pc.apiKeyFile), 'utf8').replace(/^\uFEFF/, '')), `key file ${pc.apiKeyFile} is empty`); }
    catch (e) { notes.push(`key file ${pc.apiKeyFile} cannot be read (${e.code || e.message})`); }
  }
  if (pc.apiKey) add(splitKeys(pc.apiKey));
  if (Array.isArray(pc.apiKeys)) add(pc.apiKeys.map(String));
  return { keys, notes };
}

/** Builds the provider list from a parsed config. A config without "providers" becomes one "legacy" provider (the old single-provider setup). */
function buildProviders(f) {
  const out = [];
  const entries = f.providers && typeof f.providers === 'object' && !Array.isArray(f.providers) ? Object.entries(f.providers) : [];
  if (!entries.length) { out.push({ name: 'default', legacy: true, isDefault: true, format: String(f.api || 'auto').toLowerCase() }); return out; }
  for (const [name, pc] of entries) {
    if (!pc || typeof pc !== 'object') continue;
    if (!/^[A-Za-z0-9_.-]{1,40}$/.test(name)) throw new Error(`Provider name "${name}" may only use letters, digits, - _ .`);
    out.push({ name, legacy: false, isDefault: false, format: String(pc.format || pc.api || 'auto').toLowerCase(), fromRequest: String(pc.apiKeyFrom || '').toLowerCase() === 'request' });
  }
  const want = String(f.defaultProvider || '').trim();
  let def = out.find((p) => p.name === want) || out.find((p) => (f.providers[p.name] || {}).default === true) || out[0];
  if (def) def.isDefault = true;
  return out;
}

/** Settings the engine of provider P runs with: global settings, overridden by the provider's own, with its tokens filled in. */
function providerConf(P) {
  const f = readConfigFile();
  if (P.legacy) return f;
  const pc = f.providers && f.providers[P.name];
  if (!pc) throw new Error(`Provider "${P.name}" is no longer in the config.`);
  const g = { ...f }; delete g.providers; delete g.routes; delete g.defaultProvider;
  const own = {}; for (const [k, v] of Object.entries(pc)) if (!META.has(k)) own[k] = v;
  const { keys, notes } = resolveKeys(pc);
  P.keyNotes = notes; P.keyCount = keys.length;
  const m = { ...g, ...own, api: P.format === 'anthropic' ? 'responses' : (P.format === 'auto' ? (own.api || 'auto') : P.format) };
  if (keys.length) { m.apiKey = keys[0]; m.apiKeys = keys; } else { m.apiKey = ''; delete m.apiKeys; }
  return m;
}

const globToRe = (g) => new RegExp('^' + String(g).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i');
const tierOfName = (name) => { const m = /(fable|opus|sonnet|haiku)/i.exec(String(name || '')); return m ? m[1].toLowerCase() : ''; };

/**
 * Picks the provider for the model name Claude Code asked for - from the config only, never from a guess about the name.
 *  1. "provider/model"                       -> that provider, model without the prefix
 *  2. routes: { "<name or haiku/sonnet/opus/fable>": "provider/model" | "provider" }
 *  3. a provider whose "models" list (exact or with * wildcards) contains the name
 *  4. the default provider
 */
function route(requested, providers, f, modelsOf) {
  const clean = String(requested || '').replace(/\[[^\]]*\]$/, '').trim();
  const byName = (n) => providers.find((p) => p.name === n);
  const split = (s) => { const i = s.indexOf('/'); if (i > 0) { const p = byName(s.slice(0, i)); if (p) return { P: p, model: s.slice(i + 1) }; } return null; };
  let hit = split(clean);
  if (hit) return { ...hit, why: 'prefix' };
  const routes = (f && f.routes) || {};
  const keys = [clean, clean.toLowerCase(), tierOfName(clean)].filter(Boolean);
  for (const k of keys) {
    const t = routes[k]; if (!t) continue;
    hit = split(String(t)); if (hit) return { ...hit, why: `route ${k}` };
    const p = byName(String(t)); if (p) return { P: p, model: tierOfName(clean) === k || /^(fable|opus|sonnet|haiku)$/i.test(k) ? '' : clean, why: `route ${k}` };
    for (const p2 of providers) if ((modelsOf(p2) || []).includes(String(t))) return { P: p2, model: String(t), why: `route ${k}` };
  }
  for (const p of providers) { const l = modelsOf(p) || []; if (l.includes(clean) || (clean && l.some((g) => g.includes('*') && globToRe(g).test(clean)))) return { P: p, model: clean, why: 'models list' }; }
  return { P: providers.find((p) => p.isDefault) || providers[0], model: clean, why: 'default provider' };
}

const mask = (t) => (!t ? '(none)' : t.length <= 8 ? '****' : `${t.slice(0, 3)}…${t.slice(-2)} (${t.length} chars)`);

module.exports = { readConfigFile, resolveKeys, buildProviders, providerConf, route, mask, PLACEHOLDER_KEYS, tierOfName, splitKeys };
