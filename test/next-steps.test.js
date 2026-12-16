'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { formatNextSteps } = require('../src/service');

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
