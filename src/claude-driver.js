'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { encodeProjectDir } = require('./session-scanner');
const bridgeHttp = require('./bridge-http');
const { buildBridgeMcpServer } = require('./bridge-mcp-server');
const {
  COMPUTER_USE_AUTO_ALLOWED_TOOLS,
  COMPUTER_USE_READ_GRANT_TOOLS,
  COMPUTER_USE_WRITE_TOOLS,
  DISALLOWED_USER_COMPUTER_USE_TOOLS,
  buildComputerUseMcpServer,
} = require('./computer-use-mcp');
const { callDaemon } = require('./computer-use-client');
// Phase 5a — when this engine first touches a thread that already has bridge
// history (provider switch / adopted thread), inject that history into the
// first prompt so the session starts with context instead of amnesia.
const { buildHistoryBlock } = require('./history');

// The daemon imports the Claude Agent SDK through an npm-link symlink, and in
// that context the SDK's own native-binary auto-detection fails with
// "Claude Code native binary not found" even though the version-matched binary
// IS present (verified: the bundled binary runs, and passing an explicit path
// works). So we resolve the binary ourselves and pass it via
// options.pathToClaudeCodeExecutable. Order: CLAUDE_CODE_PATH env -> the user's
// installed `claude` (PATH, ~/.local/bin, ~/.claude/local) -> the SDK's
// bundled, version-matched binary (computed from THIS file's real path, so it
// survives the symlink) -> the user's installed Claude Code (VS Code extension /
// ~/.claude/local). null lets the SDK attempt its own detection as a last resort.
const resolveClaudeBinary = () => {
  const tryPath = (p) => { try { return p && fs.existsSync(p) ? p : null; } catch (_) { return null; } };
  const env = tryPath(process.env.CLAUDE_CODE_PATH);
  if (env) return env;
  // The user's own installed Claude Code comes BEFORE the SDK's bundled copy: it
  // is the binary the user signs in with (`claude` then /login), and macOS lets
  // only that binary read its Keychain login. The bundled copy answered every
  // turn "Not logged in · Please run /login" (witnessed 2026-10-17, bundled
  // 2.1.138 vs installed 2.1.296).
  const onPath = (() => {
    const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean)
      .concat([path.join(os.homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin']);
    for (const d of dirs) {
      const p = tryPath(path.join(d, 'claude'));
      if (p) return p;
    }
    return null;
  })();
  if (onPath) return onPath;
  const local0 = tryPath(path.join(os.homedir(), '.claude', 'local', 'claude'));
  if (local0) return local0;
  const bundled = tryPath(path.join(
    __dirname, '..', 'node_modules', '@anthropic-ai',
    'claude-agent-sdk-' + process.platform + '-' + process.arch, 'claude',
  ));
  if (bundled) return bundled;
  try {
    const extRoot = path.join(os.homedir(), '.vscode', 'extensions');
    const exts = fs.readdirSync(extRoot)
      .filter((d) => d.startsWith('anthropic.claude-code-'))
      .sort().reverse();
    for (const d of exts) {
      const p = tryPath(path.join(extRoot, d, 'resources', 'native-binary', 'claude'));
      if (p) return p;
    }
  } catch (_) {}
  const local = tryPath(path.join(os.homedir(), '.claude', 'local', 'claude'));
  if (local) return local;
  return null;
};

const CLAUDE_BIN = resolveClaudeBinary();

// Per-thread promise queue. Concurrent AMQP messages targeting the same thread
// are serialized so first-touch session creation completes before any resume,
// and consecutive resumes don't race the JSONL writer.
const queues = new Map();

// Freshness guard was for the niche case of a user running
// `claude --resume <daemon-spawned sid>` interactively while the daemon is
// driving the same session. In practice the SDK does post-iteration writes
// to the JSONL that the daemon doesn't see, so the guard was misfiring on
// every resume after first-touch. Default: OFF. Set BRIDGE_LIVE_GUARD=1
// to re-enable.
const FRESHNESS_THRESHOLD_MS =
  parseInt(process.env.BRIDGE_LIVE_THRESHOLD_MS || '60000', 10);
const LIVE_GUARD_DISABLED = process.env.BRIDGE_LIVE_GUARD !== '1';
const ALLOW_ALL = process.env.BRIDGE_ALLOW_ALL === '1';
const RELAY_PERMISSIONS = process.env.BRIDGE_RELAY_PERMISSIONS === '1';
const RELAY_TIMEOUT_MS =
  parseInt(process.env.BRIDGE_RELAY_TIMEOUT_MS || '600000', 10);

const statMtimeMs = (jsonlPath) => {
  if (!jsonlPath) return null;
  try {
    return fs.statSync(jsonlPath).mtimeMs;
  } catch (_) {
    return null;
  }
};

// Decide whether the JSONL was written by something other than this daemon
// since our last drive. If we have a known-mtime baseline, current mtime
// must match it (within fs-precision tolerance) — anything else means an
// external writer (interactive `claude --resume` etc.) is touching the file.
// If we have no baseline (first drive on this binding), fall back to a
// time-based heuristic so we don't barge in on a hot interactive session.
const isStaleVsBaseline = (jsonlPath, baselineMtimeMs) => {
  if (LIVE_GUARD_DISABLED) return false;
  if (!jsonlPath) return false;
  const cur = statMtimeMs(jsonlPath);
  if (cur == null) return false;
  if (baselineMtimeMs == null) {
    return Date.now() - cur < FRESHNESS_THRESHOLD_MS;
  }
  return Math.abs(cur - baselineMtimeMs) > 100;
};

// Tools auto-approved without any human in the loop. The bridge_* tools are
// served by our in-process SDK MCP server registered as "bridge", so their
// fully-qualified names are mcp__bridge__*.
const ALLOWED_TOOLS = new Set([
  'mcp__bridge__bridge_post',
  'mcp__bridge__bridge_thread_read',
  ...COMPUTER_USE_AUTO_ALLOWED_TOOLS,
  'Read',
  'Glob',
  'Grep',
  'WebSearch',
  'WebFetch',
  'NotebookRead',
  'TodoWrite',
]);

const COMPUTER_USE_GATED_READ_SET = new Set(COMPUTER_USE_READ_GRANT_TOOLS);
const COMPUTER_USE_GATED_WRITE_SET = new Set(COMPUTER_USE_WRITE_TOOLS);

// Per-thread active timed session grants cached locally after verified human
// Permission Relay approval (backed by daemon-enforced TTL in OBTO Computer Use.app).
// Key: `${threadId}:${app.toLowerCase()}` -> { mode: 'read_only'|'read_write', expiresAt }
const threadComputerUseGrants = new Map();

const hasActiveLocalGrant = (threadId, appName, needsWrite) => {
  if (!threadId || !appName) return false;
  const g = threadComputerUseGrants.get(threadId + ':' + String(appName).toLowerCase());
  if (!g || Date.now() >= g.expiresAt) return false;
  if (needsWrite && g.mode !== 'read_write') return false;
  return true;
};

const issueDaemonSessionGrant = async ({ threadId, app, bundleId, mode, decidedBy, log }) => {
  if (!app) return false;
  const ttlSeconds = 600; // 10-minute timed session grant (C1/C2)
  const res = await callDaemon({
    urlPath: '/grant',
    method: 'POST',
    clientId: 'devzone-bridge-control',
    body: {
      client_id: 'devzone-bridge',
      app,
      bundle_id: bundleId || '',
      mode,
      ttl_seconds: ttlSeconds,
      granted_by: decidedBy || 'devzone-human',
      thread_id: threadId || '',
    },
    timeoutMs: 3000,
  });
  if (res && res.ok) {
    threadComputerUseGrants.set(threadId + ':' + String(app).toLowerCase(), {
      mode,
      expiresAt: Date.now() + ttlSeconds * 1000,
    });
    if (log) log('info', 'issued timed computer_use session grant', { threadId, app, mode, ttlSeconds });
    return true;
  }
  if (log) log('warn', 'failed to issue computer_use session grant', { threadId, app, mode, error: res && res.message || res && res.error });
  return false;
};

// ── Permission relay ──────────────────────────────────────────────────────
// Single-pending-per-thread. If Claude requests a tool needing approval, we
// register the request with the bridge, post a question, and wait for a HUMAN
// decision.
//
// P0-3 (beta.37): reply frames carry no authority. Before, any frame whose body
// was "approve"/"yes" resolved the request, and the agent's own bridge_post
// (auto-approved, role agent) lands on the same channel, so the model could
// approve its own Bash call. Now the bridge records the decision server side,
// only from the human paths (the bridge page session cookie, or DevZone as the
// owning OBTO user), bound to this permId, with an expiry, and hands it to us
// exactly once via POST /api/bridge/perm {action:'consume'}. A frame only tells
// us when to ask; a poll covers a lost frame. Anything unexpected = deny.

const PERM_POLL_MS = parseInt(process.env.BRIDGE_PERM_POLL_MS || '5000', 10);
const pendingPermissions = new Map();

const newPermId = () => 'perm-' + crypto.randomBytes(8).toString('hex');

// Settles a pending request once; later calls are no-ops.
const settle = (threadId, pending, decision, log) => {
  if (pending.settled) return;
  pending.settled = true;
  if (pendingPermissions.get(threadId) === pending) pendingPermissions.delete(threadId);
  clearTimeout(pending.timeoutHandle);
  clearInterval(pending.pollHandle);
  log('info', 'permission relay: resolved', {
    threadId,
    permId: pending.permId,
    toolName: pending.toolName,
    approved: decision.behavior === 'allow',
    decidedVia: decision.decidedVia || null,
  });
  pending.resolve(decision.behavior === 'allow'
    ? { behavior: 'allow', updatedInput: pending.input }
    : { behavior: 'deny', message: decision.message });
};

// Ask the bridge for the human decision. Resolves the pending request when one
// exists; leaves it waiting while the bridge says 'pending'; denies on any
// other answer (expired, unknown, consumed elsewhere, transport error).
const checkDecision = async (threadId, pending, log) => {
  if (pending.settled || pending.checking) return;
  pending.checking = true;
  try {
    const r = await bridgeHttp.consumePermission(threadId, pending.permId);
    if (pending.settled) return;
    const d = r && r.data ? r.data : {};
    if (r && r.ok && d.decision === 'pending') return;
    if (r && r.ok && d.decision === 'allow' && d.decidedBy && d.decidedBy.kind === 'human') {
      settle(threadId, pending, { behavior: 'allow', decidedVia: d.decidedBy.via }, log);
      return;
    }
    if (r && r.ok && d.decision === 'deny') {
      settle(threadId, pending, {
        behavior: 'deny',
        decidedVia: d.decidedBy && d.decidedBy.via,
        message: 'Human declined the ' + pending.toolName + ' request.',
      }, log);
      return;
    }
    if (r && r.status >= 500) return; // transient: the timeout still bounds the wait
    settle(threadId, pending, {
      behavior: 'deny',
      message: 'Permission request ' + pending.permId + ' was not approved (' +
        (d.decision || d.error || ('status ' + (r && r.status))) + ').',
    }, log);
  } catch (err) {
    log('warn', 'permission relay: decision check failed', {
      threadId, permId: pending.permId, error: err && err.message ? err.message : String(err),
    });
  } finally {
    pending.checking = false;
  }
};

const requestPermissionViaBridge = async (threadId, toolName, input, log) => {
  if (pendingPermissions.has(threadId)) {
    return {
      behavior: 'deny',
      message:
        'Another permission request is already pending on this thread; the daemon ' +
        'does not multiplex permissions per thread. Wait and retry.',
    };
  }

  const permId = newPermId();
  const ttlSeconds = Math.max(30, Math.floor(RELAY_TIMEOUT_MS / 1000));
  let inputJson;
  try {
    inputJson = JSON.stringify(input, null, 2);
  } catch (_) {
    inputJson = '<unserializable>';
  }

  // Register first: with no server-side record no human decision can ever
  // exist, so fail closed.
  try {
    const reg = await bridgeHttp.requestPermission({ threadId, permId, toolName, ttlSeconds });
    if (!reg.ok || !reg.data || reg.data.registered !== true) {
      throw new Error('register returned status ' + reg.status +
        (reg.data && reg.data.error ? ' ' + reg.data.error : ''));
    }
  } catch (err) {
    log('error', 'permission relay: register failed', {
      threadId, permId, error: err && err.message ? err.message : String(err),
    });
    return {
      behavior: 'deny',
      message:
        'Permission relay could not register the request with the bridge (' +
        (err && err.message ? err.message : String(err)) + '); denied.',
    };
  }

  const minutes = Math.max(1, Math.floor(RELAY_TIMEOUT_MS / 60000));
  const body =
    '🔐 Permission request ' + permId +
    '\n\nTool: ' + toolName +
    '\nInput:\n' + inputJson +
    '\n\nReply "approve" from the bridge page or DevZone to allow; any other reply ' +
    'denies. Only you can approve: replies from the agent do not count. Times out in ' +
    minutes + ' minute' + (minutes === 1 ? '' : 's') + '.';

  log('info', 'permission relay: posting question', { threadId, permId, toolName });

  try {
    const r = await bridgeHttp.postMessage({
      threadId,
      author: 'claude-bridge-perm',
      role: 'agent',
      kind: 'question',
      body,
    });
    if (!r.ok) {
      throw new Error('post returned status ' + r.status);
    }
  } catch (err) {
    log('error', 'permission relay: post failed', {
      threadId,
      permId,
      error: err && err.message ? err.message : String(err),
    });
    bridgeHttp.cancelPermission(permId).catch(() => {});
    return {
      behavior: 'deny',
      message:
        'Permission relay failed to post the question to the bridge: ' +
        (err && err.message ? err.message : String(err)),
    };
  }

  return await new Promise((resolve) => {
    const pending = { permId, toolName, input, resolve, settled: false, checking: false };
    pending.timeoutHandle = setTimeout(() => {
      log('warn', 'permission relay: timed out', { threadId, permId, toolName });
      bridgeHttp.cancelPermission(permId).catch(() => {});
      settle(threadId, pending, {
        behavior: 'deny',
        message:
          'Permission request timed out — no human reply within ' + minutes +
          ' minute' + (minutes === 1 ? '' : 's') + '.',
      }, log);
    }, RELAY_TIMEOUT_MS);
    pending.pollHandle = setInterval(() => { checkDecision(threadId, pending, log); }, PERM_POLL_MS);
    if (pending.pollHandle.unref) pending.pollHandle.unref();
    pendingPermissions.set(threadId, pending);
  });
};

// Called by the daemon for every reply frame. Returns true while the thread has
// a pending permission request, so the frame never starts a turn; the frame's
// body and role are NOT trusted — only the bridge's recorded human decision
// resolves the request.
const tryResolvePermission = async (threadId, payload, log) => {
  const pending = pendingPermissions.get(threadId);
  if (!pending) return false;
  const p = payload && typeof payload === 'object' ? payload : { body: payload };
  log('info', 'permission relay: frame while pending, checking bridge decision', {
    threadId,
    permId: pending.permId,
    role: p.role || null,
    author: p.author || null,
  });
  await checkDecision(threadId, pending, log);
  return true;
};

const buildPermissionOptions = (log, threadId) => {
  if (ALLOW_ALL) {
    log('warn', 'BRIDGE_ALLOW_ALL=1 — bypassing all tool permissions', { threadId });
    return {
      permissionMode: 'bypassPermissions',
      bypassPermissionsModeAcknowledged: true,
    };
  }
  return {
    canUseTool: async (toolName, input) => {
      if (ALLOWED_TOOLS.has(toolName)) {
        return { behavior: 'allow', updatedInput: input };
      }
      // Check active timed session grant for gated computer-use read/write tools (C1, C2).
      // The daemon itself still enforces grant expiry, local app approval, Pause, and Kill Switch.
      const isCuRead = COMPUTER_USE_GATED_READ_SET.has(toolName);
      const isCuWrite = COMPUTER_USE_GATED_WRITE_SET.has(toolName);
      if (isCuRead || isCuWrite) {
        const targetApp = input && typeof input.app === 'string' ? input.app.trim() : '';
        if (targetApp && hasActiveLocalGrant(threadId, targetApp, isCuWrite)) {
          return { behavior: 'allow', updatedInput: input };
        }
        if (RELAY_PERMISSIONS) {
          const decision = await requestPermissionViaBridge(threadId, toolName, input, log);
          if (decision && decision.behavior === 'allow' && targetApp) {
            await issueDaemonSessionGrant({
              threadId,
              app: targetApp,
              mode: isCuWrite ? 'read_write' : 'read_only',
              decidedBy: decision.decidedBy || 'devzone-human',
              log,
            });
          }
          return decision;
        }
      }
      if (RELAY_PERMISSIONS) {
        return await requestPermissionViaBridge(threadId, toolName, input, log);
      }
      log('info', 'tool denied by bridge policy', { threadId, toolName });
      return {
        behavior: 'deny',
        message:
          'This is a bridge-spawned session running unattended on the user\'s ' +
          'machine. The tool "' + toolName + '" is not on the auto-approved ' +
          'list and BRIDGE_RELAY_PERMISSIONS is not enabled. To use it, post a ' +
          'message via bridge_post with kind="question" on threadId="' + threadId + '" ' +
          'explaining what you need to do, then end your turn — a human will ' +
          'reply with guidance, and you can re-evaluate when the bridge resumes ' +
          'you on the next message.',
      };
    },
  };
};

// ── Driving sessions ──────────────────────────────────────────────────────

// Security — the envelope header is structured metadata the agent reads to
// know who/what/when. threadId and (less so) author are user-influenced, so a
// value containing ']', '|', or a newline could forge a second envelope or
// inject framing. Strip the delimiter chars + control chars from every header
// field; the body (the actual human message) is left intact — it's meant to
// be free text and the agent treats it as the task, not as protocol.
const sanitizeHeaderField = (v) =>
  String(v == null ? '' : v)
    .replace(/[\x00-\x1F\x7F]/g, ' ') // control chars (incl. newlines) → space
    .replace(/[\[\]|]/g, '')          // envelope delimiters
    .trim()
    .slice(0, 200);

const buildEnvelope = (payload) => {
  const head =
    '[Agent Bridge | thread:' + sanitizeHeaderField(payload.threadId || '?') +
    ' | from:' + sanitizeHeaderField(payload.author || 'unknown') +
    ' | role:' + sanitizeHeaderField(payload.role || 'human') +
    ' | ts:' + sanitizeHeaderField(payload.createdAt || new Date().toISOString()) +
    (payload.messageId ? ' | messageId:' + sanitizeHeaderField(payload.messageId) : '') +
    ']';
  const body = (payload.body || '').toString();
  return head + '\n\n' + body;
};

// Phase 6.4 — image attachments. When payload.attachmentIds is non-empty,
// download each via the bridge HTTP API and assemble a multimodal user
// message (image blocks + text envelope) as an async iterable, which the
// Claude Agent SDK accepts in lieu of a plain prompt string. With no
// attachments, returns the envelope text as-is — zero overhead on the
// hot text-only path.
const buildPromptForSdk = async (payload, envelopeText, log) => {
  const ids = Array.isArray(payload && payload.attachmentIds)
    ? payload.attachmentIds.filter(Boolean)
    : [];
  if (ids.length === 0) return envelopeText;

  const blocks = [];
  for (const id of ids) {
    try {
      const r = await bridgeHttp.getAttachmentBytes(id);
      if (r && r.ok) {
        blocks.push({
          type: 'image',
          source: {
            type: 'base64',
            media_type: r.mimeType || 'image/png',
            data: r.base64,
          },
        });
      } else {
        if (log) log('warn', 'attachment fetch failed', { id, status: r && r.status });
      }
    } catch (e) {
      if (log) log('warn', 'attachment fetch threw', {
        id,
        error: e && e.message ? e.message : String(e),
      });
    }
  }
  // No images survived the fetch — fall back to text-only so the turn still
  // runs (with degraded context). The agent has the envelope; the user will
  // see their own bubble with images in the bridge UI.
  if (blocks.length === 0) return envelopeText;

  blocks.push({ type: 'text', text: envelopeText });
  return (async function* () {
    yield { type: 'user', message: { role: 'user', content: blocks } };
  })();
};

const buildMcpServers = async (bridgeServer, log) => {
  const servers = { bridge: bridgeServer };
  const cu = await buildComputerUseMcpServer({ log });
  if (cu) {
    servers.obto_computer_use = cu;
  }
  return servers;
};

const buildBootstrapPrompt = (payload, { hasComputerUse = false } = {}) =>
  buildEnvelope(payload) +
  '\n\n---\n' +
  'You are a Claude session spawned by the OBTO Agent Bridge daemon to handle ' +
  'thread "' + payload.threadId + '". The human who sent the message above is ' +
  'NOT watching your terminal output — they are on the OBTO bridge web UI ' +
  '(possibly on their phone). You CANNOT reach them with plain text replies. ' +
  'The ONLY way to communicate back is to call the in-process bridge MCP tools ' +
  'served by the "bridge" server (running locally inside this daemon).\n\n' +
  'TOOLS YOU MUST USE — by their fully-qualified MCP names:\n' +
  '  • mcp__bridge__bridge_post — post a reply on this thread\n' +
  '  • mcp__bridge__bridge_thread_read — read prior messages on this thread\n' +
  (hasComputerUse
    ? '  • mcp__obto_computer_use__* — inspect or control explicitly approved local macOS apps (deny-by-default; read-only tools are allowed, input actions require human approval)\n'
    : '') +
  '\n' +
  'Do NOT use mcp__claude_ai_OBTO-APP__bridge_post if it appears in your tool ' +
  'list — that one routes through an unreliable proxy that times out and will ' +
  'silently fail. Always prefer mcp__bridge__*.\n\n' +
  'Workflow rules (apply to this turn AND every future turn on this thread):\n' +
  '  1. Investigate / do the requested work using the tools you have.\n' +
  '  2. Post your final answer via mcp__bridge__bridge_post(threadId="' + payload.threadId + '", ' +
       'body=<your reply text>, kind="result" for a finished answer, ' +
       '"status" for a progress update, "question" if you need clarification, ' +
       '"error" if something failed).\n' +
  '  3. If you need information from the human before you can finish, ' +
       'post a single question via mcp__bridge__bridge_post(kind="question") and ' +
       'end your turn. Do NOT speculate or do unrelated work while waiting.\n' +
  '  4. To see prior messages on this thread (e.g. on resume), call ' +
       'mcp__bridge__bridge_thread_read(threadId="' + payload.threadId + '").\n\n' +
  'IMPORTANT: end every turn with an mcp__bridge__bridge_post call. Plain-text ' +
  'replies in this conversation are invisible to the human and effectively dropped.\n\n' +
  'Now respond to the human message above.';

// bridgePosted: the model called bridge_post itself during this turn.
// finalText: the turn's last assistant text (the SDK result message's `result`
// when present, else the text of the last assistant message that had any).
// drive() relays finalText to the thread when the model did not post, so a
// reply never dies in the local JSONL (a resumed external session is never
// told about bridge_post — witnessed 2026-10-17: a 33-char answer, nothing
// on the thread).
const consumeQuery = async (q) => {
  let assistantTextChars = 0;
  let stopReason = null;
  let observedSessionId = null;
  let bridgePosted = false;
  let lastText = '';
  let resultText = '';

  for await (const event of q) {
    if (!event || typeof event !== 'object') continue;

    if (event.type === 'system' && event.subtype === 'init' && event.session_id) {
      observedSessionId = event.session_id;
    }

    if (event.type === 'assistant' && event.message && Array.isArray(event.message.content)) {
      let text = '';
      for (const c of event.message.content) {
        if (c && c.type === 'text' && typeof c.text === 'string') {
          assistantTextChars += c.text.length;
          text += c.text;
        }
        if (c && c.type === 'tool_use' && /(^|__)bridge_post$/.test(String(c.name || ''))) {
          bridgePosted = true;
        }
      }
      if (text.trim()) lastText = text;
    }

    if (event.type === 'result') {
      stopReason = event.subtype || event.stop_reason || 'done';
      if (typeof event.result === 'string') resultText = event.result;
      break;
    }
  }

  const finalText = (resultText.trim() ? resultText : lastText).trim();
  return { assistantTextChars, stopReason, observedSessionId, bridgePosted, finalText };
};

// beta.33 — the SDK reports EVERY spawn ENOENT as "Claude Code native binary
// not found", including the one Node raises when the child's cwd does not
// exist. When the cwd is the missing piece, say that instead (witnessed
// 2026-10-17: chat fcb87456 resumed in a deleted /private/tmp scratchpad).
const NATIVE_BINARY_RE = /native binary not found/i;
const explainSpawnError = (err, cwd) => {
  const msg = err && err.message ? err.message : String(err);
  if (!NATIVE_BINARY_RE.test(msg) || !cwd) return err;
  let exists = false;
  try { exists = fs.existsSync(cwd); } catch (_) {}
  if (exists) return err;
  const e = new Error('working directory missing: ' + cwd);
  e.cause = err;
  return e;
};

const runQuery = async (sdk, prompt, options) => {
  try {
    return await consumeQuery(sdk.query({ prompt, options }));
  } catch (err) {
    throw explainSpawnError(err, options && options.cwd);
  }
};

const driveFirstTouch = async ({ threadId, projectDir, payload, log }) => {
  const sdk = await import('@anthropic-ai/claude-agent-sdk');
  const bridgeServer = await buildBridgeMcpServer({ log });
  const mcpServers = await buildMcpServers(bridgeServer, log);
  // Phase 5a — prior thread history (empty string for brand-new threads).
  const historyBlock = await buildHistoryBlock({
    threadId,
    currentMessageId: payload.messageId,
    engineName: 'Claude',
    log,
  });
  const prompt = await buildPromptForSdk(
    payload,
    historyBlock + buildBootstrapPrompt(payload, { hasComputerUse: Boolean(mcpServers.obto_computer_use) }),
    log,
  );
  const options = Object.assign(
    {
      cwd: projectDir,
      mcpServers,
      // Prevent bridge sessions from double-loading user-level ~/.claude.json
      // `obto-computer-use` (which runs under `claude-code` without session grants).
      disallowedTools: [...DISALLOWED_USER_COMPUTER_USE_TOOLS],
    },
    CLAUDE_BIN ? { pathToClaudeCodeExecutable: CLAUDE_BIN } : {},
    buildPermissionOptions(log, threadId),
  );

  log('info', 'first-touch spawn', {
    threadId,
    projectDir,
    messageId: payload.messageId,
    attachments: (payload.attachmentIds || []).length,
  });

  const startedAt = Date.now();
  const { assistantTextChars, stopReason, observedSessionId, bridgePosted, finalText } =
    await runQuery(sdk, prompt, options);

  if (!observedSessionId) {
    throw new Error('no session_id observed from query() init event');
  }

  const jsonlPath = path.join(
    os.homedir(),
    '.claude',
    'projects',
    encodeProjectDir(projectDir),
    observedSessionId + '.jsonl',
  );

  const lastJsonlMtimeMs = statMtimeMs(jsonlPath);

  log('info', 'first-touch done', {
    threadId,
    sessionId: observedSessionId,
    stopReason,
    assistantTextChars,
    durationMs: Date.now() - startedAt,
    lastJsonlMtimeMs,
  });

  return {
    sessionId: observedSessionId,
    projectDir,
    jsonlPath,
    stopReason,
    assistantTextChars,
    lastJsonlMtimeMs,
    bridgePosted,
    finalText,
  };
};

// beta.31 — an adopted external session arrives with jsonlPath:null (the
// adoption payload names only sessionId + cwd). Locate the real file so the
// binding the daemon persists after this turn carries it, and the live-session
// guard has something to stat on the next turn. Claude's own dir encoding
// replaces more characters than encodeProjectDir does (dots, underscores), so
// fall back to the same root walk the discovery scanner uses.
const resolveSessionJsonl = (sessionId, projectDir) => {
  if (!sessionId) return null;
  if (projectDir) {
    const guess = path.join(os.homedir(), '.claude', 'projects',
      encodeProjectDir(projectDir), sessionId + '.jsonl');
    if (statMtimeMs(guess) != null) return guess;
  }
  try {
    return require('./external-scanner').findSessionFile('claude', sessionId);
  } catch (_) {
    return null;
  }
};

const driveResume = async ({ threadId, sessionId, projectDir, jsonlPath, lastJsonlMtimeMs, payload, log }) => {
  if (!jsonlPath) jsonlPath = resolveSessionJsonl(sessionId, projectDir);
  if (isStaleVsBaseline(jsonlPath, lastJsonlMtimeMs)) {
    const cur = statMtimeMs(jsonlPath);
    log('warn', 'JSONL changed since last daemon drive — likely live interactive session, skipping resume', {
      threadId,
      sessionId,
      jsonlPath,
      baselineMtimeMs: lastJsonlMtimeMs,
      currentMtimeMs: cur,
    });
    return { skipped: true, stopReason: 'skipped_live_session' };
  }

  const sdk = await import('@anthropic-ai/claude-agent-sdk');
  const bridgeServer = await buildBridgeMcpServer({ log });
  const mcpServers = await buildMcpServers(bridgeServer, log);
  const prompt = await buildPromptForSdk(payload, buildEnvelope(payload), log);
  const options = Object.assign(
    {
      resume: sessionId,
      cwd: projectDir,
      mcpServers,
      disallowedTools: [...DISALLOWED_USER_COMPUTER_USE_TOOLS],
    },
    CLAUDE_BIN ? { pathToClaudeCodeExecutable: CLAUDE_BIN } : {},
    buildPermissionOptions(log, threadId),
  );

  log('info', 'resuming session', {
    threadId,
    sessionId,
    messageId: payload.messageId,
    attachments: (payload.attachmentIds || []).length,
  });

  const startedAt = Date.now();
  const { assistantTextChars, stopReason, observedSessionId, bridgePosted, finalText } =
    await runQuery(sdk, prompt, options);

  // The SDK keeps the id on a plain resume; take what it reports when it
  // reports one so a fork would still be bound correctly.
  const boundSessionId = observedSessionId || sessionId;
  if (boundSessionId !== sessionId) jsonlPath = resolveSessionJsonl(boundSessionId, projectDir);
  const newMtime = statMtimeMs(jsonlPath);

  log('info', 'resume done', {
    threadId,
    sessionId,
    stopReason,
    assistantTextChars,
    durationMs: Date.now() - startedAt,
    lastJsonlMtimeMs: newMtime,
    jsonlPath,
  });

  // sessionId/projectDir/jsonlPath let daemon.js persist the binding (it only
  // writes state.json when the result names a session). Without them an
  // adopted thread re-adopted, and re-ran the history backfill, on every turn.
  return {
    sessionId: boundSessionId,
    projectDir,
    jsonlPath,
    stopReason,
    assistantTextChars,
    lastJsonlMtimeMs: newMtime,
    bridgePosted,
    finalText,
  };
};

// A turn that errored before producing ANY assistant output never called
// bridge_post — from the human's perspective that is pure dead air. Claude is
// the one engine whose driver doesn't relay output itself, so failures here
// MUST be surfaced explicitly.
const turnProducedNothing = (result) =>
  !!result &&
  !result.skipped &&
  String(result.stopReason || '').indexOf('error') !== -1 &&
  !(result.assistantTextChars > 0);

const postBridgeNotice = async ({ threadId, kind, body, log }) => {
  try {
    const r = await bridgeHttp.postMessage({
      threadId,
      author: 'claude-bridge',
      role: 'agent',
      kind: kind || 'error',
      body,
    });
    if (!r.ok) log('error', 'bridge notice post failed', { threadId, status: r.status });
  } catch (e) {
    log('error', 'bridge notice post threw', {
      threadId,
      error: e && e.message ? e.message : String(e),
    });
  }
};

// Post the turn's answer when the model did not call bridge_post itself, and
// say so when a resume was skipped because the session is open in a terminal.
// Without this the human sees nothing at all.
const MAX_RELAY_CHARS = 60000;
const AUTH_FAILURE_RE = /Not logged in|Please run \/login|OAuth session expired|Failed to authenticate|Invalid API key/i;
const relayTurn = async (result, params) => {
  if (!result) return;
  if (result.skipped) {
    await postBridgeNotice({
      threadId: params.threadId,
      kind: 'status',
      body: 'This session is open in a terminal on ' + (params.payload && params.payload.agentId ? params.payload.agentId : 'this machine') +
        ' right now, so the bridge did not resume it (two writers would corrupt it). ' +
        'Close or finish that terminal session, then send again.',
      log: params.log,
    });
    return;
  }
  if (result.bridgePosted || !result.finalText) return;
  // Claude Code on this machine is signed out (or its login expired). The CLI
  // prints that as the "answer"; turn it into an instruction the human can act on.
  if (AUTH_FAILURE_RE.test(result.finalText)) {
    await postBridgeNotice({
      threadId: params.threadId,
      kind: 'error',
      body: 'Claude Code on ' + (params.payload && params.payload.agentId ? params.payload.agentId : 'this machine') +
        ' is not signed in, so it could not answer ("' + result.finalText.slice(0, 120) + '"). ' +
        'On that machine, open a terminal, run `claude`, type `/login`, finish the sign-in, then send your message again.',
      log: params.log,
    });
    params.log('warn', 'claude engine not signed in', { threadId: params.threadId, text: result.finalText.slice(0, 120) });
    return;
  }
  const body = result.finalText.length > MAX_RELAY_CHARS
    ? result.finalText.slice(0, MAX_RELAY_CHARS) + '\n\n[truncated]'
    : result.finalText;
  await postBridgeNotice({ threadId: params.threadId, kind: 'result', body, log: params.log });
  params.log('info', 'relayed final text (model did not call bridge_post)', {
    threadId: params.threadId,
    chars: body.length,
  });
};

const drive = (params) => {
  const key = params.threadId;
  const prev = queues.get(key) || Promise.resolve();
  const next = prev
    .then(async () => {
      if (params.binding && params.binding.sessionId) {
        const result = await driveResume({
          threadId: params.threadId,
          sessionId: params.binding.sessionId,
          projectDir: params.binding.projectDir,
          jsonlPath: params.binding.jsonlPath,
          lastJsonlMtimeMs: params.binding.lastJsonlMtimeMs,
          payload: params.payload,
          log: params.log,
        });

        // Resume produced zero output and errored — the original engine
        // session is unusable (moved/deleted JSONL, corrupt state, wrong
        // machine). Fall back to a FRESH session: the Phase 5a history block
        // in driveFirstTouch carries the thread context across, so the user
        // gets a real answer instead of silence. Tell them what happened
        // first — honest context loss beats quiet failure.
        if (turnProducedNothing(result)) {
          params.log('warn', 'resume produced no output — falling back to fresh session with thread history', {
            threadId: params.threadId,
            sessionId: params.binding.sessionId,
            stopReason: result.stopReason,
          });
          await postBridgeNotice({
            threadId: params.threadId,
            kind: 'status',
            body: '⚠️ Could not resume the original local session (`' +
              params.binding.sessionId + '`) — its session file appears to be ' +
              'missing or unusable. Starting a fresh session seeded with this ' +
              'thread\'s history…',
            log: params.log,
          });
          const fresh = await driveFirstTouch({
            threadId: params.threadId,
            projectDir: (params.binding && params.binding.projectDir) || params.projectDir,
            payload: params.payload,
            log: params.log,
          });
          if (turnProducedNothing(fresh)) {
            await postBridgeNotice({
              threadId: params.threadId,
              kind: 'error',
              body: 'The fresh Claude session also failed (' + fresh.stopReason +
                ') before producing any output. Check the daemon log on the ' +
                'machine for the underlying SDK error.',
              log: params.log,
            });
          }
          await relayTurn(fresh, params);
          return fresh;
        }
        await relayTurn(result, params);
        return result;
      }

      const result = await driveFirstTouch({
        threadId: params.threadId,
        projectDir: params.projectDir,
        payload: params.payload,
        log: params.log,
      });
      if (turnProducedNothing(result)) {
        await postBridgeNotice({
          threadId: params.threadId,
          kind: 'error',
          body: 'The Claude session failed (' + result.stopReason + ') before ' +
            'producing any output. Check the daemon log on the machine for ' +
            'the underlying SDK error.',
          log: params.log,
        });
      }
      await relayTurn(result, params);
      return result;
    })
    .catch(async (err) => {
      params.log('error', 'drive failed', {
        threadId: params.threadId,
        error: err && err.message ? err.message : String(err),
      });
      // Even hard throws must not be silent on the thread.
      await postBridgeNotice({
        threadId: params.threadId,
        kind: 'error',
        body: 'Claude turn failed on the daemon: ' +
          (err && err.message ? err.message : String(err)),
        log: params.log,
      });
      throw err;
    });
  queues.set(key, next);
  return next;
};

module.exports = {
  drive,
  buildEnvelope,
  buildBootstrapPrompt,
  tryResolvePermission,
  _internal: { consumeQuery, relayTurn, explainSpawnError, claudeBin: CLAUDE_BIN, requestPermissionViaBridge, pendingPermissions, ALLOWED_TOOLS, buildMcpServers, DISALLOWED_USER_COMPUTER_USE_TOOLS, threadComputerUseGrants, hasActiveLocalGrant },
};
