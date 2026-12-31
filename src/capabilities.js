'use strict';

// Phase 2b — what this machine can drive.
//
// `claude` and `opencode` are bundled SDKs (declared in package.json) and
// self-contained. `codex` probes PATH. `browser` is opt-in via config.
// `computer_use` is opt-in AND requires a live 1s /health probe + per-client
// token (C4) via detectAsync(), refreshed on every SSE reconnect.

const { spawnSync } = require('child_process');
const {
  isComputerUseEnabled,
  loadClientToken,
  probeDaemonHealth,
} = require('./computer-use-client');

const onPath = (cmd) => {
  try {
    const tool = process.platform === 'win32' ? 'where' : 'which';
    const r = spawnSync(tool, [cmd], { stdio: 'ignore' });
    return r.status === 0;
  } catch (_) {
    return false;
  }
};

const detect = (cfg) => {
  const out = ['claude', 'opencode']; // bundled SDKs; always advertised
  if (onPath('codex')) out.push('codex');
  // DZ-B1 B1-3 — only after `obto-bridge browser enable` on this machine.
  if (cfg && cfg.browser) out.push('browser');
  return out;
};

// Live capability probe for daemon connect/reconnect (C4): advertises
// `computer_use` ONLY when enabled, the per-client token exists, AND the
// local OBTO Computer Use.app daemon answers /health within 1s.
const detectAsync = async (cfg, opts = {}) => {
  const out = detect(cfg);
  const enabled = cfg ? cfg.computerUse === true : isComputerUseEnabled(opts);
  if (!enabled) return out;
  const hasToken = Boolean(loadClientToken('devzone-bridge', opts));
  if (!hasToken) return out;
  const probeFn = opts.probeHealth || probeDaemonHealth;
  const health = await probeFn(Object.assign({ timeoutMs: 1000, url: cfg && cfg.computerUseUrl }, opts));
  if (health && health.ok) {
    out.push('computer_use');
  }
  return out;
};

module.exports = { detect, detectAsync, onPath };
