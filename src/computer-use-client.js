'use strict';

// Shared loopback-only HTTP client for talking to OBTO Computer Use.app
// (127.0.0.1:47821) from @obtoai/agent-bridge.
//
// Security invariants:
//   - Refuses any non-loopback OBTO_CU_URL (C5) so Bearer tokens never leave host.
//   - Uses per-client token files under ~/.obto-computer-use/tokens/<clientId>.token
//     so LLM sessions ('devzone-bridge') never hold grant-management credentials
//     ('devzone-bridge-control') (C3).
//   - Attaches a unique request_id on mutating calls and warns against blind retry
//     on timeout (B6).

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { CONFIG_PATH } = require('./config');

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

const validateLoopbackUrl = (rawUrl) => {
  let parsed;
  try {
    parsed = new URL(rawUrl || 'http://127.0.0.1:47821');
  } catch (_) {
    throw new Error('Invalid OBTO_CU_URL: ' + String(rawUrl));
  }
  if (parsed.protocol !== 'http:') {
    throw new Error('OBTO_CU_URL must use http:// on loopback (got ' + parsed.protocol + ')');
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error('Security block: OBTO_CU_URL host "' + parsed.hostname + '" is not loopback.');
  }
  return parsed.origin;
};

const readConfigFile = (configPath) => {
  try {
    return JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (_) {
    return {};
  }
};

const isComputerUseEnabled = ({ env = process.env, configPath = CONFIG_PATH } = {}) => {
  if (env.BRIDGE_COMPUTER_USE === '0') return false;
  if (env.BRIDGE_COMPUTER_USE === '1') return true;
  const file = readConfigFile(configPath);
  return file.computerUse === true;
};

const resolveDaemonUrl = ({ env = process.env, configPath = CONFIG_PATH } = {}) => {
  const file = readConfigFile(configPath);
  return validateLoopbackUrl(env.OBTO_CU_URL || file.computerUseUrl || 'http://127.0.0.1:47821');
};

const resolveClientTokenPath = (clientId, { env = process.env, baseDir } = {}) => {
  const root = baseDir || env.OBTO_CU_HOME || path.join(os.homedir(), '.obto-computer-use');
  const safe = String(clientId || '').replace(/[^a-zA-Z0-9._-]/g, '');
  if (!safe) return '';
  return path.join(root, 'tokens', safe + '.token');
};

const loadClientToken = (clientId, opts = {}) => {
  const tokPath = opts.tokenPath || resolveClientTokenPath(clientId, opts);
  if (!tokPath) return '';
  try {
    return fs.readFileSync(tokPath, 'utf8').trim();
  } catch (_) {
    return '';
  }
};

const probeDaemonHealth = async ({ url, timeoutMs = 1000, env = process.env, configPath = CONFIG_PATH } = {}) => {
  let origin;
  try {
    origin = url ? validateLoopbackUrl(url) : resolveDaemonUrl({ env, configPath });
  } catch (e) {
    return { ok: false, reachable: false, error: e.message };
  }
  try {
    const res = await fetch(origin + '/health', {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { ok: false, reachable: true, status: res.status };
    const data = await res.json();
    return {
      ok: data && data.ok === true,
      reachable: true,
      mode: (data && data.mode) || 'unknown',
      version: (data && data.version) || 'unknown',
    };
  } catch (e) {
    return { ok: false, reachable: false, error: e && e.message ? e.message : String(e) };
  }
};

const callDaemon = async ({
  urlPath,
  method = 'POST',
  body = null,
  clientId = 'devzone-bridge',
  url,
  tokenPath,
  baseDir,
  env = process.env,
  configPath = CONFIG_PATH,
  timeoutMs = 30000,
  idempotent = false,
} = {}) => {
  let origin;
  try {
    origin = url ? validateLoopbackUrl(url) : resolveDaemonUrl({ env, configPath });
  } catch (e) {
    return { ok: false, error_code: 'non_loopback_url', error: e.message };
  }

  const token = loadClientToken(clientId, { tokenPath, baseDir, env });
  if (!token) {
    return {
      ok: false,
      error_code: 'missing_token',
      error: 'OBTO Computer Use token not found for client "' + clientId + '". Launch /Applications/OBTO Computer Use.app first.',
    };
  }

  const payload = body && idempotent && !body.request_id
    ? Object.assign({}, body, { request_id: crypto.randomUUID() })
    : body;

  try {
    const res = await fetch(origin + urlPath, {
      method,
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
      },
      body: payload ? JSON.stringify(payload) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    return await res.json();
  } catch (e) {
    if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
      return {
        ok: false,
        timeout: true,
        error_code: 'timeout_outcome_unknown',
        error: 'Outcome unknown: request timed out after ' + timeoutMs + 'ms while the daemon may still be acting. Take a screenshot to inspect state; do NOT blindly retry.',
      };
    }
    return {
      ok: false,
      error_code: 'daemon_unreachable',
      error: 'Could not reach OBTO Computer Use daemon at ' + origin + ' (' + (e && e.message ? e.message : String(e)) + ').',
    };
  }
};

module.exports = {
  validateLoopbackUrl,
  isComputerUseEnabled,
  resolveDaemonUrl,
  resolveClientTokenPath,
  loadClientToken,
  probeDaemonHealth,
  callDaemon,
};
