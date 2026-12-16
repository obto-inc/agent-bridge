'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { formatNextSteps, formatFatalFix } = require('../src/service');

test('formatNextSteps: macOS/Linux global install recommends install-service and start', () => {
  const lines = formatNextSteps({ platform: 'darwin', ephemeral: false }).join('\n');
  assert.match(lines, /obto-bridge install-service/);
  assert.match(lines, /obto-bridge start/);
  assert.doesNotMatch(lines, /npx @obtoai\/agent-bridge/);
});

test('formatNextSteps: macOS/Linux npx install shows npm install -g and npx start', () => {
  const lines = formatNextSteps({ platform: 'linux', ephemeral: true }).join('\n');
  assert.match(lines, /npm install -g @obtoai\/agent-bridge && obto-bridge install-service/);
  assert.match(lines, /npx @obtoai\/agent-bridge start/);
});

test('formatNextSteps: Windows npx install never recommends install-service and gives runnable npx start', () => {
  const lines = formatNextSteps({ platform: 'win32', ephemeral: true }).join('\n');
  assert.doesNotMatch(lines, /install-service/);
  assert.match(lines, /npx @obtoai\/agent-bridge start/);
  assert.match(lines, /npm install -g @obtoai\/agent-bridge/);
});

test('formatNextSteps: Windows global install never recommends install-service and includes PATH fallback', () => {
  const lines = formatNextSteps({ platform: 'win32', ephemeral: false }).join('\n');
  assert.doesNotMatch(lines, /install-service/);
  assert.match(lines, /obto-bridge start/);
  assert.match(lines, /npx @obtoai\/agent-bridge start/);
});

test('formatFatalFix: 402 machine_limit_reached surfaces real reason and avoids install-service on Windows', () => {
  const body = JSON.stringify({
    ok: false,
    error: 'machine_limit_reached',
    message: 'Free plan supports 1 connected machine. Upgrade to Pro to run more.',
  });
  const fix = formatFatalFix(402, body, { platform: 'win32' });
  assert.match(fix, /machine limit reached/i);
  assert.match(fix, /Free plan supports 1 connected machine/);
  assert.doesNotMatch(fix, /no active plan/i);
  assert.doesNotMatch(fix, /install-service/);
  assert.match(fix, /obto-bridge start/);
});

test('formatFatalFix: generic 402 keeps billing message and includes install-service on macOS', () => {
  const fix = formatFatalFix(402, '{"ok":false,"error":"subscription_required"}', { platform: 'darwin' });
  assert.match(fix, /no active plan/);
  assert.match(fix, /obto-bridge install-service/);
});
