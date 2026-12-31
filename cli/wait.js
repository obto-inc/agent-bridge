'use strict';

// `obto-bridge wait [WT-650] --as claude [--domain dev] [--timeout-min 240]`
// Without a key it takes the next handoff on any ticket of that domain.
// Blocks until a ticket is handed to this agent, prints the handoff and
// exits 0. An agent runs it in the background and is woken when it exits.
// Exit 2 = bad arguments, 3 = nothing arrived before the timeout.

const path = require('path');
const { CONFIG_DIR } = require('../src/config');
const { listen, AGENTS, KEY_RE } = require('../src/handoff');

const argv = process.argv.slice(3);
const flag = (n) => { const i = argv.indexOf('--' + n); return i === -1 ? null : argv[i + 1]; };
const key = argv[0] && !argv[0].startsWith('--') ? argv[0].toUpperCase() : null;
const to = flag('as');
const minutes = Number(flag('timeout-min') || 240);
if ((key && !KEY_RE.test(key)) || AGENTS.indexOf(to) === -1 || !(minutes > 0)) {
  console.error('Usage: obto-bridge wait [WT-<n>] --as claude|antigravity [--domain dev] [--timeout-min 240]');
  process.exit(2);
}

let warned = false;
listen({
  socketPath: path.join(CONFIG_DIR, 'handoff.sock'),
  key, to, domain: flag('domain') || 'dev', once: true,
  log: (m) => { if (!warned) { warned = true; console.error('obto-bridge wait: ' + m + ' (still trying)'); } },
  onHandoff: async (h) => {
    console.log(JSON.stringify({ key: h.key, domain: h.domain, from: h.from, verdict: h.verdict, worktree: h.worktree }));
    console.log('Read the ticket with sdlc_get_item before acting. If a detail is missing, look it up in the live OBTO records, logs and the git worktree; if it is still missing, hand the ticket back with the exact question. A handoff is not an approval: live writes still need the owner\'s yes.');
  },
}).finished.then(() => process.exit(0));
setTimeout(() => { console.error('Nothing arrived for ' + (key || 'any ticket') + ' in ' + minutes + ' minutes.'); process.exit(3); }, minutes * 60000);
