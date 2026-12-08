'use strict';

// `obto-bridge browser extension install|uninstall|status|path` — DZ-B1 B1-6.
//
// Links the OBTO Chrome extension in your everyday browser to this machine's
// bridge daemon through Chrome Native Messaging. `install` writes a small host
// manifest (only the OBTO extension id may start the host) into each Chromium
// browser's NativeMessagingHosts folder, plus a launcher script in
// ~/.obto-bridge. No port is opened and no token is copied.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const HOST = 'co.obto.bridge';
const ROOT = path.join(__dirname, '..');
const EXT_DIR = path.join(ROOT, 'extension');
const EXT_ID = fs.readFileSync(path.join(EXT_DIR, 'EXTENSION_ID'), 'utf8').trim();
// The Chrome Web Store item id (assigned on the first draft upload, 2026-11-27).
const STORE_ID = fs.readFileSync(path.join(EXT_DIR, 'STORE_ID'), 'utf8').trim();
const STORE_URL = 'https://chromewebstore.google.com/detail/obto-agent/' + STORE_ID;
const BASE = path.join(os.homedir(), '.obto-bridge');
const LAUNCHER = path.join(BASE, process.platform === 'win32' ? 'native-host.cmd' : 'native-host.sh');
const WIN_MANIFEST = path.join(BASE, HOST + '.json');

const hostDirs = (platform, home) => {
  const p = platform || process.platform;
  const h = home || os.homedir();
  if (p === 'darwin') {
    const s = path.join(h, 'Library', 'Application Support');
    return [
      ['Google Chrome', path.join(s, 'Google', 'Chrome')],
      ['Chrome for Testing', path.join(s, 'Google', 'Chrome for Testing')],
      ['Chrome Beta', path.join(s, 'Google', 'Chrome Beta')],
      ['Chromium', path.join(s, 'Chromium')],
      ['Brave', path.join(s, 'BraveSoftware', 'Brave-Browser')],
      ['Microsoft Edge', path.join(s, 'Microsoft Edge')],
    ];
  }
  if (p === 'linux') {
    const c = path.join(h, '.config');
    return [
      ['Google Chrome', path.join(c, 'google-chrome')],
      ['Chromium', path.join(c, 'chromium')],
      ['Brave', path.join(c, 'BraveSoftware', 'Brave-Browser')],
      ['Microsoft Edge', path.join(c, 'microsoft-edge')],
    ];
  }
  return [];
};

const winRegistryKeys = () => [
  ['Google Chrome', 'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\' + HOST],
  ['Chromium', 'HKCU\\Software\\Chromium\\NativeMessagingHosts\\' + HOST],
  ['Brave', 'HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\' + HOST],
  ['Microsoft Edge', 'HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\' + HOST],
];

const manifestFor = (launcherPath) => ({
  name: HOST,
  description: 'OBTO bridge: links the OBTO agent extension to the bridge daemon on this computer',
  path: launcherPath || LAUNCHER,
  type: 'stdio',
  allowed_origins: ['chrome-extension://' + STORE_ID + '/', 'chrome-extension://' + EXT_ID + '/'],
});

const winLauncherScript = (nodePath, hostJsPath) =>
  '@echo off\r\n"' + nodePath + '" "' + hostJsPath + '" %*\r\n';

const runCli = () => {
  const sub = process.argv[4] || 'status';
  const devFlag = process.argv.includes('--dev');

  if (sub === 'path') {
    console.log(EXT_DIR);
    process.exit(0);
  }

  if (sub === 'install') {
    fs.mkdirSync(BASE, { recursive: true, mode: 0o700 });
    const hostJs = path.join(ROOT, 'bin', 'obto-bridge-native-host.js');
    const done = [];
    if (process.platform === 'win32') {
      fs.writeFileSync(LAUNCHER, winLauncherScript(process.execPath, hostJs), 'utf8');
      fs.writeFileSync(WIN_MANIFEST, JSON.stringify(manifestFor(LAUNCHER), null, 2) + '\n', 'utf8');
      for (const [name, key] of winRegistryKeys()) {
        try {
          execFileSync('reg', ['add', key, '/ve', '/t', 'REG_SZ', '/d', WIN_MANIFEST, '/f'], { stdio: 'ignore' });
          done.push(name);
        } catch (_) {}
      }
    } else {
      fs.writeFileSync(LAUNCHER, '#!/bin/sh\nexec "' + process.execPath + '" "' + hostJs + '" "$@"\n', { mode: 0o755 });
      fs.chmodSync(LAUNCHER, 0o755);
      for (const [name, dir] of hostDirs()) {
        if (!fs.existsSync(dir)) continue; // browser not installed
        const d = path.join(dir, 'NativeMessagingHosts');
        fs.mkdirSync(d, { recursive: true });
        fs.writeFileSync(path.join(d, HOST + '.json'), JSON.stringify(manifestFor(LAUNCHER), null, 2) + '\n');
        done.push(name);
      }
    }
    console.log('Linked for: ' + (done.length ? done.join(', ') : 'no Chromium browser found'));
    if (devFlag) {
      console.log('Dev mode: open chrome://extensions, turn on Developer mode, click "Load unpacked" and pick:');
      console.log('  ' + EXT_DIR);
      console.log('The dev extension id must be ' + EXT_ID + '.');
    } else {
      console.log('Next, install the OBTO agent extension from the Chrome Web Store:');
      console.log('  ' + STORE_URL);
      console.log('Click "I agree, turn it on" on the welcome page. The badge shows ON when linked.');
    }
    process.exit(0);
  }

  if (sub === 'uninstall') {
    if (process.platform === 'win32') {
      for (const [, key] of winRegistryKeys()) {
        try { execFileSync('reg', ['delete', key, '/f'], { stdio: 'ignore' }); } catch (_) {}
      }
      try { fs.unlinkSync(WIN_MANIFEST); } catch (_) {}
    } else {
      for (const [, dir] of hostDirs()) {
        try { fs.unlinkSync(path.join(dir, 'NativeMessagingHosts', HOST + '.json')); } catch (_) {}
      }
    }
    try { fs.unlinkSync(LAUNCHER); } catch (_) {}
    console.log('Extension link removed. Remove the extension itself from chrome://extensions.');
    process.exit(0);
  }

  if (sub === 'status') {
    let linked = [];
    if (process.platform === 'win32') {
      for (const [name, key] of winRegistryKeys()) {
        try {
          execFileSync('reg', ['query', key, '/ve'], { stdio: 'ignore' });
          linked.push(name);
        } catch (_) {}
      }
    } else {
      linked = hostDirs().filter(([, dir]) => fs.existsSync(path.join(dir, 'NativeMessagingHosts', HOST + '.json'))).map(([n]) => n);
    }
    console.log('Store extension id: ' + STORE_ID + ' (' + STORE_URL + ')');
    console.log('Dev extension id: ' + EXT_ID);
    console.log('Host linked for: ' + (linked.length ? linked.join(', ') : 'none (run: obto-bridge browser extension install)'));
    console.log('Extension folder: ' + EXT_DIR);
    process.exit(0);
  }

  console.error('Usage: obto-bridge browser extension install [--dev] | uninstall | status | path');
  process.exit(2);
};

module.exports = { HOST, EXT_ID, STORE_ID, STORE_URL, hostDirs, winRegistryKeys, manifestFor, winLauncherScript };

if (require.main === module || process.argv[3] === 'extension') runCli();
