'use strict';
/** claude-proxy commands added in v6: version, update, provider, route, compaction, savings, autostart. */
const fs = require('fs'), path = require('path'), os = require('os'), cp = require('child_process');

module.exports = function extraCommands(x) {
  const { say, die, mask, editConfig, readJson, configFileToRead, CFG_FILE, HOME_DIR, running, admin, stop, start, withPrompts, PORT, isWin, sleep } = x;
  const DEFAULT_REPO = 'Phoenix22-4/prooxy';
  const versionOf = (file) => { try { const t = fs.readFileSync(file, 'utf8'); return { version: (/const VERSION = '([^']+)'/.exec(t) || [])[1] || '?', rev: (/const REV = (\d+)/.exec(t) || [])[1] || '?' }; } catch (_) { return null; } };
  const repoOf = () => process.env.CCP_REPO || readJson(configFileToRead()).updateRepo || DEFAULT_REPO;
  const installKind = () => (HOME_DIR.split(path.sep).includes('node_modules') ? 'npm' : fs.existsSync(path.join(HOME_DIR, '..', '.git')) ? 'git' : 'files');

  /* ---------- provider helpers ---------- */
  const PROVIDER_KEYS = ['baseUrl', 'apiKey', 'apiKeys', 'model', 'smallModel', 'api', 'models', 'prices', 'aliases', 'slots'];
  const migrate = (c) => {   // a single-provider config becomes providers.default, so a second provider never inherits its URL, token or model
    if (c.providers && Object.keys(c.providers).length) return;
    if (!c.baseUrl && !c.apiKey && !c.model) { c.providers = {}; return; }   // nothing saved yet: nothing to move
    const own = {}; for (const k of PROVIDER_KEYS) if (c[k] !== undefined) { own[k] = c[k]; delete c[k]; }
    if (own.api) { own.format = own.api; delete own.api; }
    c.providers = { default: { format: 'auto', ...own } }; c.defaultProvider = 'default';
  };
  const keySource = (p) => (p.apiKeyFrom === 'request' ? 'the token Claude Code sends' : p.apiKeyEnv ? `variable ${p.apiKeyEnv}` : p.apiKeyFile ? `file ${p.apiKeyFile}` : p.apiKey ? `written in the config (${mask(p.apiKey)})` : 'NONE');
  const keysDir = () => path.join(path.dirname(CFG_FILE), 'keys');
  const writeKeyFile = (name, token) => { fs.mkdirSync(keysDir(), { recursive: true }); const f = path.join(keysDir(), `${name}.key`); fs.writeFileSync(f, token + '\n', { mode: 0o600 }); return f; };
  const goodName = (n) => /^[A-Za-z0-9_.-]{1,40}$/.test(n || '');
  const reload = async () => { if (await running()) say('The running proxy picks the change up by itself within a few seconds (or run: claude-proxy refresh).'); };

  const handlers = {
    async version() {
      const v = versionOf(path.join(HOME_DIR, 'claude-gpt-proxy.js')), c = readJson(configFileToRead()), n = c.providers ? Object.keys(c.providers).length : 1;
      say(`claude-proxy v${v ? v.version : '?'} rev ${v ? v.rev : '?'}\nInstalled in : ${HOME_DIR}  (${installKind()})\nConfig       : ${CFG_FILE}\nProviders    : ${n}\nNode         : ${process.version}\nUpdate from  : github.com/${repoOf()}   (claude-proxy update --check)`);
    },

    async update(a) {
      const repo = repoOf(), branch = a.branch || 'main', raw = `https://raw.githubusercontent.com/${repo}/${branch}/claude-gpt-proxy/claude-gpt-proxy.js`;
      const here = versionOf(path.join(HOME_DIR, 'claude-gpt-proxy.js'));
      let there = null;
      try { const r = await fetch(raw, { signal: AbortSignal.timeout(15000) }); if (!r.ok) throw new Error('HTTP ' + r.status); const t = await r.text(); there = { version: (/const VERSION = '([^']+)'/.exec(t) || [])[1] || '?', rev: (/const REV = (\d+)/.exec(t) || [])[1] || '?' }; }
      catch (e) { die(`Cannot read the latest version from github.com/${repo} (${e.message}). Check your internet connection, or set CCP_REPO / "updateRepo" if the project moved.`); }
      say(`Installed: v${here ? here.version : '?'} rev ${here ? here.rev : '?'}     Latest on GitHub (${branch}): v${there.version} rev ${there.rev}`);
      const same = here && here.version === there.version && here.rev === there.rev;
      if (a.check) { say(same ? 'You are up to date.' : 'An update is available:  claude-proxy update'); return; }
      if (same && !a.force) { say('Already up to date. (Use --force to reinstall.)'); return; }
      const kind = installKind(), wasRunning = !!(await running());
      if (wasRunning) { say('Stopping the proxy for the update...'); if (!(await stop())) die('Could not stop the proxy. Close its window and try again.'); }
      try {
        if (kind === 'npm') { say(`Updating with npm: npm install -g github:${repo}#${branch}`); const r = cp.spawnSync('npm', ['install', '-g', `github:${repo}#${branch}`], { stdio: 'inherit', shell: isWin }); if (r.status) die('npm could not update the package.'); }
        else if (kind === 'git') { say('Updating with git pull...'); const r = cp.spawnSync('git', ['-C', path.join(HOME_DIR, '..'), 'pull', '--ff-only'], { stdio: 'inherit' }); if (r.status) die('git pull failed. Fix it by hand, or use a fresh install.'); }
        else {
          const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ccp-update-')), zip = path.join(tmp, 'repo.zip');
          say(`Downloading github.com/${repo} (${branch})...`);
          const r = await fetch(`https://github.com/${repo}/archive/refs/heads/${branch}.zip`, { signal: AbortSignal.timeout(90000), redirect: 'follow' });
          if (!r.ok) die('Download failed: HTTP ' + r.status);
          fs.writeFileSync(zip, Buffer.from(await r.arrayBuffer()));
          const ex = isWin ? cp.spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Expand-Archive -LiteralPath '${zip.replace(/'/g, "''")}' -DestinationPath '${tmp.replace(/'/g, "''")}' -Force`], { encoding: 'utf8', windowsHide: true }) : cp.spawnSync('unzip', ['-q', '-o', zip, '-d', tmp], { encoding: 'utf8' });
          if (ex.status) die('Could not unpack the download: ' + (ex.stderr || ex.error || 'unzip / Expand-Archive failed'));
          const top = fs.readdirSync(tmp).find((n) => fs.existsSync(path.join(tmp, n, 'claude-gpt-proxy', 'cli.js')));
          if (!top) die('The download does not contain claude-gpt-proxy/cli.js.');
          const src = path.join(tmp, top, 'claude-gpt-proxy');
          if (isWin) { const i = cp.spawnSync(process.execPath, [path.join(src, 'cli.js'), 'install'], { stdio: 'inherit', env: { ...process.env, CCP_HOME: '' } }); if (i.status) die('The installer of the new version failed.'); }
          else { say('Copying the new files (your proxy.config.json, keys and logs are kept)...'); fs.cpSync(src, HOME_DIR, { recursive: true, force: true, filter: (s) => !/(^|[\\/])(proxy\.config\.json|logs|keys)([\\/]|$)/.test(path.relative(src, s)) }); }
          try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* temp left behind */ }
        }
      } finally { /* restart below */ }
      const now = versionOf(path.join(isWin && kind === 'files' ? path.join(process.env.LOCALAPPDATA || '', 'Programs', 'ClaudeGPTProxy') : HOME_DIR, 'claude-gpt-proxy.js'));
      say(`Updated to v${now ? now.version : there.version} rev ${now ? now.rev : there.rev}.  What is new: CHANGELOG-v6.txt`);
      if (wasRunning) { say('Starting the proxy again...'); await start({ background: true }); } else say('Start it with:  claude-proxy start');
    },

    async provider(a) {
      const sub = (a._[0] || 'list').toLowerCase(), name = a._[1];
      const cfg = readJson(configFileToRead());
      if (sub === 'list' || sub === 'ls') {
        const ps = cfg.providers && Object.keys(cfg.providers).length ? cfg.providers : null;
        if (!ps) { say(`One provider (single-provider config): ${cfg.baseUrl || '(no URL)'}  model ${cfg.model || '(none)'}\nAdd more with:  claude-proxy provider add`); return; }
        const def = cfg.defaultProvider || Object.keys(ps)[0];
        for (const [n, p] of Object.entries(ps)) say(`${n === def ? '*' : ' '} ${n.padEnd(14)} ${String(p.format || 'auto').padEnd(10)} ${String(p.baseUrl || '').padEnd(36)} model ${p.model || '-'}  token: ${keySource(p)}${p.fallback ? '  fallback: ' + [].concat(p.fallback).join(',') : ''}`);
        say('\n(* = default provider)'); return;
      }
      if (sub === 'add') {
        const flags = { name: a.pname, url: a.url, format: a.format, keyEnv: a.keyEnv, keyFile: a.keyFile, key: a.token, model: a.model, models: a.models, fallback: a.fallback };
        const interactive = !(flags.name && flags.url && flags.model && (flags.keyEnv || flags.keyFile || flags.key || a.fromRequest));
        let r = flags;
        if (interactive) {
          say('Add a provider. Press Enter to accept the value in [brackets].\n');
          r = await withPrompts(async (ask) => {
            const o = {};
            o.name = flags.name || await ask('Name for it (letters, digits, - _ .)', { defaultValue: name || '' });
            if (!goodName(o.name)) throw new Error('The name may only use letters, digits, - _ . (up to 40).');
            o.url = flags.url || await ask('Provider base URL (for example https://api.example.com)');
            o.format = flags.format || await ask('Format: auto, responses, chat (OpenAI) or anthropic', { defaultValue: 'auto' });
            if (!(flags.keyEnv || flags.keyFile || flags.key || a.fromRequest)) {
              say('\nWhere does the token come from?\n  1) an environment variable (you give its NAME; the token never touches the config)\n  2) a file that holds the token\n  3) paste it now (saved in its own key file, not in the config)\n  4) use the token Claude Code sends with each request');
              const c = await ask('Choose 1-4', { defaultValue: '1' });
              if (c === '1') o.keyEnv = await ask('Environment variable name (for example MYPROVIDER_KEY)');
              else if (c === '2') o.keyFile = await ask('Full path of the token file');
              else if (c === '4') o.fromRequest = true;
              else o.key = await ask('Token (hidden)', { hidden: true });
            } else Object.assign(o, { keyEnv: flags.keyEnv, keyFile: flags.keyFile, key: flags.key, fromRequest: a.fromRequest });
            o.model = flags.model || await ask('Main model name at this provider');
            o.models = flags.models || await ask('Other model names or patterns to send here, comma separated (Enter = none)', { defaultValue: '' });
            return o;
          });
        } else r = { ...flags, fromRequest: a.fromRequest };
        if (!goodName(r.name)) die('The name may only use letters, digits, - _ . (up to 40).');
        if (!/^https?:\/\//i.test(r.url || '')) die('The URL must start with http:// or https://');
        if (!r.model) die('A main model name is needed.');
        if (!['auto', 'responses', 'chat', 'anthropic'].includes(String(r.format || 'auto').toLowerCase())) die('Format must be auto, responses, chat or anthropic.');
        let keyFile = r.keyFile; if (r.key) keyFile = writeKeyFile(r.name, r.key);
        editConfig((c) => {
          migrate(c); c.providers = c.providers || {};
          if (c.providers[r.name] && !a.force) throw new Error(`Provider "${r.name}" already exists. Use --force to replace it.`);
          const p = { baseUrl: r.url.replace(/\/+$/, ''), format: String(r.format || 'auto').toLowerCase(), model: r.model };
          if (r.keyEnv) p.apiKeyEnv = r.keyEnv; else if (keyFile) p.apiKeyFile = keyFile; else if (r.fromRequest) p.apiKeyFrom = 'request';
          const ms = String(r.models || '').split(/[,\s]+/).filter(Boolean); if (ms.length) p.models = ms;
          const fb = String(r.fallback || '').split(/[,\s]+/).filter(Boolean); if (fb.length) p.fallback = fb;
          c.providers[r.name] = p; if (a.default || !c.defaultProvider) c.defaultProvider = r.name;
        });
        say(`\nSaved provider "${r.name}" in ${CFG_FILE}`);
        if (r.keyEnv && !process.env[r.keyEnv]) say(`The variable ${r.keyEnv} is not set in this window. Set it once (PowerShell):\n  [Environment]::SetEnvironmentVariable('${r.keyEnv}','<your token>','User')\nthen open a new window and run:  claude-proxy refresh`);
        if (r.key) say(`The token is in ${keyFile} (only you can read it on Linux/macOS; on Windows it sits in your user folder).`);
        await reload(); say('Check it:  claude-proxy provider test ' + r.name); return;
      }
      if (sub === 'remove' || sub === 'rm') {
        if (!name) die('Which one?  claude-proxy provider remove <name>');
        editConfig((c) => { if (!c.providers || !c.providers[name]) throw new Error(`No provider named "${name}".`); if (Object.keys(c.providers).length === 1) throw new Error('That is the only provider. Add another first.'); delete c.providers[name]; if (c.defaultProvider === name) c.defaultProvider = Object.keys(c.providers)[0]; for (const [k, v] of Object.entries(c.routes || {})) if (String(v).split('/')[0] === name) delete c.routes[k]; });
        say(`Removed "${name}".`); await reload(); return;
      }
      if (sub === 'default') {
        if (!name) die('Which one?  claude-proxy provider default <name>');
        editConfig((c) => { if (!c.providers || !c.providers[name]) throw new Error(`No provider named "${name}".`); c.defaultProvider = name; });
        say(`"${name}" is now the default provider.`); await reload(); return;
      }
      if (sub === 'key') {
        if (!name) die('Which one?  claude-proxy provider key <name> [--env NAME | --file PATH]  (no option = paste a token)');
        let file = a.keyFile, env = a.keyEnv, tok = a.token;
        if (!file && !env && !tok) tok = await withPrompts((ask) => ask('Token (hidden)', { hidden: true }));
        if (tok) file = writeKeyFile(name, tok);
        editConfig((c) => { const p = c.providers && c.providers[name]; if (!p) throw new Error(`No provider named "${name}".`); delete p.apiKey; delete p.apiKeys; delete p.apiKeyEnv; delete p.apiKeyFile; delete p.apiKeyFrom; if (env) p.apiKeyEnv = env; else p.apiKeyFile = file; });
        say(`Token source of "${name}" is now ${env ? 'variable ' + env : 'file ' + file}.`); await reload(); return;
      }
      if (sub === 'test') {
        if (!(await running())) { say('The proxy is not running.  claude-proxy start'); return; }
        const t = await admin('doctor', name ? '@' + name : ''); say(t || 'No answer.'); return;
      }
      die('Use:  claude-proxy provider list | add | remove <name> | default <name> | key <name> | test [name]');
    },

    async route(a) {
      const sub = (a._[0] || 'list').toLowerCase();
      const c = readJson(configFileToRead());
      if (sub === 'list') { const r = c.routes || {}; if (!Object.keys(r).length) say('No routes. Every model name goes to the default provider unless a provider lists it in "models".\nExample:  claude-proxy route set haiku other/small-model'); else for (const [k, v] of Object.entries(r)) say(`  ${k.padEnd(18)} -> ${v}`); return; }
      if (sub === 'set') {
        const from = a._[1], to = a._[2]; if (!from || !to) die('Use:  claude-proxy route set <haiku|sonnet|opus|fable|model-name> <provider/model | provider>');
        editConfig((cfg) => { const p = String(to).split('/')[0]; if (cfg.providers && !cfg.providers[p]) throw new Error(`No provider named "${p}" (see: claude-proxy provider list).`); cfg.routes = cfg.routes || {}; cfg.routes[from] = to; });
        say(`${from} -> ${to}`); await reload(); return;
      }
      if (sub === 'remove' || sub === 'rm') { const from = a._[1]; if (!from) die('Which one?'); editConfig((cfg) => { if (cfg.routes) delete cfg.routes[from]; }); say(`Removed route ${from}.`); await reload(); return; }
      die('Use:  claude-proxy route list | set <from> <to> | remove <from>');
    },

    async compaction(a) {
      const mode = (a._[0] || '').toLowerCase();
      if (mode) {
        if (!['condensed', 'local', 'model', 'off'].includes(mode)) die('Use: claude-proxy compaction condensed | local | model');
        editConfig((c) => { c.compaction = mode; }); say(`Compaction mode saved: ${mode}`); await reload();
      }
      const t = await admin('compaction', mode); say(t || 'condensed = a model summarises a short transcript (about 80-90 % fewer tokens)\nlocal = the proxy writes the summary, 0 tokens\nmodel = Claude Code\'s own way (whole history sent)');
    },

    async savings() { const t = await admin('savings'); say(t || 'The proxy is not running.  claude-proxy start'); },

    /** Removes the proxy cleanly: stops it, points Claude Code back (settings.json), removes the program and the command. --purge also deletes your config, keys and logs. */
    async uninstall(a, hooks) {
      const purge = !!a.purge;
      if (await running()) { say('Stopping the proxy...'); if (!(await stop())) { say('Could not stop it. Close its window and run uninstall again.'); return false; } }
      await handlers.autostart({ _: ['off'] });
      if (!a.keepSettings) {   // Claude Code must not keep pointing at a proxy that no longer exists
        const sp = process.env.CCP_SETTINGS_PATH || path.join(os.homedir(), '.claude', 'settings.json'), cs = readJson(sp), E = cs.env || {};
        const cfg = readJson(configFileToRead()), models = new Set([cfg.model, ...Object.values(cfg.providers || {}).map((p) => p && p.model)].filter(Boolean));
        const ours = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/i.test(String(E.ANTHROPIC_BASE_URL || ''));
        if (ours) {
          const removed = [];
          for (const k of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL']) {
            if (E[k] === undefined) continue;
            if (k === 'ANTHROPIC_BASE_URL' || (k === 'ANTHROPIC_AUTH_TOKEN' && E[k] === 'proxy-local') || models.has(E[k])) { delete E[k]; removed.push(k); }
          }
          for (const k of ['CLAUDE_CODE_MAX_CONTEXT_TOKENS']) if (E[k] !== undefined && removed.includes('ANTHROPIC_BASE_URL')) { delete E[k]; removed.push(k); }
          if (cs.model && models.has(cs.model)) { delete cs.model; removed.push('model'); }
          if (removed.length) { const bk = `${sp}.backup-uninstall-${Date.now()}`; fs.copyFileSync(sp, bk); fs.writeFileSync(sp, JSON.stringify(cs, null, 2) + '\n'); say(`Claude Code settings: removed ${removed.join(', ')} (backup: ${bk}). Claude Code uses its normal connection again.`); }
        } else say('Claude Code settings were not pointing at this proxy - left alone.');
      }
      if (isWin && installKind() === 'files') { if (!(await hooks.uninstallWindows())) return false; }
      else if (installKind() === 'npm') { say('Removing the npm package...'); const r = cp.spawnSync('npm', ['uninstall', '-g', 'claude-gpt-proxy'], { stdio: 'inherit', shell: isWin }); if (r.status) { say('npm could not remove it. Run:  npm uninstall -g claude-gpt-proxy'); return false; } }
      else if (installKind() === 'git') say(`This is a git checkout (${path.join(HOME_DIR, '..')}); it was left in place. Delete the folder yourself if you want it gone.`);
      else if (!isWin) {
        for (const b of [path.join(process.env.CCP_BIN_DIR || path.join(os.homedir(), '.local', 'bin'), 'claude-proxy'), path.join(process.env.CCP_BIN_DIR || path.join(os.homedir(), '.local', 'bin'), 'cproxy')]) { try { if (fs.lstatSync(b).isSymbolicLink() && path.resolve(path.dirname(b), fs.readlinkSync(b)).startsWith(HOME_DIR)) fs.rmSync(b); } catch (_) { /* not there */ } }
        const keep = purge ? [] : ['proxy.config.json', 'keys', 'logs', 'behavior.md'];
        for (const n of fs.readdirSync(HOME_DIR)) if (!keep.includes(n)) fs.rmSync(path.join(HOME_DIR, n), { recursive: true, force: true });
        say(`Removed the program from ${HOME_DIR}${purge ? '' : ' (your config, keys and logs were kept)'}.`);
      }
      if (purge) { for (const d of new Set([path.dirname(CFG_FILE)])) { if (d !== HOME_DIR || isWin) fs.rmSync(d, { recursive: true, force: true }); } say(`Deleted your configuration, token files and logs (${path.dirname(CFG_FILE)}).`); }
      else say('Your provider settings, token files and logs were kept. Delete them too with:  claude-proxy uninstall --purge');
      say('Uninstalled.'); return true;
    },

    async autostart(a) {
      const mode = (a._[0] || 'status').toLowerCase();
      if (!isWin) { say('Automatic start is set up for Windows. On Linux/macOS use a systemd user service or a login item that runs:  claude-proxy start --background'); return; }
      const startup = path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup'), file = path.join(startup, 'claude-gpt-proxy.cmd');
      if (mode === 'on') { fs.mkdirSync(startup, { recursive: true }); fs.writeFileSync(file, `@echo off\r\nrem Starts the Claude Code proxy when you sign in (made by: claude-proxy autostart on)\r\n"${path.join(HOME_DIR, 'claude-proxy.cmd')}" start --background\r\n`); say('The proxy will start in the background when you sign in to Windows.\nTurn it off:  claude-proxy autostart off'); return; }
      if (mode === 'off') { try { fs.rmSync(file, { force: true }); } catch (_) { /* nothing */ } say('Automatic start is off.'); return; }
      say(fs.existsSync(file) ? 'Automatic start is ON.' : 'Automatic start is off.  (claude-proxy autostart on)');
    },
  };
  return handlers;
};
