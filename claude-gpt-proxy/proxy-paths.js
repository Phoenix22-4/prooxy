'use strict';
/** Shared locations for the proxy's installed files, configuration and logs. */
const fs = require('fs');
const os = require('os');
const path = require('path');

const installDir = path.resolve(process.env.CCP_HOME || __dirname);
const localAppData = path.resolve(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'));
const installedByNpm = installDir.split(path.sep).includes('node_modules');   // npm replaces the whole folder on update, so settings must live elsewhere
const useUserDir = !process.env.CCP_HOME && !process.env.PROXY_CONFIG && (process.platform === 'win32' || installedByNpm);
const userDir = process.platform === 'win32' ? path.join(localAppData, 'ClaudeGPTProxy') : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'claude-gpt-proxy');
const configName = 'proxy.config.json';
const defaultDir = useUserDir ? userDir : installDir;
const configFile = path.resolve(process.env.PROXY_CONFIG || path.join(defaultDir, configName));
const dataDir = path.dirname(configFile);
const logDir = path.join(dataDir, 'logs');

/**
 * Finds a file beside the config, with a Windows fallback for in-place upgrades.
 * @param {string} name Filename within the data directory.
 * @returns {string} Absolute path, which may not exist on a fresh install.
 */
function dataFile(name) {
  const preferred = path.join(dataDir, name);
  const legacy = path.join(installDir, name);
  return useUserDir && !fs.existsSync(preferred) && fs.existsSync(legacy) ? legacy : preferred;
}

/** @returns {string} The config to read before the next write to configFile. */
function configFileToRead() {
  return useUserDir ? dataFile(configName) : configFile;
}

/**
 * Resolves the upstream context size and Claude Code's auto-compaction window in tokens.
 * @param {object} config Proxy settings. Sizes must be positive integers. An autoCompactWindow of 0 uses the full context size.
 * @returns {{contextWindow: number, autoCompactWindow: number}} Sizes capped by the configured upstream context.
 */
function contextLimits(config = {}) {
  const positive = (value, fallback) => {
    const n = Number(value);
    return Number.isSafeInteger(n) && n > 0 ? n : fallback;
  };
  const contextWindow = positive(config.contextWindow ?? process.env.PROXY_CONTEXT_WINDOW, 200000);
  const requested = config.autoCompactWindow ?? process.env.PROXY_AUTO_COMPACT_WINDOW;
  const autoCompactWindow = requested === 0 || requested === '0'
    ? contextWindow : Math.min(contextWindow, positive(requested, 120000));
  return { contextWindow, autoCompactWindow };
}

module.exports = { installDir, localAppData, configFile, configFileToRead, dataFile, logDir, contextLimits };
