'use strict';

// DZ-B1 B1-6 — the extension link (daemon side), the driver's routing to the
// extension, the native host relay, and the extension's shared files.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { createExtLink } = require('../src/browser-ext-link');
const { createBrowserDriver } = require('../src/browser-driver');

const ROOT = path.join(__dirname, '..');
const tmpSock = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'obx-')), 'e.sock');

// A fake extension on the daemon's socket: answers each cmd with handler(cmd).
const fakeExtension = (socketPath, handler) => new Promise((resolve, reject) => {
  let settled = false;
  const s = net.createConnection(socketPath, () => {
    settled = true;
    s.write(JSON.stringify({ type: 'hello', version: '0.1.0', browser: 'Chrome/142' }) + '\n');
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
      if (m.type === 'cmd') s.write(JSON.stringify(Object.assign({ type: 'res', id: m.id }, handler(m))) + '\n');
    }
  });
});

const until = async (fn, ms) => {
  const end = Date.now() + (ms || 2000);
  while (Date.now() < end) { if (fn()) return true; await new Promise((r) => setTimeout(r, 20)); }
  return false;
};

test('extension copies of the guards and page files match src', () => {
  for (const f of ['browser-guards.js', 'browser-page.js']) {
    assert.strictEqual(fs.readFileSync(path.join(ROOT, 'extension', 'lib', f), 'utf8'), fs.readFileSync(path.join(ROOT, 'src', f), 'utf8'), f);
  }
});

// debugger: allowed since 2026-12-10 (Divy's decision) for screenshots of a hidden agent window.
test('extension manifest: pinned id, no cookie / history permissions', () => {
  const m = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension', 'manifest.json'), 'utf8'));
  assert.strictEqual(m.manifest_version, 3);
  assert.ok(m.key && m.key.length > 300);
  for (const p of ['cookies', 'history', 'webRequest', 'downloads', 'management', 'proxy']) assert.ok(m.permissions.indexOf(p) === -1, p);
  const crypto = require('crypto');
  const h = crypto.createHash('sha256').update(Buffer.from(m.key, 'base64')).digest('hex').slice(0, 32);
  const id = [...h].map((x) => String.fromCharCode(97 + parseInt(x, 16))).join('');
  assert.strictEqual(id, fs.readFileSync(path.join(ROOT, 'extension', 'EXTENSION_ID'), 'utf8').trim());
  // The store item id is a valid extension id and the host manifest allows it.
  assert.match(fs.readFileSync(path.join(ROOT, 'extension', 'STORE_ID'), 'utf8').trim(), /^[a-p]{32}$/);
  assert.match(fs.readFileSync(path.join(ROOT, 'cli', 'browser-extension.js'), 'utf8'), /STORE_ID \+ '\/'/);
});

test('ext link: not connected until hello; request round trip; stop event', async (t) => {
  const link = createExtLink({ socketPath: tmpSock() });
  t.after(() => link.close());
  assert.ok(await link.start(), 'ext link socket failed to listen');
  assert.strictEqual(fs.statSync(link.socketPath).mode & 0o777, 0o600);
  assert.strictEqual(link.connected(), false);
  assert.deepStrictEqual(await link.request({ action: 'read' }, 1000), { ok: false, error: 'extension_not_connected' });
  let stops = 0;
  link.onStop(() => { stops += 1; });
  const ext = await fakeExtension(link.socketPath, (m) => ({ ok: true, result: { echoed: m.action, grants: m.grants } }));
  t.after(() => ext.destroy());
  assert.ok(await until(() => link.connected()));
  const r = await link.request({ action: 'read', args: {}, grants: { 'a.com': 'read' } }, 2000);
  assert.deepStrictEqual(r, { ok: true, result: { echoed: 'read', grants: { 'a.com': 'read' } } });
  ext.write(JSON.stringify({ type: 'stop' }) + '\n');
  assert.ok(await until(() => stops === 1));
  ext.destroy();
  assert.ok(await until(() => !link.connected()));
});

test('ext link: a pending request fails when the extension disconnects', async (t) => {
  const link = createExtLink({ socketPath: tmpSock() });
  t.after(() => link.close());
  assert.ok(await link.start(), 'ext link socket failed to listen');
  const ext = await fakeExtension(link.socketPath, () => null);
  t.after(() => ext.destroy());
  await until(() => link.connected());
  ext.removeAllListeners('data'); // never answers
  const p = link.request({ action: 'read' }, 5000);
  setTimeout(() => ext.destroy(), 50);
  assert.deepStrictEqual(await p, { ok: false, error: 'extension_disconnected' });
});

test('ext link: multiple Chrome profiles stay connected without kicking each other off', async (t) => {
  const link = createExtLink({ socketPath: tmpSock() });
  t.after(() => link.close());
  assert.ok(await link.start(), 'ext link socket failed to listen');
  let ext1Closed = false;
  let ext2Closed = false;
  const ext1 = await fakeExtension(link.socketPath, (m) => ({ ok: true, result: { profile: 'p1', action: m.action } }));
  t.after(() => ext1.destroy());
  ext1.on('close', () => { ext1Closed = true; });
  assert.ok(await until(() => link.clientCount() === 1));

  const ext2 = await fakeExtension(link.socketPath, (m) => ({ ok: true, result: { profile: 'p2', action: m.action } }));
  t.after(() => ext2.destroy());
  ext2.on('close', () => { ext2Closed = true; });
  assert.ok(await until(() => link.clientCount() === 2));
  await new Promise((r) => setTimeout(r, 80));
  assert.strictEqual(ext1Closed, false, 'first profile is not kicked off');
  assert.strictEqual(ext2Closed, false, 'second profile stays connected');

  // Run r1 starts on active profile (p1).
  const r1 = await link.request({ action: 'open', runId: 'r1' }, 2000);
  assert.strictEqual(r1.result.profile, 'p1');

  // Focusing p2 switches active for new runs, but keeps r1 pinned to p1.
  ext2.write(JSON.stringify({ type: 'active' }) + '\n');
  await new Promise((r) => setTimeout(r, 40));
  const r1Next = await link.request({ action: 'read', runId: 'r1' }, 2000);
  assert.strictEqual(r1Next.result.profile, 'p1');
  const r2 = await link.request({ action: 'open', runId: 'r2' }, 2000);
  assert.strictEqual(r2.result.profile, 'p2');

  // Sharing a tab in p2 (claim: true) moves even r1 to p2.
  ext2.write(JSON.stringify({ type: 'active', claim: true }) + '\n');
  await new Promise((r) => setTimeout(r, 40));
  const r1Claimed = await link.request({ action: 'read', runId: 'r1' }, 2000);
  assert.strictEqual(r1Claimed.result.profile, 'p2');

  // Closing p2 falls back cleanly to p1.
  ext2.destroy();
  assert.ok(await until(() => link.clientCount() === 1));
  assert.strictEqual(link.connected(), true);
  const r3 = await link.request({ action: 'tabs', runId: 'r2' }, 2000);
  assert.strictEqual(r3.result.profile, 'p1');

  ext1.destroy();
  assert.ok(await until(() => !link.connected()));
});

test('driver routes page actions to the extension, keeps grants, Stop and audit local', async (t) => {
  const link = createExtLink({ socketPath: tmpSock() });
  t.after(() => link.close());
  assert.ok(await link.start(), 'ext link socket failed to listen');
  const seen = [];
  const ext = await fakeExtension(link.socketPath, (m) => {
    seen.push(m);
    if (m.action === 'open') return { ok: true, result: { tab: 't1', url: 'https://a.com/x', title: 'A' } };
    return { ok: false, error: 'site_not_granted', site: 'b.com', message: 'no' };
  });
  t.after(() => ext.destroy());
  await until(() => link.connected());
  const auditPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'oba-')), 'audit.jsonl');
  let launched = 0;
  const driver = createBrowserDriver({ ext: link, auditPath, launcher: async () => { launched += 1; throw new Error('no'); } });
  const exp = new Date(Date.now() + 20000).toISOString();
  const cfg = { browserGrants: { 'a.com': 'read' } };

  const r1 = await driver.run({ cmdId: 'c1', runId: 'r1', action: 'open', args: { url: 'https://a.com/x?secret=1' }, expiresAt: exp }, cfg);
  assert.strictEqual(r1.ok, true);
  assert.strictEqual(r1.result.where, 'my_browser');
  assert.strictEqual(launched, 0, 'the OBTO profile window is not launched');
  assert.deepStrictEqual(seen[0].grants, { 'a.com': 'read' });

  // A run grant from a DevZone card reaches the extension with the command.
  await driver.run({ cmdId: 'c2', runId: 'r1', action: 'grant', args: { site: 'b.com', level: 'act', scope: 'run' }, expiresAt: exp }, cfg);
  const r3 = await driver.run({ cmdId: 'c3', runId: 'r1', action: 'click', args: { target: '3' }, expiresAt: exp }, cfg);
  assert.strictEqual(r3.ok, false);
  assert.strictEqual(r3.error, 'site_not_granted');
  assert.strictEqual(seen[1].grants['b.com'], 'act');

  // Stop in the extension ends the run.
  ext.write(JSON.stringify({ type: 'stop' }) + '\n');
  await new Promise((r) => setTimeout(r, 100));
  const r4 = await driver.run({ cmdId: 'c4', runId: 'r1', action: 'read', args: {}, expiresAt: exp }, cfg);
  assert.strictEqual(r4.error, 'stopped_by_user');
  assert.strictEqual(seen.length, 2, 'a stopped run never reaches the extension');

  const rows = fs.readFileSync(auditPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.strictEqual(rows[0].url, 'https://a.com/x');
  assert.ok(!fs.readFileSync(auditPath, 'utf8').includes('secret'));

  // browserTarget "profile" bypasses the extension.
  const r5 = await driver.run({ cmdId: 'c5', runId: 'r2', action: 'open', args: { url: 'https://a.com/' }, expiresAt: exp }, { browserGrants: { 'a.com': 'read' }, browserTarget: 'profile' });
  assert.strictEqual(r5.ok, false);
  assert.strictEqual(launched, 1);
  assert.strictEqual(seen.length, 2);
});

test('native host relays Chrome frames to the daemon socket and back', async (t) => {
  const link = createExtLink({ socketPath: tmpSock() });
  t.after(() => link.close());
  assert.ok(await link.start(), 'ext link socket failed to listen');
  const host = spawn(process.execPath, [path.join(ROOT, 'bin', 'obto-bridge-native-host.js')], { env: Object.assign({}, process.env, { OBTO_BRIDGE_EXT_SOCK: link.socketPath }) });
  t.after(() => { try { host.stdin.end(); } catch (_) {} try { host.kill('SIGKILL'); } catch (_) {} });
  const frames = [];
  let buf = Buffer.alloc(0);
  host.stdout.on('data', (c) => {
    buf = Buffer.concat([buf, c]);
    while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32LE(0)) {
      const n = buf.readUInt32LE(0);
      frames.push(JSON.parse(buf.slice(4, 4 + n).toString('utf8')));
      buf = buf.slice(4 + n);
    }
  });
  const frame = (o) => { const b = Buffer.from(JSON.stringify(o)); const h = Buffer.alloc(4); h.writeUInt32LE(b.length, 0); host.stdin.write(Buffer.concat([h, b])); };
  frame({ type: 'hello', version: '0.1.0', browser: 'Chrome/142' });
  assert.ok(await until(() => link.connected(), 3000));
  const p = link.request({ action: 'tabs', args: {}, grants: {} }, 3000);
  assert.ok(await until(() => frames.some((f) => f.type === 'cmd'), 3000));
  const cmd = frames.find((f) => f.type === 'cmd');
  frame({ type: 'res', id: cmd.id, ok: true, result: { tabs: [] } });
  assert.deepStrictEqual(await p, { ok: true, result: { tabs: [] } });
});

test('pack script builds a store zip without key, and refuses remote code', () => {
  const { execFileSync } = require('child_process');
  const out = execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'pack-extension.js')], { encoding: 'utf8' });
  assert.match(out, /Packed dist\/obto-agent-\d+\.\d+\.\d+\.zip/);
  const m = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension', 'manifest.json'), 'utf8'));
  const zipped = JSON.parse(execFileSync('unzip', ['-p', path.join(ROOT, 'dist', 'obto-agent-' + m.version + '.zip'), 'manifest.json'], { encoding: 'utf8' }));
  assert.strictEqual(zipped.key, undefined);
  assert.strictEqual(zipped.version, m.version);
  assert.ok(m.description.length <= 132);
  for (const f of fs.readdirSync(path.join(ROOT, 'extension')).filter((x) => x.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(ROOT, 'extension', f), 'utf8');
    assert.ok(!/\beval\s*\(|new\s+Function\s*\(/.test(src), f);
  }
});
