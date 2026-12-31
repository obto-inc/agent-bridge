#!/usr/bin/env node
'use strict';

const subcommands = {
  init:                '../cli/init',
  login:               '../cli/init',
  start:               '../cli/start',
  status:              '../cli/status',
  whoami:              '../cli/whoami',
  logout:              '../cli/logout',
  'rotate-token':      '../cli/rotate-token',
  'install-service':   '../cli/install-service',
  'uninstall-service': '../cli/uninstall-service',
  browser:             '../cli/browser',
  'computer-use':      '../cli/computer-use',
  wait:                '../cli/wait',
  'antigravity-listen': '../cli/antigravity-listen',
};

const usage = () => {
  console.error('Usage: obto-bridge <command>');
  console.error('');
  console.error('Commands:');
  console.error('  init                  Sign this machine in with your OBTO login: opens the browser,');
  console.error('                        you approve the machine, writes ~/.obto-bridge/config.json.');
  console.error('                        Same as `login`. --no-browser prints the link only (SSH).');
  console.error('  init --link <LNK-…>   Link with a one-time code (app.obto.co → account home → Agent Bridge).');
  console.error('  init --register       Bridge-only account (email), or paste a token via --token/--account.');
  console.error('  install-service       Run the daemon in the background, start at login (launchd / systemd).');
  console.error('  uninstall-service     Stop the background daemon and remove the unit.');
  console.error('  start                 Run the daemon (foreground).');
  console.error('  browser enable|disable|status|allow|deny|grants  Let the OBTO agent drive an OBTO Chrome window here (off by default; per-site grants).');
  console.error('  computer-use enable|disable|status|pause|revoke-grants  Manage local OBTO Computer Use daemon integration (off by default; timed session grants).');
  console.error('  wait [WT-key] --as claude|antigravity  Block until that ticket (or any) is handed to this agent, print it, exit.');
  console.error('  antigravity-listen    Run by the Antigravity sidecar: passes ticket handoffs into its conversation.');
  console.error('  status                Daemon health (connected / reconnecting / stopped) + bindings. --json');
  console.error('  whoami         Verify config and show your account info from the server.');
  console.error('  rotate-token   Rotate your API token; old token is invalidated, config is updated.');
  console.error('  logout         Wipe local credentials at ~/.obto-bridge/config.json.');
  console.error('');
  console.error('Flags:');
  console.error('  --version, -v          Print the installed package version.');
  console.error('  --help, -h             Show this help.');
  console.error('  --username <name>      (init only) Override the username derived from email.');
  console.error('  --password <pwd>       (init only) Set your password instead of auto-generating one.');
  console.error('  --token <obto_…>       (init only) Skip self-serve register, use this token.');
  console.error('  --account <acc_…>      (init only) Pair with --token for paste-in mode.');
  console.error('  --agent-id <name>      (init only) Machine name shown in the UI (default: hostname).');
  console.error('  --project-dir <path>   (init only) Directory the daemon drives agents in (default: cwd).');
  console.error('  --discovery <level>    (init only) metadata (default) | full — what the session scanner sends.');
};

const cmd = process.argv[2];

if (cmd === '--version' || cmd === '-v') {
  const pkg = require('../package.json');
  console.log(pkg.version);
  process.exit(0);
}

const target = subcommands[cmd];

if (!target) {
  if (cmd === '--help' || cmd === '-h' || cmd === undefined) {
    usage();
    process.exit(cmd === undefined ? 2 : 0);
  }
  console.error('obto-bridge: unknown command: ' + cmd);
  console.error('');
  usage();
  process.exit(2);
}

require(target);
