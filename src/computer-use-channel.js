'use strict';

// Direct non-LLM control channel for OBTO Computer Use (Q2, C1, C2).
//
// Strictly limited to four control actions:
//   - status        : daemon health + policy + active timed session grants
//   - pause         : immediately engage Pause on the daemon (Resume stays local-only!)
//   - grant         : issue a timed SessionGrant for `devzone-bridge` on a locally approved app
//   - revoke_grants : immediately revoke active SessionGrants
//
// No click/type/screenshot runs over this channel outside an agent turn, and
// Resume is deliberately NOT supported remotely.

const {
  probeDaemonHealth,
  callDaemon,
} = require('./computer-use-client');

const CONTROL_ACTIONS = new Set(['status', 'pause', 'grant', 'revoke_grants']);
const SEEN_MAX = 500;
const MAX_FUTURE_EXPIRY_MS = 5 * 60 * 1000;

const createComputerUseChannel = ({ getConfig, postResult, log, version, clientOpts = {} }) => {
  const seen = new Map();

  const remember = (id) => {
    seen.set(id, Date.now());
    while (seen.size > SEEN_MAX) seen.delete(seen.keys().next().value);
  };

  const handle = async (rawData) => {
    const startedAt = Date.now();
    let cmd;
    try {
      cmd = typeof rawData === 'string' ? JSON.parse(rawData) : rawData;
    } catch (_) {
      if (log) log('warn', 'computer_use.cmd unparseable');
      return null;
    }

    const cmdId = String((cmd && cmd.cmdId) || '').trim();
    if (!/^[A-Za-z0-9_-]{8,80}$/.test(cmdId)) {
      if (log) log('warn', 'computer_use.cmd invalid cmdId');
      return null;
    }
    if (seen.has(cmdId)) {
      if (log) log('event', 'computer_use.cmd replay dropped', { cmdId });
      return null;
    }
    remember(cmdId);

    const cfg = getConfig();
    const reply = async (ok, fields) => {
      const body = Object.assign(
        { cmdId, agentId: cfg.agentId, ok, tookMs: Date.now() - startedAt, daemonVersion: version },
        fields,
      );
      if (typeof postResult === 'function') {
        try { await postResult(body); } catch (e) {
          if (log) log('warn', 'computer_use result post threw', { cmdId, error: e && e.message });
        }
      }
      return body;
    };

    if (!cfg || !cfg.computerUse) {
      return reply(false, { error: 'computer_use_disabled' });
    }
    // Require exact machine match — missing agentId is refused (R3, matches browser-channel.js)
    const targetMachine = String(cmd.agentId || '').trim();
    if (!targetMachine || targetMachine !== cfg.agentId) {
      return reply(false, { error: 'wrong_machine' });
    }

    // Require valid, non-expired expiresAt within ceiling (R3, matches browser-channel.js)
    const now = Date.now();
    const exp = cmd.expiresAt ? Date.parse(cmd.expiresAt) : NaN;
    if (!Number.isFinite(exp) || exp < now) {
      return reply(false, { error: 'expired' });
    }
    if (exp > now + MAX_FUTURE_EXPIRY_MS) {
      return reply(false, { error: 'expiry_too_far' });
    }

    const action = String(cmd.action || '').trim();
    if (!CONTROL_ACTIONS.has(action)) {
      return reply(false, { error: 'action_not_allowed', action });
    }

    const args = (cmd.args && typeof cmd.args === 'object') ? cmd.args : {};

    if (action === 'status') {
      const health = await probeDaemonHealth(clientOpts);
      if (!health.ok) return reply(false, { error: 'daemon_unreachable', health });
      const policy = await callDaemon(Object.assign({
        urlPath: '/policy', method: 'GET', clientId: 'devzone-bridge-control', timeoutMs: 3000,
      }, clientOpts));
      return reply(Boolean(policy && policy.ok), { health, policy: policy && policy.policy });
    }

    if (action === 'pause') {
      const res = await callDaemon(Object.assign({
        urlPath: '/pause', method: 'POST', clientId: 'devzone-bridge-control', body: {}, timeoutMs: 3000,
      }, clientOpts));
      return reply(Boolean(res && res.ok), { result: res });
    }

    if (action === 'grant') {
      const app = String(args.app || '').trim();
      const threadId = String(args.thread_id || '').trim();
      if (!app) return reply(false, { error: 'missing_app' });
      if (!threadId) return reply(false, { error: 'missing_thread_id' });
      const mode = args.mode === 'read_write' ? 'read_write' : 'read_only';
      const ttlSeconds = Math.max(30, Math.min(1800, Number(args.ttl_seconds || 600)));
      const res = await callDaemon(Object.assign({
        urlPath: '/grant',
        method: 'POST',
        clientId: 'devzone-bridge-control',
        body: {
          client_id: 'devzone-bridge',
          app,
          bundle_id: args.bundle_id || '',
          mode,
          ttl_seconds: ttlSeconds,
          granted_by: String(args.granted_by || 'devzone-human'),
          thread_id: threadId,
        },
        timeoutMs: 3000,
      }, clientOpts));
      return reply(Boolean(res && res.ok), { result: res });
    }

    if (action === 'revoke_grants') {
      const res = await callDaemon(Object.assign({
        urlPath: '/revoke-grants',
        method: 'POST',
        clientId: 'devzone-bridge-control',
        body: { id: args.id || '', client_id: 'devzone-bridge' },
        timeoutMs: 3000,
      }, clientOpts));
      return reply(Boolean(res && res.ok), { result: res });
    }

    return reply(false, { error: 'action_not_allowed' });
  };

  return { handle };
};

module.exports = { CONTROL_ACTIONS, createComputerUseChannel };
