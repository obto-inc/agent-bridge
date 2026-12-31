'use strict';

// Loads daemon config from `~/.obto-bridge/config.json`, with env overrides.
// Env always wins so users can run the daemon non-interactively in CI / launchd
// without touching the config file.

const fs = require('fs');
const path = require('path');
const os = require('os');

const CONFIG_DIR = path.join(os.homedir(), '.obto-bridge');
const CONFIG_PATH = path.join(CONFIG_DIR, 'config.json');

const loadConfig = () => {
  let file = {};
  try {
    file = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (_) {
    // File missing/invalid — fall back to env-only.
  }

  const cfg = {
    baseUrl: process.env.BRIDGE_BASE_URL || file.baseUrl || 'https://agent-bridge.obto.co',
    originHost: process.env.BRIDGE_ORIGIN_HOST || file.originHost || 'agent-bridge.obto.co',
    accountId: process.env.BRIDGE_ACCOUNT_ID || file.accountId || '',
    apiToken: process.env.BRIDGE_API_TOKEN || file.apiToken || '',
    agentId: process.env.AGENT_ID || file.agentId || 'unnamed-agent',
    projectDir: path.resolve(
      process.env.BRIDGE_PROJECT_DIR || file.projectDir || process.cwd(),
    ),
    // Which coding agent the daemon drives: 'claude' (Claude Agent SDK) or
    // 'codex' (Codex SDK). Claude is the default and the more capable driver
    // (per-tool permission relay); Codex runs unattended in a fixed sandbox.
    agent: String(process.env.BRIDGE_AGENT || file.agent || 'claude')
      .trim()
      .toLowerCase(),
    // Codex-only: filesystem sandbox for unattended Codex sessions, since
    // Codex has no per-tool human relay. read-only | workspace-write |
    // danger-full-access. BRIDGE_ALLOW_ALL=1 forces danger-full-access.
    codexSandbox:
      process.env.BRIDGE_CODEX_SANDBOX || file.codexSandbox || 'workspace-write',
    // Optional / advanced
    relayPermissions: (process.env.BRIDGE_RELAY_PERMISSIONS === '1') || !!file.relayPermissions,
    allowAll: (process.env.BRIDGE_ALLOW_ALL === '1') || !!file.allowAll,
    relayTimeoutMs:
      parseInt(process.env.BRIDGE_RELAY_TIMEOUT_MS, 10) ||
      file.relayTimeoutMs ||
      600000,
    liveGuardDisabled: (process.env.BRIDGE_LIVE_GUARD_DISABLED === '1') || !!file.liveGuardDisabled,
    liveThresholdMs:
      parseInt(process.env.BRIDGE_LIVE_THRESHOLD_MS, 10) ||
      file.liveThresholdMs ||
      60000,
    // One Thread OT-7b — what the 30 s local-session scanner sends to the
    // bridge. 'metadata' (default): sessionId, project path, title,
    // timestamps and a ≤200-char last-message preview — NO transcript turns.
    // 'full': also the last ~10 turns (recentMessages), so adopted threads
    // show history before the first reply. Anything else → 'metadata'.
    // DZ-B1 B1-3 — browser control is off unless `obto-bridge browser enable` set it.
    browser: (process.env.BRIDGE_BROWSER === '1') || file.browser === true,
    // WT ticket handoffs between agents (handoff.js), off by default:
    // { enabled, claudeReviewer: "/abs/claude-review-wt.sh", worktreeRoots: [...], allowTests }
    handoff: file.handoff && typeof file.handoff === 'object' ? file.handoff : {},
    // DZ-B1 B1-4 — per-site grants: { "<site>": "read" | "act" } (obto-bridge browser allow).
    browserGrants: file.browserGrants && typeof file.browserGrants === 'object' ? file.browserGrants : {},
    // DZ-B1 B1-5 — site grants approved on a DevZone card are accepted unless turned off here.
    browserRemoteGrants: file.browserRemoteGrants !== false,
    // Optional local OBTO Computer Use daemon wiring (off by default).
    computerUse:
      process.env.BRIDGE_COMPUTER_USE === '0'
        ? false
        : (process.env.BRIDGE_COMPUTER_USE === '1') || file.computerUse === true,
    computerUseUrl:
      process.env.OBTO_CU_URL || file.computerUseUrl || 'http://127.0.0.1:47821',
    discovery: (() => {
      const v = String(process.env.BRIDGE_DISCOVERY || file.discovery || 'metadata').trim().toLowerCase();
      return v === 'full' ? 'full' : 'metadata';
    })(),
  };

  if (!cfg.apiToken) {
    throw new Error(
      'No apiToken configured. Set BRIDGE_API_TOKEN env or write to ' + CONFIG_PATH,
    );
  }

  return cfg;
};

// beta.36 — per-machine tokens: every authenticated request names its machine
// (X-Obto-Agent-Id), so the bridge can move a pre-beta.36 account-wide token
// into this machine's own row. Header values must be printable ASCII; an
// agentId outside that range is simply not sent.
const agentIdHeader = (agentId) => {
  const v = String(agentId || '').trim().slice(0, 120);
  return v && /^[\x20-\x7e]+$/.test(v) ? { 'X-Obto-Agent-Id': v } : {};
};

// Bearer + routing + machine headers for a bridge request.
const authHeaders = (cfg) => Object.assign(
  {
    'OBTO-ORIGIN-HOST': cfg.originHost,
    Authorization: 'Bearer ' + cfg.apiToken,
  },
  agentIdHeader(cfg.agentId),
);

// DZ-B1 B1-5 — persist one `always` site grant (approved on a DevZone card).
// Re-reads the file so a concurrent CLI edit is not lost; mode 0600.
const saveBrowserGrant = (site, level) => {
  let file = {};
  try { file = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch (_) { return false; }
  const g = file.browserGrants && typeof file.browserGrants === 'object' ? file.browserGrants : {};
  if (g[site] === 'act' && level === 'read') return true; // never downgrade
  g[site] = level;
  file.browserGrants = g;
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(file, null, 2) + '\n', { mode: 0o600 });
  return true;
};

module.exports = { loadConfig, authHeaders, agentIdHeader, saveBrowserGrant, CONFIG_DIR, CONFIG_PATH };
