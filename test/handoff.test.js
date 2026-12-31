'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path');
const { execFile } = require('child_process');
const { createHandoff, listen } = require('../src/handoff');
const { createBrowserChannel } = require('../src/browser-channel');

const CONV = '71f7c48a-59a9-4240-937c-9f59dac0e562';
const H = (o) => Object.assign({ id: 'ho_' + Math.random().toString(36).slice(2, 12), key: 'WT-650', domain: 'dev', to: 'claude', from: 'antigravity', conversation: CONV }, o);
const until = async (f, ms = 5000) => { const t = Date.now(); for (;;) { const v = f(); if (v) return v; if (Date.now() - t > ms) throw new Error('timed out: ' + f); await new Promise((r) => setTimeout(r, 15)); } };

const setup = async (t, cfg, extra) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ho-'));
  const script = path.join(dir, 'review.sh');
  fs.writeFileSync(script, '#!/bin/sh\necho "$@" >> ' + dir + '/calls\n[ -f ' + dir + '/slow ] && sleep 1\n[ -f ' + dir + '/bad ] && exit 1\necho \'{"ok":true,"verdict":"\'${CLAUDE_CODE_DISABLE_BACKGROUND_TASKS:+APPROVE}\'","session_id":"sess-1"}\'\n', { mode: 0o755 });
  const mk = () => createHandoff(Object.assign({ dir, log() {}, getConfig: () => ({ handoff: Object.assign({ enabled: true }, typeof cfg === 'function' ? cfg(script, dir) : cfg) }) }, extra));
  const h = mk();
  assert.strictEqual(await h.start(), true);
  const stops = [];
  t.after(async () => { stops.forEach((s) => s.stop()); await h.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const wait = (o) => { const got = []; const l = listen(Object.assign({ socketPath: h.socketPath, retryMs: 40, onHandoff: async (x) => { got.push(x); } }, o)); stops.push(l); return { got, l }; };
  const calls = () => { try { return fs.readFileSync(dir + '/calls', 'utf8').trim().split('\n'); } catch (_) { return []; } };
  return { dir, h, mk, wait, calls, item: (id) => h._state().items[id] };
};
const reviewer = (script) => ({ claudeReviewer: script });

test('a waiting Claude gets its own ticket, not another one, and the reviewer is not started', async (t) => {
  const s = await setup(t, reviewer);
  const other = s.wait({ to: 'claude', key: 'WT-1', once: true });
  const mine = s.wait({ to: 'claude', key: 'WT-650', once: true });
  await new Promise((r) => setTimeout(r, 80));
  const a = H();
  assert.deepStrictEqual(s.h.accept(a), { ok: true, result: { accepted: true } });
  await mine.l.finished;
  assert.strictEqual(mine.got[0].key, 'WT-650');
  assert.strictEqual(other.got.length, 0);
  await until(() => s.item(a.id).state === 'done');
  assert.strictEqual(s.calls().length, 0);
});

test('nobody waiting: review runs, the verdict goes back to the same conversation, round two resumes', async (t) => {
  const s = await setup(t, reviewer);
  const ag = s.wait({ to: 'antigravity' });
  s.h.accept(H());
  await until(() => ag.got.length === 1);
  assert.strictEqual(ag.got[0].verdict, 'APPROVE');
  assert.strictEqual(ag.got[0].conversation, CONV);
  s.h.accept(H());
  await until(() => ag.got.length === 2);
  assert.match(s.calls()[1], /--resume sess-1/);
  assert.strictEqual(s.calls().length, 2, 'the way back starts no further review');
});

test('a failed review is reported as failed, never as a verdict', async (t) => {
  const s = await setup(t, reviewer);
  fs.writeFileSync(s.dir + '/bad', '');
  const ag = s.wait({ to: 'antigravity' });
  s.h.accept(H());
  await until(() => ag.got.length === 1);
  assert.strictEqual(ag.got[0].verdict, 'REVIEW_FAILED');
});

test('the same handoff twice runs once', async (t) => {
  const s = await setup(t, reviewer);
  const a = H();
  s.h.accept(a);
  assert.deepStrictEqual(s.h.accept(a), { ok: true, result: { duplicate: true } });
  await until(() => s.item(a.id).state === 'done');
  assert.strictEqual(s.calls().length, 1);
});

test('one review at a time', async (t) => {
  const s = await setup(t, reviewer);
  fs.writeFileSync(s.dir + '/slow', '');
  const a = H(), b = H({ key: 'WT-651' });
  s.h.accept(a); s.h.accept(b);
  await until(() => s.calls().length === 1);
  assert.strictEqual(s.item(b.id).state, 'waiting');
  await until(() => s.item(b.id).state === 'done');
  assert.strictEqual(s.calls().length, 2);
});

test('no listener: kept on disk across a restart, delivered when one connects', async (t) => {
  const s = await setup(t, {});
  const a = H({ to: 'antigravity', from: 'claude' });
  s.h.accept(a);
  await s.h.stop();
  const again = s.mk();
  await again.start();
  t.after(() => again.stop());
  const ag = s.wait({ to: 'antigravity' });
  await until(() => ag.got.length === 1);
  assert.strictEqual(ag.got[0].id, a.id);
});

test('a listener that fails gets it again, then it is given up', async (t) => {
  const s = await setup(t, {});
  let n = 0;
  s.wait({ to: 'antigravity', onHandoff: async () => { n += 1; throw new Error('app closed'); } });
  const a = H({ to: 'antigravity', from: 'claude' });
  s.h.accept(a);
  await until(() => s.item(a.id).state === 'failed');
  assert.strictEqual(n, 5);
});

test('worktree is passed only when it is under an allowed root', async (t) => {
  const s = await setup(t, (script, dir) => ({ claudeReviewer: script, worktreeRoots: [dir + '/ok'] }));
  fs.mkdirSync(s.dir + '/ok/wt', { recursive: true }); fs.mkdirSync(s.dir + '/okay');
  fs.symlinkSync(s.dir + '/okay', s.dir + '/ok/link');
  const run = async (w, key) => { const a = H({ worktree: w, key }); s.h.accept(a); await until(() => s.item(a.id).state === 'done'); return s.calls().pop(); };
  assert.match(await run(s.dir + '/ok/wt', 'WT-1'), /--worktree \S+\/ok\/wt/);
  assert.doesNotMatch(await run(s.dir + '/okay', 'WT-2'), /--worktree/);
  assert.doesNotMatch(await run(s.dir + '/ok/link', 'WT-3'), /--worktree/);
  assert.doesNotMatch(await run(s.dir + '/ok/../okay', 'WT-4'), /--worktree/);
});

test('bad handoffs are refused', async (t) => {
  const s = await setup(t, reviewer);
  for (const o of [{ key: 'WT-1; rm -rf ~' }, { key: '--resume' }, { to: 'codex' }, { from: 'claude' }, { domain: '--x' }, { id: '' }]) {
    assert.strictEqual(s.h.accept(H(o)).error, 'handoff_invalid', JSON.stringify(o));
  }
  assert.strictEqual(s.h.accept(null).ok, false);
  assert.strictEqual(s.calls().length, 0);
});

test('the channel: own switch, works with browser control off, checks machine and expiry', async () => {
  const run = async (cfg, cmd) => {
    const got = [];
    const c = createBrowserChannel({ getConfig: () => Object.assign({ agentId: 'mac' }, cfg), postResult: async () => ({ ok: true }), log() {}, version: 't', onHandoff: (a) => { got.push(a); return { ok: true, result: { accepted: true } }; } });
    const r = await c.handle(JSON.stringify(Object.assign({ cmdId: 'bc_123456789', agentId: 'mac', action: 'wt.handoff', args: { a: 1 }, expiresAt: new Date(Date.now() + 5000).toISOString() }, cmd)));
    return [r.ok, r.error || null, got.length];
  };
  const on = { handoff: { enabled: true } };
  assert.deepStrictEqual(await run(on, {}), [true, null, 1]);
  assert.deepStrictEqual(await run({ browser: true }, {}), [false, 'handoff_disabled', 0]);
  assert.deepStrictEqual(await run(on, { action: 'open' }), [false, 'browser_disabled', 0]);
  assert.deepStrictEqual(await run(on, { agentId: 'other' }), [false, 'wrong_machine', 0]);
  assert.deepStrictEqual(await run(on, { expiresAt: '2020-01-01' }), [false, 'expired', 0]);
});

test('antigravity-listen calls agentapi with the conversation and says it is not an approval', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hh-'));
  const dir = path.join(home, '.obto-bridge');
  fs.mkdirSync(home + '/bin');
  fs.writeFileSync(home + '/bin/agentapi', '#!/bin/sh\nprintf "%s\\n" "$@" > ' + home + '/args\necho "$1" >> ' + home + '/verbs\necho "{\\"conversationId\\":\\"' + CONV + '\\"}"\n', { mode: 0o755 });
  const h = createHandoff({ dir, log() {}, getConfig: () => ({ handoff: { enabled: true } }) });
  await h.start();
  const child = execFile(process.execPath, [path.join(__dirname, '../bin/obto-bridge.js'), 'antigravity-listen'], { env: { HOME: home, PATH: home + '/bin:/usr/bin:/bin' } });
  t.after(async () => { child.kill(); await h.stop(); fs.rmSync(home, { recursive: true, force: true }); });
  const a = H({ to: 'antigravity', from: 'claude', verdict: 'APPROVE' });
  h.accept(a);
  await until(() => h._state().items[a.id].state === 'done');
  const args = fs.readFileSync(home + '/args', 'utf8');
  assert.ok(args.startsWith('send-message\n' + CONV + '\n'));
  assert.match(args, /Verdict: APPROVE/);
  assert.match(args, /approves no live write/);
  // Two tickets that name no conversation share one chat.
  for (const key of ['WT-701', 'WT-702']) {
    const b = H({ key, to: 'antigravity', from: 'claude', conversation: null });
    h.accept(b);
    await until(() => h._state().items[b.id].state === 'done');
  }
  assert.strictEqual(fs.readFileSync(home + '/verbs', 'utf8'), 'send-message\nnew-conversation\nsend-message\n');
  assert.ok(fs.readFileSync(home + '/args', 'utf8').startsWith('send-message\n' + CONV + '\n'));
});

test('obto-bridge wait: any ticket or one ticket, prints it and exits 0', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-'));
  const h = createHandoff({ dir: path.join(home, '.obto-bridge'), log() {}, getConfig: () => ({ handoff: { enabled: true } }) });
  await h.start();
  t.after(async () => { await h.stop(); fs.rmSync(home, { recursive: true, force: true }); });
  const run = (args) => new Promise((r) => { execFile(process.execPath, [path.join(__dirname, '../bin/obto-bridge.js'), 'wait', ...args], { env: { HOME: home, PATH: process.env.PATH } }, (e, out) => r([e ? e.code : 0, out])); });
  h.accept(H({ key: 'WT-7' }));
  const [code, out] = await run(['--as', 'claude']);
  assert.strictEqual(code, 0);
  assert.match(out, /"key":"WT-7"/);
  h.accept(H({ key: 'WT-8' }));
  assert.match((await run(['wt-8', '--as', 'claude']))[1], /"key":"WT-8"/);
  assert.strictEqual((await run(['nope', '--as', 'claude']))[0], 2);
  assert.strictEqual((await run([]))[0], 2);
});
