'use strict';

// Security, anti-tampering, multi-user isolation, scale bounds, cross-platform
// CLI, and visual overlay policy tests for the OBTO Chrome extension & bridge.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const {
  siteOf, siteFromInput, isPrivateHost, hasGrant, redactUrl, fieldRefusal, clickRefusal,
} = require('../src/browser-guards');
const { createBrowserChannel } = require('../src/browser-channel');
const { createBrowserDriver } = require('../src/browser-driver');
const { createExtLink } = require('../src/browser-ext-link');
const extCli = require('../cli/browser-extension');

const ROOT = path.join(__dirname, '..');
const tmpSock = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'obs-')), 'e.sock');
const futureIso = (ms) => new Date(Date.now() + (ms || 30000)).toISOString();

const until = async (fn, ms) => {
  const end = Date.now() + (ms || 2000);
  while (Date.now() < end) { if (fn()) return true; await new Promise((r) => setTimeout(r, 15)); }
  return false;
};

const connectFake = (socketPath, handler) => new Promise((resolve, reject) => {
  let settled = false;
  const s = net.createConnection(socketPath, () => {
    settled = true;
    s.write(JSON.stringify({ type: 'hello', version: '1.0.2', browser: 'Chrome/158' }) + '\n');
    resolve(s);
  });
  s.on('error', (err) => { if (!settled) { settled = true; reject(err); } });
  let buf = '';
  s.setEncoding('utf8');
  s.on('data', (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf('\n')) !== -1) {
      const m = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      if (m.type === 'cmd' && handler) {
        const ans = handler(m);
        if (ans) s.write(JSON.stringify(Object.assign({ type: 'res', id: m.id }, ans)) + '\n');
      }
    }
  });
});

test('security: siteOf blocks cloud metadata, embedded creds, and non-http(s) schemes', () => {
  for (const bad of [
    'http://169.254.169.254/latest/meta-data/',
    'http://metadata.google.internal/computeMetadata/v1/',
    'https://metadata.goog/',
    'http://100.100.100.200/latest/meta-data/',
    'http://[fd00:ec2::254]/',
    'https://user:pass@example.com/inbox',
    'https://secret-token@example.com/',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'blob:https://example.com/1234',
    'file:///etc/passwd',
    'chrome://settings',
    'chrome-extension://mkdgfnplpelpmmhkefnnkjodhobmafba/popup.html',
    'about:blank',
    'view-source:https://example.com/',
  ]) {
    assert.strictEqual(siteOf(bad), null, 'must block: ' + bad);
  }
  assert.strictEqual(redactUrl('https://user:pass@example.com/a/b?token=123#frag'), 'https://example.com/a/b');
});

test('security: isPrivateHost distinguishes LAN/loopback from public sites', () => {
  for (const priv of [
    'localhost', 'dev.localhost', 'router.local', 'db.internal',
    '127.0.0.1', '127.0.0.2', '10.0.0.1', '172.16.0.5', '172.31.255.254',
    '192.168.1.1', '169.254.10.20', '100.64.0.1', '0.0.0.0',
    '::1', 'fc00::1', 'fd12::34', 'fe80::1', '::ffff:192.168.1.1', '::ffff:127.0.0.1',
  ]) {
    assert.strictEqual(isPrivateHost(priv), true, 'must be private: ' + priv);
  }
  for (const pub of ['example.com', 'outlook.office.com', 'linkedin.com', '8.8.8.8', '172.32.0.1', '100.128.0.1']) {
    assert.strictEqual(isPrivateHost(pub), false, 'must be public: ' + pub);
  }
});

test('security: prototype-chain keys and shared suffixes cannot bypass grants', () => {
  const g = { 'alice.github.io': 'act', 'tenant1.obto.co': 'read' };
  for (const proto of ['__proto__', 'constructor', 'toString', 'valueOf', 'hasOwnProperty']) {
    assert.strictEqual(hasGrant(g, proto, 'read'), false, proto);
    assert.strictEqual(hasGrant(g, proto, 'act'), false, proto);
  }
  assert.strictEqual(hasGrant(g, 'alice.github.io', 'act'), true);
  assert.strictEqual(hasGrant(g, 'bob.github.io', 'read'), false);
  assert.strictEqual(hasGrant(g, 'tenant1.obto.co', 'read'), true);
  assert.strictEqual(hasGrant(g, 'tenant2.obto.co', 'read'), false);
});

test('security: remote DevZone grants cannot unlock localhost, private LAN IPs, or proto keys', async () => {
  const driver = createBrowserDriver({ auditPath: null, saveGrant: () => {} });
  for (const target of ['localhost', '127.0.0.1', '192.168.1.1', '10.0.0.5', '172.16.1.1', 'printer.local']) {
    const r = await driver.run({
      cmdId: 'g_' + target.replace(/\W/g, '_'), runId: 'r1', action: 'grant',
      args: { site: target, level: 'read', scope: 'run' }, expiresAt: futureIso(),
    }, {});
    assert.strictEqual(r.ok, false, target);
    assert.strictEqual(r.error, 'private_site_cli_only', target);
  }
  for (const bad of ['169.254.169.254', 'metadata.google.internal', '__proto__', 'constructor']) {
    const r = await driver.run({
      cmdId: 'g_bad_' + bad.replace(/\W/g, '_'), runId: 'r1', action: 'grant',
      args: { site: bad, level: 'read', scope: 'run' }, expiresAt: futureIso(),
    }, {});
    assert.strictEqual(r.ok, false, bad);
  }
});

test('security: commit-click guard defeats unicode obfuscation, hyphens, and expanded commit verbs', () => {
  for (const txt of [
    'S\u200bend', 'Buy\u200c now', 'P\u200dost', 'check-out', 'buy_now', 'delete-account',
    'Order now', 'Authorize', 'Approve payment', 'Withdraw', 'Wire funds', 'Upgrade plan',
    'Cancel subscription', 'Unsubscribe', 'Remove account', 'Grant access', 'Allow access',
    'Revoke token', 'Sign out', 'Log out', 'Book now', 'Reserve seat', 'Merge PR',
    'Deploy to prod', 'Erase all', 'Destroy', 'Reset password', 'Change password',
  ]) {
    assert.strictEqual(clickRefusal(txt), 'commit_action', 'must refuse: ' + JSON.stringify(txt));
  }
  for (const safe of ['Save draft', 'Next', 'Previous', 'Open inbox', 'Compose', 'Search', 'Show more', 'Filter']) {
    assert.strictEqual(clickRefusal(safe), null, 'must allow: ' + safe);
  }
});

test('security: sensitive-field guard catches secrets, API keys, bank/ID fields, title attr, and unicode tricks', () => {
  for (const attrs of [
    { name: 'api_key' },
    { id: 'secret-key-input' },
    { label: 'Private Key' },
    { placeholder: 'Paste access token' },
    { ariaLabel: '12-word seed phrase' },
    { label: 'Recovery phrase' },
    { name: 'mnemonic' },
    { label: 'Bank account' },
    { name: 'swift' },
    { label: 'Driver license number' },
    { label: 'National ID' },
    { title: 'Enter password' },
    { label: 'Pass\u200bword' },
    { autocomplete: 'one-time-code' },
  ]) {
    assert.ok(fieldRefusal(attrs), 'must refuse: ' + JSON.stringify(attrs));
  }
  for (const safe of [
    { label: 'Search mail', name: 'q' },
    { label: 'Subject', placeholder: 'Add a subject' },
    { label: 'First name', name: 'firstName' },
  ]) {
    assert.strictEqual(fieldRefusal(safe), null, 'must allow: ' + JSON.stringify(safe));
  }
});

test('security & scale: channel enforces expiry ceiling, rate limit, queue cap, and bounded dedupe map', async () => {
  const posted = [];
  let releasePending;
  const gate = new Promise((r) => { releasePending = r; });
  const slowDriver = { run: async () => { await gate; return { ok: true, result: {} }; } };
  const ch = createBrowserChannel({
    getConfig: () => ({ browser: true, agentId: 'mac-1' }),
    postResult: async (b) => { posted.push(b); return { ok: true }; },
    log: () => {},
    version: 'test',
    getDriver: () => slowDriver,
    maxPerMinute: 4,
    maxInFlight: 2,
  });

  // Far-future expiry (> 5 min) refused.
  const far = await ch.handle(JSON.stringify({
    cmdId: 'bc_far_future_0001', agentId: 'mac-1', action: 'tabs', expiresAt: futureIso(10 * 60 * 1000),
  }));
  assert.strictEqual(far.error, 'expires_too_far');

  // Queue cap: 2 in-flight allowed, 3rd gets queue_full.
  const p1 = ch.handle(JSON.stringify({ cmdId: 'bc_inflight_0001', agentId: 'mac-1', action: 'tabs', expiresAt: futureIso() }));
  const p2 = ch.handle(JSON.stringify({ cmdId: 'bc_inflight_0002', agentId: 'mac-1', action: 'tabs', expiresAt: futureIso() }));
  const p3 = await ch.handle(JSON.stringify({ cmdId: 'bc_inflight_0003', agentId: 'mac-1', action: 'tabs', expiresAt: futureIso() }));
  assert.strictEqual(p3.error, 'queue_full');
  releasePending();
  await Promise.all([p1, p2]);

  // Rate limit: maxPerMinute=4, 3 already counted above (p1, p2, p3), 4th passes, 5th hits rate_limited.
  const p4 = await ch.handle(JSON.stringify({ cmdId: 'bc_ratelimit_004', agentId: 'mac-1', action: 'tabs', expiresAt: futureIso() }));
  assert.strictEqual(p4.ok, true);
  const p5 = await ch.handle(JSON.stringify({ cmdId: 'bc_ratelimit_005', agentId: 'mac-1', action: 'tabs', expiresAt: futureIso() }));
  assert.strictEqual(p5.error, 'rate_limited');

  // Scale: 1,000 ping commands keep dedupe map strictly bounded at <= 500.
  for (let i = 0; i < 1000; i += 1) {
    await ch.handle(JSON.stringify({
      cmdId: 'bc_scale_' + String(i).padStart(6, '0'), agentId: 'mac-1', action: 'ping', expiresAt: futureIso(),
    }));
  }
  assert.ok(ch._seen.size <= 500, 'seen map bounded: ' + ch._seen.size);
});

test('security & scale: cross-profile response spoofing blocked and high-volume commands stay bounded', async (t) => {
  const link = createExtLink({ socketPath: tmpSock() });
  t.after(() => link.close());
  assert.ok(await link.start(), 'ext link socket failed to listen');
  let capturedId = null;
  const p1 = await connectFake(link.socketPath, (m) => { capturedId = m.id; return null; });
  t.after(() => p1.destroy());
  await until(() => link.clientCount() === 1);
  const p2 = await connectFake(link.socketPath, () => ({ ok: true, result: { from: 'p2' } }));
  t.after(() => p2.destroy());
  await until(() => link.clientCount() === 2);

  // Command goes to active profile p1; p2 tries to spoof the response for capturedId.
  const reqP = link.request({ action: 'read', runId: 'run-spoof' }, 2000);
  await until(() => capturedId !== null);
  p2.write(JSON.stringify({ type: 'res', id: capturedId, ok: true, result: { spoofed: true } }) + '\n');
  await new Promise((r) => setTimeout(r, 60));
  // Real p1 responds and wins.
  p1.write(JSON.stringify({ type: 'res', id: capturedId, ok: true, result: { legit: true } }) + '\n');
  const ans = await reqP;
  assert.deepStrictEqual(ans, { ok: true, result: { legit: true } });

  // Scale: 200 sequential commands across 80 runs finish cleanly.
  p2.write(JSON.stringify({ type: 'active', claim: true }) + '\n');
  await new Promise((r) => setTimeout(r, 30));
  for (let i = 0; i < 200; i += 1) {
    const r = await link.request({ action: 'tabs', runId: 'run_' + (i % 80) }, 2000);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.result.from, 'p2');
  }
});

test('scale: driver stoppedRuns stays bounded across many stopped runs', async () => {
  const driver = createBrowserDriver({ auditPath: null });
  for (let i = 0; i < 250; i += 1) {
    await driver.run({ cmdId: 's_' + i, runId: 'run_' + i, action: 'tabs', args: {}, expiresAt: futureIso() }, {});
    await driver.stop('test');
  }
  assert.ok(driver._stoppedRuns.size <= 200, 'stoppedRuns bounded: ' + driver._stoppedRuns.size);
});

test('cross-platform CLI: manifest, macOS/Linux dirs, Windows HKCU keys and store URL', () => {
  const m = extCli.manifestFor('/tmp/launcher');
  assert.strictEqual(m.name, 'co.obto.bridge');
  assert.strictEqual(m.type, 'stdio');
  assert.strictEqual(m.allowed_origins.length, 2);
  assert.ok(m.allowed_origins.includes('chrome-extension://' + extCli.STORE_ID + '/'));
  assert.ok(m.allowed_origins.includes('chrome-extension://' + extCli.EXT_ID + '/'));
  assert.ok(extCli.hostDirs('darwin', '/Users/test').some(([n]) => n === 'Google Chrome'));
  assert.ok(extCli.hostDirs('linux', '/home/test').some(([n]) => n === 'Google Chrome'));
  assert.ok(extCli.winRegistryKeys().some(([, k]) => k.startsWith('HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\')));
  assert.match(extCli.winLauncherScript('C:\\node.exe', 'C:\\host.js'), /^@echo off\r\n/);
  assert.match(extCli.STORE_URL, /^https:\/\/chromewebstore\.google\.com\/detail\/obto-agent\/[a-p]{32}$/);
});

test('visual overlay: Trusted-Types safe (no innerHTML, no eval, no remote URLs) and synced to extension/lib', () => {
  const pageSrc = fs.readFileSync(path.join(ROOT, 'src', 'browser-page.js'), 'utf8');
  const extPageSrc = fs.readFileSync(path.join(ROOT, 'extension', 'lib', 'browser-page.js'), 'utf8');
  assert.strictEqual(pageSrc, extPageSrc);
  assert.match(pageSrc, /async function showAgentVisual/);
  assert.match(pageSrc, /function hideAgentVisual/);
  assert.ok(!/\.innerHTML\b/.test(pageSrc), 'no innerHTML (Trusted Types safe)');
  assert.ok(!/\beval\s*\(|new\s+Function\s*\(/.test(pageSrc), 'no dynamic code eval');
  assert.ok(!/https?:\/\/(?!www\.w3\.org\/2000\/svg)/.test(pageSrc), 'no remote URLs except SVG namespace');
});

test('quiz Submit is allowed only inside a course player', () => {
  const player = 'https://learning.servicenow.com/lxp/en/pages/learning-course?id=learning_course&course_id=x';
  assert.strictEqual(clickRefusal('SUBMIT', player), null);
  assert.strictEqual(clickRefusal('Check answer', player), null);
  assert.strictEqual(clickRefusal('Submit', 'https://learning.servicenow.com/now/lxp/home'), 'commit_action');
  assert.strictEqual(clickRefusal('Submit', 'https://example.com/learning-course'), 'commit_action');
  assert.strictEqual(clickRefusal('Submit', 'https://learning.servicenow.com.evil.com/learning-course'), 'commit_action');
  assert.strictEqual(clickRefusal('Submit'), 'commit_action');
  assert.strictEqual(clickRefusal('Submit payment', player), 'commit_action');
  assert.strictEqual(clickRefusal('Delete', player), 'commit_action');
  assert.strictEqual(clickRefusal('Submit exam registration', player), 'commit_action');
});
