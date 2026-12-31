'use strict';
// node tests/cli-v6-tests.js  -  claude-proxy provider / route / compaction / version / uninstall, on temporary folders.
const path = require('path'), fs = require('fs'), os = require('os'), { spawn } = require('child_process');
let pass = 0, fail = 0;
const ok = (c, name, extra) => { if (c) { pass++; console.log('  ok    ' + name); } else { fail++; console.log('  FAIL  ' + name + (extra ? '  -> ' + extra : '')); } };
const root = path.join(__dirname, '..');
const installRoots = new Map();
const sp = (d) => { const x = d + '-claude'; fs.mkdirSync(x, { recursive: true }); return path.join(x, 'settings.json'); };   // Claude Code's settings live outside the install folder
function install() {   // a copy of the program in a temp folder, like an installed one
  const localAppData = fs.mkdtempSync(path.join(os.tmpdir(), 'cli6-'));
  const dir = path.join(localAppData, 'Programs', 'ClaudeGPTProxy');
  fs.mkdirSync(dir, { recursive: true });
  installRoots.set(dir, localAppData);
  for (const f of ['cli.js', 'claude-gpt-proxy.js', 'proxy-paths.js', 'behavior.md', 'ui.html', 'start-proxy.cmd', 'claude-proxy.cmd']) fs.copyFileSync(path.join(root, f), path.join(dir, f));
  fs.cpSync(path.join(root, 'lib'), path.join(dir, 'lib'), { recursive: true });
  return dir;
}
const run = (dir, env, ...args) => new Promise((resolve) => { const ch = spawn(process.execPath, [path.join(dir, 'cli.js'), ...args], { env: { ...process.env, CCP_HOME: dir, CCP_PORT: '39877', CCP_SETTINGS_PATH: sp(dir), LOCALAPPDATA: installRoots.get(dir), HOME: dir, USERPROFILE: dir, ANTHROPIC_BASE_URL: '', ANTHROPIC_AUTH_TOKEN: '', ANTHROPIC_MODEL: '', ...env }, cwd: path.dirname(dir) }); let o = ''; ch.stdout.on('data', (x) => (o += x)); ch.stderr.on('data', (x) => (o += x)); ch.on('close', (code) => resolve({ code, out: o })); setTimeout(() => ch.kill(), 30000); });
(async () => {
  const dir = install(), cfgPath = path.join(dir, 'proxy.config.json'), cfg = () => JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  let r = await run(dir, {}, 'version'); ok(/claude-proxy v6\.\d/.test(r.out) && /Providers/.test(r.out), 'version shows the version, folder and provider count', r.out.slice(0, 120));
  r = await run(dir, { MYKEY: 'sk-1' }, 'provider', 'add', '--name', 'alpha', '--url', 'https://alpha.example/', '--format', 'responses', '--key-env', 'MYKEY', '--model', 'gpt-x', '--models', 'gpt-*,gpt-y', '--default');
  ok(cfg().providers.alpha.apiKeyEnv === 'MYKEY' && cfg().providers.alpha.baseUrl === 'https://alpha.example' && cfg().defaultProvider === 'alpha' && !cfg().providers.default, 'provider add by flags: token comes from a variable NAME, nothing is guessed', r.out);
  r = await run(dir, {}, 'provider', 'add', '--name', 'beta', '--url', 'https://beta.example', '--format', 'anthropic', '--key', 'sk-secret-beta', '--model', 'deep-1', '--fallback', 'alpha');
  const b = cfg().providers.beta; ok(b.apiKeyFile && !JSON.stringify(cfg()).includes('sk-secret-beta') && fs.readFileSync(b.apiKeyFile, 'utf8').trim() === 'sk-secret-beta', 'a pasted token goes into its own key file, not into the config');
  if (process.platform !== 'win32') ok((fs.statSync(b.apiKeyFile).mode & 0o077) === 0, 'the key file can only be read by you');
  r = await run(dir, {}, 'provider', 'add', '--name', 'beta', '--url', 'https://x.example', '--key-env', 'K', '--model', 'm'); ok(r.code !== 0 && /already exists/.test(r.out), 'adding an existing name is refused unless --force');
  r = await run(dir, {}, 'provider', 'add', '--name', 'bad name!', '--url', 'https://x.example', '--key-env', 'K', '--model', 'm'); ok(r.code !== 0, 'a bad provider name is refused');
  r = await run(dir, {}, 'provider', 'list'); ok(/\* alpha/.test(r.out) && /variable MYKEY/.test(r.out) && /beta/.test(r.out) && !/sk-secret-beta/.test(r.out), 'provider list shows the sources, never the token', r.out);
  r = await run(dir, {}, 'route', 'set', 'haiku', 'beta/deep-1'); ok(cfg().routes.haiku === 'beta/deep-1', 'route set');
  r = await run(dir, {}, 'route', 'set', 'opus', 'nobody/x'); ok(r.code !== 0 && /No provider named/.test(r.out), 'a route to an unknown provider is refused');
  r = await run(dir, {}, 'compaction', 'local'); ok(cfg().compaction === 'local', 'compaction mode is saved');
  r = await run(dir, {}, 'compaction', 'weird'); ok(r.code !== 0, 'a wrong compaction mode is refused');
  r = await run(dir, {}, 'provider', 'default', 'beta'); ok(cfg().defaultProvider === 'beta', 'provider default');
  r = await run(dir, {}, 'provider', 'remove', 'beta'); ok(!cfg().providers.beta && cfg().defaultProvider === 'alpha' && !cfg().routes.haiku && !fs.existsSync(path.join(dir, 'nothing')), 'provider remove also drops its routes and fixes the default');
  r = await run(dir, {}, 'provider', 'remove', 'alpha'); ok(r.code !== 0 && /only provider/.test(r.out), 'the last provider cannot be removed');
  r = await run(dir, {}, 'settings', '--identity'); const cs = JSON.parse(fs.readFileSync(sp(dir), 'utf8'));
  ok(cs.env.ANTHROPIC_BASE_URL === 'http://127.0.0.1:39877' && cs.model === 'sonnet' && !cs.env.ANTHROPIC_DEFAULT_OPUS_MODEL && !cs.env.ANTHROPIC_MODEL, 'settings --identity: Claude Code keeps Claude\'s model names, the proxy routes decide', JSON.stringify(cs).slice(0, 200));
  r = await run(dir, {}, 'settings'); const cs2 = JSON.parse(fs.readFileSync(sp(dir), 'utf8'));
  ok(cs2.model === 'gpt-x' && cs2.env.ANTHROPIC_DEFAULT_SONNET_MODEL === 'gpt-x', 'settings (default) names the real model everywhere');

  console.log('Uninstall');
  fs.writeFileSync(sp(dir), JSON.stringify({ model: 'gpt-x', theme: 'dark', env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:39877', ANTHROPIC_AUTH_TOKEN: 'proxy-local', ANTHROPIC_MODEL: 'gpt-x', ANTHROPIC_DEFAULT_SONNET_MODEL: 'gpt-x', MY_OWN: '1' } }));
  r = await run(dir, {}, 'uninstall');
  const after = JSON.parse(fs.readFileSync(sp(dir), 'utf8'));
  ok(r.code === 0 && !after.env.ANTHROPIC_BASE_URL && !after.env.ANTHROPIC_AUTH_TOKEN && !after.env.ANTHROPIC_MODEL && !after.model && after.env.MY_OWN === '1' && after.theme === 'dark', 'uninstall points Claude Code back and keeps its other settings', r.out);
  ok(fs.readdirSync(path.dirname(sp(dir))).some((x) => x.startsWith('settings.json.backup-uninstall')), 'a backup of the Claude Code settings is made first');
  ok(!fs.existsSync(path.join(dir, 'cli.js')) && !fs.existsSync(path.join(dir, 'lib')) && !fs.existsSync(path.join(dir, 'claude-gpt-proxy.js')), 'the program files are removed');
  ok(fs.existsSync(cfgPath) && fs.existsSync(path.join(dir, 'keys')), 'your config and token files are kept');
  const dir2 = install(); fs.writeFileSync(path.join(dir2, 'proxy.config.json'), '{"providers":{"a":{"baseUrl":"https://a.example","model":"m","apiKey":"k"}}}'); fs.mkdirSync(path.join(dir2, 'keys')); fs.writeFileSync(path.join(dir2, 'keys', 'a.key'), 'secret');
  r = await run(dir2, {}, 'uninstall', '--purge'); ok(r.code === 0 && !fs.existsSync(path.join(dir2, 'proxy.config.json')) && !fs.existsSync(path.join(dir2, 'keys')), 'uninstall --purge also deletes config and tokens', r.out);
  const dir3 = install(); fs.writeFileSync(sp(dir3), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://api.anthropic.com' } }));
  r = await run(dir3, {}, 'uninstall'); ok(JSON.parse(fs.readFileSync(sp(dir3), 'utf8')).env.ANTHROPIC_BASE_URL === 'https://api.anthropic.com' && /left alone/.test(r.out), 'Claude Code settings that do not point at this proxy are left alone');
  for (const d of [dir, dir2, dir3]) try { fs.rmSync(installRoots.get(d), { recursive: true, force: true }); } catch (_) { /* ignore */ }
  console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
