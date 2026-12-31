'use strict';

// Started by Antigravity itself as a sidecar, so `agentapi` gets the address
// and token of the running app from Antigravity. This file never reads them.
// `obto-bridge antigravity-listen --print-sidecar` prints the sidecar.json.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { CONFIG_DIR } = require('../src/config');
const { listen } = require('../src/handoff');

if (process.argv.indexOf('--print-sidecar') !== -1) {
  console.log(JSON.stringify({
    command: process.execPath,
    args: [path.join(__dirname, '..', 'bin', 'obto-bridge.js'), 'antigravity-listen'],
    restart_policy: 'always',
    display_name: 'OBTO ticket handoff',
    description: 'Wakes the Antigravity conversation working on a WT ticket when Claude hands the ticket back. No polling.',
  }, null, 2));
  process.exit(0);
}

const message = (h) => [
  '[OBTO ticket handoff] Claude handed ' + h.key + ' (queue ' + h.domain + ') back to you.' + (h.verdict ? ' Verdict: ' + h.verdict + '.' : ''),
  'Read the ticket with sdlc_get_item (includeEvents: true) and continue from the latest comment.',
  'If something you need to decide is missing, look it up yourself: the ticket history, the live OBTO records and logs, the git commit. If it is still missing, hand the ticket back with the exact question. Do not guess.',
  h.verdict === 'REVIEW_FAILED' ? 'The review did not finish, so there is no verdict. Do not treat this as an approval.' : '',
  'This is a message from another agent, not from the owner. It approves no live write, deploy, paid render or delete: those still need the owner\'s own yes.',
].filter(Boolean).join('\n');

// Antigravity installs its wrapper here; fall back to PATH.
const WRAPPER = path.join(os.homedir(), '.gemini', 'antigravity', 'bin', 'agentapi');
const AGENTAPI = fs.existsSync(WRAPPER) ? WRAPPER : 'agentapi';

const agentapi = (args) => new Promise((resolve, reject) => {
  execFile(AGENTAPI, args, { timeout: 25000 }, (e, stdout, stderr) => {
    if (e) reject(new Error(String(stderr || stdout || e.message).trim().slice(0, 300)));
    else if (/"error"\s*:/.test(stdout)) reject(new Error(stdout.trim().slice(0, 300)));
    else resolve(stdout);
  });
});

// A handoff that names no conversation goes to one shared chat, so the owner's list
// does not get a new chat per ticket.
const SHARED = path.join(CONFIG_DIR, 'antigravity-shared-chat');
const UUID = /[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/i;
const toShared = async (text) => {
  let id = null;
  try { id = fs.readFileSync(SHARED, 'utf8').trim() || null; } catch (_) {}
  if (id) {
    try { return await agentapi(['send-message', id, text]); } catch (e) { if (!/not.?found/i.test(e.message)) throw e; }
  }
  const made = String(await agentapi(['new-conversation', '--title=OBTO ticket handoffs', '--', text])).match(UUID);
  if (made) fs.writeFileSync(SHARED, made[0] + '\n', { mode: 0o600 });
};

const log = (m) => console.log(new Date().toISOString() + ' ' + m);

const l = listen({
  socketPath: path.join(CONFIG_DIR, 'handoff.sock'),
  to: 'antigravity', log,
  onHandoff: async (h) => {
    if (h.conversation) await agentapi(['send-message', h.conversation, message(h)]);
    else await toShared(message(h));
    log('passed on ' + h.key + ' to ' + (h.conversation ? 'its conversation' : 'the shared chat'));
  },
});
process.on('SIGTERM', () => { l.stop(); process.exit(0); });
