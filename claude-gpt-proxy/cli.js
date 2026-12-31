#!/usr/bin/env node
'use strict';
/*
 * claude-proxy  -  one command for the whole proxy, from any folder, in PowerShell or cmd.
 *   claude-proxy help
 * Needs only Node 18+. Works on Windows (main target), macOS and Linux.
 */
const fs = require('fs'), path = require('path'), os = require('os'), http = require('http'), readline = require('readline');
const cp = require('child_process');
const { Writable } = require('stream');
const { installDir: HOME_DIR, localAppData, configFile: CFG_FILE, configFileToRead, dataFile, logDir, contextLimits } = require('./proxy-paths');
const PORT = parseInt(process.env.CCP_PORT || process.env.PROXY_PORT || readJson(configFileToRead()).port || '8787', 10);
const SETTINGS = process.env.CCP_SETTINGS_PATH || path.join(os.homedir(), '.claude', 'settings.json');
const URL_LOCAL = `http://127.0.0.1:${PORT}`;
const COMPACT_WINDOW_ENV = 'CLAUDE_CODE_AUTO_COMPACT_WINDOW';
const CONTEXT_CAP_ENV = 'CLAUDE_CODE_MAX_CONTEXT_TOKENS';
const isWin = process.platform === 'win32';
const WINDOWS_INSTALL_DIR = path.join(localAppData, 'Programs', 'ClaudeGPTProxy');

function readJson(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')) || {}; } catch (_) { return {}; } }
function writeJson(f, o) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(o, null, 2) + '\n'); }
function editConfig(update) {
  const source = configFileToRead();
  let config = {};
  try { config = JSON.parse(fs.readFileSync(source, 'utf8')); }
  catch (e) { if (e.code !== 'ENOENT') throw new Error(`Cannot read ${source} (${e.code || 'invalid JSON'}).`); }
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error(`Expected a JSON object in ${source}.`);
  update(config);
  fs.mkdirSync(path.dirname(CFG_FILE), { recursive: true });
  // A partial write must never replace the last saved config.
  const pending = `${CFG_FILE}.${process.pid}.${Date.now()}.tmp`;
  const fd = fs.openSync(pending, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, JSON.stringify(config, null, 2) + '\n'); }
    finally { fs.closeSync(fd); }
    fs.renameSync(pending, CFG_FILE);
  } catch (e) {
    try { fs.unlinkSync(pending); } catch (_) { /* Report the original write error. */ }
    throw e;
  }
  return config;
}
const mask = (t) => (!t ? '(not set)' : t.length <= 8 ? '****' : t.slice(0, 4) + '…' + t.slice(-2) + `  (${t.length} chars)`);
const say = (...a) => console.log(...a);
const die = (m, code) => { console.error('ERROR: ' + m); process.exit(code || 1); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function httpGet(p, ms) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: PORT, path: p, timeout: ms || 4000 }, (res) => { let t = ''; res.on('data', (x) => (t += x)); res.on('end', () => resolve({ status: res.statusCode, text: t })); });
    req.on('timeout', () => { req.destroy(); resolve(null); }); req.on('error', () => resolve(null));
  });
}
async function running() { const r = await httpGet('/health', 1500); if (!r || r.status !== 200) return null; try { return JSON.parse(r.text); } catch (_) { return null; } }
const admin = async (cmd, arg) => { const r = await httpGet('/admin/' + encodeURIComponent(cmd) + (arg ? '?arg=' + encodeURIComponent(arg) : ''), 60000); return r ? r.text.trimEnd() : null; };

/* ---- which values will the proxy use, and where do they come from ---- */
function effective() {
  const f = readJson(configFileToRead()), pick = (key, ...envs) => { if (f[key]) return [f[key], 'proxy.config.json']; for (const e of envs) if (process.env[e]) return [process.env[e], 'environment ' + e]; return ['', 'not set']; };
  const lines = (n) => { try { return fs.readFileSync(dataFile(n), 'utf8').split(/\r?\n/).map((l) => l.replace(/#.*$/, '').trim()).filter(Boolean); } catch (_) { return []; } };
  let [url, urlFrom] = pick('baseUrl', 'UPSTREAM_BASE_URL', 'ANTHROPIC_BASE_URL', 'OPENAI_BASE_URL');
  let [key, keyFrom] = pick('apiKey', 'UPSTREAM_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY');
  let [model, modelFrom] = pick('model', 'UPSTREAM_MODEL', 'ANTHROPIC_MODEL', 'OPENAI_MODEL');
  if (!key && lines('extra-keys.txt')[0]) { key = lines('extra-keys.txt')[0]; keyFrom = 'extra-keys.txt'; }
  if (!model && lines('extra-models.txt')[0]) { model = lines('extra-models.txt')[0]; modelFrom = 'extra-models.txt'; }
  return { url, urlFrom, key, keyFrom, model, modelFrom, file: f };
}
function modelsUrlFor(base) { const u = new URL(base); let p = u.pathname.replace(/\/+$/, '').replace(/\/chat\/completions$/, '').replace(/\/v1\/messages$/, '').replace(/\/responses$/, ''); return u.origin + (p || '/v1') + '/models'; }
async function listModels(e, useRunningProxy = true) {
  let err = 'Set the provider URL and API token with claude-proxy setup.';
  if (e.url && e.key) {
    try {
      const r = await fetch(modelsUrlFor(e.url), { headers: { authorization: 'Bearer ' + e.key, accept: 'application/json' }, signal: AbortSignal.timeout(10000) });
      if (r.status === 401) return { error: 'The provider returned HTTP 401 for its model list. Check the base URL and paste an active API token issued by that provider.' };
      if (r.status === 403) return { error: 'The provider returned HTTP 403 for its model list. Check the permissions on your provider account and token.' };
      if (!r.ok) err = `The provider returned HTTP ${r.status} for its model list.`;
      else {
        const j = await r.json(), a = Array.isArray(j) ? j : j?.data || j?.models || [];
        const ids = Array.isArray(a) ? a.map((x) => (typeof x === 'string' ? x : x && (x.id || x.name || x.model))).filter((id) => typeof id === 'string' && id).sort() : [];
        if (ids.length) return { ids, text: `Models at the provider (${ids.length}):  (* = your main model)\n` + ids.map((i) => `  ${i === e.model ? '*' : ' '} ${i}`).join('\n') };
        err = 'The provider returned no model IDs.';
      }
    } catch (_) { err = 'The model list could not be read. Check the provider URL and your connection.'; }
  }
  if (useRunningProxy && await running()) { const t = await admin('models'); const ids = t ? [...t.matchAll(/^ {2}[*+ ] (\S+)$/gm)].map((m) => m[1]) : []; if (ids.length) return { ids, text: t }; }
  return { error: err };
}

/* ---- Claude Code settings.json ---- */
const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
function defaultContextCap(settings, file, model) {
  if (settings.autoCompactWindow !== undefined || settings.modelSettings?.[model]?.autoCompactWindow !== undefined) return undefined;
  if ([CONTEXT_CAP_ENV, COMPACT_WINDOW_ENV].some((name) => settings.env?.[name] !== undefined || process.env[name] !== undefined)) return undefined;
  // Claude Code uses the hard context cap to invoke its own recovery before sending a large request.
  return String(contextLimits(file).autoCompactWindow);
}
function compactWindowFor(file, model) {
  const known = readJson(path.join(path.dirname(CFG_FILE), 'model-limits.json'))[model]?.window;
  const limit = contextLimits(file).autoCompactWindow;
  return Math.max(100000, known ? Math.min(limit, Math.floor(known * 0.85)) : limit);
}
// Claude Code gives Claude model names their full (1M) window even behind a proxy, so it needs to be told when to compact.
// 100,000 is the smallest window Claude Code accepts; smaller models are covered by the proxy's "prompt is too long" reply.
function addCompactWindow(settings, file, model) {
  settings.env = settings.env || {};
  if (settings.autoCompactWindow !== undefined || settings.modelSettings?.[model]?.autoCompactWindow !== undefined) return false;
  if (settings.env[COMPACT_WINDOW_ENV] !== undefined || process.env[COMPACT_WINDOW_ENV] !== undefined) return false;
  settings.env[COMPACT_WINDOW_ENV] = String(compactWindowFor(file, model));
  return true;
}
function applySettings(o) {   // o = { model, url, full, dry }
  const tmpl = readJson(path.join(HOME_DIR, 'settings.json'));
  const model = o.model || effective().model || (tmpl.model || '');
  const proxyUrl = o.url || URL_LOCAL;
  if (!model) die('No model known yet. Run  claude-proxy set model <name>  first, or pass  --model <name>.');
  let cur = {}, existed = fs.existsSync(SETTINGS);
  if (existed && !o.full) { try { cur = JSON.parse(fs.readFileSync(SETTINGS, 'utf8')); } catch (e) { die(`${SETTINGS} is not valid JSON (${e.message}). I did not touch it. Fix it, or use  --full  to replace it from the template (a backup is made).`); } }
  const before = JSON.stringify(cur), next = o.full ? JSON.parse(JSON.stringify(tmpl)) : JSON.parse(JSON.stringify(cur));
  next.env = next.env || {};
  const oldModel = next.model;
  const E = next.env;
  const slots = ['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL'];
  E.ANTHROPIC_BASE_URL = proxyUrl;
  if (!E.ANTHROPIC_AUTH_TOKEN) E.ANTHROPIC_AUTH_TOKEN = 'proxy-local';
  const { file } = effective();
  const cap = defaultContextCap(next, file, oldModel || model);
  if (cap !== undefined) E[CONTEXT_CAP_ENV] = cap;
  addCompactWindow(next, file, model);
  for (const k of slots) E[k] = model;
  if (E.ANTHROPIC_SMALL_FAST_MODEL !== undefined) E.ANTHROPIC_SMALL_FAST_MODEL = model;
  next.model = model;
  next.modelSettings = next.modelSettings || {};
  const prevMs = (oldModel && next.modelSettings[oldModel]) || next.modelSettings[model] || { effortLevel: 'high' };
  if (oldModel && oldModel !== model) delete next.modelSettings[oldModel];
  next.modelSettings[model] = prevMs;
  if (!o.full) {   // fill in what the template has and the user's file lacks (never overwrite their values)
    for (const [k, v] of Object.entries(tmpl.env || {})) if (E[k] === undefined) E[k] = v;
    for (const [k, v] of Object.entries(tmpl)) if (!['env', 'permissions', 'modelSettings', 'model'].includes(k) && next[k] === undefined) next[k] = v;
    if (!next.permissions) next.permissions = tmpl.permissions;
  }
  const after = JSON.stringify(next);
  const changed = []; const flat = (x, p) => Object.entries(x || {}).forEach(([k, v]) => (v && typeof v === 'object' && !Array.isArray(v) ? flat(v, p + k + '.') : (out[p + k] = JSON.stringify(v)))); let out = {}; flat(cur, ''); const a = out; out = {}; flat(next, ''); const b = out;
  for (const k of Object.keys(b)) if (a[k] !== b[k]) changed.push(`  ${a[k] === undefined ? '+' : '~'} ${k} = ${b[k].slice(0, 70)}`);
  for (const k of Object.keys(a)) if (b[k] === undefined && o.full) changed.push(`  - ${k}`);
  if (before === after && existed) { if (!o.quiet) say(`settings.json already up to date: ${SETTINGS}`); return; }
  if (existed && changed.length === 0) { if (!o.quiet) say(`settings.json already up to date: ${SETTINGS}`); return; }
  if (o.dry) { say(`(dry run) would change ${SETTINGS}:\n` + (changed.join('\n') || '  (new file)')); return; }
  if (existed) { const bk = `${SETTINGS}.backup-${stamp()}`; fs.copyFileSync(SETTINGS, bk); say('Backup saved: ' + bk); }
  writeJson(SETTINGS, next);
  say(`Updated ${SETTINGS}${o.full ? ' (replaced from the template)' : ' (your other settings were kept)'}:\n` + (changed.slice(0, 40).join('\n') || (!existed ? '  (new file)' : '  (formatting updated)')));
  say('Restart Claude Code to pick it up.');
}

function syncCompactWindow() {
  const { file, model: configuredModel } = effective();
  if (file.syncSettings === false || process.env.PROXY_SYNC_SETTINGS === '0') return;
  const settings = readJson(SETTINGS);
  if (settings.env?.ANTHROPIC_BASE_URL !== URL_LOCAL) return;
  const model = settings.model || configuredModel;
  const configuredWindow = Number(settings.env[COMPACT_WINDOW_ENV]);
  const proxyWindow = compactWindowFor(file, model);
  if (Number.isFinite(configuredWindow) && configuredWindow > proxyWindow) {
    say(`WARNING: Claude Code's saved auto-compact window is ${configuredWindow} tokens, above the proxy target of ${proxyWindow}. It takes precedence; lower ${COMPACT_WINDOW_ENV} in ${SETTINGS} and restart Claude Code to compact sooner.`);
  }
  const cap = defaultContextCap(settings, file, model);
  const added = addCompactWindow(settings, file, model);
  if (cap === undefined && !added) return;
  if (cap !== undefined) settings.env[CONTEXT_CAP_ENV] = cap;
  const pending = `${SETTINGS}.proxy-${process.pid}.tmp`;
  try {
    fs.writeFileSync(pending, JSON.stringify(settings, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    fs.renameSync(pending, SETTINGS);
    say(`Claude Code will auto-compact at ${settings.env[COMPACT_WINDOW_ENV] || cap} tokens after it restarts.`);
  } catch (e) {
    if (e.code !== 'EEXIST' && fs.existsSync(pending)) fs.unlinkSync(pending);
    say(`Could not update Claude Code's auto-compaction window (${e.code || e.name}). Run claude-proxy settings to apply it.`);
  }
}

/* ---- proxy process ---- */
function overrides(a) { const e = {}; if (a.url) e.CCP_BASE_URL = a.url; if (a.token) e.CCP_API_KEY = a.token; if (a.model) e.CCP_MODEL = a.model; if (a.port) e.PROXY_PORT = String(a.port); return e; }
async function waitUp(ms) { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await running()) return true; await sleep(400); } return false; }
// Older example configs sent opus / fable to "gpt-6-astra", a model most providers do not have.
function dropOldAstra() {
  const c = readJson(configFileToRead());
  if (c.aliases?.astra !== 'gpt-6-astra' || effective().model === 'gpt-6-astra') return;
  editConfig((x) => { delete x.aliases.astra; });
  say('Removed the old "astra": "gpt-6-astra" line from proxy.config.json.');
}
async function start(a) {
  dropOldAstra();
  syncCompactWindow();
  if (await running()) { say(`The proxy is already running at ${URL_LOCAL}  (dashboard: ${URL_LOCAL}/ui)`); if (a.url || a.token || a.model) say('You gave new values - run  claude-proxy restart  with them.'); return true; }
  const e = effective(); const ov = overrides(a);
  const url = ov.CCP_BASE_URL || e.url, key = ov.CCP_API_KEY || e.key, model = ov.CCP_MODEL || e.model;
  const miss = [!url && 'url', !key && 'token', !model && 'model'].filter(Boolean);
  if (miss.length) die(`Missing: ${miss.join(', ')}.\n  Run claude-proxy start to enter your provider details.`);
  const env = { ...process.env, ...ov, CCP_LAUNCHED: '1', PROXY_PORT: String(PORT) };
  if (process.env.PROXY_CONFIG) env.PROXY_CONFIG = CFG_FILE;
  if (process.env.CCP_HOME) env.CCP_HOME = HOME_DIR;
  if (process.env.ANTHROPIC_BASE_URL && /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/i.test(process.env.ANTHROPIC_BASE_URL) && !ov.CCP_BASE_URL && !e.file.baseUrl) delete env.ANTHROPIC_BASE_URL;   // left over from Claude Code: it points at the proxy itself
  say(`Starting the proxy:  provider ${url}   model ${model}`);
  const entry = path.join(HOME_DIR, Object.keys(readJson(configFileToRead()).providers || {}).length ? 'hub.js' : 'claude-gpt-proxy.js');
  if (!fs.existsSync(entry)) die('claude-gpt-proxy.js not found in ' + HOME_DIR);
  if (a.here || (!isWin && !a.background)) {
    const r = cp.spawnSync(process.execPath, [entry], { stdio: 'inherit', env, cwd: HOME_DIR });
    if (r.error) throw r.error;
    process.exitCode = r.status ?? 1;
    return process.exitCode === 0;
  }
  if (isWin && !a.background) {   // Run Node in its own console so Ctrl+C reaches the proxy directly.
    cp.spawn('cmd.exe', ['/d', '/c', 'start', '"Claude Code Proxy"', '/D', `"${HOME_DIR}"`, `"${process.execPath}"`, `"${entry}"`], { env, detached: true, stdio: 'ignore', windowsVerbatimArguments: true, cwd: HOME_DIR }).unref();
  } else {
    fs.mkdirSync(logDir, { recursive: true });
    const fd = fs.openSync(path.join(logDir, 'proxy-background.log'), 'a');
    try {
      cp.spawn(process.execPath, [entry], { env: { ...env, PROXY_OPEN_UI: '0' }, detached: true, stdio: ['ignore', fd, fd], windowsHide: true, cwd: HOME_DIR }).unref();
    } finally { fs.closeSync(fd); }
  }
  const backgroundLog = path.join(logDir, 'proxy-background.log');
  if (await waitUp(15000)) { say(`Proxy is up: ${URL_LOCAL}   dashboard: ${URL_LOCAL}/ui${a.background ? '   (log: ' + backgroundLog + ')' : ''}`); return true; }
  say(`The proxy did not answer within 15 s. Check ${a.background ? backgroundLog : 'the proxy window'} for the reason.`); return false;
}
async function stop() {
  if (!(await running())) { say('The proxy is not running.'); return true; }
  await admin('quit');
  for (let i = 0; i < 20; i++) {
    await sleep(250);
    if (!(await running())) { say('Proxy stopped.'); return true; }
  }
  say('The proxy is still running. Close its window and try again.');
  return false;
}

/* ---- Windows installation ---- */
const WINDOWS_EDITABLE_FILES = ['behavior.md', 'extra-models.txt'];
const WINDOWS_INSTALL_FILES = [
  'ui.html', 'start-proxy.cmd', 'proxy-ctl.cmd', 'cproxy.cmd',
  'claude-gpt.cmd', 'claude-sol.cmd', 'install-commands.cmd',
  'README.md', 'README.txt', 'CHANGELOG-v4.txt', 'CHANGELOG-v5.txt', 'proxy.config.json.example',
  'claude-gpt-proxy.js', 'claude-proxy.cmd', 'proxy-paths.js', 'cli.js', 'context.js', 'hub.js', 'CHANGELOG-v6.txt', 'package.json',
  ...WINDOWS_EDITABLE_FILES,
];

function installWindows() {
  if (path.relative(__dirname, WINDOWS_INSTALL_DIR)) {
    for (const name of WINDOWS_INSTALL_FILES) fs.accessSync(path.join(__dirname, name), fs.constants.R_OK);
    fs.mkdirSync(WINDOWS_INSTALL_DIR, { recursive: true });
    for (const name of WINDOWS_INSTALL_FILES) {
      const destination = path.join(WINDOWS_INSTALL_DIR, name);
      if (WINDOWS_EDITABLE_FILES.includes(name) && fs.existsSync(destination)) continue;
      fs.copyFileSync(path.join(__dirname, name), destination);
    }
  }
  registerWindowsPath(true);
}

/** Takes the proxy back out of Claude Code's settings.json, so `claude` works without it. A backup is kept. */
function cleanSettings() {
  if (!fs.existsSync(SETTINGS)) return;
  let s;
  try { s = JSON.parse(fs.readFileSync(SETTINGS, 'utf8')); } catch (_) { return say(`${SETTINGS} is not valid JSON, so it was left alone.`); }
  if (!s?.env || !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/i.test(s.env.ANTHROPIC_BASE_URL || '') || new URL(s.env.ANTHROPIC_BASE_URL).port !== String(PORT)) return;
  const backup = `${SETTINGS}.backup-uninstall-${stamp()}`;
  fs.copyFileSync(SETTINGS, backup);
  const mine = new Set([s.model, effective().model].filter(Boolean));
  for (const k of Object.keys(s.env)) if (/^ANTHROPIC_(MODEL|SMALL_FAST_MODEL|DEFAULT_\w+_MODEL)$|^CLAUDE_CODE_SUBAGENT_MODEL$/.test(k) && mine.has(s.env[k])) delete s.env[k];
  delete s.env.ANTHROPIC_BASE_URL;
  if (s.env.ANTHROPIC_AUTH_TOKEN === 'proxy-local') delete s.env.ANTHROPIC_AUTH_TOKEN;
  delete s.env[CONTEXT_CAP_ENV]; delete s.env[COMPACT_WINDOW_ENV];
  if (mine.has(s.model)) { delete s.modelSettings?.[s.model]; delete s.model; }
  writeJson(SETTINGS, s);
  say(`Removed the proxy from Claude Code's settings. Backup: ${backup}`);
}

function purgeData() {
  fs.rmSync(path.join(path.dirname(CFG_FILE), 'engines'), { recursive: true, force: true });
  for (const name of ['proxy.config.json', 'model-limits.json', 'extra-keys.txt']) fs.rmSync(path.join(path.dirname(CFG_FILE), name), { force: true });
  fs.rmSync(logDir, { recursive: true, force: true });
  say('Deleted the saved provider settings, API keys and logs.');
}

const REPO = 'Phoenix22-4/prooxy';
function update() {
  if (isWin && !__dirname.includes('node_modules')) {
    const script = `& ([scriptblock]::Create((Invoke-RestMethod -UseBasicParsing 'https://raw.githubusercontent.com/${REPO}/main/claude-gpt-proxy/install.ps1')))`;
    return cp.spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], { stdio: 'inherit' }).status === 0;
  }
  if (!__dirname.includes('node_modules')) { say('This copy was not installed by a package manager. Update it with  git pull  in its folder.'); return true; }
  return cp.spawnSync(isWin ? 'npm.cmd' : 'npm', ['install', '-g', `github:${REPO}`], { stdio: 'inherit', shell: isWin }).status === 0;
}

/** Stops the proxy and removes its Windows program files and user PATH entry. Returns false if shutdown fails. */
async function uninstallWindows() {
  if (!(await stop())) return false;
  registerWindowsPath(false);
  const launcher = process.env.CCP_UNINSTALL_LAUNCHER;
  for (const name of WINDOWS_INSTALL_FILES) {
    const file = path.join(WINDOWS_INSTALL_DIR, name);
    if (!WINDOWS_EDITABLE_FILES.includes(name) && (!launcher || path.relative(launcher, file))) {
      fs.rmSync(file, { force: true });
    }
  }
  say('Uninstalled Claude GPT Proxy and removed its user PATH entry.');
  say('Saved provider settings and logs are available for reinstall.');
  return true;
}

function registerWindowsPath(add) {
  const ps = `
    $ErrorActionPreference = 'Stop'
    $directory = $env:CCP_INSTALL_DIR
    $current = [Environment]::GetEnvironmentVariable('Path', 'User')
    $other = @($current -split ';' | Where-Object { $_ -and $_.Trim().TrimEnd([IO.Path]::DirectorySeparatorChar) -ne $directory })
    if ($env:CCP_REGISTER_PATH -eq '1') { $other = @($directory) + $other }
    $updated = $other -join ';'
    if ($current -cne $updated) { [Environment]::SetEnvironmentVariable('Path', $updated, 'User') }
  `;
  const env = { ...process.env, CCP_INSTALL_DIR: WINDOWS_INSTALL_DIR, CCP_REGISTER_PATH: add ? '1' : '0' };
  const r = cp.spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', env, windowsHide: true });
  if (r.error || r.status !== 0) die('Could not update your user PATH. ' + (r.error?.message || r.stderr?.trim() || 'PowerShell exited before finishing.'));
}

/* ---- small helpers ---- */
async function withPrompts(run) {
  const { stdin, stdout } = process;
  let echo = false;
  const output = new Writable({
    write(chunk, _encoding, callback) {
      if (echo) stdout.write(chunk);
      callback();
    },
  });
  Object.defineProperty(output, 'columns', { get: () => stdout.columns });
  const terminal = Boolean(stdin.isTTY);
  const rl = readline.createInterface({ input: stdin, output, terminal, historySize: 0, crlfDelay: Infinity });
  // Keep pasted answers queued and mute type-ahead before the next prompt can start.
  const lines = rl[Symbol.asyncIterator]();
  rl.on('line', () => { echo = false; });
  rl.on('SIGINT', () => {
    rl.close();
    stdout.write('\n');
    process.exit(130);
  });
  try {
    return await run(async (label, { defaultValue = '', hidden = false } = {}) => {
      const prompt = label + (defaultValue && !hidden ? ` [${defaultValue}]` : '') + ': ';
      const visible = !hidden && terminal && stdout.isTTY;
      if (visible) {
        echo = true;
        rl.setPrompt(prompt);
        rl.prompt();
      } else {
        stdout.write(prompt);
      }
      const { value, done } = await lines.next();
      if (!visible || echo || done) stdout.write('\n');
      echo = false;
      if (done) throw new Error('Input ended before all answers were entered. Run the command again in a terminal.');
      return value.trim() || defaultValue;
    });
  } finally {
    rl.close();
  }
}
async function configure(starting) {
  const current = effective();
  say('Press Enter to keep each saved value.\n');
  const { url, token, model, updateSettings } = await withPrompts(async (ask) => {
    const enteredUrl = await ask('Provider base URL (for example https://agentrouter.org)', { defaultValue: current.url });
    let provider;
    try { provider = new URL(enteredUrl); } catch (_) { /* Report the usable URL format below. */ }
    if (!provider || !/^https?:\/\//i.test(enteredUrl) || provider.username || provider.password) {
      throw new Error('Enter a provider base URL beginning with http:// or https://.');
    }
    const url = enteredUrl.replace(/\/+$/, '');
    const tokenLabel = starting ? 'Provider API key (visible as you type)' : 'Provider API token (hidden)';
    const token = (await ask(tokenLabel + (current.key ? ' [Enter to keep the current key]' : ''), { hidden: !starting })) || current.key;
    if (!token) throw new Error('Enter an API key for your provider.');

    let ids = [];
    if (!starting || !current.model || url !== current.url || token !== current.key) {
      const list = await listModels({ url, key: token, model: current.model }, false);
      if (list.text) { say('\n' + list.text + '\n'); ids = list.ids; }
      else say(`\n${list.error}\nYou can enter the exact model ID from your provider dashboard.\n`);
    }
    const model = await ask('Model name', { defaultValue: current.model || ids[0] || '' });
    if (!model) throw new Error('Enter a model ID for your provider.');
    const updateSettings = starting || /^(y|yes)$/i.test(await ask('Also update Claude Code settings.json now? (y/n)', { defaultValue: 'y' }));
    return { url, token, model, updateSettings };
  });
  const changed = current.file.baseUrl !== url || current.file.apiKey !== token || current.file.model !== model;
  if (changed) {
    editConfig((config) => {
      if (config.aliases?.sol && config.aliases.sol === config.model) config.aliases.sol = model;
      config.baseUrl = url;
      config.apiKey = token;
      config.model = model;
    });
    say('\nSaved to ' + CFG_FILE);
  }
  if (updateSettings) applySettings({ model, quiet: starting });
  return changed;
}

function parse(argv) {
  const a = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i], nx = () => argv[++i];
    if (x === '--url' || x === '-u') a.url = nx(); else if (x === '--token' || x === '--key' || x === '-t') a.token = nx(); else if (x === '--model' || x === '-m') a.model = nx(); else if (x === '--port') a.port = nx();
    else if (x === '--here') a.here = true; else if (x === '--background' || x === '--bg' || x === '-b') a.background = true; else if (x === '--no-prompt') a.noPrompt = true; else if (x === '--full') a.full = true; else if (x === '--dry-run' || x === '--dry') a.dry = true; else if (x === '--force' || x === '-f') a.force = true;
    else a._.push(x);
  }
  return a;
}
const HELP = `claude-proxy - control the Claude Code proxy from any folder

  claude-proxy start [--background] [--here]
                                          enter provider details, update Claude Code and start
  claude-proxy start --no-prompt [--url U] [--token T] [--model M]
                                          use saved values and optional overrides for one run
  claude-proxy setup                      save provider details without starting
  claude-proxy set url|token|model <v>    save one value (token: leave <v> out to type it hidden)
  claude-proxy config                     show what the proxy will use and where each value comes from
  claude-proxy stop | restart [flags]     stop it / stop and start it again
  claude-proxy status                     is it running, which model, requests so far
  claude-proxy ui                         open the dashboard in the browser
  claude-proxy models                     list the models your provider really has
  claude-proxy model <name> [--force]     switch model everywhere: proxy.config.json + Claude Code settings.json + running proxy
  claude-proxy settings [--model M] [--url U] [--full] [--dry-run]
                                          update Claude Code's settings.json (backup first; --full = replace from the template)
  claude-proxy claude [claude args...]    start the proxy if needed, then run Claude Code pointed at it
  claude-proxy doctor | logs [n] | cost | refresh | cmd <any proxy command>
  claude-proxy install                    install for the current Windows user
  claude-proxy uninstall [--purge]        stop, remove the program and take the proxy out of Claude Code's settings (--purge = also keys and logs)
  claude-proxy provider add <name> <url> <model> --token <key>   |   provider remove <name>   |   providers
  claude-proxy update | version           get the newest version / show this one
  claude-proxy context                    model context windows and chat sizes
  claude-proxy compact local|provider     who writes the /compact summary (local = 0 tokens)

Order of values: command flags  >  proxy.config.json  >  environment (PowerShell: $env:ANTHROPIC_AUTH_TOKEN="..." )  >  extra-keys.txt / extra-models.txt
`;

async function main() {
  const argv = process.argv.slice(2);
  const a = argv[0]?.toLowerCase() === 'claude' ? { _: argv } : parse(argv);
  const cmd = (a._.shift() || 'help').toLowerCase();
  switch (cmd) {
    case 'help': case '-h': case '--help': return say(HELP);
    case 'start': {
      if (!a.noPrompt && !a.url && !a.token && !a.model) {
        if (await running()) { await start(a); return; }
        const changed = await configure(true);
        if (changed && await running() && !(await stop())) { process.exitCode = 1; return; }
      }
      if (!(await start(a))) process.exitCode ||= 1;
      return;
    }
    case 'stop': if (!(await stop())) process.exitCode = 1; return;
    case 'restart':
      if (!(await stop()) || !(await start(a))) process.exitCode ||= 1;
      return;
    case 'status': {
      const h = await running(); const e = effective();
      if (!h) { say(`Proxy: NOT running (port ${PORT}).  Start it with  claude-proxy start`); say(`Will use: ${e.url || '(no url)'}  model ${e.model || '(none)'}  token ${mask(e.key)}`); return; }
      say(`Proxy: running v${h.version} at ${URL_LOCAL}   dashboard ${URL_LOCAL}/ui\nModel: ${h.model}   api: ${h.api}   running now: ${h.active}`); const t = await admin('status'); if (t) say('\n' + t); return;
    }
    case 'ui': case 'dashboard': { if (!(await running())) say('The proxy is not running - starting it first.'), await start({ background: true }); const u = `${URL_LOCAL}/ui`; say('Opening ' + u); if (isWin) cp.spawn('cmd', ['/c', 'start', '""', u], { stdio: 'ignore', detached: true }).unref(); else cp.spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [u], { stdio: 'ignore', detached: true }).on('error', () => say('Open it yourself: ' + u)).unref(); return; }
    case 'config': {
      const e = effective();
      const source = configFileToRead();
      say(`Config file   : ${CFG_FILE}${source !== CFG_FILE ? '\nReading from  : ' + source : ''}\nProvider URL  : ${e.url || '(not set)'}   <- ${e.urlFrom}\nAPI token     : ${mask(e.key)}   <- ${e.keyFrom}\nModel         : ${e.model || '(not set)'}   <- ${e.modelFrom}\nProxy port    : ${PORT}\nClaude Code   : ${SETTINGS}${fs.existsSync(SETTINGS) ? '' : '  (does not exist yet - run claude-proxy settings)'}`);
      const cs = readJson(SETTINGS); if (cs.env) say(`  its base URL: ${cs.env.ANTHROPIC_BASE_URL || '-'}   model: ${cs.model || '-'}${cs.model && e.model && cs.model !== e.model ? '   <-- differs from the proxy model above' : ''}`);
      return;
    }
    case 'set': {
      const key = (a._[0] || '').toLowerCase(), map = { url: 'baseUrl', baseurl: 'baseUrl', token: 'apiKey', key: 'apiKey', apikey: 'apiKey', model: 'model' };
      if (!map[key]) die('Use:  claude-proxy set url <https://...>  |  set token [value]  |  set model <name>');
      let v = a._[1]; if (!v && key !== 'token' && key !== 'key') die('Give a value, for example:  claude-proxy set ' + key + ' <value>');
      if (!v) v = await withPrompts((ask) => ask('Paste your API token (hidden)', { hidden: true }));
      if (!v) die('No value given.');
      if (map[key] === 'baseUrl' && !/^https?:\/\//i.test(v)) die('The URL must start with http:// or https://');
      const f = editConfig((config) => { config[map[key]] = map[key] === 'baseUrl' ? v.replace(/\/+$/, '') : v; });
      say(`Saved ${map[key]} = ${map[key] === 'apiKey' ? mask(v) : f[map[key]]}  (in ${CFG_FILE})`);
      if (await running()) { await admin('refresh'); say('The running proxy reloaded it.'); }
      return;
    }
    case 'setup': {
      await configure(false);
      say('\nRun  claude-proxy restart  to load the saved values. This also starts a stopped proxy.'); return;
    }
    case 'models': { const e = effective(); const r = await listModels(e); if (r.text) say(r.text); else die(r.error); return; }
    case 'model': {
      const name = a._[0]; if (!name) { const e = effective(); return say(`Model: ${e.model || '(not set)'}\nSwitch with:  claude-proxy model <name>   (see the choices with  claude-proxy models)`); }
      const e = effective(), lm = await listModels(e);
      if (lm.ids && !lm.ids.includes(name) && !a.force) die(`"${name}" is not in your provider's list. Pick one of:\n${lm.ids.map((i) => '  ' + i).join('\n')}\n(Use --force to set it anyway.)`);
      if (!lm.ids) say(`(could not check the name against the provider: ${lm.error || 'no list'} - setting it anyway)`);
      editConfig((config) => { config.model = name; if (config.aliases && config.aliases.sol) config.aliases.sol = name; });
      say(`Saved model ${name} in ${CFG_FILE}`);
      applySettings({ model: name });
      if (await running()) { await admin('refresh'); say('The running proxy reloaded the model.'); }
      return;
    }
    case 'settings': case 'update-settings': return applySettings({ model: a.model, url: a.url, full: a.full, dry: a.dry });
    case 'claude': {
      if (!(await running())) { const ok = await start({ background: true }); if (!ok) die('Could not start the proxy.'); }
      const e = effective(), env = { ...process.env, ANTHROPIC_BASE_URL: URL_LOCAL, ANTHROPIC_AUTH_TOKEN: 'proxy-local' }; delete env.ANTHROPIC_API_KEY; if (e.model) env.ANTHROPIC_MODEL = e.model;
      const settings = readJson(SETTINGS);
      const cap = defaultContextCap(settings, e.file, e.model);
      if (cap !== undefined) env[CONTEXT_CAP_ENV] = cap;
      // Invoke the native executable directly on Windows so its arguments go through intact.
      let r = cp.spawnSync(isWin ? 'claude.exe' : 'claude', a._, { stdio: 'inherit', env });
      if (isWin && r.error?.code === 'ENOENT') r = cp.spawnSync('claude', a._, { stdio: 'inherit', env, shell: true });
      if (r.error) die('Could not run "claude": ' + r.error.message + '. Is Claude Code installed and on PATH?');
      process.exit(r.status ?? 1);
    }
    case 'logs': { const t = await admin('logs', a._[0] || '40'); return say(t || 'The proxy is not running.'); }
    case 'doctor': case 'cost': case 'refresh': case 'chats': case 'requests': case 'cache': { const t = await admin(cmd, a._.join(' ')); return say(t == null ? 'The proxy is not running.  claude-proxy start' : t); }
    case 'cmd': { const t = await admin(a._[0] || 'help', a._.slice(1).join(' ')); return say(t == null ? 'The proxy is not running.  claude-proxy start' : t); }
    case 'install': {
      if (!isWin) { say(`Install for every folder with:  npm install -g github:Phoenix22-4/prooxy\nOr, to use this copy, add this to your shell profile:\n  export PATH="$PATH:${HOME_DIR}"\nand make the file executable:  chmod +x "${path.join(HOME_DIR, 'claude-proxy')}"`); return; }
      installWindows();
      say(`Installed in ${WINDOWS_INSTALL_DIR} and registered it on your user PATH.`);
      return;
    }
    case 'uninstall': {
      const purge = argv.includes('--purge');
      if (!(await stop())) { process.exitCode = 1; return; }
      cleanSettings();   // before the config goes away: it names the proxy's model
      if (purge) purgeData();
      if (isWin && !__dirname.includes('node_modules')) { if (!(await uninstallWindows())) process.exitCode = 1; return; }
      return say(__dirname.includes('node_modules') ? 'Now remove the program:  npm uninstall -g claude-gpt-proxy' : 'Now delete this folder to remove the program.');
    }
    case 'version': case '--version': case '-v': return say('claude-gpt-proxy ' + require('./package.json').version);
    case 'update': if (!update()) process.exitCode = 1; return;
    case 'providers': {
      const list = readJson(configFileToRead()).providers || {};
      return say((await running() && Object.keys(list).length ? await admin('providers') : null) || ['default (your main settings)', ...Object.entries(list).map(([n, p]) => `${n}  ${p.baseUrl}  ${p.model}`)].join('\n'));
    }
    case 'provider': {
      const [action, name, url, model] = a._;
      if (action === 'remove' && name) { editConfig((c) => { delete c.providers?.[name]; }); fs.rmSync(path.join(path.dirname(CFG_FILE), 'engines', name.replace(/[^a-z0-9_-]/gi, '')), { recursive: true, force: true }); return say(`Removed ${name}. Run  claude-proxy restart --no-prompt`); }
      if (action !== 'add' || !/^[a-z0-9_-]+$/i.test(name || '') || name === 'default' || !/^https?:\/\//i.test(url || '') || !model) return die('Use:  claude-proxy provider add <name> <url> <model> --token <key>   |   provider remove <name>');
      const key = a.token || process.env.CCP_PROVIDER_KEY;
      if (!key) return die('Add the key with --token <key> (or set CCP_PROVIDER_KEY).');
      editConfig((c) => { c.providers = { ...c.providers, [name]: { baseUrl: url, apiKey: key, model } }; });
      return say(`Added ${name}. Run  claude-proxy restart --no-prompt  then in Claude Code:  /model ${name}/${model}`);
    }
    case 'context': case 'compact': {
      if (cmd === 'compact' && ['local', 'provider'].includes(a._[0])) { editConfig((c) => { c.compactMode = a._[0]; }); }
      const out = (await running()) ? await admin(cmd, a._[0]) : null;
      return say(out || (cmd === 'compact' ? `Saved. compactMode = ${readJson(configFileToRead()).compactMode || 'local'}` : 'The proxy is not running. Start it with  claude-proxy start'));
    }
    default: say(`Unknown command: ${cmd}\n`); say(HELP); process.exit(1);
  }
}
main().catch((e) => die(e && e.message ? e.message : String(e)));
