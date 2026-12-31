'use strict';

// In-process SDK MCP server for OBTO Computer Use inside @obtoai/agent-bridge.
// Eliminates per-turn stdio child processes and hardcoded repo paths (Q1, C5).
//
// Security model (C1, C2, C3):
//   - Authenticates strictly with the per-client `devzone-bridge` token.
//   - `OBTO Computer Use.app` requires an active timed SessionGrant for
//     `devzone-bridge` on BOTH reads (screenshot, get_ui_tree) and writes.
//   - Only metadata/safety tools are auto-allowed in `ALLOWED_TOOLS`; every
//     read and write tool on an app requires human approval via Permission Relay
//     or an active timed SessionGrant.

const { z } = require('zod/v4');
const {
  isComputerUseEnabled,
  loadClientToken,
  callDaemon,
} = require('./computer-use-client');

// Safe metadata & emergency-stop tools that may run without a human relay prompt.
// NOTE: screenshot and get_ui_tree are deliberately EXCLUDED (C2) so remote turns
// cannot silently read approved apps (like Citrix or Outlook) without a grant.
const COMPUTER_USE_AUTO_ALLOWED_TOOLS = Object.freeze([
  'mcp__obto_computer_use__check_permissions',
  'mcp__obto_computer_use__get_policy',
  'mcp__obto_computer_use__list_windows',
  'mcp__obto_computer_use__wait',
  'mcp__obto_computer_use__pause_control',
  'mcp__obto_computer_use__kill_daemon',
]);

const COMPUTER_USE_READ_GRANT_TOOLS = Object.freeze([
  'mcp__obto_computer_use__screenshot',
  'mcp__obto_computer_use__get_ui_tree',
]);

const COMPUTER_USE_WRITE_TOOLS = Object.freeze([
  'mcp__obto_computer_use__focus_window',
  'mcp__obto_computer_use__click',
  'mcp__obto_computer_use__move_mouse',
  'mcp__obto_computer_use__drag',
  'mcp__obto_computer_use__scroll',
  'mcp__obto_computer_use__type_text',
  'mcp__obto_computer_use__paste_text',
  'mcp__obto_computer_use__press_key',
]);

// User-level ~/.claude.json server name to disallow inside bridge-driven Claude
// sessions so tools are never double-loaded under a different actor (claude-code).
const DISALLOWED_USER_COMPUTER_USE_TOOLS = Object.freeze([
  'mcp__obto-computer-use__*',
]);

const canAttachComputerUse = (opts = {}) => {
  if (!isComputerUseEnabled(opts)) return false;
  return Boolean(loadClientToken('devzone-bridge', opts));
};

const formatResult = (res) => ({
  content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
  isError: !res || !res.ok,
});

const maybeWithScreenshot = async (actionRes, args, clientOpts) => {
  const content = [{ type: 'text', text: JSON.stringify(actionRes, null, 2) }];
  if (!actionRes || !actionRes.ok || !args || !args.return_screenshot) {
    return { content, isError: !actionRes || !actionRes.ok };
  }
  const afterMs = Math.max(100, Math.min(5000, Number(args.after_ms || 500)));
  await new Promise((r) => setTimeout(r, afterMs));
  const shotArgs = {};
  if (args.window_id) shotArgs.window_id = args.window_id;
  else if (args.screenshot_app || args.app || actionRes.frontmost_app) {
    shotArgs.app = args.screenshot_app || args.app || actionRes.frontmost_app;
  }
  const shot = await callDaemon(Object.assign({
    urlPath: '/tool',
    method: 'POST',
    clientId: 'devzone-bridge',
    body: { tool: 'screenshot', arguments: shotArgs },
  }, clientOpts));
  if (shot && shot.ok) {
    const { base64_image, mime_type, ...meta } = shot;
    content.push({ type: 'text', text: JSON.stringify(meta, null, 2) });
    if (base64_image) {
      content.push({ type: 'image', data: base64_image, mimeType: mime_type || 'image/jpeg' });
    }
  } else {
    content.push({ type: 'text', text: JSON.stringify({ screenshot_error: shot && shot.error }, null, 2) });
  }
  return { content, isError: false };
};

const buildComputerUseMcpServer = async ({ log, clientOpts = {} } = {}) => {
  if (!canAttachComputerUse(clientOpts)) return null;

  const sdk = await import('@anthropic-ai/claude-agent-sdk');
  const { createSdkMcpServer, tool } = sdk;

  const runTool = (toolName, args, idempotent = false) =>
    callDaemon(Object.assign({
      urlPath: '/tool',
      method: 'POST',
      clientId: 'devzone-bridge',
      body: { tool: toolName, arguments: args || {} },
      idempotent,
    }, clientOpts));

  const targetShape = {
    window_id: z.number().int().optional().describe('Target window_id (daemon focuses & confirms before acting).'),
    app: z.string().optional().describe('Exact approved app name or bundle ID.'),
  };
  const postShotShape = {
    return_screenshot: z.boolean().optional(),
    after_ms: z.number().int().optional(),
    screenshot_app: z.string().optional(),
  };

  const tools = [
    tool('check_permissions', 'Check OBTO Computer Use permissions, mode, policy, and active session grants.', {
      prompt: z.boolean().optional(),
    }, async (args) => formatResult(await runTool('check_permissions', args))),

    tool('get_policy', 'Read deny-by-default policy, approved apps, and active timed session grants.', {},
      async () => formatResult(await runTool('get_policy', {}))),

    tool('pause_control', 'Immediately engage Pause on OBTO Computer Use (interrupts in-flight actions; resume is local-only).', {},
      async () => formatResult(await callDaemon(Object.assign({
        urlPath: '/pause', method: 'POST', clientId: 'devzone-bridge', body: {}, timeoutMs: 5000,
      }, clientOpts)))),

    tool('kill_daemon', 'Immediately engage Emergency Kill Switch on OBTO Computer Use.', {},
      async () => formatResult(await callDaemon(Object.assign({
        urlPath: '/kill', method: 'POST', clientId: 'devzone-bridge', body: {}, timeoutMs: 5000,
      }, clientOpts)))),

    tool('list_windows', 'List open macOS windows with window_id, bundle_id, and policy_status.', {
      app: z.string().optional(),
    }, async (args) => formatResult(await runTool('list_windows', args))),

    tool('focus_window', 'Bring an approved app (exact name or bundle ID) to the foreground.', {
      app: z.string().min(1),
    }, async (args) => formatResult(await runTool('focus_window', args, true))),

    tool('screenshot', 'Capture a window strictly by window_id (requires active session grant for devzone-bridge).', {
      app: z.string().optional(),
      window_id: z.number().int().optional(),
      region: z.object({ x: z.number().int(), y: z.number().int(), width: z.number().int(), height: z.number().int() }).optional(),
      grid: z.boolean().optional(),
      grid_step: z.number().int().optional(),
      cursor: z.boolean().optional(),
      max_width: z.number().int().optional(),
      format: z.enum(['jpeg', 'png']).optional(),
      quality: z.number().optional(),
    }, async (args) => {
      const res = await runTool('screenshot', args, false);
      if (!res || !res.ok) return formatResult(res);
      const { base64_image, mime_type, ...meta } = res;
      const content = [{ type: 'text', text: JSON.stringify(meta, null, 2) }];
      if (base64_image) content.push({ type: 'image', data: base64_image, mimeType: mime_type || 'image/jpeg' });
      return { content };
    }),

    tool('get_ui_tree', 'Inspect native macOS Accessibility UI tree for an exact approved app (requires session grant).', {
      app: z.string().optional(),
      max_depth: z.number().int().optional(),
      max_elements: z.number().int().optional(),
    }, async (args) => formatResult(await runTool('get_ui_tree', args, false))),

    tool('click', 'Click at global logical (x, y) inside an approved read_write window.', Object.assign({
      x: z.number(),
      y: z.number(),
      button: z.enum(['left', 'right', 'middle']).optional(),
      clicks: z.number().int().optional(),
      modifiers: z.array(z.enum(['ctrl', 'cmd', 'alt', 'shift'])).optional(),
    }, targetShape, postShotShape), async (args) => maybeWithScreenshot(await runTool('click', args, true), args, clientOpts)),

    tool('move_mouse', 'Move mouse to (x, y) inside an approved read_write window.', Object.assign({
      x: z.number(),
      y: z.number(),
    }, targetShape, postShotShape), async (args) => maybeWithScreenshot(await runTool('move_mouse', args, true), args, clientOpts)),

    tool('drag', 'Drag from (x1, y1) to (x2, y2) inside an approved read_write window.', Object.assign({
      x1: z.number(),
      y1: z.number(),
      x2: z.number(),
      y2: z.number(),
      steps: z.number().int().optional(),
    }, targetShape, postShotShape), async (args) => maybeWithScreenshot(await runTool('drag', args, true), args, clientOpts)),

    tool('scroll', 'Scroll at optional (x, y) inside an approved read_write window.', Object.assign({
      x: z.number().optional(),
      y: z.number().optional(),
      dx: z.number().int().optional(),
      dy: z.number().int(),
    }, targetShape, postShotShape), async (args) => maybeWithScreenshot(await runTool('scroll', args, true), args, clientOpts)),

    tool('type_text', 'Type text (max 2000 chars) via hardware scan codes into an approved read_write app.', Object.assign({
      text: z.string(),
      delay_ms: z.number().int().optional(),
    }, targetShape, postShotShape), async (args) => maybeWithScreenshot(await runTool('type_text', args, true), args, clientOpts)),

    tool('paste_text', 'Paste text via clipboard (restoring previous clipboard) into an approved read_write app.', Object.assign({
      text: z.string(),
      shortcut: z.enum(['ctrl+v', 'cmd+v']).optional(),
    }, targetShape, postShotShape), async (args) => maybeWithScreenshot(await runTool('paste_text', args, true), args, clientOpts)),

    tool('press_key', 'Press a key with physical modifiers (global OS shortcuts blocked).', Object.assign({
      key: z.string().min(1),
      modifiers: z.array(z.enum(['ctrl', 'cmd', 'alt', 'shift'])).optional(),
      repeat: z.number().int().optional(),
    }, targetShape, postShotShape), async (args) => maybeWithScreenshot(await runTool('press_key', args, true), args, clientOpts)),

    tool('wait', 'Wait 100..10000 ms for UI settlement.', Object.assign({
      ms: z.number().int().optional(),
    }, postShotShape), async (args) => {
      const ms = Math.max(100, Math.min(10000, Number(args.ms || 1000)));
      await new Promise((r) => setTimeout(r, ms));
      return maybeWithScreenshot({ ok: true, waited_ms: ms }, args, clientOpts);
    }),
  ];

  const server = createSdkMcpServer({
    name: 'obto_computer_use',
    version: '1.2.0',
    tools,
  });

  if (log) log('info', 'in-process obto_computer_use MCP server ready', { tools: tools.length });
  return server;
};

module.exports = {
  COMPUTER_USE_AUTO_ALLOWED_TOOLS,
  COMPUTER_USE_READ_GRANT_TOOLS,
  COMPUTER_USE_WRITE_TOOLS,
  DISALLOWED_USER_COMPUTER_USE_TOOLS,
  canAttachComputerUse,
  buildComputerUseMcpServer,
};
