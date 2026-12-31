'use strict';

// `obto-bridge computer-use enable|disable|status|pause|revoke-grants` (Q4)

const fs = require('fs');
const { CONFIG_PATH, loadConfig } = require('../src/config');
const {
  probeDaemonHealth,
  callDaemon,
  loadClientToken,
} = require('../src/computer-use-client');

const readRaw = () => {
  try { return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch (_) { return {}; }
};

const writeRaw = (obj) => {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
};

const sub = process.argv[3] || 'status';

(async () => {
  if (sub === 'enable') {
    const file = readRaw();
    file.computerUse = true;
    writeRaw(file);
    console.log('Enabled computerUse in ' + CONFIG_PATH + '. Restart the bridge daemon to advertise it.');
    return;
  }

  if (sub === 'disable') {
    const file = readRaw();
    file.computerUse = false;
    writeRaw(file);
    console.log('Disabled computerUse in ' + CONFIG_PATH + '. Restart the bridge daemon to take effect.');
    return;
  }

  if (sub === 'pause') {
    const res = await callDaemon({ urlPath: '/pause', method: 'POST', clientId: 'devzone-bridge-control', body: {}, timeoutMs: 3000 });
    console.log(JSON.stringify(res, null, 2));
    process.exit(res && res.ok ? 0 : 1);
  }

  if (sub === 'revoke-grants') {
    const res = await callDaemon({ urlPath: '/revoke-grants', method: 'POST', clientId: 'devzone-bridge-control', body: { client_id: 'devzone-bridge' }, timeoutMs: 3000 });
    console.log(JSON.stringify(res, null, 2));
    process.exit(res && res.ok ? 0 : 1);
  }

  if (sub === 'status') {
    let cfg = { computerUse: false };
    try { cfg = loadConfig(); } catch (_) { cfg = readRaw(); }
    const health = await probeDaemonHealth({ timeoutMs: 1000 });
    const hasBridgeToken = Boolean(loadClientToken('devzone-bridge'));
    const hasCtrlToken = Boolean(loadClientToken('devzone-bridge-control'));
    let grants = [];
    if (health.ok && hasCtrlToken) {
      const g = await callDaemon({ urlPath: '/grants', method: 'GET', clientId: 'devzone-bridge-control', timeoutMs: 2000 });
      if (g && g.ok && Array.isArray(g.grants)) grants = g.grants;
    }
    console.log(JSON.stringify({
      enabled: cfg.computerUse === true,
      daemon: health,
      tokens: { devzoneBridge: hasBridgeToken, devzoneBridgeControl: hasCtrlToken },
      activeGrants: grants,
    }, null, 2));
    return;
  }

  console.error('Usage: obto-bridge computer-use <enable|disable|status|pause|revoke-grants>');
  process.exit(2);
})();
