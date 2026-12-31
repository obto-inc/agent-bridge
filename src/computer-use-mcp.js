'use strict';

// In-process SDK MCP server for OBTO Computer Use inside @obtoai/agent-bridge.
// Eliminates per-turn stdio child processes and hardcoded repo paths (Q1, C5).
//
// Security model (C1, C2, C3, R2):
//   - Authenticates strictly with the per-client `devzone-bridge` token.
//   - Every tool call carries `thread_id` bound to the owning bridge thread, so
//     the daemon enforces timed SessionGrants per (client, thread, app) (R2).
//   - `wait` is a pure sleep tool with NO screenshot capability (R2).
//   - Every tool name of the user-level `~/.claude.json` `obto-computer-use`
//     server is explicitly listed in DISALLOWED_USER_COMPUTER_USE_TOOLS so SDK
//     wildcard differences cannot double-load tools under `claude-code`.

const { z } = require('zod/v4');
const {
  isComputerUseEnabled,
  loadClientToken,
  callDaemon,
} = require('./computer-use-client');

const ALL_TOOL_BASENAMES = Object.freeze([
  'check_permissions',
  'get_policy',
  'pause_control',
  'kill_daemon',
  'list_windows',
  'focus_window',
  'screenshot',
  'get_ui_tree',
  'click',
  'move_mouse',
  'drag',
  'scroll',
  'type_text',
  'paste_text',
  'press_key',
  'wait',
]);

// Safe metadata & emergency-stop tools that may run without a human relay prompt.
// NOTE: `wait` is pure sleep (no screenshot), and `screenshot`/`get_ui_tree` are
// deliberately EXCLUDED (C2, R2).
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

// Explicit tool names (plus wildcard) for the user-level ~/.claude.json server
// `obto-computer-use` so bridge sessions never double-load it regardless of SDK
// wildcard support.
const DISALLOWED_USER_COMPUTER_USE_TOOLS = Object.freeze([
  'mcp__obto-computer-use__*',
  ...ALL_TOOL_BASENAMES.map((name) => 'mcp__obto-computer-use__' + name),
]);

const canAttachComputerUse = (opts = {}) => {
  if (!isComputerUseEnabled(opts)) return false;
  return Boolean(loadClientToken('devzone-bridge', opts));
};

const formatResult = (res) => ({
  content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
  isError: !res || !res.ok,
});

const maybeWithScreenshot = async (actionRes, args, threadId, clientOpts) => {
  const content = [{ type: 'text', text: JSON.stringify(actionRes, null, 2) }];
  if (!actionRes || !actionRes.ok || !args || !args.return_screenshot) {
    return { content, isError: !actionRes || !actionRes.ok };
  }
  const afterMs = Math.max(100, Math.min(5000, Number(args.after_ms || 500)));
  await new Promise((r) => setTimeout(r, afterMs));

  // Enforce same-app screenshot target (never let screenshot_app diverge from action target, R2)
  const shotArgs = {};
  if (args.window_id) {
    shotArgs.window_id = args.window_id;
    if (args.app) shotArgs.app = args.app;
  } else if (args.app || actionRes.frontmost_app) {
    shotArgs.app = args.app || actionRes.frontmost_app;
  }
  if (args.screenshot_app && shotArgs.app && args.screenshot_app.toLowerCase() !== shotArgs.app.toLowerCase()) {
    content.push({
      type: 'text',
      text: JSON.stringify({ screenshot_error: 'Refused: screenshot_app must match the action target app.' }),
    });
    return { content, isError: false };
  }

  const shot = await callDaemon(Object.assign({
    urlPath: '/tool',
    method: 'POST',
    clientId: 'devzone-bridge',
    body: { tool: 'screenshot', arguments: shotArgs, thread_id: threadId || '' },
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

const buildComputerUseMcpServer = async ({ threadId = '', log, clientOpts = {} } = {}) => {
  if (!canAttachComputerUse(clientOpts)) return null;

  const sdk = await import('@anthropic-ai/claude-agent-sdk');
  const { createSdkMcpServer, tool } = sdk;

  const runTool = (toolName, args, idempotent = false) =>
    callDaemon(Object.assign({
      urlPath: '/tool',
      method: 'POST',
      clientId: 'devzone-bridge',
      body: { tool: toolName, arguments: args || {}, thread_id: threadId || '' },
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

    tool('list_windows', 'List open macOS windows with window_id, bundle_id, and policy_status (titles redacted unless readable).', {
      app: z.string().optional(),
    }, async (args) => formatResult(await runTool('list_windows', args))),

    tool('focus_window', 'Bring an approved app (exact name or bundle ID) to the foreground.', {
      app: z.string().min(1),
    }, async (args) => formatResult(await runTool('focus_window', args, true))),

    tool('screenshot', 'Capture a window strictly by window_id (requires active per-thread session grant).', {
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

    tool('get_ui_tree', 'Inspect native macOS Accessibility UI tree for an exact approved app (requires per-thread grant).', {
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
    }, targetShape, postShotShape), async (args) => maybeWithScreenshot(await runTool('click', args, true), args, threadId, clientOpts)),

    tool('move_mouse', 'Move mouse to (x, y) inside an approved read_write window.', Object.assign({
      x: z.number(),
      y: z.number(),
    }, targetShape, postShotShape), async (args) => maybeWithScreenshot(await runTool('move_mouse', args, true), args, threadId, clientOpts)),

    tool('drag', 'Drag from (x1, y1) to (x2, y2) inside an approved read_write window.', Object.assign({
      x1: z.number(),
      y1: z.number(),
      x2: z.number(),
      y2: z.number(),
      steps: z.number().int().optional(),
    }, targetShape, postShotShape), async (args) => maybeWithScreenshot(await runTool('drag', args, true), args, threadId, clientOpts)),

    tool('scroll', 'Scroll at optional (x, y) inside an approved read_write window.', Object.assign({
      x: z.number().optional(),
      y: z.number().optional(),
      dx: z.number().int().optional(),
      dy: z.number().int(),
    }, targetShape, postShotShape), async (args) => maybeWithScreenshot(await runTool('scroll', args, true), args, threadId, clientOpts)),

    tool('type_text', 'Type text (~320 chars at default 20ms delay; 18s estimated duration cap, hard max 2000 chars at 0ms) via hardware scan codes into an approved read_write app. Use paste_text for longer strings.', Object.assign({
      text: z.string(),
      delay_ms: z.number().int().optional(),
    }, targetShape, postShotShape), async (args) => maybeWithScreenshot(await runTool('type_text', args, true), args, threadId, clientOpts)),

    tool('paste_text', 'Paste text via clipboard (restoring previous clipboard) into an approved read_write app.', Object.assign({
      text: z.string(),
      shortcut: z.enum(['ctrl+v', 'cmd+v']).optional(),
    }, targetShape, postShotShape), async (args) => maybeWithScreenshot(await runTool('paste_text', args, true), args, threadId, clientOpts)),

    tool('press_key', 'Press a key with physical modifiers (global OS shortcuts blocked).', Object.assign({
      key: z.string().min(1),
      modifiers: z.array(z.enum(['ctrl', 'cmd', 'alt', 'shift'])).optional(),
      repeat: z.number().int().optional(),
    }, targetShape, postShotShape), async (args) => maybeWithScreenshot(await runTool('press_key', args, true), args, threadId, clientOpts)),

    // Pure wait tool — NO screenshot options (R2)
    tool('wait', 'Wait 100..10000 ms for UI settlement (pure wait; never captures screenshots).', {
      ms: z.number().int().optional(),
    }, async (args) => {
      const ms = Math.max(100, Math.min(10000, Number(args.ms || 1000)));
      await new Promise((r) => setTimeout(r, ms));
      return formatResult({ ok: true, waited_ms: ms });
    }),
  ];

  const server = createSdkMcpServer({
    name: 'obto_computer_use',
    version: '1.2.1',
    tools,
  });

  if (log) log('info', 'in-process obto_computer_use MCP server ready', { threadId, tools: tools.length });
  return server;
};

module.exports = {
  ALL_TOOL_BASENAMES,
  COMPUTER_USE_AUTO_ALLOWED_TOOLS,
  COMPUTER_USE_READ_GRANT_TOOLS,
  COMPUTER_USE_WRITE_TOOLS,
  DISALLOWED_USER_COMPUTER_USE_TOOLS,
  canAttachComputerUse,
  buildComputerUseMcpServer,
};
