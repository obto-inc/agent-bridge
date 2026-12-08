'use strict';

// DZ-B1 B1-6 — the daemon's side of the link to the OBTO Chrome extension.
//
//   OBTO extension (everyday Chrome) <-> Chrome Native Messaging (stdio)
//     <-> bin/obto-bridge-native-host.js <-> this Unix socket <-> daemon
//
// The socket lives in ~/.obto-bridge (mode 0600, only this user can connect);
// there is no TCP port. Multiple Chrome profiles can stay connected without
// kicking each other off: one profile is active for new runs, each run stays
// pinned to the profile where it started, and "active" messages switch focus.
// Messages are newline-delimited JSON:
//   daemon -> ext  {type:"cmd", id, action, args, grants, runId, timeoutMs}
//   ext -> daemon  {type:"res", id, ok, result?, error?, message?, site?}
//                  {type:"hello", version, browser}   on connect
//                  {type:"active", claim?}            window focused or tab shared
//                  {type:"stop"}                      Stop pressed in the extension

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const defaultSocketPath = () => {
  if (process.platform === 'win32') {
    let user = 'user';
    try { user = os.userInfo().username || 'user'; } catch (_) {}
    return '\\\\.\\pipe\\obto-bridge-ext-' + String(user).replace(/[^a-zA-Z0-9_-]/g, '_');
  }
  return path.join(os.homedir(), '.obto-bridge', 'ext.sock');
};
const isPipePath = (p) => String(p || '').startsWith('\\\\.\\pipe\\');
const LINE_MAX = 4 * 1024 * 1024;
const MAX_CLIENTS = 16;
const MAX_RUN_PINS = 50;

const createExtLink = (opts) => {
  const o = opts || {};
  const socketPath = o.socketPath || defaultSocketPath();
  const log = o.log || (() => {});
  let server = null;
  const clients = new Map(); // sock -> { hello: object|null }
  let active = null; // preferred sock for new runs
  const runClient = new Map(); // runId -> sock (keeps a run in the profile where its tabs live)
  let nextId = 1;
  const pending = new Map(); // id -> { sock, resolve, timer }
  const stopHandlers = [];

  const readyCount = () => {
    let n = 0;
    for (const c of clients.values()) if (c.hello) n += 1;
    return n;
  };

  const pickActive = () => {
    if (active && clients.has(active) && clients.get(active).hello) return active;
    active = null;
    for (const [s, c] of clients) if (c.hello) active = s;
    return active;
  };

  const pickFor = (runId) => {
    if (runId && runClient.has(runId)) {
      const s = runClient.get(runId);
      if (clients.has(s) && clients.get(s).hello) return s;
      runClient.delete(runId);
    }
    return pickActive();
  };

  const failFor = (sock, error) => {
    for (const [id, p] of pending) {
      if (sock && p.sock !== sock) continue;
      clearTimeout(p.timer);
      p.resolve({ ok: false, error });
      pending.delete(id);
    }
  };

  const onLine = (sock, line) => {
    let m;
    try { m = JSON.parse(line); } catch (_) { return; }
    if (!m || typeof m !== 'object') return;
    const entry = clients.get(sock);
    if (!entry) return;
    if (m.type === 'hello') {
      const first = !entry.hello;
      entry.hello = { version: String(m.version || '').slice(0, 40), browser: String(m.browser || '').slice(0, 80), at: new Date().toISOString() };
      if (!active || !clients.has(active) || m.active) active = sock;
      if (first) log('info', 'browser extension connected', Object.assign({}, entry.hello, { clients: readyCount() }));
      return;
    }
    if (m.type === 'active') {
      if (entry.hello) {
        active = sock;
        if (m.claim) runClient.clear();
      }
      return;
    }
    if (m.type === 'stop') {
      log('info', 'browser extension Stop');
      stopHandlers.forEach((fn) => { try { fn(); } catch (_) {} });
      return;
    }
    if (m.type === 'res' && pending.has(m.id)) {
      const p = pending.get(m.id);
      if (p.sock !== sock) return;
      pending.delete(m.id);
      clearTimeout(p.timer);
      const out = { ok: !!m.ok };
      if (m.ok) out.result = m.result || {};
      else { out.error = String(m.error || 'extension_failed').slice(0, 80); out.message = m.message ? String(m.message).slice(0, 500) : null; if (m.site) out.site = String(m.site).slice(0, 200); }
      p.resolve(out);
    }
  };

  const attach = (sock) => {
    if (clients.size >= MAX_CLIENTS) {
      for (const s of clients.keys()) {
        if (s !== active) { try { s.destroy(); } catch (_) {} break; }
      }
    }
    clients.set(sock, { hello: null });
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (chunk) => {
      buf += chunk;
      if (buf.length > LINE_MAX) { buf = ''; sock.destroy(); return; }
      let i;
      while ((i = buf.indexOf('\n')) !== -1) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line) onLine(sock, line); }
    });
    const gone = () => {
      const entry = clients.get(sock);
      if (!entry) return;
      clients.delete(sock);
      for (const [rid, s] of runClient) if (s === sock) runClient.delete(rid);
      if (active === sock) { active = null; pickActive(); }
      failFor(sock, 'extension_disconnected');
      if (entry.hello) log('info', 'browser extension disconnected', { remaining: readyCount() });
    };
    sock.on('close', gone);
    sock.on('error', gone);
  };

  const start = () => new Promise((resolve) => {
    if (server) return resolve(true);
    if (!isPipePath(socketPath)) {
      try { fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 }); } catch (_) {}
      try { fs.unlinkSync(socketPath); } catch (_) {}
    }
    const s = net.createServer(attach);
    s.on('error', (e) => { log('warn', 'extension socket error', { error: e && e.message }); resolve(false); });
    s.listen(socketPath, () => {
      if (!isPipePath(socketPath)) { try { fs.chmodSync(socketPath, 0o600); } catch (_) {} }
      server = s;
      resolve(true);
    });
  });

  const close = () => {
    failFor(null, 'extension_link_closed');
    for (const s of Array.from(clients.keys())) { try { s.destroy(); } catch (_) {} }
    clients.clear();
    runClient.clear();
    active = null;
    if (server) { try { server.close(); } catch (_) {} server = null; }
    if (!isPipePath(socketPath)) { try { fs.unlinkSync(socketPath); } catch (_) {} }
  };

  // Resolves with the extension's answer, or {ok:false,error} on timeout or disconnect.
  const request = (body, timeoutMs) => new Promise((resolve) => {
    const runId = body && body.runId ? String(body.runId) : null;
    const sock = pickFor(runId);
    if (!sock) return resolve({ ok: false, error: 'extension_not_connected' });
    if (runId) {
      runClient.set(runId, sock);
      while (runClient.size > MAX_RUN_PINS) runClient.delete(runClient.keys().next().value);
    }
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); resolve({ ok: false, error: 'extension_timeout' }); }, Math.max(1000, timeoutMs || 30000));
    pending.set(id, { sock, resolve, timer });
    sock.write(JSON.stringify(Object.assign({ type: 'cmd', id }, body)) + '\n');
  });

  return {
    start, close, request,
    connected: () => !!pickActive(),
    info: () => { const s = pickActive(); return s ? clients.get(s).hello : null; },
    clientCount: readyCount,
    onStop: (fn) => { stopHandlers.push(fn); },
    socketPath,
  };
};

module.exports = { createExtLink, defaultSocketPath };
