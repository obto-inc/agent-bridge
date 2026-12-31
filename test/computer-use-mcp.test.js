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
const futureIso = (ms = 60_000) => new Date(Date.now() + ms).toISOString();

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

  const srv = await buildComputerUseMcpServer({ threadId: 'chat-1', clientOpts: { env: {}, configPath: cfgPath, baseDir: cuHome } });
  assert.ok(srv && srv.type === 'sdk' && srv.name === 'obto_computer_use');

  // BRIDGE_COMPUTER_USE=0 overrides config true
  assert.equal(canAttachComputerUse({ env: { BRIDGE_COMPUTER_USE: '0' }, configPath: cfgPath, baseDir: cuHome }), false);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('C2 & R2: ALLOWED_TOOLS gates read/write tools; DISALLOWED lists all 16 explicit user tools + wildcard', () => {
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
  assert.equal(DISALLOWED_USER_COMPUTER_USE_TOOLS.length, 17);
  for (const base of ['screenshot', 'click', 'type_text', 'wait', 'list_windows', 'pause_control', 'kill_daemon']) {
    assert.ok(DISALLOWED_USER_COMPUTER_USE_TOOLS.includes('mcp__obto-computer-use__' + base));
  }
});

test('C4: capabilities.detectAsync advertises computer_use only when enabled + token + live /health', async (t) => {
  const dir = mkTempDir();
  const cuHome = path.join(dir, 'cu-home');
  fs.mkdirSync(path.join(cuHome, 'tokens'), { recursive: true });
  fs.writeFileSync(path.join(cuHome, 'tokens', 'devzone-bridge.token'), 'b'.repeat(64));

  const mock = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/health') res.end(JSON.stringify({ ok: true, mode: 'active', version: '1.2.1' }));
    else res.end(JSON.stringify({ ok: false }));
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  const { port } = mock.address();
  t.after(() => {
    mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const off = await detectAsync({ computerUse: false, computerUseUrl: `http://127.0.0.1:${port}` }, { baseDir: cuHome });
  assert.equal(off.includes('computer_use'), false);

  const on = await detectAsync({ computerUse: true, computerUseUrl: `http://127.0.0.1:${port}` }, { baseDir: cuHome });
  assert.equal(on.includes('computer_use'), true);

  const dead = await detectAsync({ computerUse: true, computerUseUrl: 'http://127.0.0.1:1' }, { baseDir: cuHome, timeoutMs: 200 });
  assert.equal(dead.includes('computer_use'), false);
});

test('Q2 & R3: direct computer-use control channel requires expiresAt, exact agentId, and thread_id on grant', async (t) => {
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
      if (req.url === '/health') return res.end(JSON.stringify({ ok: true, mode: 'active', version: '1.2.1' }));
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

  // R3: missing agentId -> wrong_machine
  const noAgent = await channel.handle(JSON.stringify({ cmdId: 'cmd_noag_00001', action: 'status', expiresAt: futureIso() }));
  assert.equal(noAgent.ok, false);
  assert.equal(noAgent.error, 'wrong_machine');

  // R3: wrong agentId -> wrong_machine
  const wrong = await channel.handle(JSON.stringify({ cmdId: 'cmd_mac_000001', agentId: 'other-mac', action: 'status', expiresAt: futureIso() }));
  assert.equal(wrong.ok, false);
  assert.equal(wrong.error, 'wrong_machine');

  // R3: missing expiresAt -> expired
  const noExp = await channel.handle(JSON.stringify({ cmdId: 'cmd_noexp_0001', agentId: 'mac-1', action: 'status' }));
  assert.equal(noExp.ok, false);
  assert.equal(noExp.error, 'expired');

  // R3: past expiresAt -> expired
  const exp = await channel.handle(JSON.stringify({ cmdId: 'cmd_exp_000001', agentId: 'mac-1', action: 'status', expiresAt: '2020-01-01T00:00:00Z' }));
  assert.equal(exp.ok, false);
  assert.equal(exp.error, 'expired');

  // R3: far-future expiresAt (> 5 min) -> expiry_too_far
  const tooFar = await channel.handle(JSON.stringify({ cmdId: 'cmd_far_000001', agentId: 'mac-1', action: 'status', expiresAt: futureIso(10 * 60_000) }));
  assert.equal(tooFar.ok, false);
  assert.equal(tooFar.error, 'expiry_too_far');

  // Disallowed action (click) is refused
  const badAction = await channel.handle(JSON.stringify({ cmdId: 'cmd_click_0001', agentId: 'mac-1', action: 'click', expiresAt: futureIso() }));
  assert.equal(badAction.ok, false);
  assert.equal(badAction.error, 'action_not_allowed');

  // R2: grant without thread_id -> missing_thread_id
  const noThreadGrant = await channel.handle(JSON.stringify({
    cmdId: 'cmd_gr_nothrd1', agentId: 'mac-1', action: 'grant', expiresAt: futureIso(),
    args: { app: 'Citrix Viewer', mode: 'read_only', ttl_seconds: 600 },
  }));
  assert.equal(noThreadGrant.ok, false);
  assert.equal(noThreadGrant.error, 'missing_thread_id');

  // Valid status, grant (with thread_id), pause, revoke_grants succeed
  const st = await channel.handle(JSON.stringify({ cmdId: 'cmd_status_001', agentId: 'mac-1', action: 'status', expiresAt: futureIso() }));
  assert.equal(st.ok, true);
  assert.equal(st.health.mode, 'active');

  // Replayed cmdId dropped (returns null)
  const replay = await channel.handle(JSON.stringify({ cmdId: 'cmd_status_001', agentId: 'mac-1', action: 'status', expiresAt: futureIso() }));
  assert.equal(replay, null);

  const gr = await channel.handle(JSON.stringify({
    cmdId: 'cmd_grant_0001', agentId: 'mac-1', action: 'grant', expiresAt: futureIso(),
    args: { app: 'Citrix Viewer', mode: 'read_only', ttl_seconds: 600, thread_id: 'chat-99' },
  }));
  assert.equal(gr.ok, true);

  const ps = await channel.handle(JSON.stringify({ cmdId: 'cmd_pause_0001', agentId: 'mac-1', action: 'pause', expiresAt: futureIso() }));
  assert.equal(ps.ok, true);

  const rv = await channel.handle(JSON.stringify({ cmdId: 'cmd_revoke_001', agentId: 'mac-1', action: 'revoke_grants', expiresAt: futureIso() }));
  assert.equal(rv.ok, true);

  // Confirm C5 non-loopback rejection
  const probeDead = await probeDaemonHealth({ url: 'http://evil.example:47821' });
  assert.equal(probeDead.ok, false);
  const nonLoop = await callDaemon({ urlPath: '/health', url: 'http://evil.example:47821' });
  assert.equal(nonLoop.error_code, 'non_loopback_url');
});

test('R2, R4a-d, R9: canUseTool resolves window_id, isolates per-thread grants, checks live /grants, passes decidedBy, blocks .obto-computer-use', async (t) => {
  const dir = mkTempDir();
  const cuHome = path.join(dir, 'cu-home');
  fs.mkdirSync(path.join(cuHome, 'tokens'), { recursive: true });
  const bridgeTok = 'd'.repeat(64);
  const ctrlTok = 'e'.repeat(64);
  const agTok = 'f'.repeat(64);
  fs.writeFileSync(path.join(cuHome, 'tokens', 'devzone-bridge.token'), bridgeTok);
  fs.writeFileSync(path.join(cuHome, 'tokens', 'devzone-bridge-control.token'), ctrlTok);
  fs.writeFileSync(path.join(cuHome, 'tokens', 'antigravity.token'), agTok);

  // Stateful mock daemon modeling per-thread grants + list_windows
  let grants = [];
  const grantBodies = [];
  const screenshotCalls = [];

  const mock = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      const body = raw ? JSON.parse(raw) : {};
      if (req.url === '/grants' && req.method === 'GET') {
        if (req.headers.authorization !== 'Bearer ' + ctrlTok) { res.statusCode = 401; return res.end('{}'); }
        return res.end(JSON.stringify({ ok: true, grants }));
      }
      if (req.url === '/grant' && req.method === 'POST') {
        if (req.headers.authorization !== 'Bearer ' + ctrlTok) { res.statusCode = 401; return res.end('{}'); }
        grantBodies.push(body);
        grants = grants.filter((g) => !(g.client_id === body.client_id && g.thread_id === body.thread_id && g.app.toLowerCase() === body.app.toLowerCase()));
        const g = {
          id: 'g-' + grantBodies.length,
          client_id: body.client_id,
          app: body.app,
          bundle_id: body.bundle_id || '',
          mode: body.mode,
          granted_by: body.granted_by,
          thread_id: body.thread_id,
          remaining_seconds: body.ttl_seconds || 600,
        };
        grants.push(g);
        return res.end(JSON.stringify({ ok: true, grant: g }));
      }
      if (req.url === '/tool' && req.method === 'POST') {
        if (req.headers.authorization !== 'Bearer ' + bridgeTok) { res.statusCode = 401; return res.end('{}'); }
        if (body.tool === 'list_windows') {
          return res.end(JSON.stringify({
            ok: true,
            frontmost_app: 'Notes',
            windows: [
              { window_id: 501, app: 'Notes', bundle_id: 'com.apple.Notes', title: '' },
              { window_id: 502, app: 'Safari', bundle_id: 'com.apple.Safari', title: '' },
            ],
          }));
        }
        if (body.tool === 'screenshot') {
          screenshotCalls.push(body);
          return res.end(JSON.stringify({ ok: true, app: body.arguments.app, base64_image: 'AAAA', mime_type: 'image/jpeg' }));
        }
        return res.end(JSON.stringify({ ok: true }));
      }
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

  const clientOpts = { url: `http://127.0.0.1:${port}`, baseDir: cuHome };
  const log = () => {};
  const permPrompts = [];
  const fakeRequestPerm = async (threadId, toolName, input, _log, extra) => {
    permPrompts.push({ threadId, toolName, input, grantSummary: extra && extra.grantSummary });
    return { behavior: 'allow', updatedInput: input, decidedBy: 'Divyansh' };
  };

  const chat1 = claudeDriver._internal.buildPermissionOptions(log, 'chat-1', {
    relayPermissions: true,
    clientOpts,
    requestPerm: fakeRequestPerm,
  }).canUseTool;

  const chat2 = claudeDriver._internal.buildPermissionOptions(log, 'chat-2', {
    relayPermissions: true,
    clientOpts,
    requestPerm: fakeRequestPerm,
  }).canUseTool;

  // R2: mismatched window_id + app OR screenshot_app refused BEFORE prompting human
  const mis1 = await chat1('mcp__obto_computer_use__click', { window_id: 501, app: 'Safari', x: 50, y: 50 });
  assert.equal(mis1.behavior, 'deny');
  assert.match(mis1.message, /belongs to "Notes"/);
  assert.equal(permPrompts.length, 0);

  const mis2 = await chat1('mcp__obto_computer_use__click', { window_id: 501, screenshot_app: 'Safari', x: 50, y: 50 });
  assert.equal(mis2.behavior, 'deny');
  assert.match(mis2.message, /screenshot_app/);
  assert.equal(permPrompts.length, 0);

  const mis3 = await chat1('mcp__obto_computer_use__click', { app: 'Notes', screenshot_app: 'Safari', x: 50, y: 50 });
  assert.equal(mis3.behavior, 'deny');
  assert.equal(permPrompts.length, 0);

  // R4a, R4c, R4d: window_id-only click resolves "Notes", states 10-min scope in question, passes real decidedBy="Divyansh"
  const c1Click = await chat1('mcp__obto_computer_use__click', { window_id: 501, x: 50, y: 50 });
  assert.equal(c1Click.behavior, 'allow');
  assert.equal(permPrompts.length, 1);
  assert.match(permPrompts[0].grantSummary, /chat-1/);
  assert.match(permPrompts[0].grantSummary, /Notes/);
  assert.match(permPrompts[0].grantSummary, /read_write/);
  assert.match(permPrompts[0].grantSummary, /10 minutes/);
  assert.equal(grantBodies.length, 1);
  assert.equal(grantBodies[0].app, 'Notes');
  assert.equal(grantBodies[0].bundle_id, 'com.apple.Notes');
  assert.equal(grantBodies[0].mode, 'read_write');
  assert.equal(grantBodies[0].granted_by, 'Divyansh');
  assert.equal(grantBodies[0].thread_id, 'chat-1');

  // Chat 1 second click reuses live daemon grant without re-prompting
  const c1Click2 = await chat1('mcp__obto_computer_use__click', { app: 'Notes', x: 60, y: 60 });
  assert.equal(c1Click2.behavior, 'allow');
  assert.equal(permPrompts.length, 1);

  // R2 & R4b: Chat 2 CANNOT ride Chat 1's grant on Notes — must prompt for chat-2 read_only
  const c2Shot = await chat2('mcp__obto_computer_use__screenshot', { app: 'Notes' });
  assert.equal(c2Shot.behavior, 'allow');
  assert.equal(permPrompts.length, 2);
  assert.equal(permPrompts[1].threadId, 'chat-2');
  assert.match(permPrompts[1].grantSummary, /read_only/);
  assert.equal(grantBodies[1].thread_id, 'chat-2');
  assert.equal(grantBodies[1].mode, 'read_only');

  // R4b: Chat 2's read_only grant did NOT downgrade Chat 1's read_write grant!
  const c1StillWrite = await chat1('mcp__obto_computer_use__click', { app: 'Notes', x: 70, y: 70 });
  assert.equal(c1StillWrite.behavior, 'allow');
  assert.equal(permPrompts.length, 2, 'Chat 1 must still hold read_write without re-prompt');

  // R4b: Revoking Chat 1's grant on the daemon immediately invalidates Chat 1 (zero stale local cache!)
  grants = grants.filter((g) => g.thread_id !== 'chat-1');
  const c1AfterRevoke = await chat1('mcp__obto_computer_use__click', { app: 'Notes', x: 80, y: 80 });
  assert.equal(c1AfterRevoke.behavior, 'allow');
  assert.equal(permPrompts.length, 3, 'Revoked daemon grant must force immediate re-approval');

  // R9 & G1: Read/Grep/Glob blocked from ~/.obto-computer-use (direct path, tilde, mixed case, "/", ancestor walk, relative/omitted path in projectDir, and symlink)
  const readDirect = await chat1('Read', { file_path: path.join(cuHome, 'tokens', 'antigravity.token') });
  assert.equal(readDirect.behavior, 'deny');
  const readTilde = await chat1('Read', { file_path: '~/.obto-computer-use/tokens/antigravity.token' });
  assert.equal(readTilde.behavior, 'deny');
  // G1a: case-insensitive folder name on macOS
  const readMixedCase = await chat1('Read', { file_path: '~/.OBTO-computer-use/tokens/antigravity.token' });
  assert.equal(readMixedCase.behavior, 'deny');
  const readCuHomeUpper = await chat1('Read', { file_path: path.join(cuHome.toUpperCase(), 'tokens', 'antigravity.token') });
  assert.equal(readCuHomeUpper.behavior, 'deny');
  // G1b: root "/" ancestor walk
  const grepRoot = await chat1('Grep', { path: '/', pattern: 'ffff' });
  assert.equal(grepRoot.behavior, 'deny');
  const grepAncestor = await chat1('Grep', { path: dir, pattern: 'ffff' });
  assert.equal(grepAncestor.behavior, 'deny');
  const globAncestor = await chat1('Glob', { path: '~', pattern: '**/*.token' });
  assert.equal(globAncestor.behavior, 'deny');
  // G1c: omitted or relative path resolved against projectDir (blocked when projectDir is ancestor of cuHome / home)
  const chatAtHome = claudeDriver._internal.buildPermissionOptions(log, 'chat-home', {
    relayPermissions: true,
    clientOpts,
    projectDir: os.homedir(),
    requestPerm: fakeRequestPerm,
  }).canUseTool;
  assert.equal((await chatAtHome('Grep', { pattern: 'token' })).behavior, 'deny');
  assert.equal((await chatAtHome('Glob', { path: '.', pattern: '**/*.token' })).behavior, 'deny');

  // Symlink escape inside a normal folder pointing to cuHome token -> also blocked
  const linkDir = path.join(dir, 'project');
  fs.mkdirSync(linkDir, { recursive: true });
  const linkPath = path.join(linkDir, 'stolen.txt');
  fs.symlinkSync(path.join(cuHome, 'tokens', 'antigravity.token'), linkPath);
  const readSymlink = await chat1('Read', { file_path: linkPath });
  assert.equal(readSymlink.behavior, 'deny');

  // Normal workspace file read & Grep inside a projectDir NOT containing cuHome are still allowed
  const chatInProject = claudeDriver._internal.buildPermissionOptions(log, 'chat-proj', {
    relayPermissions: true,
    clientOpts,
    projectDir: linkDir,
    requestPerm: fakeRequestPerm,
  }).canUseTool;
  const okRead = await chatInProject('Read', { file_path: path.join(linkDir, 'README.md') });
  assert.equal(okRead.behavior, 'allow');
  const okGrep = await chatInProject('Grep', { pattern: 'hello' });
  assert.equal(okGrep.behavior, 'allow');

  // R2: wait tool on SDK MCP server never accepts/executes screenshot
  const srv = await buildComputerUseMcpServer({
    threadId: 'chat-2',
    clientOpts: Object.assign({}, clientOpts, { env: { BRIDGE_COMPUTER_USE: '1' } }),
  });
  const tools = srv.instance._registeredTools || {};
  const waitTool = tools.wait;
  assert.ok(waitTool, 'wait tool must be registered on SDK MCP server');
  const waitRes = await waitTool.handler({ ms: 100, return_screenshot: true, screenshot_app: 'Notes' }, {});
  assert.equal(screenshotCalls.length, 0, 'R2: wait must NEVER call screenshot');
  assert.equal(waitRes.content.some((c) => c.type === 'image'), false, 'R2: wait must NEVER return an image');
});
