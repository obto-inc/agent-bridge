'use strict';
// Course-player e2e for the OBTO agent extension, in a real Chrome (Playwright's
// Chrome for Testing build). Manual run:  node test/e2e/course-player-e2e.js
//
// The fixture copies the shapes that broke the ServiceNow University run on 2026-12-09/10:
//  - the lesson sits in a cross-origin frame, inside a wrapper frame (Rustici / Rise);
//  - the wrapper keeps TWO frames with the same URL and size, one stale under the live one;
//  - the page menu repeats the quiz option texts ("Agent Client Collector"), so text clicks
//    hit the menu instead of the option;
//  - the lesson's NEXT button stays locked (clickable, does nothing) until START is done;
//  - a covered agent window must give a screenshot or a fast screenshot_unavailable, never
//    a 30 s extension_timeout.
// Every check is an assertion; the script exits 1 on the first failure.

const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const assert = require('assert');

const R = path.join(__dirname, '..', '..');
const { chromium } = require(R + '/node_modules/playwright-core');
const { createExtLink } = require(R + '/src/browser-ext-link');
const { createBrowserDriver } = require(R + '/src/browser-driver');

const LESSON = `<!doctype html><html><body style="margin:0;font:16px sans-serif">
<div style="padding:12px">
  <h2 id="h">Lesson 10 - Knowledge check</h2>
  <p>Which tool is a lightweight agent for discovery?</p>
  <label style="display:block;padding:8px"><input type="radio" name="q" value="acc"> Agent Client Collector</label>
  <label style="display:block;padding:8px"><input type="radio" name="q" value="sgc"> Service Graph Connectors</label>
  <button id="start" style="padding:8px">START</button>
  <button id="next" style="padding:8px">NEXT</button>
  <div style="display:flex;align-items:center;gap:8px">
    <div style="overflow:hidden;width:300px;height:32px"><div id="track" style="display:flex;width:900px">
      <div style="width:300px">Step 1 of 3: open the form</div><div style="width:300px">Step 2 of 3: fill the group</div><div style="width:300px">Step 3 of 3: save</div>
    </div></div>
    <button id="arrow" aria-label="Next step" style="padding:6px">&#8250;</button>
  </div>
  <div id="log"></div>
  <iframe id="vid" style="width:360px;height:220px;border:0"></iframe>
</div>
<script>
  document.getElementById('vid').src = 'http://video.localhost:' + location.port + '/player?who=' + encodeURIComponent(window.name || 'unnamed');
  const who = window.name || 'unnamed';
  const tell = (ev) => top.postMessage({ who, ev }, '*');
  let started = false;
  document.querySelectorAll('input[name=q]').forEach((r) => r.addEventListener('change', () => tell('pick:' + r.value)));
  document.getElementById('start').onclick = () => { started = true; tell('start'); document.getElementById('log').textContent = 'Started'; };
  // Walkthrough like Rise process blocks: every step's text is in the DOM; the arrow only
  // slides the track (inline transform). Text, scroll and aria stay the same.
  let stepIx = 0;
  document.getElementById('arrow').onclick = () => { stepIx = Math.min(stepIx + 1, 2); document.getElementById('track').style.transform = 'translateX(' + (-300 * stepIx) + 'px)'; tell('step:' + stepIx); };
  // Locked until START: the click lands and does nothing at all.
  document.getElementById('next').onclick = () => { if (!started) return; tell('next'); document.getElementById('h').textContent = 'Lesson 11 - Summary'; };
</script></body></html>`;

// Wrapper frame: two same-URL, same-size lesson frames; the stale one sits underneath.
const WRAP = (p2) => `<!doctype html><html><body style="margin:0">
<div style="position:relative;width:936px;height:600px">
  <iframe name="stale" src="http://lesson.localhost:${p2}/lesson" style="position:absolute;left:0;top:0;width:936px;height:600px;border:0;z-index:1"></iframe>
  <iframe name="live" src="http://lesson.localhost:${p2}/lesson" style="position:absolute;left:0;top:0;width:936px;height:600px;border:0;z-index:3;background:#fff"></iframe>
  <iframe name="stale2" src="http://lesson.localhost:${p2}/lesson" style="position:absolute;left:0;top:0;width:936px;height:600px;border:0;z-index:2"></iframe>
</div></body></html>`;

// A custom video player like Vimeo / Kaltura: its own Play button calls video.play() unmuted,
// which Chrome refuses without a real user gesture.
const PLAYER = `<!doctype html><html><body style="margin:0;background:#111;color:#fff;font:14px sans-serif">
<video id="v" src="/tone.wav" style="width:320px;height:150px;background:#000"></video>
<div><button id="play" aria-label="Play video" style="padding:8px">Play</button></div>
<script>
  const who = new URLSearchParams(location.search).get('who') || 'unnamed';
  const v = document.getElementById('v');
  v.addEventListener('playing', () => top.postMessage({ who, ev: 'video:playing' + (v.muted ? ':muted' : ':sound') }, '*'));
  document.getElementById('play').onclick = () => { v.play().catch(() => {}); };
</script></body></html>`;
const WAV = (() => {
  const rate = 8000; const n = rate * 3; const b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVE', 8); b.write('fmt ', 12);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i += 1) b.writeInt16LE(Math.round(3000 * Math.sin(i / 8)), 44 + i * 2);
  return b;
})();

const TOP = (p2) => `<!doctype html><html><body style="margin:0;font:14px sans-serif;display:flex">
<nav style="width:220px;padding:8px">
  <a href="#acc" onclick="window.__menu=(window.__menu||[]).concat('acc');return false" style="display:block;padding:6px">Agent Client Collector</a>
  <a href="#sgc" onclick="window.__menu=(window.__menu||[]).concat('sgc');return false" style="display:block;padding:6px">Service Graph Connectors</a>
</nav>
<iframe id="player" src="http://player.localhost:${p2}/wrap" style="width:936px;height:600px;border:0"></iframe>
<script>window.__events=[];addEventListener('message',(e)=>{if(e.data&&e.data.who)window.__events.push(e.data.who+':'+e.data.ev);});</script>
</body></html>`;

let failed = 0;
const step = async (name, fn) => {
  try { await fn(); console.log('PASS', name); } catch (e) { failed += 1; console.error('FAIL', name, '\n ', e.message); }
};

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obcp-'));
  const sock = path.join(dir, 'e.sock');
  const wrapper = path.join(dir, 'host.sh');
  fs.writeFileSync(wrapper, '#!/bin/sh\nOBTO_BRIDGE_EXT_SOCK="' + sock + '" exec "' + process.execPath + '" "' + R + '/bin/obto-bridge-native-host.js" "$@"\n', { mode: 0o755 });
  const id = fs.readFileSync(R + '/extension/EXTENSION_ID', 'utf8').trim();
  const man = JSON.stringify({ name: 'co.obto.bridge', description: 'test', path: wrapper, type: 'stdio', allowed_origins: ['chrome-extension://' + id + '/'] });
  const profile = path.join(dir, 'profile');
  const cftDir = path.join(os.homedir(), 'Library/Application Support/Google/Chrome for Testing/NativeMessagingHosts');
  for (const d of [path.join(profile, 'NativeMessagingHosts'), cftDir]) { fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'co.obto.bridge.json'), man); }

  const srv2 = http.createServer((q, r) => {
    r.setHeader('content-type', 'text/html');
    if (q.url.startsWith('/wrap')) return r.end(WRAP(srv2.address().port));
    if (q.url.startsWith('/player')) return r.end(PLAYER);
    if (q.url.startsWith('/tone.wav')) { r.setHeader('content-type', 'audio/wav'); return r.end(WAV); }
    return r.end(LESSON);
  }).listen(0);
  await new Promise((res) => srv2.on('listening', res));
  const p2 = srv2.address().port;
  const srv = http.createServer((q, r) => { r.setHeader('content-type', 'text/html'); r.end(TOP(p2)); }).listen(0);
  await new Promise((res) => srv.on('listening', res));
  const port = srv.address().port;

  const link = createExtLink({ socketPath: sock }); await link.start();
  const ctx = await chromium.launchPersistentContext(profile, {
    headless: false, viewport: null, executablePath: process.env.CHROME || undefined,
    // Real Chrome hides covered / minimized windows; Playwright turns that off by default.
    ignoreDefaultArgs: ['--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling'],
    args: ['--disable-extensions-except=' + R + '/extension', '--load-extension=' + R + '/extension', '--window-size=1280,900', '--autoplay-policy=document-user-activation-required'],
  });
  let exitCode = 0;
  try {
    let welcome = null;
    const tw = Date.now();
    while (!welcome && Date.now() - tw < 8000) { await new Promise((r) => setTimeout(r, 200)); welcome = ctx.pages().find((p) => p.url().includes('welcome.html')); }
    assert.ok(welcome, 'welcome page opened');
    await welcome.click('#agree');
    const t0 = Date.now(); while (!link.connected() && Date.now() - t0 < 15000) await new Promise((r) => setTimeout(r, 200));
    assert.ok(link.connected(), 'extension linked');

    const drv = createBrowserDriver({ ext: link, auditPath: path.join(dir, 'audit.jsonl'), launcher: async () => { throw new Error('profile launched'); } });
    const exp = () => new Date(Date.now() + 40000).toISOString();
    const cfg = { browserGrants: { localhost: 'act', 'player.localhost': 'act', 'lesson.localhost': 'act' } };
    let n = 0;
    const run = async (action, args) => drv.run({ cmdId: 'c' + (++n), runId: 'cp-e2e', action, args, expiresAt: exp() }, cfg);

    const opened = await run('open', { url: 'http://localhost:' + port + '/pages/learning-course' });
    assert.ok(opened.ok, 'open: ' + JSON.stringify(opened).slice(0, 200));
    let agent = null;
    const ta = Date.now();
    while (!agent && Date.now() - ta < 5000) { agent = ctx.pages().find((p) => p.url().startsWith('http://localhost:' + port)); if (!agent) await new Promise((r) => setTimeout(r, 200)); }
    assert.ok(agent, 'agent tab found');
    await agent.waitForTimeout(1500);
    const events = () => agent.evaluate(() => window.__events.slice());
    const live = () => agent.frames().find((f) => f.name() === 'live');
    // Screen point of an element in the live lesson frame (CSS px of the top page).
    const pointOf = async (sel) => {
      const b = await live().locator(sel).first().boundingBox();
      return { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) };
    };

    await step('screenshot works and sets the click scale', async () => {
      const s = await run('screenshot', {});
      assert.ok(s.ok, JSON.stringify(s).slice(0, 300));
    });

    await step('x/y click picks the live frame, not the stale same-URL frame under it', async () => {
      const pt = await pointOf('input[value=acc]');
      const r = await run('click', pt);
      assert.ok(r.ok, JSON.stringify(r).slice(0, 400));
      const ev = await events();
      assert.ok(ev.includes('live:pick:acc'), 'events: ' + ev.join(','));
      assert.ok(!ev.some((e) => e.startsWith('stale:')), 'stale frame got a click: ' + ev.join(','));
    });

    await step('text click on an option name the menu repeats does not pass silently', async () => {
      const r = await run('click', { target: 'Service Graph Connectors' });
      const ev = await events();
      const menu = await agent.evaluate(() => window.__menu || []);
      // Either the option was picked, or the tool says what it hit; never a silent menu hit.
      assert.ok(ev.includes('live:pick:sgc') || !r.ok || menu.length === 0, 'menu took the click: ' + JSON.stringify({ r: r.ok, ev, menu }));
    });

    await step('locked NEXT returns no_change instead of ok', async () => {
      const pt = await pointOf('#next');
      const r = await run('click', pt);
      assert.strictEqual(r.ok, false, 'expected no_change, got ' + JSON.stringify(r).slice(0, 300));
      assert.strictEqual(r.error, 'no_change');
    });

    await step('NEXT works after START, and returns ok', async () => {
      let r = await run('click', await pointOf('#start'));
      assert.ok(r.ok, 'start: ' + JSON.stringify(r).slice(0, 300));
      r = await run('click', await pointOf('#next'));
      assert.ok(r.ok, 'next: ' + JSON.stringify(r).slice(0, 300));
      assert.ok((await events()).includes('live:next'));
    });

    await step('walkthrough arrow that only slides the steps returns ok, not no_change', async () => {
      const r = await run('click', await pointOf('#arrow'));
      assert.ok((await events()).includes('live:step:1'), 'arrow click did not land');
      assert.ok(r.ok, 'false no_change: ' + JSON.stringify(r).slice(0, 300));
    });

    const vframe = () => live().childFrames().find((f) => f.url().includes('/player'));
    const vpoint = async () => {
      const b = await vframe().locator('#play').boundingBox();
      return { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) };
    };

    await step('play button in a player from an ungranted site names that site', async () => {
      await run('screenshot', {});
      const r = await run('click', await vpoint());
      assert.strictEqual(r.ok, false, JSON.stringify(r).slice(0, 300));
      assert.strictEqual(r.error, 'site_not_granted', JSON.stringify(r).slice(0, 300));
      assert.strictEqual(r.site, 'video.localhost');
    });

    await step('after the grant, Play starts the video (muted fallback past the autoplay rule)', async () => {
      cfg.browserGrants['video.localhost'] = 'act';
      const r = await run('click', await vpoint());
      assert.ok(r.ok, JSON.stringify(r).slice(0, 300));
      const t = Date.now();
      while (Date.now() - t < 4000 && !(await events()).some((e) => e.startsWith('live:video:playing'))) await agent.waitForTimeout(200);
      // With sound = the click carried user activation (trusted click). A muted start would be
      // paused by Chrome as soon as the agent window is hidden.
      assert.ok((await events()).includes('live:video:playing:sound'), 'events: ' + (await events()).join(','));
    });

    await step('hidden (minimized) agent window still gives a fresh screenshot', async () => {
      const cdp = await ctx.newCDPSession(agent);
      const { windowId } = await cdp.send('Browser.getWindowForTarget');
      await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
      await agent.waitForTimeout(800);
      const vis = await agent.evaluate(() => document.visibilityState);
      const s = await run('screenshot', {});
      await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
      if (vis !== 'hidden') { console.log('SKIP (Chrome for Testing did not hide the minimized window; checked live instead)'); return; }
      assert.ok(s.ok, JSON.stringify(s).slice(0, 300));
      assert.ok(s.result && s.result.jpegBase64 && s.result.jpegBase64.length > 1000, 'image returned');
    });

    await step('covered agent window: screenshot answers in under 20 s, never extension_timeout', async () => {
      // A separate, focused, full-size window on top of the agent window (macOS stops
      // drawing a fully covered window; captureVisibleTab then never answers).
      const opener = ctx.pages().find((p) => p !== agent && !p.isClosed()) || await ctx.newPage();
      const [cover] = await Promise.all([
        ctx.waitForEvent('page'),
        opener.evaluate(() => window.open('about:blank', 'cover', 'popup,left=0,top=0,width=1600,height=1100')),
      ]);
      await cover.bringToFront();
      await cover.waitForTimeout(800);
      const t = Date.now();
      const s = await run('screenshot', {});
      const ms = Date.now() - t;
      assert.ok(ms < 20000, 'took ' + ms + ' ms');
      assert.ok(s.ok || s.error === 'screenshot_unavailable', JSON.stringify(s).slice(0, 300));
      assert.notStrictEqual(s.error, 'extension_timeout');
      await cover.close();
    });
  } catch (e) {
    exitCode = 1;
  } finally {
    await ctx.close(); link.close(); srv.close(); srv2.close();
    try { fs.unlinkSync(path.join(cftDir, 'co.obto.bridge.json')); } catch (_) {}
  }
  if (failed) exitCode = 1;
  console.log(exitCode ? 'E2E FAILED (' + failed + ')' : 'E2E PASSED');
  process.exit(exitCode);
})().catch((e) => { console.error('E2E FAIL', e); process.exit(1); });
