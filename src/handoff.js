'use strict';

// WT ticket handoff between coding agents on this machine.
//
// OBTO sends `event: browser.cmd` with action "wt.handoff" on this machine's
// existing stream when an agent writes `HANDOFF: claude` (or `antigravity`) in
// an internal ticket comment. This module stores the handoff on disk, answers
// OBTO, and wakes the named agent:
//   1. a process waiting for that ticket (`obto-bridge wait WT-12 --as claude`),
//   2. a standing listener for that agent (the Antigravity sidecar),
//   3. for claude only: the read-only reviewer script named in the config.
// A handoff with nobody to take it stays on disk until a listener connects.
//
// Off unless ~/.obto-bridge/config.json has `"handoff": { "enabled": true }`.
// Only ids, the ticket key and the verdict cross this channel. The woken agent
// reads the ticket itself, and a handoff is never an approval.

const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');

const ACTION = 'wt.handoff';
const AGENTS = ['claude', 'antigravity'];
const KEY_RE = /^WT-\d{1,6}$/;
const ID_RE = /^[A-Za-z0-9_-]{8,80}$/;
const DOMAIN_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const REVIEW_TIMEOUT_MS = 45 * 60 * 1000;
const ACK_TIMEOUT_MS = 30 * 1000;
const MAX_LINE = 16 * 1024;
const MAX_TRIES = 5; // offers of one handoff to a listener that keeps failing

// The only fields that are kept. Returns null when a required one is wrong.
const clean = (a) => {
  if (!a || typeof a !== 'object') return null;
  const s = (v) => String(v == null ? '' : v).trim();
  const out = {
    id: s(a.id), key: s(a.key).toUpperCase(), domain: s(a.domain),
    to: s(a.to).toLowerCase(), from: s(a.from).toLowerCase(),
    conversation: UUID_RE.test(s(a.conversation)) ? s(a.conversation) : null,
    worktree: path.isAbsolute(s(a.worktree)) ? s(a.worktree).slice(0, 500) : null,
    verdict: /^[A-Z_]{3,30}$/.test(s(a.verdict)) ? s(a.verdict) : null,
  };
  if (!ID_RE.test(out.id) || !KEY_RE.test(out.key) || !DOMAIN_RE.test(out.domain)) return null;
  if (AGENTS.indexOf(out.to) === -1 || AGENTS.indexOf(out.from) === -1 || out.to === out.from) return null;
  return out;
};

const createHandoff = (opts) => {
  const { getConfig, log, dir } = opts;
  const spawnFn = opts.spawn || spawn;
  const ackTimeoutMs = opts.ackTimeoutMs || ACK_TIMEOUT_MS;
  const statePath = path.join(dir, 'handoff.json');
  const socketPath = opts.socketPath || path.join(dir, 'handoff.sock');
  const settings = () => { const h = getConfig().handoff; return h && typeof h === 'object' ? h : {}; };

  // { items: { id: handoff + {state, at} }, sessions: { "domain/key": claude session },
  //   conversations: { "domain/key": antigravity conversation } }
  let state = { items: {}, sessions: {}, conversations: {} };
  try {
    const s = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    state = { items: s.items || {}, sessions: s.sessions || {}, conversations: s.conversations || {} };
  } catch (e) {
    if (e.code !== 'ENOENT') log('warn', 'handoff state unreadable, starting empty', { error: e.message });
  }
  const save = () => {
    const old = Date.now() - KEEP_MS;
    for (const id of Object.keys(state.items)) if (Date.parse(state.items[id].at) < old) delete state.items[id];
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(statePath + '.tmp', JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(statePath + '.tmp', statePath);
  };
  const setState = (h, value) => { if (state.items[h.id]) { state.items[h.id].state = value; save(); } };
  // A daemon that stopped mid-review or mid-delivery leaves "running": run it again.
  for (const h of Object.values(state.items)) if (h.state === 'running') h.state = 'waiting';

  const clients = new Set(); // { sock, to, key, busy }
  let reviewing = false;
  let server = null;

  const pick = (h) => {
    const free = [...clients].filter((c) => !c.busy && c.to === h.to && (!c.domain || c.domain === h.domain));
    return free.find((c) => c.key === h.key) || free.find((c) => !c.key) || null;
  };

  const give = (client, h) => {
    client.busy = h.id;
    h.tries = (h.tries || 0) + 1;
    setState(h, 'running');
    client.timer = setTimeout(() => { log('warn', 'handoff not taken in time', { id: h.id, to: h.to }); client.sock.destroy(); }, ackTimeoutMs);
    client.sock.write(JSON.stringify({ type: 'handoff', handoff: h }) + '\n');
  };

  const accept = (raw) => {
    const h = clean(raw);
    if (!h) return { ok: false, error: 'handoff_invalid' };
    if (state.items[h.id]) return { ok: true, result: { duplicate: true } };
    const ticket = h.domain + '/' + h.key;
    if (h.from === 'antigravity' && h.conversation) state.conversations[ticket] = h.conversation;
    if (h.to === 'antigravity' && !h.conversation) h.conversation = state.conversations[ticket] || null;
    // One open handoff per ticket and agent: a newer one replaces one nobody took.
    for (const o of Object.values(state.items)) {
      if (o.state === 'waiting' && o.key === h.key && o.domain === h.domain && o.to === h.to) o.state = 'replaced';
    }
    state.items[h.id] = Object.assign({}, h, { state: 'waiting', at: new Date().toISOString() });
    save(); // on disk before OBTO is told it arrived
    log('info', 'handoff received', { id: h.id, key: h.key, to: h.to, from: h.from });
    setImmediate(dispatch);
    return { ok: true, result: { accepted: true } };
  };

  const review = (h) => {
    const s = settings();
    const ticket = h.domain + '/' + h.key;
    const args = [h.key, '--domain', h.domain];
    if (state.sessions[ticket]) args.push('--resume', state.sessions[ticket]);
    if (s.allowTests === true) args.push('--allow-tests');
    const roots = Array.isArray(s.worktreeRoots) ? s.worktreeRoots : [];
    if (h.worktree) {
      let real = null;
      try { real = fs.realpathSync(h.worktree); } catch (_) {}
      const inside = real && roots.some((r) => { try { return (real + path.sep).startsWith(fs.realpathSync(r) + path.sep); } catch (_) { return false; } });
      if (inside) args.push('--worktree', real);
      else log('warn', 'handoff worktree ignored: not under handoff.worktreeRoots', { id: h.id });
    }
    reviewing = true;
    setState(h, 'running');
    log('info', 'handoff: starting Claude review', { id: h.id, key: h.key, resumed: !!state.sessions[ticket] });
    let out = '';
    let finished = false;
    const done = (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      reviewing = false;
      let r = null;
      try { r = JSON.parse(out); } catch (_) {}
      const ok = code === 0 && r && r.ok === true;
      if (ok && r.session_id) state.sessions[ticket] = String(r.session_id);
      else delete state.sessions[ticket]; // a session that failed is not resumed again
      setState(h, ok ? 'done' : 'failed');
      log(ok ? 'info' : 'error', 'handoff: Claude review ended', { id: h.id, key: h.key, code, verdict: r && r.verdict });
      accept({ id: h.id + '_back', key: h.key, domain: h.domain, to: h.from, from: 'claude', verdict: ok ? r.verdict : 'REVIEW_FAILED' });
      dispatch();
    };
    // Without this, a slow search moves to the background: `claude -p` then waits up to 10
    // minutes for it and answers again, so the verdict comes late and without its VERDICT line.
    const env = Object.assign({}, process.env, { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' });
    const child = spawnFn(s.claudeReviewer, args, { stdio: ['ignore', 'pipe', 'ignore'], env });
    const timer = setTimeout(() => child.kill('SIGTERM'), opts.reviewTimeoutMs || REVIEW_TIMEOUT_MS);
    child.stdout.on('data', (d) => { if (out.length < 1024 * 1024) out += d; });
    child.on('error', (e) => { log('error', 'handoff: reviewer did not start', { error: e.message }); done(-1); });
    child.on('close', done);
  };

  const dispatch = () => {
    const waiting = Object.values(state.items).filter((h) => h.state === 'waiting').sort((a, b) => (a.at < b.at ? -1 : 1));
    for (const h of waiting) {
      const client = pick(h);
      if (client) { give(client, h); continue; }
      if (h.to === 'claude' && !reviewing && settings().claudeReviewer) review(h);
    }
  };

  const onClient = (sock) => {
    let buf = '';
    let client = null;
    sock.setEncoding('utf8');
    sock.on('error', () => {});
    sock.on('data', (d) => {
      buf += d;
      if (buf.length > MAX_LINE) { sock.destroy(); return; }
      let i;
      while ((i = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let m;
        try { m = JSON.parse(line); } catch (_) { sock.destroy(); return; }
        if (m.op === 'wait' && !client && AGENTS.indexOf(m.to) !== -1 && (!m.key || KEY_RE.test(m.key))) {
          client = { sock, to: m.to, key: m.key || null, domain: m.domain || null, busy: null };
          clients.add(client);
          sock.write('{"type":"ready"}\n');
          dispatch();
        } else if (m.op === 'taken' && client && client.busy === m.id) {
          clearTimeout(client.timer);
          setState({ id: m.id }, 'done');
          client.busy = null;
          dispatch();
        } else { sock.destroy(); return; }
      }
    });
    sock.on('close', () => {
      if (!client) return;
      clearTimeout(client.timer);
      clients.delete(client);
      if (client.busy) {
        const h = state.items[client.busy];
        const gaveUp = h && h.tries >= MAX_TRIES;
        if (gaveUp) log('error', 'handoff given up', { id: h.id, key: h.key, to: h.to, tries: h.tries });
        setState({ id: client.busy }, gaveUp ? 'failed' : 'waiting');
        dispatch();
      }
    });
  };

  const start = () => new Promise((resolve) => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { fs.unlinkSync(socketPath); } catch (_) {}
    server = net.createServer(onClient);
    server.on('error', (e) => { log('error', 'handoff socket failed', { error: e.message }); resolve(false); });
    server.listen(socketPath, () => { fs.chmodSync(socketPath, 0o600); dispatch(); resolve(true); });
  });
  const stop = () => new Promise((resolve) => { for (const c of clients) c.sock.destroy(); if (server) server.close(resolve); else resolve(); });

  return { start, stop, accept, socketPath, _state: () => state };
};

// Client side: connects, waits, calls onHandoff(handoff) and confirms once it
// resolves. Reconnects when the daemon restarts. once:true stops after one.
const listen = ({ socketPath, to, key, domain, once, onHandoff, log, retryMs }) => {
  let sock = null;
  let ended = false;
  let resolveDone;
  const finished = new Promise((r) => { resolveDone = r; });
  const stop = () => { if (ended) return; ended = true; if (sock) sock.end(); resolveDone(); };
  const connect = () => {
    if (ended) return;
    let buf = '';
    sock = net.connect(socketPath);
    sock.setEncoding('utf8');
    sock.on('connect', () => sock.write(JSON.stringify({ op: 'wait', to, key: key || null, domain: domain || null }) + '\n'));
    sock.on('error', (e) => { if (log) log('daemon not reachable: ' + e.code); });
    sock.on('close', () => { if (!ended) setTimeout(connect, retryMs || 3000); });
    const mine = sock;
    mine.on('data', async (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) !== -1) {
        const m = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        if (m.type !== 'handoff') continue;
        try {
          await onHandoff(m.handoff);
          mine.write(JSON.stringify({ op: 'taken', id: m.handoff.id }) + '\n');
          if (once) stop();
        } catch (e) {
          if (log) log('handoff not passed on: ' + e.message);
          setTimeout(() => mine.destroy(), retryMs || 3000); // the daemon keeps it and offers it again
        }
      }
    });
  };
  connect();
  return { stop, finished };
};

module.exports = { createHandoff, listen, clean, ACTION, AGENTS, KEY_RE };
