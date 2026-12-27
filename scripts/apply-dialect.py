#!/usr/bin/env python3
"""Apply the prime-agent ACP dialect to the vendored provider bridge.

The plugin vendors @get-bb/plugin-sdk's provider-bridge-acp (vendored/
provider-bridge-acp.js, copied from node_modules) because bb does not expose
a dialect registry yet: a provider plugin can only pick one of the shipped
dialects (generic/cursor/grok). We inject dialect/prime-agent-dialect.js into
the vendored copy so every `bb plugin build`/reload rebuild includes it
natively -- no post-build patching.

The script also applies lifecycle patches to the vendored bridge
(PRIME_AGENT_KEEP_ALIVE). Interrupt-stops keep the agent process alive, a
matching resume reuses it, and initialize agentInfo.version is checked against
PRIME_AGENT_MIN_SUPPORTED_VERSION. See the KEEP_ALIVE_HELPERS block below.

It also patches per-turn model/reasoning selection (PRIME_AGENT_MODEL_SWITCH):
a `turn/start` whose selection differs from the live session's applies it
through `session/set_config_option` (keeping the session and its context), or
rebuilds the session by resuming it when no matching config option exists.

It also patches assistant text streaming (PRIME_AGENT_MESSAGE_STREAMS): each
assistant message streams under its own providerItemId-keyed stream so bb's
ingest cannot detach it mid-word when a delegation tick opens an item during
the stream, and a changed messageId starts a new bubble instead of
concatenating onto the previous text without a separator.

Usage:
    python3 scripts/apply-dialect.py          # apply to vendor/provider-bridge-acp.js
    python3 scripts/apply-dialect.py --check  # verify vendor/ matches a fresh apply

Re-vendor after an SDK bump:
    npm install @get-bb/plugin-sdk@<version>
    cp node_modules/@get-bb/plugin-sdk/dist/provider-bridge-acp.js vendor/
    python3 scripts/apply-dialect.py

The script fails loudly when its anchors no longer match the SDK layout --
never hand-edit vendor/provider-bridge-acp.js.
"""
import datetime
import json
import re
import subprocess
import sys
import tempfile
import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
VENDORED = ROOT / "vendor" / "provider-bridge-acp.js"
DIALECT = ROOT / "dialect" / "prime-agent-dialect.js"

V3_MARKER = "PRIME_AGENT_ACP_DIALECT_V3"

DIALECT_MAP_BLOCK = """var DIALECTS_BY_ID = /* @__PURE__ */ new Map([
  [CURSOR_ACP_DIALECT.id, CURSOR_ACP_DIALECT],
  [GROK_ACP_DIALECT.id, GROK_ACP_DIALECT],
  [OMP_ACP_DIALECT.id, OMP_ACP_DIALECT],
  [OPENCODE_ACP_DIALECT.id, OPENCODE_ACP_DIALECT]
]);
var DIALECT_IDS_BY_COMMAND = {
  "cursor-agent": CURSOR_ACP_DIALECT.id,
  grok: GROK_ACP_DIALECT.id,
  omp: OMP_ACP_DIALECT.id,
  opencode: OPENCODE_ACP_DIALECT.id
};"""

DIALECT_MAP_BLOCK_REPLACED = """__DIALECT_SOURCE__

var DIALECTS_BY_ID = /* @__PURE__ */ new Map([
  [CURSOR_ACP_DIALECT.id, CURSOR_ACP_DIALECT],
  [GROK_ACP_DIALECT.id, GROK_ACP_DIALECT],
  [OMP_ACP_DIALECT.id, OMP_ACP_DIALECT],
  [OPENCODE_ACP_DIALECT.id, OPENCODE_ACP_DIALECT],
  [PRIME_AGENT_ACP_DIALECT.id, PRIME_AGENT_ACP_DIALECT]
]);
var DIALECT_IDS_BY_COMMAND = {
  "cursor-agent": CURSOR_ACP_DIALECT.id,
  grok: GROK_ACP_DIALECT.id,
  omp: OMP_ACP_DIALECT.id,
  opencode: OPENCODE_ACP_DIALECT.id,
  "prime-agent": PRIME_AGENT_ACP_DIALECT.id,
  "prime-agent-acp-launch": PRIME_AGENT_ACP_DIALECT.id,
  "bb-prime-launch.mjs": PRIME_AGENT_ACP_DIALECT.id
};"""

DEFAULT_BLOCK = """      default:
        return unhandledDeltas(rawEvent);"""

SESSION_INFO_CASE = """      case "session_info_update": {
        // PRIME_AGENT_ACP_DIALECT_V3: dialect-driven session info translation.
        // The dialect returns plain-data actions; this case maps them to deltas
        // with translator-internal helpers (streams, turn fallback).
        // A session_info_update without prime-agent meta is intentionally
        // ignored (plain ACP session info): return no deltas instead of
        // suppressedUnhandled so no provider/unhandled debug event persists.
        const sessionInfoActions = dialect.sessionInfo?.(update, context);
        if (sessionInfoActions === void 0) {
          return [];
        }
        if (sessionInfoActions.length === 0) {
          return [];
        }
        // PRIME_AGENT_MESSAGE_STREAMS: assistant text streams are keyed by
        // providerItemId, so a delegation item.open can no longer detach them
        // (bb only detaches providerItemId-less agentMessage streams). Emitting
        // closeAssistantStream() here used to split the in-flight message into
        // a completed bubble + a fresh one, mid-word.
        const sessionInfoDeltas = [];
        for (const sessionInfoAction of sessionInfoActions) {
          if (sessionInfoAction.op === "delegate") {
            const sessionInfoItemKey = `${PRIME_AGENT_SUBAGENT_ITEM_KEY_PREFIX}${sessionInfoAction.id}`;
            const delegateItem = {
              type: "delegation",
              childRef: `${PRIME_AGENT_SUBAGENT_CHILD_REF_PREFIX}${sessionInfoAction.id}`,
              label: sessionInfoAction.label,
              background: false,
              ...(sessionInfoAction.summary === void 0 ? {} : { summary: sessionInfoAction.summary })
            };
            const delegatePresentation = delegationPresentation({
              label: sessionInfoAction.label,
              ...(sessionInfoAction.detail === void 0 ? {} : { detail: sessionInfoAction.detail })
            });
            sessionInfoDeltas.push(
              sessionInfoAction.phase === "open" ? {
                kind: "item.open",
                key: { providerItemId: sessionInfoItemKey },
                item: delegateItem,
                presentation: delegatePresentation,
                noTurnFallback: noTurnFallbackFor(rawEvent)
              } : {
                kind: "item.close",
                key: { providerItemId: sessionInfoItemKey },
                status: sessionInfoAction.closeStatus,
                item: delegateItem,
                presentation: delegatePresentation,
                noTurnFallback: noTurnFallbackFor(rawEvent)
              }
            );
          } else if (sessionInfoAction.op === "compacted") {
            sessionInfoDeltas.push({
              kind: "context.compacted",
              noTurnFallback: noTurnFallbackFor(rawEvent)
            });
          } else if (sessionInfoAction.op === "goalState") {
            sessionInfoDeltas.push({
              kind: "extension.state",
              extensionKind: PRIME_AGENT_GOAL_EXTENSION_KIND,
              payload: sessionInfoAction.payload
            });
          } else if (sessionInfoAction.op === "autonomousState") {
            sessionInfoDeltas.push({
              kind: "extension.state",
              extensionKind: PRIME_AGENT_AUTONOMOUS_EXTENSION_KIND,
              payload: sessionInfoAction.payload
            });
          } else if (sessionInfoAction.op === "modeState") {
            sessionInfoDeltas.push({
              kind: "extension.state",
              extensionKind: PRIME_AGENT_MODE_EXTENSION_KIND,
              payload: sessionInfoAction.payload
            });
          } else if (sessionInfoAction.op === "info") {
            const infoPresentation = {
              label: { pending: sessionInfoAction.pendingLabel, completed: sessionInfoAction.completedLabel },
              icon: { glyph: sessionInfoAction.icon },
              ...(sessionInfoAction.title === void 0 ? {} : { title: presentationTitle(sessionInfoAction.title) }),
              ...(sessionInfoAction.detail === void 0 ? {} : { detail: sessionInfoAction.detail })
            };
            sessionInfoDeltas.push({
              kind: "item.close",
              key: { providerItemId: sessionInfoAction.key },
              status: sessionInfoAction.status,
              item: { type: "extension", kind: sessionInfoAction.kind, payload: sessionInfoAction.payload },
              presentation: infoPresentation,
              noTurnFallback: noTurnFallbackFor(rawEvent)
            });
          }
        }
        return sessionInfoDeltas;
      }
      default:
        return unhandledDeltas(rawEvent);"""

SESSION_NEW_ANCHOR = """      sessionId = newSession.sessionId;
      await selectAcpNativeModel({"""

SESSION_NEW_HOOK = """      sessionId = newSession.sessionId;
      const primeAgentSessionNewMeta = newSession._meta;
      if (primeAgentIsRecord(primeAgentSessionNewMeta)) {
        dialect.sessionNew?.(primeAgentSessionNewMeta, { threadId: bbThreadId });
      }
      await selectAcpNativeModel({"""

# --- PRIME_AGENT_KEEP_ALIVE -------------------------------------------------
# Interrupt-stops (the bb Stop button sends thread/stop with intent
# "interrupt") keep the agent process and its in-agent session history alive;
# the next thread/start with kind:"resume" and the same providerThreadId
# reuses the live session instead of spawning a replacement without history.
# prime-agent advertises loadSession:false, so without this patch every Stop
# discards the agent's conversation context. An idle reaper reaps
# interrupt-kept processes that are never resumed. The helpers block also
# carries the minimum-version check (the bridge ignores initialize
# agentInfo.version, which only travels through the schema).
KEEP_ALIVE_HELPERS = r"""// ============================================================================
// PRIME_AGENT_KEEP_ALIVE (injected by scripts/apply-dialect.py)
// ============================================================================

var PRIME_AGENT_MIN_SUPPORTED_VERSION = "0.9.5";
var PRIME_AGENT_IDLE_KEEP_TIMEOUT_MS = 45 * 60 * 1000;

function primeAgentParseVersion(version) {
  if (typeof version !== "string") {
    return void 0;
  }
  const match = /^(\d+)\.(\d+)\.(\d+)/u.exec(version.trim());
  if (!match) {
    return void 0;
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function primeAgentVersionUnsupported(version) {
  const parsed = primeAgentParseVersion(version);
  const min = primeAgentParseVersion(PRIME_AGENT_MIN_SUPPORTED_VERSION);
  if (parsed === void 0 || min === void 0) {
    return false;
  }
  for (let i = 0; i < min.length; i++) {
    if ((parsed[i] ?? 0) !== min[i]) {
      return (parsed[i] ?? 0) < min[i];
    }
  }
  return false;
}

function primeAgentCanReuseConstruction(previous, next) {
  if (!primeAgentIsRecord(previous) || !primeAgentIsRecord(next)) {
    return false;
  }
  for (const field of [
    "cwd",
    "agent",
    "modelSelection",
    "nativeReasoning",
    "envVars",
    "dialectId",
    "dynamicTools",
    "instructions"
  ]) {
    if (JSON.stringify(previous[field] ?? null) !== JSON.stringify(next[field] ?? null)) {
      return false;
    }
  }
  return true;
}

async function interruptSession(session) {
  if (session.stopping) {
    return;
  }
  dropQueuedTurnInputs(
    session,
    "ACP session interrupted before the steer was sent"
  );
  cancelPendingPermissions(session);
  if (session.activePromptKind !== null && !session.connection.exited) {
    session.connection.notify("session/cancel", {
      sessionId: session.providerThreadId
    });
    if (session.turnSettled) {
      await Promise.race([
        session.turnSettled,
        new Promise(
          (resolveTimeout) => setTimeout(resolveTimeout, THREAD_STOP_CANCEL_TIMEOUT_MS)
        )
      ]);
    }
  }
  settleInterruptedPrompt(session);
  // Keep the process (and the in-agent session history) alive; the idle reaper
  // below reaps it if the thread is never resumed.
  session.primeAgentIdleKeptAt = Date.now();
}

setInterval(() => {
  const now = Date.now();
  for (const keptSession of [...sessionsByBbThreadId.values()]) {
    if (keptSession.primeAgentIdleKeptAt === void 0) {
      continue;
    }
    if (keptSession.activePromptKind !== null || keptSession.queuedInputs.length > 0) {
      keptSession.primeAgentIdleKeptAt = now;
      continue;
    }
    if (now - keptSession.primeAgentIdleKeptAt > PRIME_AGENT_IDLE_KEEP_TIMEOUT_MS) {
      keptSession.primeAgentIdleKeptAt = void 0;
      void stopSession(keptSession);
    }
  }
}, 60 * 1000).unref();

"""

RESUME_LOG_HELPERS = r"""
// PRIME-27: correlated resume diagnostics. IDs, phases, and error class
// (name + code) are logged; request params, prompt content, and provider
// error messages are excluded. AgentError formatting embeds params
// (including MCP env secrets) in JSON-escaped form that substring
// redaction cannot match.
function primeAgentResumeLog(request, phase, details = {}) {
  if (request.kind !== "resume") return;
  process.stderr.write(`acp bridge: ${JSON.stringify({
    event: "acp.resume",
    requestId: request.requestId ?? null,
    bbThreadId: request.params.threadId,
    phase,
    ...details
  })}\n`);
}

function primeAgentResumeErrorDetails(error) {
  // Provider error messages are NOT logged: AgentError formatting appends
  // JSON.stringify(error.data), so prompts and MCP env secrets appear in
  // JSON-escaped form that substring redaction cannot match.
  const errorName = primeAgentIsRecord(error) && typeof error.name === "string" ? error.name : "Error";
  return {
    errorName: errorName.slice(0, 100),
    errorCode: primeAgentIsRecord(error) && typeof error.code === "number" ? error.code : null
  };
}

"""

KEEP_ALIVE_HELPERS += RESUME_LOG_HELPERS

ATTACH_HELPERS = r"""
// ============================================================================
// PRIME_AGENT_ATTACH (injected by scripts/apply-dialect.py; PRIME-25)
// Attaches an existing prime-agent session (created outside bb, e.g. in the
// terminal) to a bb thread. The plugin CLI (`bb prime-agent attach`) writes a
// pending-attach record plus an acp-session-registry.json entry; the bridge
// consumes the record on the matching thread/start or thread/resume and
// rewrites the session request: mode "load" sends session/load with the
// recorded ACP session id (same session id; the thread cwd must match),
// mode "fork" sends session/fork (branched copy; any cwd). After the session
// is established the bridge replays the source session history into the bb
// timeline as one synthetic turn.
// ============================================================================

var primeAgentBridgeDataDir;
var primeAgentPluginId;
var PRIME_AGENT_ATTACH_RECORD_VERSION = 1;
var PRIME_AGENT_ATTACH_DEFAULT_TTL_MS = 10 * 60 * 1000;
var PRIME_AGENT_REPLAY_MAX_DELTAS = 400;
var PRIME_AGENT_REPLAY_MAX_TOTAL_CHARS = 400 * 1024;
var PRIME_AGENT_REPLAY_MAX_TEXT_CHARS = 8000;
var PRIME_AGENT_REPLAY_MAX_FILE_BYTES = 16 * 1024 * 1024;
var PRIME_AGENT_REPLAY_MAX_CHAIN_ENTRIES = 20000;

function primeAgentPendingAttachPaths() {
  const paths = [];
  if (primeAgentBridgeDataDir !== void 0 && primeAgentBridgeDataDir !== "") {
    paths.push(path2.join(primeAgentBridgeDataDir, "pending-attach.json"));
  }
  // Fallbacks for a dataDir mismatch between the CLI writer and this worker:
  // mirror the writer's attachStoreDir resolution (BB_DATA_DIR -> per-plugin
  // bridge-data), then the canonical default location. Never strand a record.
  const bbBase = process.env.BB_DATA_DIR?.trim() || path2.join(os.homedir(), ".bb");
  paths.push(path2.join(bbBase, "plugins", primeAgentPluginId ?? "prime-agent-acp", "bridge-data", "pending-attach.json"));
  return [...new Set(paths)];
}

// Atomic consume: exactly one caller wins the rename; the loser sees no file
// and falls through to the normal path (review fix: read-then-delete raced).
// Read-only peek used for eligibility checks; the atomic claim below is the
// single consume arbiter. Eligibility here avoids stealing a keyed record
// with a rename that a non-matching request cannot undo.
async function primeAgentReadPendingAttach() {
  for (const pendingPath of primeAgentPendingAttachPaths()) {
    try {
      const parsed = JSON.parse(await fs.readFile(pendingPath, "utf8"));
      if (!primeAgentIsRecord(parsed) || parsed.version !== PRIME_AGENT_ATTACH_RECORD_VERSION) {
        return void 0;
      }
      return parsed;
    } catch (error) {
      if (error !== void 0 && typeof error === "object" && error.code === "ENOENT") {
        continue;
      }
      return void 0;
    }
  }
  return void 0;
}

// Atomic consume: exactly one caller wins the rename; a caller that only
// peeked but did not claim falls through to the normal path (review fix:
// read-then-delete raced). The claimed copy is validated again so a record
// replaced between peek and claim cannot hijack the request.
async function primeAgentClaimPendingAttach() {
  for (const pendingPath of primeAgentPendingAttachPaths()) {
    const claimedPath = `${pendingPath}.claimed-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
    try {
      await fs.rename(pendingPath, claimedPath);
    } catch {
      continue;
    }
    try {
      const parsed = JSON.parse(await fs.readFile(claimedPath, "utf8"));
      if (!primeAgentIsRecord(parsed) || parsed.version !== PRIME_AGENT_ATTACH_RECORD_VERSION) {
        await primeAgentDropClaimedAttach(claimedPath);
        return void 0;
      }
      return { record: parsed, claimedPath };
    } catch {
      await primeAgentDropClaimedAttach(claimedPath);
      return void 0;
    }
  }
  return void 0;
}

async function primeAgentDropClaimedAttach(claimedPath) {
  try {
    await fs.rm(claimedPath, { force: true });
  } catch {
  }
}

function primeAgentAttachEligible(record, args) {
  if (record === void 0) return false;
  if (typeof record.acpSessionId !== "string" || record.acpSessionId === "") return false;
  if (record.mode !== "fork" && record.mode !== "load") return false;
  const unkeyed = record.threadId === void 0 || record.threadId === null;
  // Load binds the thread to the exact session id; without a target thread bb
  // cannot run its hosted-session claim checks, so load requires a keyed
  // record (the bb daemon rejects a provider thread another thread hosts).
  if (record.mode === "load" && unkeyed) return false;
  if (!unkeyed && record.threadId !== args.threadId) return false;
  if (typeof record.createdAt !== "number") return false;
  // The writer always stamps ttlMs (keyed or unkeyed); trust the record and
  // keep the constant only as a fallback for malformed records so the TTL
  // contract cannot drift between the CLI writer and this consumer.
  const ttl = typeof record.ttlMs === "number" ? record.ttlMs : PRIME_AGENT_ATTACH_DEFAULT_TTL_MS;
  if (Date.now() - record.createdAt > ttl) return false;
  const recordCwd = typeof record.cwd === "string" && record.cwd !== "" ? record.cwd : void 0;
  // session/fork and session/load enforce the session workspace on the agent
  // side, so an unkeyed record (any thread/start may claim it) must not fire
  // outside the recorded workspace either.
  if (unkeyed && recordCwd !== void 0 && recordCwd !== args.cwd) return false;
  if (record.mode === "load" && recordCwd !== void 0 && recordCwd !== args.cwd) return false;
  if (unkeyed && args.method !== "thread/start") return false;
  return true;
}

async function primeAgentResolveAttachRequest(args) {
  if (args.method === "thread/fork") {
    return void 0;
  }
  const peeked = await primeAgentReadPendingAttach();
  if (!primeAgentAttachEligible(peeked, args)) {
    return void 0;
  }
  const claim = await primeAgentClaimPendingAttach();
  if (claim === void 0 || !primeAgentAttachEligible(claim.record, args)) {
    if (claim !== void 0) await primeAgentDropClaimedAttach(claim.claimedPath);
    return void 0;
  }
  const record = claim.record;
  await primeAgentDropClaimedAttach(claim.claimedPath);
  if (record.mode === "fork") {
    return {
      kind: "fork",
      params: args.sessionParams,
      sourceProviderThreadId: record.acpSessionId,
      primeAgentAttach: record
    };
  }
  return {
    kind: "resume",
    params: args.sessionParams,
    resumeProviderThreadId: record.acpSessionId,
    primeAgentAttach: record
  };
}

function primeAgentDescribeAttachError(error) {
  return error instanceof Error ? error.message : String(error);
}

function primeAgentReplayClip(text, maxChars) {
  if (typeof text !== "string") {
    return "";
  }
  return text.length > maxChars ? `${text.slice(0, maxChars)} \u2026[truncated]` : text;
}

async function primeAgentReadSessionChain(sessionFile) {
  // Stream instead of readFile+split: session jsonl can reach tens of MB and
  // this runs on the shared plugin-host worker event loop (review fix).
  const info = await fs.stat(sessionFile).catch(() => void 0);
  if (info === void 0 || !info.isFile()) {
    return [];
  }
  if (info.size > PRIME_AGENT_REPLAY_MAX_FILE_BYTES) {
    throw new Error(`session file too large for history replay: ${info.size} bytes`);
  }
  const nodeFs = await import("node:fs");
  const nodeReadline = await import("node:readline");
  const stream = nodeFs.createReadStream(sessionFile, { encoding: "utf8" });
  const lines = nodeReadline.createInterface({ input: stream, crlfDelay: Infinity });
  // Retain full entries only for message records the replay renders; other
  // entries contribute just their id/parentId chain links.
  const byId = new Map();
  const order = [];
  try {
    for await (const line of lines) {
      const trimmed = line.trim();
      if (trimmed === "") {
        continue;
      }
      let entry;
      try {
        entry = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!primeAgentIsRecord(entry) || typeof entry.id !== "string" || entry.id === "") {
        continue;
      }
      const keep = entry.type === "message" && primeAgentIsRecord(entry.message)
        ? entry
        : { id: entry.id, parentId: entry.parentId, type: entry.type };
      if (!byId.has(entry.id)) {
        order.push(keep);
      }
      byId.set(entry.id, keep);
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  const referenced = new Set();
  for (const entry of byId.values()) {
    if (typeof entry.parentId === "string") {
      referenced.add(entry.parentId);
    }
  }
  let leaf;
  for (let i = order.length - 1; i >= 0; i--) {
    const entry = order[i];
    if (entry.type !== "message" || referenced.has(entry.id)) {
      continue;
    }
    leaf = entry;
    break;
  }
  if (leaf === void 0) {
    return [];
  }
  const chain = [];
  const visited = new Set();
  let cursor = leaf;
  while (cursor !== void 0 && !visited.has(cursor.id) && chain.length <= PRIME_AGENT_REPLAY_MAX_CHAIN_ENTRIES) {
    visited.add(cursor.id);
    chain.push(cursor);
    const parentId = typeof cursor.parentId === "string" ? cursor.parentId : void 0;
    cursor = parentId !== void 0 ? byId.get(parentId) : void 0;
  }
  chain.reverse();
  return chain;
}

function primeAgentExtensionItemDeltas(key, payload) {
  const item = {
    type: "extension",
    kind: "prime-agent-acp/history",
    payload
  };
  const presentation = {
    label: { pending: "Session history", completed: "Session history" },
    icon: { glyph: payload.role === "user" ? "UserRound" : "MessageSquare" }
  };
  return [
    { kind: "item.open", key: { providerItemId: key }, item, presentation },
    { kind: "item.close", key: { providerItemId: key }, status: "completed", item, presentation }
  ];
}

async function primeAgentEmitHistoryReplay(session, record) {
  const bbThreadId = session.bbThreadId;
  const sessionFile = typeof record.sessionFile === "string" ? record.sessionFile : void 0;
  if (sessionFile === void 0 || sessionFile === "" || !existsSync(sessionFile)) {
    sendNotification(BRIDGE_NOTIFICATION_METHODS.error, {
      threadId: bbThreadId,
      message: "prime-agent attach: source session file not found; history replay skipped."
    });
    return;
  }
  const chain = await primeAgentReadSessionChain(sessionFile);
  const toolResultsById = new Map();
  for (const entry of chain) {
    if (entry.type !== "message" || !primeAgentIsRecord(entry.message)) continue;
    if (entry.message.role === "toolResult" && typeof entry.message.toolCallId === "string") {
      toolResultsById.set(entry.message.toolCallId, entry.message);
    }
  }
  const deltas = [{ kind: "turn.open" }];
  let totalChars = 0;
  let index = 0;
  const stop = () => deltas.length >= PRIME_AGENT_REPLAY_MAX_DELTAS || totalChars >= PRIME_AGENT_REPLAY_MAX_TOTAL_CHARS;
  for (const entry of chain) {
    if (stop()) break;
    if (entry.type !== "message" || !primeAgentIsRecord(entry.message)) continue;
    const message = entry.message;
    const content = Array.isArray(message.content) ? message.content : [];
    if (message.role === "user") {
      const text = content.filter((part) => primeAgentIsRecord(part) && part.type === "text").map((part) => typeof part.text === "string" ? part.text : "").join("\n").trim();
      if (text === "") continue;
      const clipped = primeAgentReplayClip(text, PRIME_AGENT_REPLAY_MAX_TEXT_CHARS);
      totalChars += clipped.length;
      index += 1;
      deltas.push(...primeAgentExtensionItemDeltas(`prime-hist-${index}`, { role: "user", text: clipped }));
      continue;
    }
    if (message.role !== "assistant") continue;
    for (const part of content) {
      if (stop()) break;
      if (!primeAgentIsRecord(part)) continue;
      if (part.type === "thinking" && typeof part.thinking === "string" && part.thinking.trim() !== "") {
        const clipped = primeAgentReplayClip(part.thinking, PRIME_AGENT_REPLAY_MAX_TEXT_CHARS);
        totalChars += clipped.length;
        index += 1;
        const item = { type: "reasoning", summary: [], content: [clipped] };
        deltas.push({ kind: "item.open", key: { providerItemId: `prime-hist-${index}-think` }, item });
        deltas.push({ kind: "item.close", key: { providerItemId: `prime-hist-${index}-think` }, status: "completed", item });
        continue;
      }
      if (part.type === "text" && typeof part.text === "string" && part.text.trim() !== "") {
        const clipped = primeAgentReplayClip(part.text, PRIME_AGENT_REPLAY_MAX_TEXT_CHARS);
        totalChars += clipped.length;
        index += 1;
        deltas.push({
          kind: "item.textDelta",
          key: { channel: `prime-hist-${index}` },
          channel: "agentMessage",
          text: clipped
        });
        deltas.push({
          kind: "item.textClose",
          key: { channel: `prime-hist-${index}` },
          channel: "agentMessage"
        });
        continue;
      }
      if (part.type === "toolCall" && typeof part.id === "string") {
        const resultMessage = toolResultsById.get(part.id);
        const resultText = resultMessage && Array.isArray(resultMessage.content) ? resultMessage.content.filter((candidate) => primeAgentIsRecord(candidate) && candidate.type === "text").map((candidate) => typeof candidate.text === "string" ? candidate.text : "").join("\n").trim() : "";
        index += 1;
        // Tool args can carry full payloads (file contents); serialize, clip
        // and count them against the replay budget like every other text
        // (review fix: args bypassed the budget entirely).
        let argsPayload;
        if (primeAgentIsRecord(part.arguments)) {
          const serialized = JSON.stringify(part.arguments);
          if (serialized.length <= PRIME_AGENT_REPLAY_MAX_TEXT_CHARS) {
            argsPayload = part.arguments;
          } else {
            argsPayload = { truncated: true, preview: primeAgentReplayClip(serialized, PRIME_AGENT_REPLAY_MAX_TEXT_CHARS) };
            totalChars += argsPayload.preview.length;
          }
        }
        const item = {
          type: "tool",
          tool: typeof part.name === "string" && part.name !== "" ? part.name : "tool",
          ...(argsPayload !== void 0 ? { args: argsPayload } : {}),
          ...(resultText !== "" ? { result: primeAgentReplayClip(resultText, PRIME_AGENT_REPLAY_MAX_TEXT_CHARS) } : {})
        };
        deltas.push({ kind: "item.open", key: { providerItemId: `prime-hist-${index}-tool` }, item });
        deltas.push({
          kind: "item.close",
          key: { providerItemId: `prime-hist-${index}-tool` },
          status: resultMessage !== void 0 ? "completed" : "interrupted",
          item
        });
      }
    }
  }
  deltas.push({ kind: "turn.boundary", status: "completed", claimIfIdle: true });
  for (let i = 0; i < deltas.length; i += 100) {
    sendThreadDeltas(bbThreadId, deltas.slice(i, i + 100));
  }
}
"""


MODEL_SWITCH_HELPERS = r"""
// ============================================================================
// PRIME_AGENT_MODEL_SWITCH (injected by scripts/apply-dialect.py)
// Applies a turn's model / reasoning / service-tier selection to the live
// ACP session before `session/prompt`. A changed selection first goes
// through the agent's live config options (`session/set_config_option`),
// keeping the provider session and its context; when the agent has no
// matching option (or the update fails) the bridge rebuilds the session by
// resuming the previous provider session with the new launch arguments.
// ============================================================================

function primeAgentNormalizeServiceTier(tier) {
  return tier === "fast" ? "fast" : "default";
}

function primeAgentTurnSelection(options) {
  const model = options?.model;
  return {
    model: model === undefined || model === "" || model === ACP_DEFAULT_MODEL_ID ? void 0 : model,
    reasoningLevel: options?.reasoningLevel,
    serviceTier: primeAgentNormalizeServiceTier(options?.serviceTier)
  };
}

function primeAgentSelectionFromConstruction(params) {
  const selection = params.modelSelection;
  const model = selection === void 0
    ? void 0
    : "selectFlag" in selection
      ? selection.model
      : selection.modelId;
  const reasoningLevel = params.launchReasoningLevel ?? selection?.reasoningLevel;
  const normalizedModel = model === "" || model === ACP_DEFAULT_MODEL_ID ? void 0 : model;
  return {
    model: normalizedModel,
    reasoningLevel,
    serviceTier: primeAgentNormalizeServiceTier(selection?.serviceTier)
  };
}

function primeAgentSameSelection(previous, next) {
  if (previous === void 0) {
    return false;
  }
  return previous.model === next.model &&
    previous.reasoningLevel === next.reasoningLevel &&
    previous.serviceTier === next.serviceTier;
}

function primeAgentModelPairValue(provider, modelId) {
  return JSON.stringify([provider, modelId]);
}

// Resolve the composer's model string (`provider/model-id`, or the agent's
// own id) to one of the live `model` config option values.
function primeAgentResolveModelConfigValue(modelOption, requested, session) {
  if (requested === void 0) {
    return void 0;
  }
  const values = (modelOption.options ?? []).map((option) => option.value);
  if (values.includes(requested)) {
    return requested;
  }
  const slash = requested.indexOf("/");
  if (slash > 0) {
    const provider = requested.slice(0, slash);
    const modelId = requested.slice(slash + 1);
    const pair = primeAgentModelPairValue(provider, modelId);
    if (values.includes(pair)) {
      return pair;
    }
  }
  for (const model of session.primeAgentModels?.availableModels ?? []) {
    if (model.modelId !== requested) {
      continue;
    }
    if (values.includes(model.modelId)) {
      return model.modelId;
    }
    if (slash > 0) {
      const pair = primeAgentModelPairValue(requested.slice(0, slash), model.modelId);
      if (values.includes(pair)) {
        return pair;
      }
    }
  }
  for (const value of values) {
    let parsed;
    try {
      parsed = JSON.parse(value);
    } catch {
      continue;
    }
    if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[0] === "string" && typeof parsed[1] === "string") {
      if (parsed[1] === requested || `${parsed[0]}/${parsed[1]}` === requested) {
        return value;
      }
    }
  }
  return void 0;
}

function primeAgentResolveThoughtLevelValue(thoughtOption, reasoningLevel, params) {
  if (reasoningLevel === void 0) {
    return void 0;
  }
  const values = (thoughtOption.options ?? []).map((option) => option.value);
  const hint = decodeLaunchSpec(params.options?.providerOptions)?.reasoningCli;
  if (hint !== void 0) {
    const hinted = resolveHintReasoningValue({ hint, reasoningLevel });
    if (hinted !== void 0 && values.includes(hinted)) {
      return hinted;
    }
  }
  const candidate = acpNativeReasoningLevelToValue(reasoningLevel, thoughtOption);
  return candidate !== void 0 && values.includes(candidate) ? candidate : void 0;
}

async function primeAgentSetConfigOption(session, configId, value) {
  const state = await session.connection.request({
    method: "session/set_config_option",
    params: {
      sessionId: session.providerThreadId,
      configId,
      value
    },
    resultSchema: z40.union([acpConfigStateResultSchema, z40.null()])
  });
  if (Array.isArray(state?.configOptions)) {
    session.primeAgentConfigOptions = state.configOptions;
  } else if (Array.isArray(session.primeAgentConfigOptions)) {
    session.primeAgentConfigOptions = session.primeAgentConfigOptions.map(
      (option) => option.id === configId ? { ...option, currentValue: value } : option
    );
  }
  return state;
}

// Apply `nextSelection` through the live config options. Returns true when
// every changed part of the selection was applied in place, false when the
// caller must rebuild the session instead.
async function primeAgentApplySelectionViaConfig(session, nextSelection, params) {
  const initialOptions = session.primeAgentConfigOptions ?? [];
  if (initialOptions.length === 0) {
    return false;
  }
  const previous = session.primeAgentSelection;
  const modelChanged = previous?.model !== nextSelection.model;
  const reasoningChanged = previous?.reasoningLevel !== nextSelection.reasoningLevel;
  const tierChanged = previous !== void 0 && previous.serviceTier !== nextSelection.serviceTier;
  if (modelChanged) {
    const modelOption = findAcpModelConfigOption(session.primeAgentConfigOptions);
    if (modelOption === void 0) {
      return false;
    }
    const value = primeAgentResolveModelConfigValue(modelOption, nextSelection.model, session);
    if (value === void 0) {
      return false;
    }
    try {
      await primeAgentSetConfigOption(session, modelOption.id, value);
    } catch {
      return false;
    }
  }
  if (reasoningChanged) {
    const thoughtOption = findAcpThoughtLevelConfigOption(session.primeAgentConfigOptions);
    if (thoughtOption === void 0) {
      return false;
    }
    const value = primeAgentResolveThoughtLevelValue(thoughtOption, nextSelection.reasoningLevel, params);
    if (value === void 0) {
      return false;
    }
    try {
      await primeAgentSetConfigOption(session, thoughtOption.id, value);
    } catch {
      return false;
    }
  }
  if (tierChanged) {
    const fastOption = (session.primeAgentConfigOptions ?? initialOptions).find(
      (option) => option.id === "fast" && option.type === "select"
    );
    if (fastOption === void 0) {
      if (nextSelection.serviceTier === "fast") {
        return false;
      }
    } else {
      const value = nextSelection.serviceTier === "fast" ? "true" : "false";
      if ((fastOption.options ?? []).some((option) => option.value === value)) {
        try {
          await primeAgentSetConfigOption(session, fastOption.id, value);
        } catch {
          return false;
        }
      } else if (nextSelection.serviceTier === "fast") {
        return false;
      }
    }
  }
  return true;
}

function primeAgentModelSelectionFor(construction, launchSpec, options) {
  if (launchSpec !== null) {
    return buildAcpModelSelectionParam(
      launchSpec,
      options,
      construction.parameterizedModelPicker,
      construction.dialectId
    );
  }
  const previous = construction.modelSelection;
  const model = options.model;
  const hasModel = model !== void 0 && model !== "" && model !== ACP_DEFAULT_MODEL_ID;
  if (previous === void 0) {
    return hasModel
      ? {
        modelSelection: {
          modelId: model,
          ...options.reasoningLevel !== void 0 ? { reasoningLevel: options.reasoningLevel } : {}
        }
      }
      : {};
  }
  if ("selectFlag" in previous) {
    return {
      modelSelection: {
        ...previous,
        ...hasModel ? { model } : {},
        ...options.reasoningLevel !== void 0 ? { reasoningLevel: options.reasoningLevel } : {},
        ...options.serviceTier === "fast" ? { serviceTier: "fast" } : {}
      }
    };
  }
  return {
    modelSelection: {
      ...previous,
      ...hasModel ? { modelId: model } : {},
      ...options.reasoningLevel !== void 0 ? { reasoningLevel: options.reasoningLevel } : {}
    }
  };
}

// The construction the session should be resumed with to pick up
// `nextSelection` (and an optional env change).
function primeAgentConstructionForSelection(session, params, nextSelection, envVars) {
  const launchSpec = decodeLaunchSpec(params.options?.providerOptions);
  const effectiveOptions = {
    ...params.options,
    model: nextSelection.model,
    reasoningLevel: nextSelection.reasoningLevel,
    serviceTier: nextSelection.serviceTier === "fast" ? "fast" : void 0
  };
  const selection = primeAgentModelSelectionFor(session.construction, launchSpec, effectiveOptions);
  const construction = { ...session.construction };
  delete construction.modelSelection;
  if (selection.modelSelection !== void 0) {
    construction.modelSelection = selection.modelSelection;
  }
  if (nextSelection.reasoningLevel !== void 0) {
    construction.launchReasoningLevel = nextSelection.reasoningLevel;
  }
  if (envVars !== void 0) {
    construction.envVars = envVars;
  }
  return construction;
}

function primeAgentAdoptSelection(session, nextSelection, params) {
  session.primeAgentSelection = nextSelection;
  const construction = primeAgentConstructionForSelection(session, params, nextSelection, void 0);
  session.construction = construction;
}

function primeAgentMergeSelection(previous, raw) {
  return {
    model: raw.model !== void 0 ? raw.model : previous?.model,
    reasoningLevel: raw.reasoningLevel !== void 0 ? raw.reasoningLevel : previous?.reasoningLevel,
    serviceTier: raw.serviceTier
  };
}

async function primeAgentReconcileTurnSelection(session, params) {
  const nextSelection = primeAgentMergeSelection(
    session.primeAgentSelection,
    primeAgentTurnSelection(params.options)
  );
  const selectionChanged = !primeAgentSameSelection(session.primeAgentSelection, nextSelection);
  const envChanged = Object.keys(params.options.envVars ?? {}).length > 0;
  const envVars = envChanged
    ? {
      ...decodeLaunchSpec(params.options.providerOptions)?.env ?? {},
      ...params.options.envVars
    }
    : void 0;
  const envDiffers = envVars !== void 0 && !isDeepStrictEqual(envVars, session.construction.envVars ?? {});
  if (!selectionChanged && !envDiffers) {
    return session;
  }
  const previousProviderThreadId = session.providerThreadId;
  if (!envDiffers && await primeAgentApplySelectionViaConfig(session, nextSelection, params)) {
    primeAgentAdoptSelection(session, nextSelection, params);
    return session;
  }
  const construction = primeAgentConstructionForSelection(
    session,
    params,
    nextSelection,
    envDiffers ? envVars : void 0
  );
  session = await startAgentSession(
    session.supportsLoadSession
      ? {
        kind: "resume",
        params: construction,
        resumeProviderThreadId: previousProviderThreadId
      }
      : { kind: "start", params: construction }
  );
  sendNotification(BRIDGE_NOTIFICATION_METHODS.sessionReplaced, {
    threadId: params.threadId,
    providerThreadId: session.providerThreadId,
    reason: selectionChanged
      ? "Model or reasoning selection changed; the ACP session was rebuilt to apply it."
      : "Execution settings changed; the ACP session was rebuilt to apply them.",
    contextLost: session.providerThreadId !== previousProviderThreadId
  });
  return session;
}
"""


START_AGENT_HEAD_ANCHOR = """async function startAgentSession(request) {
  const params = request.params;
  const bbThreadId = params.threadId;
  const existing = sessionsByBbThreadId.get(bbThreadId);
  if (existing) {
    await stopSession(existing);
  }"""

START_AGENT_HEAD_REPLACED = KEEP_ALIVE_HELPERS + ATTACH_HELPERS + MODEL_SWITCH_HELPERS + START_AGENT_HEAD_ANCHOR.replace(
    """  if (existing) {
    await stopSession(existing);
  }""",
    """  if (
    existing &&
    request.kind === "resume" &&
    typeof request.resumeProviderThreadId === "string" &&
    existing.providerThreadId === request.resumeProviderThreadId &&
    existing.providerThreadId !== "" &&
    !existing.stopping &&
    !existing.connection.exited &&
    existing.activePromptKind === null &&
    primeAgentCanReuseConstruction(existing.construction, params)
  ) {
    existing.primeAgentIdleKeptAt = void 0;
    sendNotification(BRIDGE_NOTIFICATION_METHODS.threadIdentity, {
      threadId: bbThreadId,
      providerThreadId: existing.providerThreadId,
      sessionRestorable: existing.supportsLoadSession
    });
    return existing;
  }
  if (existing) {
    await stopSession(existing);
  }""",
)

THREAD_STOP_CASE_ANCHOR = """    case "thread/stop": {
      const session = sessionsByBbThreadId.get(request.params.threadId);
      if (session) {
        if (request.params.intent === "release") {
          await releaseSession(session);
        } else {
          await stopSession(session);
        }
      }
      sendResult(request.id, { ok: true });
      return;
    }"""

THREAD_STOP_CASE_REPLACED = """    case "thread/stop": {
      const session = sessionsByBbThreadId.get(request.params.threadId);
      if (session) {
        if (request.params.intent === "release") {
          await releaseSession(session);
        } else {
          // PRIME_AGENT_KEEP_ALIVE: interrupt keeps the live session; kill only
          // on release (archive/delete).
          await interruptSession(session);
        }
      }
      sendResult(request.id, { ok: true });
      return;
    }"""

IMAGE_SUPPORT_ANCHOR = """    session.supportsImageInput = initializeResult.agentCapabilities?.promptCapabilities?.image ?? false;"""

IMAGE_SUPPORT_REPLACED = IMAGE_SUPPORT_ANCHOR + r"""
    const primeAgentAgentInfo = primeAgentIsRecord(initializeResult.agentInfo) ? initializeResult.agentInfo : void 0;
    const primeAgentAgentVersion = primeAgentIsRecord(primeAgentAgentInfo) && typeof primeAgentAgentInfo.version === "string" ? primeAgentAgentInfo.version : void 0;
    if (primeAgentVersionUnsupported(primeAgentAgentVersion)) {
      emitStartNotification(ACP_WARNING_METHOD, {
        threadId: bbThreadId,
        summary: `Prime Agent ${primeAgentAgentVersion} is older than the minimum supported ${PRIME_AGENT_MIN_SUPPORTED_VERSION}; update with \`bb prime-agent install --yes\`.`
      });
    }"""

SPIKE_PRETURN_TAIL_ANCHOR = """    deferredEmits.length = 0;
    return session;"""

ATTACH_TAIL_REPLACED = """    deferredEmits.length = 0;
    if (request.primeAgentAttach !== void 0 && (request.primeAgentAttach.mode !== "load" || session.providerThreadId === request.primeAgentAttach.acpSessionId)) {
      try {
        await primeAgentEmitHistoryReplay(session, request.primeAgentAttach);
      } catch (error) {
        process.stderr.write(
          `acp bridge: attach history replay failed: ${primeAgentDescribeAttachError(error)}\n`
        );
      }
    }
    primeAgentResumeLog(request, "identity_preserved", {
      providerThreadId: session.providerThreadId ?? sessionId
    });
    return session;"""

THREAD_START_SESSION_ANCHOR = """      const session = await startAgentSession(
        request.method === "thread/resume" ? {
          kind: "resume",
          params: sessionParams,
          resumeProviderThreadId: request.params.providerThreadId
        } : request.method === "thread/fork" ? {
          kind: "fork",
          params: sessionParams,
          sourceProviderThreadId: request.params.sourceProviderThreadId
        } : { kind: "start", params: sessionParams }
      );"""

THREAD_START_SESSION_REPLACED = """      const primeAgentAttachRequest = await primeAgentResolveAttachRequest({
        method: request.method,
        threadId: params.threadId,
        cwd: params.cwd,
        sessionParams
      });
      const session = await startAgentSession(
        primeAgentAttachRequest ?? (request.method === "thread/resume" ? {
          kind: "resume",
          params: sessionParams,
          resumeProviderThreadId: request.params.providerThreadId,
          requestId: request.id
        } : request.method === "thread/fork" ? {
          kind: "fork",
          params: sessionParams,
          sourceProviderThreadId: request.params.sourceProviderThreadId
        } : { kind: "start", params: sessionParams })
      );"""

RESUME_LOAD_START_ANCHOR = """    } else if (request.kind === "resume" && supportsLoadSession) {"""
RESUME_LOAD_START_REPLACED = """    } else if (request.kind === "resume" && supportsLoadSession) {
      primeAgentResumeLog(request, "load_started", {
        providerThreadId: request.resumeProviderThreadId
      });"""

RESUME_LOAD_SUCCESS_ANCHOR = """        sessionId = request.resumeProviderThreadId;"""
RESUME_LOAD_SUCCESS_REPLACED = """        sessionId = request.resumeProviderThreadId;
        primeAgentResumeLog(request, "load_succeeded", { providerThreadId: sessionId });"""

RESUME_MODEL_SELECT_ANCHOR = """      await selectAcpNativeModel({
        connection,
        sessionId,
        configOptions: loadedConfigOptions,
        models: loadedModels,
        modelSelection: params.modelSelection,
        nativeReasoning: params.nativeReasoning
      });"""
RESUME_MODEL_SELECT_REPLACED = """      primeAgentResumeLog(request, "model_select_started", {
        providerThreadId: sessionId,
        modelId: params.options?.model ?? null,
        loadedModelId: loadedModels?.currentModelId ?? null
      });
      try {
        await selectAcpNativeModel({
          connection,
          sessionId,
          configOptions: loadedConfigOptions,
          models: loadedModels,
          modelSelection: params.modelSelection,
          nativeReasoning: params.nativeReasoning
        });
        primeAgentResumeLog(request, "model_select_succeeded", {
          providerThreadId: sessionId,
          modelId: params.options?.model ?? null
        });
      } catch (error) {
        if (request.kind !== "resume") throw error;
        primeAgentResumeLog(request, "model_select_failed", {
          providerThreadId: sessionId,
          modelId: params.options?.model ?? null,
          loadedModelId: loadedModels?.currentModelId ?? null,
          ...primeAgentResumeErrorDetails(error)
        });
        emitStartNotification(ACP_WARNING_METHOD, {
          threadId: bbThreadId,
          summary: `ACP model selection failed after resume; keeping loaded session ${sessionId} on model ${loadedModels?.currentModelId ?? "reported by the agent"}.`
        });
      }"""

RESUME_SESSION_NEW_ANCHOR = """    if (sessionId === void 0) {
      session.loading = false;
      session.loadingSessionId = void 0;
      session.pendingLoadUsageUpdate = void 0;
      const newSession = await connection.request({"""
RESUME_SESSION_NEW_REPLACED = """    if (sessionId === void 0) {
      session.loading = false;
      session.loadingSessionId = void 0;
      session.pendingLoadUsageUpdate = void 0;
      if (request.kind === "resume") {
        primeAgentResumeLog(request, "load_failed", {
          providerThreadId: request.resumeProviderThreadId,
          errorCode: null
        });
        throw new Error("ACP agent does not support session/load; refusing to create a new provider session during resume");
      }
      const newSession = await connection.request({"""

# PRIME-27: the session/new resume guard above throws for every resume that
# reaches sessionId === void 0, so the upstream "could not restore" warning
# after a successful session/new is unreachable. Drop it from the vendored
# source so the guard and the warning cannot drift apart.
RESUME_SESSION_NEW_WARNING_ANCHOR = """      if (request.kind === "resume") {
        emitStartNotification(ACP_WARNING_METHOD, {
          threadId: bbThreadId,
          summary: `${agentLabel} could not restore the previous session; continuing in a fresh session without in-agent history.`
        });
      }
"""
RESUME_SESSION_NEW_WARNING_REPLACED = ""

RESUME_OUTER_CATCH_ANCHOR = """  } catch (error) {
    session.stopping = true;"""
RESUME_OUTER_CATCH_REPLACED = """  } catch (error) {
    primeAgentResumeLog(request, "resume_failed", {
      providerThreadId: request.kind === "resume" ? request.resumeProviderThreadId : null,
      ...primeAgentResumeErrorDetails(error)
    });
    session.stopping = true;"""


BRIDGE_DEF_ANCHOR = """var experimental_providerBridge = experimental_defineProviderBridge({
  handleLine,
  onClose: () => {"""

BRIDGE_DEF_REPLACED = """var experimental_providerBridge = experimental_defineProviderBridge({
  handleLine,
  start: (context) => {
    primeAgentBridgeDataDir = primeAgentIsRecord(context) && typeof context.dataDir === "string" && context.dataDir !== "" ? context.dataDir : void 0;
    primeAgentPluginId = primeAgentIsRecord(context) && typeof context.pluginId === "string" && context.pluginId !== "" ? context.pluginId : void 0;
  },
  onClose: () => {"""

ATTACH_FORK_PARAMS_ANCHOR = """      const forkedSession = await connection.request({
        method: "session/fork",
        params: {
          sessionId: request.sourceProviderThreadId,
          cwd: params.cwd,
          mcpServers
        },
        resultSchema: acpSessionForkResultSchema
      });"""

LOAD_FAILURE_CATCH_ANCHOR = """      } catch {
        sessionId = void 0;
        session.loading = false;
        session.loadingSessionId = void 0;
        session.pendingLoadUsageUpdate = void 0;
      }"""

LOAD_FAILURE_CATCH_REPLACED = """      } catch (primeAgentLoadError) {
        primeAgentResumeLog(request, "load_failed", {
          providerThreadId: request.kind === "resume" ? request.resumeProviderThreadId : null,
          ...primeAgentResumeErrorDetails(primeAgentLoadError)
        });
        if (request.primeAgentAttach !== void 0 && request.primeAgentAttach.mode === "load") {
          // Load-mode attach must not degrade silently: the record is already
          // consumed and the thread must not continue as an empty session
          // while the timeline shows the source history (review fix).
          sendNotification(BRIDGE_NOTIFICATION_METHODS.error, {
            threadId: bbThreadId,
            message: `prime-agent attach (load) failed: ${primeAgentDescribeAttachError(primeAgentLoadError)}; the pending record was consumed - re-run bb prime-agent attach.`
          });
        }
        sessionId = void 0;
        session.loading = false;
        session.loadingSessionId = void 0;
        session.pendingLoadUsageUpdate = void 0;
        // PRIME-25/PRIME-27: neither attach nor ordinary resume may turn a
        // failed load into session/new and a different provider identity.
        throw primeAgentLoadError;
      }"""

ATTACH_FORK_PARAMS_REPLACED = """      const forkedSession = await connection.request({
        method: "session/fork",
        params: {
          sessionId: request.sourceProviderThreadId,
          cwd: params.cwd,
          mcpServers,
          // PRIME-25: attach forks may cross workspaces; prime-agent gates the
          // foreign-cwd fork behind this explicit _meta opt-in.
          ...(request.primeAgentAttach !== void 0
            ? { _meta: { "ai.primeintellect.prime-agent": { allowForeignCwd: true } } }
            : {})
        },
        resultSchema: acpSessionForkResultSchema
      });"""



# ---------------------------------------------------------------------------
# PRIME_AGENT_MESSAGE_STREAMS: per-messageId assistant text streams.
#
# bb's ingest detaches the open assistant text stream whenever ANY other item
# opens (detachAssistantStreams only spares streams whose delta key carries a
# providerItemId). The stock bridge streams every assistant chunk through one
# shared channel key ("assistant"), so a mid-stream item.open -- e.g. a
# delegation tick for an rlm child arriving while the model is still streaming
# -- cut the bubble mid-word and started a fresh bubble for the rest of the
# message. prime-agent also publishes ui.notify banners as agent_message_chunk
# with a unique messageId; the shared channel key concatenated them onto the
# model text with no separator ("...edit is disabled.I'll start...").
#
# The patch keys each assistant stream with a fresh providerItemId derived from
# the chunk's ACP messageId: a keyed stream survives item.open, so delegation
# chips interleave with streaming text without splitting it, and a changed
# messageId closes the previous stream so banners and consecutive assistant
# messages become their own bubbles. Chunks without a messageId (any other ACP
# agent behind this bridge) keep the stock channel-key behavior.
# ---------------------------------------------------------------------------

MESSAGE_STREAMS_STATE_ANCHOR = "  const pendingInjectedCalls = /* @__PURE__ */ new Map();"

MESSAGE_STREAMS_STATE_REPLACED = MESSAGE_STREAMS_STATE_ANCHOR + """

  // PRIME_AGENT_MESSAGE_STREAMS: the one currently open keyed assistant stream
  // per thread ({ key, messageId }), plus a monotonically increasing counter so
  // a stream reopened after a close (tool call, turn end, messageId boundary)
  // never reuses an already-settled providerItemId.
  const primeAssistantStreamsByThread = /* @__PURE__ */ new Map();
  const primeAssistantStreamCounterByThread = /* @__PURE__ */ new Map();
  function primeAgentAssistantMessageId(update) {
    const value = update?.messageId;
    return typeof value === "string" && value.length > 0 ? value : void 0;
  }
  function primeAgentAssistantKeyPart(value) {
    return value.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64);
  }
  function primeAgentAssistantStreamKey(threadId, messageId) {
    const n = (primeAssistantStreamCounterByThread.get(threadId) ?? 0) + 1;
    primeAssistantStreamCounterByThread.set(threadId, n);
    return {
      providerItemId: `prime-agent-msg-${primeAgentAssistantKeyPart(messageId)}-${n}`
    };
  }
  function closeAssistantMessageStreams(context) {
    const threadId = context?.threadId ?? "";
    const open = primeAssistantStreamsByThread.get(threadId);
    if (open === void 0) {
      return [];
    }
    primeAssistantStreamsByThread.delete(threadId);
    return [{ kind: "item.textClose", key: open.key, channel: "agentMessage" }];
  }
  // Shared by the tool_call flush and flushOpenTurnWork so the close sequence
  // cannot drift between the two call sites.
  function closeOpenStreams(context) {
    return [closeThoughtStream(), ...closeAssistantMessageStreams(context), closeAssistantStream()];
  }
  function primeAgentAssistantTextDeltas(update, text, context, rawEvent) {
    const messageId = primeAgentAssistantMessageId(update);
    const fallback = noTurnFallbackFor(rawEvent);
    const deltas = [closeThoughtStream()];
    const threadId = context?.threadId ?? "";
    if (messageId === void 0) {
      deltas.push({
        kind: "item.textDelta",
        key: { channel: ASSISTANT_STREAM_KEY },
        channel: "agentMessage",
        text,
        noTurnFallback: fallback
      });
      return deltas;
    }
    let open = primeAssistantStreamsByThread.get(threadId);
    if (open !== void 0 && open.messageId !== messageId) {
      deltas.push(...closeAssistantMessageStreams(context));
      open = void 0;
    }
    let key = open?.key;
    if (key === void 0) {
      key = primeAgentAssistantStreamKey(threadId, messageId);
      primeAssistantStreamsByThread.set(threadId, { key, messageId });
    }
    deltas.push({
      kind: "item.textDelta",
      key,
      channel: "agentMessage",
      text,
      noTurnFallback: fallback
    });
    return deltas;
  }
"""

MESSAGE_STREAMS_CHUNK_ANCHOR = """      case "agent_message_chunk": {
        const parsed = acpAgentMessageChunkUpdateSchema.safeParse(update);
        const text = parsed.success ? extractAcpContentText(parsed.data.content) : void 0;
        if (text === void 0) {
          return suppressedUnhandled(rawEvent);
        }
        return [
          closeThoughtStream(),
          {
            kind: "item.textDelta",
            key: { channel: ASSISTANT_STREAM_KEY },
            channel: "agentMessage",
            text,
            noTurnFallback: noTurnFallbackFor(rawEvent)
          }
        ];
      }"""

MESSAGE_STREAMS_CHUNK_REPLACED = """      case "agent_message_chunk": {
        const parsed = acpAgentMessageChunkUpdateSchema.safeParse(update);
        const text = parsed.success ? extractAcpContentText(parsed.data.content) : void 0;
        if (text === void 0) {
          return suppressedUnhandled(rawEvent);
        }
        // PRIME_AGENT_MESSAGE_STREAMS: keyed per messageId; see
        // primeAgentAssistantTextDeltas for the split/concatenation rationale.
        return primeAgentAssistantTextDeltas(parsed.data, text, context, rawEvent);
      }"""

MESSAGE_STREAMS_CLEAR_ANCHOR = """
  function clearThreadCalls(context) {
    for (const [key] of threadCallEntries(context)) {
      mergedToolCalls.delete(key);
      injectedToolBindings.delete(key);
    }
    pendingInjectedCalls.delete(context?.threadId ?? "");
  }"""

MESSAGE_STREAMS_CLEAR_REPLACED = """
  function clearThreadCalls(context) {
    for (const [key] of threadCallEntries(context)) {
      mergedToolCalls.delete(key);
      injectedToolBindings.delete(key);
    }
    pendingInjectedCalls.delete(context?.threadId ?? "");
    // PRIME_AGENT_MESSAGE_STREAMS: drop any stale keyed assistant stream so a
    // new turn never appends into a previous turn's stream. Normal turn ends
    // already closed it (flushOpenTurnWork); this only matters after an
    // abnormal stop where no close was emitted.
    primeAssistantStreamsByThread.delete(context?.threadId ?? "");
  }"""

MESSAGE_STREAMS_FLUSH_ANCHOR = """
  function flushOpenTurnWork(context, status) {
    return [
      closeThoughtStream(),
      closeAssistantStream(),
      ...drainOpenToolCalls(context, status)
    ];
  }"""

MESSAGE_STREAMS_FLUSH_REPLACED = """
  function flushOpenTurnWork(context, status) {
    return [
      ...closeOpenStreams(context),
      ...drainOpenToolCalls(context, status)
    ];
  }"""

MESSAGE_STREAMS_TOOL_FLUSH_ANCHOR = """        const event = withDialectIdentity(parsed.data);
        const flush = [closeThoughtStream(), closeAssistantStream()];"""

MESSAGE_STREAMS_TOOL_FLUSH_REPLACED = """        const event = withDialectIdentity(parsed.data);
        const flush = closeOpenStreams(context);"""

MESSAGE_STREAMS_ERROR_ANCHOR = """
    const errorEnvelope = errorEnvelopeSchema.safeParse(event);
    if (errorEnvelope.success) {
      clearThreadCalls(context);
      return [
        {
          kind: "provider.error","""

MESSAGE_STREAMS_ERROR_REPLACED = """
    const errorEnvelope = errorEnvelopeSchema.safeParse(event);
    if (errorEnvelope.success) {
      // PRIME_AGENT_MESSAGE_STREAMS: finalize the open keyed stream under the
      // dying turn before the error settles it.
      const primeAgentStreamCloses = closeAssistantMessageStreams(context);
      clearThreadCalls(context);
      return [
        ...primeAgentStreamCloses,
        {
          kind: "provider.error","""


# PRIME_AGENT_MODEL_SWITCH state capture (scripts/apply-dialect.py).
# `session/new` and `session/load` answer configOptions/models; the session
# keeps them so a turn can compare and apply a changed selection.
MODEL_SWITCH_NEW_SESSION_ANCHOR = """      sessionId = newSession.sessionId;"""
MODEL_SWITCH_NEW_SESSION_REPLACED = """      sessionId = newSession.sessionId;
      loadedConfigOptions = newSession.configOptions;
      loadedModels = newSession.models;"""

MODEL_SWITCH_SESSION_STATE_ANCHOR = """    session.providerThreadId = sessionId;
    bbThreadIdByProviderThreadId.set(sessionId, bbThreadId);"""
MODEL_SWITCH_SESSION_STATE_REPLACED = """    session.providerThreadId = sessionId;
    bbThreadIdByProviderThreadId.set(sessionId, bbThreadId);
    session.primeAgentConfigOptions = loadedConfigOptions;
    session.primeAgentModels = loadedModels;
    session.primeAgentSelection = primeAgentSelectionFromConstruction(params);"""

MODEL_SWITCH_TURN_START_ANCHOR = """      if (Object.keys(params.options.envVars ?? {}).length > 0) {
        const envVars = {
          ...decodeLaunchSpec(params.options.providerOptions)?.env ?? {},
          ...params.options.envVars
        };
        if (!isDeepStrictEqual(envVars, session.construction.envVars ?? {})) {
          const previousProviderThreadId = session.providerThreadId;
          session = await startAgentSession({
            kind: "resume",
            params: { ...session.construction, envVars },
            resumeProviderThreadId: previousProviderThreadId
          });
          sendNotification(BRIDGE_NOTIFICATION_METHODS.sessionReplaced, {
            threadId: params.threadId,
            providerThreadId: session.providerThreadId,
            reason: "Execution settings changed; the ACP session was rebuilt to apply them.",
            contextLost: session.providerThreadId !== previousProviderThreadId
          });
        }
      }
"""
MODEL_SWITCH_TURN_START_REPLACED = """      session = await primeAgentReconcileTurnSelection(session, params);
"""


HEADER_RULE = "=" * 76

def sdk_package_json() -> dict:
    pkg = ROOT / "node_modules" / "@get-bb" / "plugin-sdk" / "package.json"
    if not pkg.exists():
        raise SystemExit(f"SDK package.json not found at {pkg}; run npm install first")
    return json.loads(pkg.read_text(encoding="utf-8"))


def generated_header(sdk_version: str) -> str:
    lines = [
        "// " + HEADER_RULE,
        "// VENDORED FILE -- DO NOT EDIT BY HAND.",
        f"// Source: @get-bb/plugin-sdk@{sdk_version} dist/provider-bridge-acp.js",
        "//         + prime-agent ACP dialect injected by scripts/apply-dialect.py",
        f"// Generated: {datetime.date.today().isoformat()}",
        "// Re-generate after an SDK bump: see the header in scripts/apply-dialect.py",
        "// " + HEADER_RULE,
        "",
        "",
    ]
    return "\n".join(lines)


def build_patched_source(dialect_source: str, sdk_source: str) -> str:
    if V3_MARKER in sdk_source:
        raise SystemExit("fresh SDK copy already contains the dialect marker; unexpected")
    if sdk_source.count(DIALECT_MAP_BLOCK) != 1:
        raise SystemExit(
            f"dialect registration anchor not unique ({sdk_source.count(DIALECT_MAP_BLOCK)}); "
            "the SDK layout changed -- re-review scripts/apply-dialect.py anchors"
        )
    patched = sdk_source.replace(
        DIALECT_MAP_BLOCK,
        DIALECT_MAP_BLOCK_REPLACED.replace("__DIALECT_SOURCE__", dialect_source.rstrip()),
        1,
    )
    if patched.count(DEFAULT_BLOCK) != 1:
        raise SystemExit(
            f"default-block anchor not unique ({patched.count(DEFAULT_BLOCK)}); "
            "the SDK layout changed -- re-review scripts/apply-dialect.py anchors"
        )
    patched = patched.replace(DEFAULT_BLOCK, SESSION_INFO_CASE, 1)
    if patched.count(SESSION_NEW_ANCHOR) != 1:
        raise SystemExit(
            f"session/new anchor not unique ({patched.count(SESSION_NEW_ANCHOR)}); "
            "the SDK layout changed -- re-review scripts/apply-dialect.py anchors"
        )
    patched = patched.replace(SESSION_NEW_ANCHOR, SESSION_NEW_HOOK, 1)
    for anchor_name, anchor, replaced in (
        ("startAgentSession head", START_AGENT_HEAD_ANCHOR, START_AGENT_HEAD_REPLACED),
        ("thread/stop case", THREAD_STOP_CASE_ANCHOR, THREAD_STOP_CASE_REPLACED),
        ("image support line", IMAGE_SUPPORT_ANCHOR, IMAGE_SUPPORT_REPLACED),
        (
            "attach session tail",
            SPIKE_PRETURN_TAIL_ANCHOR,
            ATTACH_TAIL_REPLACED,
        ),
        (
            "thread/start session request",
            THREAD_START_SESSION_ANCHOR,
            THREAD_START_SESSION_REPLACED,
        ),
        (
            "resume load phase start",
            RESUME_LOAD_START_ANCHOR,
            RESUME_LOAD_START_REPLACED,
        ),
        (
            "resume load phase success",
            RESUME_LOAD_SUCCESS_ANCHOR,
            RESUME_LOAD_SUCCESS_REPLACED,
        ),
        (
            "resume model selection recovery",
            RESUME_MODEL_SELECT_ANCHOR,
            RESUME_MODEL_SELECT_REPLACED,
        ),
        (
            "resume session/new identity guard",
            RESUME_SESSION_NEW_ANCHOR,
            RESUME_SESSION_NEW_REPLACED,
        ),
        (
            "resume session/new dead warning",
            RESUME_SESSION_NEW_WARNING_ANCHOR,
            RESUME_SESSION_NEW_WARNING_REPLACED,
        ),
        (
            "resume failure phase log",
            RESUME_OUTER_CATCH_ANCHOR,
            RESUME_OUTER_CATCH_REPLACED,
        ),
        (
            "bridge definition start hook",
            BRIDGE_DEF_ANCHOR,
            BRIDGE_DEF_REPLACED,
        ),
        (
            "attach fork params",
            ATTACH_FORK_PARAMS_ANCHOR,
            ATTACH_FORK_PARAMS_REPLACED,
        ),
        (
            "load failure catch",
            LOAD_FAILURE_CATCH_ANCHOR,
            LOAD_FAILURE_CATCH_REPLACED,
        ),
        (
            "message-stream state helpers",
            MESSAGE_STREAMS_STATE_ANCHOR,
            MESSAGE_STREAMS_STATE_REPLACED,
        ),
        (
            "agent_message_chunk case",
            MESSAGE_STREAMS_CHUNK_ANCHOR,
            MESSAGE_STREAMS_CHUNK_REPLACED,
        ),
        (
            "clearThreadCalls registry cleanup",
            MESSAGE_STREAMS_CLEAR_ANCHOR,
            MESSAGE_STREAMS_CLEAR_REPLACED,
        ),
        (
            "flushOpenTurnWork",
            MESSAGE_STREAMS_FLUSH_ANCHOR,
            MESSAGE_STREAMS_FLUSH_REPLACED,
        ),
        (
            "tool_call stream flush",
            MESSAGE_STREAMS_TOOL_FLUSH_ANCHOR,
            MESSAGE_STREAMS_TOOL_FLUSH_REPLACED,
        ),
        (
            "provider.error stream close",
            MESSAGE_STREAMS_ERROR_ANCHOR,
            MESSAGE_STREAMS_ERROR_REPLACED,
        ),
        (
            "model switch session/new capture",
            MODEL_SWITCH_NEW_SESSION_ANCHOR,
            MODEL_SWITCH_NEW_SESSION_REPLACED,
        ),
        (
            "model switch session state capture",
            MODEL_SWITCH_SESSION_STATE_ANCHOR,
            MODEL_SWITCH_SESSION_STATE_REPLACED,
        ),
        (
            "turn/start selection reconcile",
            MODEL_SWITCH_TURN_START_ANCHOR,
            MODEL_SWITCH_TURN_START_REPLACED,
        ),
    ):
        if patched.count(anchor) != 1:
            raise SystemExit(
                f"{anchor_name} anchor not unique ({patched.count(anchor)}); "
                "the SDK layout changed -- re-review scripts/apply-dialect.py anchors"
            )
        patched = patched.replace(anchor, replaced, 1)
    if V3_MARKER not in patched:
        raise SystemExit("post-patch invariant failed: V3 marker missing")
    if "PRIME_AGENT_KEEP_ALIVE" not in patched:
        raise SystemExit("post-patch invariant failed: keep-alive patch missing")
    if "PRIME_AGENT_MESSAGE_STREAMS" not in patched:
        raise SystemExit("post-patch invariant failed: message-streams patch missing")
    if "PRIME_AGENT_MODEL_SWITCH" not in patched:
        raise SystemExit("post-patch invariant failed: model-switch patch missing")
    return patched


def syntax_check(path: Path) -> None:
    with tempfile.TemporaryDirectory() as tmp:
        copy = Path(tmp) / "check.mjs"
        shutil.copyfile(path, copy)
        result = subprocess.run(["node", "--check", str(copy)], capture_output=True, text=True)
        if result.returncode != 0:
            raise SystemExit(f"syntax check failed:\n{result.stderr}")


def check_attach_contract() -> None:
    """Fail loudly when the writer (server.ts) and the bridge consumer drift.

    The pending-attach record version is a durable file-format contract defined
    in both places; a silent mismatch makes the consumer reject every record
    and attach no-ops without an error.
    """
    server_source = (ROOT / "server.ts").read_text(encoding="utf-8")
    writer = re.search(r"PRIME_AGENT_ATTACH_RECORD_VERSION = (\d+)", server_source)
    consumer = re.search(r"PRIME_AGENT_ATTACH_RECORD_VERSION = (\d+)", ATTACH_HELPERS)
    if writer is None or consumer is None or writer.group(1) != consumer.group(1):
        raise SystemExit(
            "PRIME_AGENT_ATTACH_RECORD_VERSION mismatch between server.ts writer "
            f"({writer.group(1) if writer else 'missing'}) and the injected consumer "
            f"({consumer.group(1) if consumer else 'missing'}); the consumer would "
            "silently reject records"
        )


def main() -> None:
    sdk_pkg = sdk_package_json()
    sdk_version = str(sdk_pkg.get("version", "unknown"))
    dialect_source = DIALECT.read_text(encoding="utf-8")
    if "primeAgentSessionInfoActions" not in dialect_source:
        raise SystemExit("dialect source does not define primeAgentSessionInfoActions")
    check_attach_contract()

    if "--check" in sys.argv:
        # Verify the vendored file matches what this script would generate from
        # the SDK copy in node_modules right now (header excluded).
        fresh = ROOT / "node_modules" / "@get-bb" / "plugin-sdk" / "dist" / "provider-bridge-acp.js"
        if not fresh.exists():
            raise SystemExit(f"SDK bridge not found at {fresh}; run npm install first")
        expected = build_patched_source(dialect_source, fresh.read_text(encoding="utf-8"))
        actual = VENDORED.read_text(encoding="utf-8")
        header_end = actual.find("// " + HEADER_RULE, actual.find("// VENDORED FILE"))
        actual_body = actual[actual.find("\n", header_end) + 1 :].lstrip("\n") if header_end > 0 else actual
        if actual_body == expected:
            print(f"vendor/ is up to date with @get-bb/plugin-sdk@{sdk_version}")
            return
        if V3_MARKER not in actual:
            raise SystemExit("vendor/ is missing the dialect (V3 marker absent) -- run apply")
        raise SystemExit(
            f"vendor/ drifts from @get-bb/plugin-sdk@{sdk_version}: re-vendor with "
            "`cp node_modules/@get-bb/plugin-sdk/dist/provider-bridge-acp.js vendor/ "
            "&& python3 scripts/apply-dialect.py`"
        )

    source = VENDORED.read_text(encoding="utf-8")
    if V3_MARKER in source:
        print("already applied (V3 marker present)")
        return

    patched = build_patched_source(dialect_source, source)
    patched = generated_header(sdk_version) + patched

    tmp_out = VENDORED.with_suffix(".js.tmp")
    tmp_out.write_text(patched, encoding="utf-8")
    syntax_check(tmp_out)
    tmp_out.replace(VENDORED)
    syntax_check(VENDORED)
    print(f"applied dialect to {VENDORED} ({len(patched)} bytes, sdk@{sdk_version})")


if __name__ == "__main__":
    main()
