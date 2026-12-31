'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const {
  validateLoopbackUrl,
  isComputerUseEnabled,
  loadClientToken,
  probeDaemonHealth,
  callDaemon,
} = require('../src/computer-use-client');
const {
  COMPUTER_USE_AUTO_ALLOWED_TOOLS,
  COMPUTER_USE_READ_GRANT_TOOLS,
  COMPUTER_USE_WRITE_TOOLS,
  DISALLOWED_USER_COMPUTER_USE_TOOLS,
  canAttachComputerUse,
  buildComputerUseMcpServer,
} = require('../src/computer-use-mcp');
const { createComputerUseChannel } = require('../src/computer-use-channel');
const { detectAsync } = require('../src/capabilities');
const claudeDriver = require('../src/claude-driver');

const mkTempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'obto-cu-bridge-test-'));

test('C5: validateLoopbackUrl refuses non-loopback hosts and non-http schemes', () => {
  assert.equal(validateLoopbackUrl('http://127.0.0.1:47821/path'), 'http://127.0.0.1:47821');
  assert.equal(validateLoopbackUrl('http://localhost:47821'), 'http://localhost:47821');
  assert.equal(validateLoopbackUrl('http://[::1]:47821'), 'http://[::1]:47821');
  assert.throws(() => validateLoopbackUrl('http://evil.example:47821'), /not loopback/);
  assert.throws(() => validateLoopbackUrl('http://192.168.1.5:47821'), /not loopback/);
  assert.throws(() => validateLoopbackUrl('https://127.0.0.1:47821'), /http:\/\//);
});

test('C3/C5: computer-use MCP is fail-closed without flag and per-client token', async () => {
  const dir = mkTempDir();
  const cfgPath = path.join(dir, 'config.json');
  const cuHome = path.join(dir, 'cu-home');
  fs.mkdirSync(path.join(cuHome, 'tokens'), { recursive: true });
  fs.writeFileSync(cfgPath, JSON.stringify({ apiToken: 'dummy' }));

  assert.equal(isComputerUseEnabled({ env: {}, configPath: cfgPath }), false);
  assert.equal(canAttachComputerUse({ env: {}, configPath: cfgPath, baseDir: cuHome }), false);

  // Enabled in config, but missing devzone-bridge.token -> still false
  fs.writeFileSync(cfgPath, JSON.stringify({ computerUse: true }));
  assert.equal(canAttachComputerUse({ env: {}, configPath: cfgPath, baseDir: cuHome }), false);

  // Provision devzone-bridge.token -> attaches in-process SDK MCP server
  fs.writeFileSync(path.join(cuHome, 'tokens', 'devzone-bridge.token'), 'a'.repeat(64));
  assert.equal(canAttachComputerUse({ env: {}, configPath: cfgPath, baseDir: cuHome }), true);
  assert.equal(loadClientToken('devzone-bridge', { baseDir: cuHome }), 'a'.repeat(64));

  const srv = await buildComputerUseMcpServer({ clientOpts: { env: {}, configPath: cfgPath, baseDir: cuHome } });
  assert.ok(srv && srv.type === 'sdk' && srv.name === 'obto_computer_use');

  // BRIDGE_COMPUTER_USE=0 overrides config true
  assert.equal(canAttachComputerUse({ env: { BRIDGE_COMPUTER_USE: '0' }, configPath: cfgPath, baseDir: cuHome }), false);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('C2: ALLOWED_TOOLS gates screenshot, get_ui_tree, AND all write tools; user server disallowed', () => {
  const allowed = claudeDriver._internal.ALLOWED_TOOLS;
  for (const t of COMPUTER_USE_AUTO_ALLOWED_TOOLS) {
    assert.equal(allowed.has(t), true, `expected metadata/stop tool ${t} auto-allowed`);
  }
  for (const t of COMPUTER_USE_READ_GRANT_TOOLS) {
    assert.equal(allowed.has(t), false, `read tool ${t} must NOT be auto-allowed remotely (C2)`);
  }
  for (const t of COMPUTER_USE_WRITE_TOOLS) {
    assert.equal(allowed.has(t), false, `write tool ${t} must NOT be auto-allowed`);
  }
  assert.ok(DISALLOWED_USER_COMPUTER_USE_TOOLS.includes('mcp__obto-computer-use__*'));
});

test('C4: capabilities.detectAsync advertises computer_use only when enabled + token + live /health', async (t) => {
  const dir = mkTempDir();
  const cuHome = path.join(dir, 'cu-home');
  fs.mkdirSync(path.join(cuHome, 'tokens'), { recursive: true });
  fs.writeFileSync(path.join(cuHome, 'tokens', 'devzone-bridge.token'), 'b'.repeat(64));

  const mock = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/health') res.end(JSON.stringify({ ok: true, mode: 'active', version: '1.2.0' }));
    else res.end(JSON.stringify({ ok: false }));
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  const { port } = mock.address();
  t.after(() => {
    mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Disabled -> not advertised
  const off = await detectAsync({ computerUse: false, computerUseUrl: `http://127.0.0.1:${port}` }, { baseDir: cuHome });
  assert.equal(off.includes('computer_use'), false);

  // Enabled + live health -> advertised
  const on = await detectAsync({ computerUse: true, computerUseUrl: `http://127.0.0.1:${port}` }, { baseDir: cuHome });
  assert.equal(on.includes('computer_use'), true);

  // Enabled + dead port -> NOT advertised
  const dead = await detectAsync({ computerUse: true, computerUseUrl: 'http://127.0.0.1:1' }, { baseDir: cuHome, timeoutMs: 200 });
  assert.equal(dead.includes('computer_use'), false);
});

test('Q2: direct computer-use control channel allows status/pause/grant/revoke_grants and blocks click/replay/expired', async (t) => {
  const dir = mkTempDir();
  const cuHome = path.join(dir, 'cu-home');
  fs.mkdirSync(path.join(cuHome, 'tokens'), { recursive: true });
  const ctrlToken = 'c'.repeat(64);
  fs.writeFileSync(path.join(cuHome, 'tokens', 'devzone-bridge-control.token'), ctrlToken);

  const hits = [];
  const mock = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      hits.push({ url: req.url, auth: req.headers.authorization, body });
      if (req.url === '/health') return res.end(JSON.stringify({ ok: true, mode: 'active', version: '1.2.0' }));
      if (req.headers.authorization !== 'Bearer ' + ctrlToken) {
        res.statusCode = 401;
        return res.end(JSON.stringify({ ok: false }));
      }
      if (req.url === '/policy') return res.end(JSON.stringify({ ok: true, policy: { mode: 'active' } }));
      if (req.url === '/pause') return res.end(JSON.stringify({ ok: true, mode: 'paused' }));
      if (req.url === '/grant') return res.end(JSON.stringify({ ok: true, grant: { id: 'grant-1' } }));
      if (req.url === '/revoke-grants') return res.end(JSON.stringify({ ok: true, revoked: 1 }));
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false }));
    });
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  const { port } = mock.address();
  t.after(() => {
    mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const posted = [];
  const channel = createComputerUseChannel({
    getConfig: () => ({ computerUse: true, agentId: 'mac-1' }),
    postResult: async (r) => { posted.push(r); return { ok: true }; },
    version: 'test',
    clientOpts: { url: `http://127.0.0.1:${port}`, baseDir: cuHome },
  });

  // Disallowed action (click) is refused
  const badAction = await channel.handle(JSON.stringify({ cmdId: 'cmd_click_0001', agentId: 'mac-1', action: 'click' }));
  assert.equal(badAction.ok, false);
  assert.equal(badAction.error, 'action_not_allowed');

  // Expired command refused
  const exp = await channel.handle(JSON.stringify({ cmdId: 'cmd_exp_000001', agentId: 'mac-1', action: 'status', expiresAt: '2020-01-01T00:00:00Z' }));
  assert.equal(exp.ok, false);
  assert.equal(exp.error, 'expired');

  // Wrong machine refused
  const wrong = await channel.handle(JSON.stringify({ cmdId: 'cmd_mac_000001', agentId: 'other-mac', action: 'status' }));
  assert.equal(wrong.ok, false);
  assert.equal(wrong.error, 'wrong_machine');

  // Valid status, grant, pause, revoke_grants succeed using devzone-bridge-control token
  const st = await channel.handle(JSON.stringify({ cmdId: 'cmd_status_001', agentId: 'mac-1', action: 'status' }));
  assert.equal(st.ok, true);
  assert.equal(st.health.mode, 'active');

  // Replayed cmdId dropped (returns null)
  const replay = await channel.handle(JSON.stringify({ cmdId: 'cmd_status_001', agentId: 'mac-1', action: 'status' }));
  assert.equal(replay, null);

  const gr = await channel.handle(JSON.stringify({ cmdId: 'cmd_grant_0001', agentId: 'mac-1', action: 'grant', args: { app: 'Citrix Viewer', mode: 'read_only', ttl_seconds: 600 } }));
  assert.equal(gr.ok, true);

  const ps = await channel.handle(JSON.stringify({ cmdId: 'cmd_pause_0001', agentId: 'mac-1', action: 'pause' }));
  assert.equal(ps.ok, true);

  const rv = await channel.handle(JSON.stringify({ cmdId: 'cmd_revoke_001', agentId: 'mac-1', action: 'revoke_grants' }));
  assert.equal(rv.ok, true);

  // Confirm B6 timeout wording in bridge client
  const probeDead = await probeDaemonHealth({ url: 'http://evil.example:47821' });
  assert.equal(probeDead.ok, false);
  const nonLoop = await callDaemon({ urlPath: '/health', url: 'http://evil.example:47821' });
  assert.equal(nonLoop.error_code, 'non_loopback_url');
});
