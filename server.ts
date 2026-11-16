import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { chmodSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { type BbPluginApi, type PluginCliResult } from "@get-bb/plugin-sdk";

import { resolvePrimeAgentDir } from "./lib/agent-dir.js";

const execFileAsync = promisify(execFile);

// Path installs run server.ts from the plugin root (bin/ is a sibling);
// marketplace installs run the built dist/server.js, so the launcher lives
// one level up. Resolve both.
function resolveLauncherPath(): string {
  const local = new URL("./bin/launch.mjs", import.meta.url);
  if (existsSync(local)) return fileURLToPath(local);
  return fileURLToPath(new URL("../bin/launch.mjs", import.meta.url));
}
const launcherPath = resolveLauncherPath();
const INSTALL_URL = "https://app.primeintellect.ai/prime-agent/install.sh";

// The ACP launch spec is sent to whatever host daemon executes the thread, so
// an absolute path resolved on the server breaks on every other machine
// (remote daemons do not share the server's plugin cache). Register a stable
// PATH-based launcher name instead and make `bb prime-agent install` place
// the bundled launch.mjs at that name on the local machine.
const LAUNCHER_NAME = "prime-agent-acp-launch";

function launcherInstallDirs(): string[] {
  return [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    `${process.env.HOME ?? ""}/.local/bin`,
  ].filter((d) => d.length > 0 && !d.startsWith("/.local"));
}

// Copy the bundled launch.mjs onto PATH under the stable launcher name so the
// ACP launch spec works on this machine. Remote machines need the same one-time
// step (the script is plain Node stdlib, so it runs anywhere node exists).
function installLauncherOnPath(): string {
  for (const dir of launcherInstallDirs()) {
    try {
      if (!existsSync(dir)) continue;
      const dest = `${dir}/${LAUNCHER_NAME}`;
      copyFileSync(launcherPath, dest);
      chmodSync(dest, 0o755);
      return `Launcher installed at ${dest}`;
    } catch {
      // try next dir
    }
  }
  return `WARNING: could not install ${LAUNCHER_NAME} launcher onto PATH; threads on this machine will not start`;
}

// Install the bundled /bb-attach prime-agent extension into the agent's
// extensions dir. Never overwrites an existing file: the user may have
// iterated on the installed copy. Path/git installs carry the source next to
// server.ts; marketplace installs ship only dist/, so report the manual step.
function resolveBundledExtensionPath(): string {
  const local = new URL("./prime-agent-extension/bb-attach.ts", import.meta.url);
  if (existsSync(local)) return fileURLToPath(local);
  return fileURLToPath(new URL("../prime-agent-extension/bb-attach.ts", import.meta.url));
}

function installBbAttachExtension(): string {
  const target = path.join(resolvePrimeAgentDir(), "extensions", "bb-attach.ts");
  if (existsSync(target)) {
    return `bb-attach extension already present at ${target} (left untouched)`;
  }
  const source = resolveBundledExtensionPath();
  if (!existsSync(source)) {
    return `WARNING: bundled bb-attach extension not found in this install layout; copy prime-agent-extension/bb-attach.ts to ${target} manually`;
  }
  mkdirSync(path.dirname(target), { recursive: true });
  copyFileSync(source, target);
  return `bb-attach extension installed at ${target}`;
}

// Resolve the installed prime-agent binary via PATH (the launcher execs the
// binary for ACP runs only; management commands must call the binary itself).
async function resolvePrimeAgentBinary(): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("which", ["prime-agent"]);
    return stdout.split(/\r?\n/u)[0]?.trim() ?? null;
  } catch {
    return null;
  }
}


// ---------------------------------------------------------------------------
// PRIME-25: attach an existing prime-agent session to a bb thread.
// The CLI writes an acp-session-registry.json entry (the same registry
// prime-agent's session/fork resolves) plus a pending-attach record that the
// vendored bridge consumes on the matching thread/start or thread/resume.
// ---------------------------------------------------------------------------

const ACP_SESSION_REGISTRY_FILENAME = "acp-session-registry.json";
const ACP_SESSION_REGISTRY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const PRIME_AGENT_ATTACH_RECORD_VERSION = 1;
const PRIME_AGENT_ATTACH_KEYED_TTL_MS = 10 * 60 * 1000;
const PRIME_AGENT_ATTACH_UNKEYED_TTL_MS = 90 * 1000;
const PRIME_AGENT_ATTACH_IDLE_PROMPT =
  "Session attached from prime-agent. Do not start any work: briefly confirm in one line that you have the prior context.";

interface AcpSessionRegistryEntry {
  runtimeSessionId: string | null;
  sessionFile: string | null;
  cwd: string;
  createdAt: number;
}

interface PendingAttachRecord {
  version: typeof PRIME_AGENT_ATTACH_RECORD_VERSION;
  threadId: string | null;
  acpSessionId: string;
  sessionFile: string;
  cwd: string | null;
  mode: "fork" | "load";
  createdAt: number;
  ttlMs: number;
}

interface PrimeAgentSessionHeader {
  runtimeSessionId: string;
  cwd: string | null;
}

type SpawnEnvironment =
  | { type: "reuse"; environmentId: string }
  | {
      type: "host";
      workspace: { type: "unmanaged"; path: string };
      hostId?: string;
    }
  | { type: "project-default" };

function expandTilde(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return path.join(homedir(), value.slice(2));
  return value;
}

function readPrimeAgentFlag(argv: string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  return index >= 0 ? argv[index + 1] : undefined;
}

async function readPrimeAgentSessionHeader(
  sessionFile: string,
): Promise<PrimeAgentSessionHeader> {
  const handle = await open(sessionFile, "r");
  try {
    const chunk = Buffer.alloc(65536);
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, 0);
    const firstLine = chunk
      .subarray(0, bytesRead)
      .toString("utf8")
      .split("\n")[0]
      ?.trim();
    if (firstLine === undefined || firstLine === "") {
      throw new Error("session file is empty");
    }
    const header = JSON.parse(firstLine) as Record<string, unknown>;
    if (header["type"] !== "session" || typeof header["id"] !== "string") {
      throw new Error("not a prime-agent session file (missing session header)");
    }
    return {
      runtimeSessionId: header["id"],
      cwd: typeof header["cwd"] === "string" ? header.cwd : null,
    };
  } finally {
    await handle.close();
  }
}

async function readAcpSessionRegistry(
  registryPath: string,
): Promise<Record<string, AcpSessionRegistryEntry>> {
  try {
    const parsed = JSON.parse(await readFile(registryPath, "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null) return {};
    return parsed as Record<string, AcpSessionRegistryEntry>;
  } catch {
    return {};
  }
}

async function ensureAcpSessionRegistryEntry(
  registryPath: string,
  sessionFile: string,
  cwd: string | null,
  runtimeSessionId: string,
): Promise<string> {
  await mkdir(path.dirname(registryPath), { recursive: true });
  const now = Date.now();
  const key = randomUUID();
  // Re-read immediately before writing so entries registered by a concurrent
  // prime-agent process survive, and publish via temp+rename so a concurrent
  // reader never observes a truncated registry (review fix: read-modify-write
  // clobbered concurrent writers and could hand out truncated JSON).
  for (let attempt = 0; attempt < 3; attempt++) {
    const fresh = await readAcpSessionRegistry(registryPath);
    for (const [existingKey, entry] of Object.entries(fresh)) {
      if (entry?.sessionFile === sessionFile) return existingKey;
    }
    const next: Record<string, AcpSessionRegistryEntry> = {};
    for (const [entryKey, entry] of Object.entries(fresh)) {
      if (
        typeof entry?.createdAt === "number" &&
        now - entry.createdAt <= ACP_SESSION_REGISTRY_MAX_AGE_MS
      ) {
        next[entryKey] = entry;
      }
    }
    next[key] = {
      runtimeSessionId,
      sessionFile,
      cwd: cwd ?? "",
      createdAt: now,
    };
    const tempPath = `${registryPath}.tmp-${process.pid}-${attempt}`;
    try {
      await writeFile(tempPath, `${JSON.stringify(next, null, "\t")}\n`, "utf8");
      await rename(tempPath, registryPath);
      return key;
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => undefined);
      if (attempt === 2) throw error;
    }
  }
  throw new Error("could not write the ACP session registry");
}

function attachStoreDir(bb: BbPluginApi): string {
  const configured = process.env["BB_DATA_DIR"]?.trim();
  const base =
    configured !== undefined && configured.length > 0
      ? configured
      : path.join(homedir(), ".bb");
  return path.join(base, "plugins", bb.pluginId, "bridge-data");
}

async function writePendingAttachRecord(
  bb: BbPluginApi,
  record: PendingAttachRecord,
): Promise<string> {
  const dir = attachStoreDir(bb);
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, "pending-attach.json");
  await writeFile(file, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  return file;
}

async function latestSessionFileForCwd(
  sessionsDir: string,
  cwd: string,
): Promise<string | undefined> {
  const names = await readdir(sessionsDir).catch(() => [] as string[]);
  let best: { file: string; mtimeMs: number } | undefined;
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    const file = path.join(sessionsDir, name);
    const header = await readPrimeAgentSessionHeader(file).catch(
      () => undefined,
    );
    if (header === undefined || header.cwd === null || header.cwd !== cwd) {
      continue;
    }
    const info = await stat(file).catch(() => undefined);
    if (info === undefined) continue;
    if (best === undefined || info.mtimeMs > best.mtimeMs) {
      best = { file, mtimeMs: info.mtimeMs };
    }
  }
  return best?.file;
}

function resolveSpawnEnvironment(
  sessionCwd: string | null,
  option: string | undefined,
  localHostId: string | undefined,
): SpawnEnvironment {
  if (option !== undefined && option !== "") {
    const value = expandTilde(option);
    if (value.includes("/")) {
      return { type: "host", workspace: { type: "unmanaged", path: value } };
    }
    return { type: "reuse", environmentId: value };
  }
  // session/fork and session/load both pair the ACP session id with its
  // workspace (sameCwd guard in prime-agent), so a spawned thread must run in
  // the session workspace for the attach to be accepted.
  if (sessionCwd !== null && sessionCwd !== "") {
    return {
      type: "host",
      workspace: { type: "unmanaged", path: sessionCwd },
      hostId: localHostId,
    };
  }
  return { type: "project-default" };
}

function cliResult(
  json: boolean,
  exitCode: number,
  stdout: string,
  stderr: string,
): PluginCliResult {
  return json
    ? {
        exitCode,
        stdout: JSON.stringify(
          exitCode === 0
            ? { ok: true, ...(stdout === "" ? {} : { result: JSON.parse(stdout) }) }
            : { ok: false, error: stderr || stdout },
          null,
          2,
        ),
        stderr: "",
      }
    : { exitCode, stdout, stderr };
}

async function runPrimeAgentAttach(
  bb: BbPluginApi,
  ctx: { cwd?: string; projectId?: string; threadId?: string },
  argv: string[],
  json: boolean,
): Promise<PluginCliResult> {
  const mode = readPrimeAgentFlag(argv, "--mode") === "load" ? "load" : "fork";
  const sessionSpec = readPrimeAgentFlag(argv, "--session");
  const requestedThreadId = readPrimeAgentFlag(argv, "--thread");
  if (mode === "load" && requestedThreadId === undefined) {
    return cliResult(
      json,
      1,
      "",
      "bb prime-agent attach: --mode load requires --thread <thread-id> (the thread must exist so bb can run its hosted-session claim checks).",
    );
  }
  const threadId = readPrimeAgentFlag(argv, "--thread") ?? null;
  const title = readPrimeAgentFlag(argv, "--title");
  const projectFlag = readPrimeAgentFlag(argv, "--project");
  const environmentFlag = readPrimeAgentFlag(argv, "--environment");
  const promptFlag = readPrimeAgentFlag(argv, "--prompt");
  const promptFileFlag = readPrimeAgentFlag(argv, "--prompt-file");
  const hostFlag = readPrimeAgentFlag(argv, "--host");

  const agentDir = resolvePrimeAgentDir();
  const sessionsDir = path.join(agentDir, "sessions");
  let sessionFile: string | undefined;
  try {
    if (sessionSpec !== undefined && sessionSpec !== "") {
      const candidate = expandTilde(sessionSpec);
      if (existsSync(candidate)) {
        sessionFile = candidate;
      } else {
        const registry = await readAcpSessionRegistry(
          path.join(sessionsDir, ACP_SESSION_REGISTRY_FILENAME),
        );
        const entry = registry[candidate];
        if (entry?.sessionFile !== undefined && entry.sessionFile !== null && existsSync(entry.sessionFile)) {
          sessionFile = entry.sessionFile;
        } else {
          const byId = path.join(sessionsDir, `${candidate}.jsonl`);
          if (existsSync(byId)) sessionFile = byId;
        }
      }
    } else {
      const cwd = ctx.cwd ?? process.env["BB_THREAD_CWD"];
      if (cwd !== undefined && cwd !== "") {
        sessionFile = await latestSessionFileForCwd(sessionsDir, cwd);
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return cliResult(json, 1, "", `bb prime-agent attach: ${message}`);
  }
  if (sessionFile === undefined) {
    return cliResult(
      json,
      1,
      "",
      "bb prime-agent attach: pass --session <session-file-or-id> (or run from the session workspace so the latest session there is used).",
    );
  }

  let header: PrimeAgentSessionHeader;
  try {
    header = await readPrimeAgentSessionHeader(sessionFile);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return cliResult(json, 1, "", `bb prime-agent attach: ${message}`);
  }

  const registryPath = path.join(sessionsDir, ACP_SESSION_REGISTRY_FILENAME);
  let acpSessionId: string;
  try {
    acpSessionId = await ensureAcpSessionRegistryEntry(
      registryPath,
      sessionFile,
      header.cwd,
      header.runtimeSessionId,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return cliResult(json, 1, "", `bb prime-agent attach: registry write failed: ${message}`);
  }

  const record: PendingAttachRecord = {
    version: PRIME_AGENT_ATTACH_RECORD_VERSION,
    threadId,
    acpSessionId,
    sessionFile,
    cwd: header.cwd,
    mode,
    createdAt: Date.now(),
    ttlMs: threadId !== null ? PRIME_AGENT_ATTACH_KEYED_TTL_MS : PRIME_AGENT_ATTACH_UNKEYED_TTL_MS,
  };
  await writePendingAttachRecord(bb, record);

  if (threadId !== null) {
    let promptSent = false;
    let promptError: string | undefined;
    const prompt = promptFlag ?? (promptFileFlag !== undefined ? await readFile(expandTilde(promptFileFlag), "utf8") : undefined);
    if (prompt !== undefined && prompt !== "") {
      // Send the prompt so the attach applies on the turn it arms (review
      // fix: --prompt with --thread was silently dropped).
      try {
        await bb.sdk.threads.send({
          threadId,
          input: [{ type: "text", text: prompt, mentions: [] }],
          mode: "auto",
        });
        promptSent = true;
      } catch (error) {
        promptError = error instanceof Error ? error.message : String(error);
      }
    }
    const payload = {
      ok: true,
      threadId,
      acpSessionId,
      sessionFile,
      mode,
      ...(promptSent ? { promptSent: true } : {}),
      ...(promptError !== undefined ? { promptError } : {}),
      hint:
        promptSent === true
          ? `Prompt sent; the attach applies on this turn${mode === "load" ? " and requires the thread to run in " + (header.cwd ?? "the session workspace") : " as a branched copy of the session"}.`
          : mode === "load"
            ? `Send a message to thread ${threadId}; the attach applies on its next turn and requires the thread to run in ${header.cwd ?? "the session workspace"}.`
            : `Send a message to thread ${threadId}; the attach applies on its next turn as a branched copy of the session.`,
    };
    return cliResult(json, 0, JSON.stringify(payload), "");
  }

  const projectId = projectFlag ?? ctx.projectId;
  if (projectId === undefined || projectId === "") {
    return cliResult(
      json,
      1,
      "",
      "bb prime-agent attach: pass --project <id> (no project context available) — the record stays armed for 90s.",
    );
  }
  const prompt =
    promptFlag ??
    (promptFileFlag !== undefined ? await readFile(expandTilde(promptFileFlag), "utf8") : PRIME_AGENT_ATTACH_IDLE_PROMPT);
  let localHostId = hostFlag;
  if (localHostId === undefined) {
    const hosts = await bb.sdk.hosts.list().catch(() => []);
    const connected = hosts.filter((host) => host.status === "connected");
    if (connected.length === 1) localHostId = connected[0].id;
  }
  const environment = resolveSpawnEnvironment(header.cwd, environmentFlag, localHostId);
  try {
    const spawnArgs = {
      projectId,
      providerId: "acp-prime-agent",
      prompt,
      environment,
      ...(title !== undefined && title !== "" ? { title } : {}),
    };
    const spawned = await bb.sdk.threads.spawn(spawnArgs);
    const newThreadId = typeof spawned?.id === "string" ? spawned.id : "";
    const payload = {
      ok: true,
      threadId: newThreadId,
      acpSessionId,
      sessionFile,
      cwd: header.cwd,
      mode,
    };
    return cliResult(
      json,
      0,
      JSON.stringify(payload),
      "",
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return cliResult(json, 1, "", `bb prime-agent attach: spawn failed: ${message}`);
  }
}

export default async function plugin(bb: BbPluginApi) {
  bb.providers.register({
    id: "acp-prime-agent",
    displayName: "Prime Agent",
    family: "acp",
    icon: "./icons/prime-agent.svg",
    strings: {
      signInHint:
        "Ensure Prime Agent is installed and authenticated (`prime-agent /login` or `bb prime-agent install`).",
      expiredHint:
        "Prime Agent session expired or needs re-authentication. Check your API keys with `prime-agent`.",
      installUrl: "https://app.primeintellect.ai/prime-agent/install.sh",
      iconTint: { light: "#9333EA", dark: "#C084FC" },
      planModeCopy: "Prime Agent will plan read-only: edit is disabled and dangerous commands are blocked.",
    },
    experimental_visibility: "installed",
    models: { scope: "host" },
    // prime-agent reads its own slash commands from flat `*.md` prompt files
    // under the agent dir; bb lists them in the composer beside its skills.
    // Extension commands live outside any fixed path, so the host resolver
    // (see host.ts) adds them per workspace.
    experimental_nativeCommandRoots: {
      user: [".prime/agent/prompts"],
      project: [],
    },
    experimental_resolvesNativeRoots: true,
    maintenance: { health: true, usage: false, installation: false },
    capabilities: {
      supportsServiceTier: false,
      supportsNativeUserQuestion: false,
      supportsManualCompaction: true,
      supportsThreadArchive: true,
      supportsThreadRename: true,
      fork: "tip",
      permissionModes: ["accept-edits", "full"],
      // "minimal" is a valid prime-agent --thinking level but bb's
      // PluginProviderReasoningLevel union has no such member (0.4.84), so it
      // cannot be declared here until bb extends the vocabulary.
      reasoningLevels: ["none", "low", "medium", "high", "xhigh", "max"],
    },
    // "plan" gives the composer's native Plan Mode toggle: selecting it inserts
    // a "/plan" command mention; the server derives promptMode:"plan" and the
    // mention text reaches prime-agent, which executes the extension command.
    composerActions: ["plan"],
    // Extension kinds the prime-agent dialect emits (see
    // dialect/prime-agent-dialect.js). The server validates payloads against
    // these schemas at ingest and persists a provider/unhandled on a miss.
    extensionKinds: {
      goal: {
        state: z
          .object({
            objective: z.string(),
            status: z.enum(["active", "paused", "budgetLimited", "complete"]),
            tokenBudget: z.number().nullable(),
            tokensUsed: z.number(),
            timeUsedSeconds: z.number(),
          })
          .nullable(),
        item: z.object({
          transition: z.enum([
            "started",
            "resumed",
            "completed",
            "paused",
            "budget_limited",
            "error",
          ]),
          objective: z.string(),
          status: z.string(),
          tokenBudget: z.number().nullable(),
          tokensUsed: z.number(),
          timeUsedSeconds: z.number(),
        }),
      },
      // Active plan-code extension mode (mirrors prime-agent's persisted
      // "plan-code-mode" session entry; latest snapshot wins).
      mode: {
        state: z
          .object({
            mode: z.enum(["plan", "code", "debug"]).nullable(),
            executing: z.boolean().nullable(),
            completedSteps: z.number().int().nullable(),
            totalSteps: z.number().int().nullable(),
          })
          .nullable(),
        item: z.object({
          transition: z.enum(["entered", "exited", "progress"]),
          mode: z.string().optional(),
          detail: z.string().optional(),
        }),
      },
      refinement: {
        item: z.object({
          status: z.enum(["complete", "failed"]),
          summary: z.string().optional(),
          changes: z.array(z.string()).optional(),
          error: z.string().optional(),
        }),
      },
      "agent-message": {
        item: z.object({
          target: z.string().optional(),
          deliveryStatus: z.string().optional(),
          toolCallId: z.string().optional(),
        }),
      },
      // Provider auto-retry / daemon-restart recovery (PRIME-16): surfaces the
      // otherwise invisible retry wait in the timeline.
      "auto-retry": {
        item: z.object({
          phase: z.enum(["waiting", "recovered", "exhausted"]),
          attempt: z.number().optional(),
          maxAttempts: z.number().optional(),
          delayMs: z.number().optional(),
          reason: z.string().optional(),
          backupModel: z.string().optional(),
          restoredModel: z.string().optional(),
          errorMessage: z.string().optional(),
        }),
      },
      // PRIME-25: replayed user prompts from an attached session render as
      // extension items (the bridge owns the "history" kind).
      history: {
        item: z.object({
          role: z.enum(["user", "assistant", "system"]),
          text: z.string(),
        }),
      },
    },
    experimental_bridgeOptions: {
      // Resolve the dialect by id (also matched by launcher basename as a
      // fallback). See dialect/prime-agent-dialect.js.
      acpDialect: "prime-agent",
      acpLaunchSpec: {
        displayName: "Prime Agent",
        command: LAUNCHER_NAME,
        args: [],
        env: {},
        modelCli: {
          // prime-agent 0.9+ removed --list-models; the catalog command is
          // `prime-agent model list`.
          // primaryModels is required by the vendored bridge schema (0.4.84):
          // an empty array keeps the whole catalog in the picker instead of
          // collapsing it to the primary entry (the rest lands in
          // selectedOnlyModels / "More models").
          listArgs: ["model", "list"],
          selectFlag: "--model",
          primaryModels: [],
        },
        reasoningCli: {
          flag: "--thinking",
          supportedLevels: ["none", "low", "medium", "high", "xhigh", "max"],
          levelValues: { none: "off" },
          defaultLevel: "high",
        },
      },
    },
  });

  // Prime Agent (Rust): same ACP surface, dialect, and capabilities as the TS
  // build, but the launch spec points at the Rust binary shim. Registered as a
  // shipped provider (not a customAgent) so fork:"tip" is declared —
  // provider-acp / provider-acp-next hardcode fork:"none" for custom agents.
  bb.providers.register({
    id: "acp-prime-agent-rust",
    displayName: "Prime Agent (Rust)",
    family: "acp",
    icon: "./icons/prime-agent.svg",
    strings: {
      signInHint:
        "Ensure Prime Agent (Rust) is installed and authenticated (`prime-agent /login`).",
      expiredHint:
        "Prime Agent (Rust) session expired or needs re-authentication. Check your API keys with `prime-agent`.",
      installUrl: "https://app.primeintellect.ai/prime-agent/install.sh",
      iconTint: { light: "#9333EA", dark: "#C084FC" },
      planModeCopy: "Prime Agent will plan read-only: edit is disabled and dangerous commands are blocked.",
    },
    experimental_visibility: "installed",
    models: { scope: "host" },
    experimental_nativeCommandRoots: {
      user: [".prime/agent/prompts"],
      project: [],
    },
    experimental_resolvesNativeRoots: true,
    maintenance: { health: true, usage: false, installation: false },
    capabilities: {
      supportsServiceTier: false,
      supportsNativeUserQuestion: false,
      supportsManualCompaction: true,
      supportsThreadArchive: true,
      supportsThreadRename: true,
      fork: "tip",
      permissionModes: ["accept-edits", "full"],
      reasoningLevels: ["none", "low", "medium", "high", "xhigh", "max"],
    },
    composerActions: ["plan"],
    extensionKinds: {
      goal: {
        state: z
          .object({
            objective: z.string(),
            status: z.enum(["active", "paused", "budgetLimited", "complete"]),
            tokenBudget: z.number().nullable(),
            tokensUsed: z.number(),
            timeUsedSeconds: z.number(),
          })
          .nullable(),
        item: z.object({
          transition: z.enum([
            "started",
            "resumed",
            "completed",
            "paused",
            "budget_limited",
            "error",
          ]),
          objective: z.string(),
          status: z.string(),
          tokenBudget: z.number().nullable(),
          tokensUsed: z.number(),
          timeUsedSeconds: z.number(),
        }),
      },
      mode: {
        state: z
          .object({
            mode: z.enum(["plan", "code", "debug"]).nullable(),
            executing: z.boolean().nullable(),
            completedSteps: z.number().int().nullable(),
            totalSteps: z.number().int().nullable(),
          })
          .nullable(),
        item: z.object({
          transition: z.enum(["entered", "exited", "progress"]),
          mode: z.string().optional(),
          detail: z.string().optional(),
        }),
      },
      refinement: {
        item: z.object({
          status: z.enum(["complete", "failed"]),
          summary: z.string().optional(),
          changes: z.array(z.string()).optional(),
          error: z.string().optional(),
        }),
      },
      "agent-message": {
        item: z.object({
          target: z.string().optional(),
          deliveryStatus: z.string().optional(),
          toolCallId: z.string().optional(),
        }),
      },
      "auto-retry": {
        item: z.object({
          phase: z.enum(["waiting", "recovered", "exhausted"]),
          attempt: z.number().optional(),
          maxAttempts: z.number().optional(),
          delayMs: z.number().optional(),
          reason: z.string().optional(),
          backupModel: z.string().optional(),
          restoredModel: z.string().optional(),
          errorMessage: z.string().optional(),
        }),
      },
      history: {
        item: z.object({
          role: z.enum(["user", "assistant", "system"]),
          text: z.string(),
        }),
      },
    },
    experimental_bridgeOptions: {
      acpDialect: "prime-agent",
      acpLaunchSpec: {
        displayName: "Prime Agent (Rust)",
        command: "/Users/k.sidenko/bin/prime-agent-rust-bb",
        args: ["--mode", "acp"],
        env: {
          PRIME_AGENT_CODING_AGENT_DIR: "/Users/k.sidenko/.prime/agent",
        },
        modelCli: {
          listArgs: ["model", "list", "--acp"],
          selectFlag: "--model",
          primaryModels: [],
        },
        reasoningCli: {
          flag: "--thinking",
          supportedLevels: ["none", "low", "medium", "high", "xhigh", "max"],
          levelValues: { none: "off" },
          defaultLevel: "high",
        },
      },
    },
  });

  bb.cli.register({
    name: "prime-agent",
    summary: "Inspect and manage the Prime Agent ACP provider",
    commands: [
      {
        name: "status",
        summary: "Show the Prime Agent launcher and resolved binary status",
        usage: "bb prime-agent status [--json]",
      },
      {
        name: "models",
        summary: "List available models discovered by Prime Agent",
        usage: "bb prime-agent models [--json]",
      },
      {
        name: "install",
        summary: "Download and install the official Prime Agent binary (requires --yes)",
        usage: "bb prime-agent install --yes",
      },
      {
        name: "sessions",
        summary: "List Prime Agent sessions and running agents",
        usage: "bb prime-agent sessions [--all] [--json]",
      },
      {
        name: "doctor",
        summary: "Inspect and clean up Prime Agent background services",
        usage: "bb prime-agent doctor [--fix] [--json]",
      },
      {
        name: "attach",
        summary: "Attach an existing prime-agent session to a bb thread",
        usage:
          "bb prime-agent attach [--session <file-or-id>] [--thread <thread-id>] [--mode fork|load] [--title <t>] [--prompt <text>] [--prompt-file <path>] [--project <id>] [--environment <id-or-path>] [--json]",
      },
    ],
    async run(argv, ctx) {
      const json = argv.includes("--json");
      const cmd = argv[0];

      if (cmd === "attach") {
        return await runPrimeAgentAttach(bb, ctx, argv.slice(1), json);
      }

      if (cmd === "install") {
        if (!argv.includes("--yes")) {
          return {
            exitCode: 1,
            stderr: [
              "This downloads and executes a shell script from Prime Intellect:",
              `  ${INSTALL_URL}`,
              "It installs the official prime-agent binary into your home directory.",
              "",
              "Re-run with --yes to confirm: `bb prime-agent install --yes`",
            ].join("\n"),
            stdout: "",
          };
        }
        try {
          const { stdout, stderr } = await execFileAsync(launcherPath, ["--install", "--yes"]);
          const launcherMsg = installLauncherOnPath();
          const extensionMsg = installBbAttachExtension();
          return {
            exitCode: 0,
            stdout: `${stdout || stderr || "Prime Agent installed."}\n${launcherMsg}\n${extensionMsg}`,
            stderr: "",
          };
        } catch (err: any) {
          const stderr = err?.stderr?.toString?.() ?? "";
          return {
            exitCode: 1,
            stderr: `Failed to install Prime Agent: ${err.message ?? err}${stderr ? `\n${stderr}` : ""}`,
            stdout: err?.stdout?.toString?.() ?? "",
          };
        }
      }

      if (cmd === "models") {
        try {
          const { stdout } = await execFileAsync(launcherPath, ["model", "list"]);
          if (json) {
            const models = stdout
              .trim()
              .split("\n")
              .filter(Boolean)
              .map((line) => {
                const parts = line.split(" - ");
                return { id: parts[0]?.trim(), name: parts[1]?.trim() };
              });
            return { exitCode: 0, stdout: JSON.stringify({ ok: true, models }, null, 2) };
          }
          return { exitCode: 0, stdout };
        } catch (err: any) {
          return {
            exitCode: 1,
            stderr: `Failed to query models: ${err.message ?? err}`,
            stdout: "",
          };
        }
      }

      if (cmd === "sessions") {
        const bin = await resolvePrimeAgentBinary();
        if (!bin) {
          return {
            exitCode: 1,
            stderr: "Prime Agent is not installed. Run `bb prime-agent install --yes` first.",
            stdout: "",
          };
        }
        const listArgs = ["list"];
        if (argv.includes("--all")) listArgs.push("--all");
        listArgs.push("--json");
        try {
          const { stdout } = await execFileAsync(bin, listArgs);
          if (json) {
            return { exitCode: 0, stdout, stderr: "" };
          }
          const parsed = JSON.parse(stdout) as { sessions?: unknown[] };
          const sessions = Array.isArray(parsed.sessions) ? parsed.sessions : [];
          if (sessions.length === 0) {
            return { exitCode: 0, stdout: "No Prime Agent sessions.", stderr: "" };
          }
          const lines = sessions.map((raw) => {
            const row = (raw ?? {}) as Record<string, any>;
            const id = typeof row.id === "string" ? row.id : "?";
            const lifecycle = typeof row.lifecycle === "string" ? row.lifecycle : "?";
            const activity = typeof row.activity === "string" ? row.activity : "?";
            const model =
              row.model && typeof row.model === "object" && typeof (row.model as any).id === "string"
                ? (row.model as any).id
                : "?";
            const cwd = typeof row.cwd === "string" ? row.cwd : "";
            return `${id}  ${lifecycle}/${activity}  ${model}  ${cwd}`;
          });
          return { exitCode: 0, stdout: lines.join("\n"), stderr: "" };
        } catch (err: any) {
          return {
            exitCode: 1,
            stderr: `Failed to list Prime Agent sessions: ${err.message ?? err}`,
            stdout: "",
          };
        }
      }

      if (cmd === "doctor") {
        const bin = await resolvePrimeAgentBinary();
        if (!bin) {
          return {
            exitCode: 1,
            stderr: "Prime Agent is not installed. Run `bb prime-agent install --yes` first.",
            stdout: "",
          };
        }
        const doctorArgs = ["doctor"];
        if (argv.includes("--fix")) doctorArgs.push("--fix");
        if (json) doctorArgs.push("--json");
        try {
          const { stdout } = await execFileAsync(bin, doctorArgs);
          return { exitCode: 0, stdout, stderr: "" };
        } catch (err: any) {
          // doctor exits non-zero when it finds problems; pass its output through.
          return {
            exitCode: typeof err?.code === "number" ? err.code : 1,
            stdout: err?.stdout?.toString?.() ?? "",
            stderr: err?.stderr?.toString?.() ?? `Failed to run Prime Agent doctor: ${err.message ?? err}`,
          };
        }
      }

      // Default to status command
      const resolvedBinary = await resolvePrimeAgentBinary();

      let launcherOnPath: string | null = null;
      try {
        const { stdout } = await execFileAsync("which", [LAUNCHER_NAME]);
        launcherOnPath = stdout.split(/\r?\n/u)[0]?.trim() ?? null;
      } catch {
        launcherOnPath = null;
      }

      let primeAgentVersion: string | null = null;
      let daemonStatus: unknown = null;
      let runningAgentCount: number | null = null;
      if (resolvedBinary !== null) {
        try {
          primeAgentVersion = (await execFileAsync(resolvedBinary, ["--version"])).stdout.trim() || null;
        } catch {
          primeAgentVersion = null;
        }
        try {
          daemonStatus = JSON.parse((await execFileAsync(resolvedBinary, ["status", "--json"])).stdout);
        } catch {
          daemonStatus = null;
        }
        try {
          const listed = JSON.parse((await execFileAsync(resolvedBinary, ["list", "--json"])).stdout) as {
            sessions?: unknown[];
          };
          runningAgentCount = Array.isArray(listed.sessions) ? listed.sessions.length : null;
        } catch {
          runningAgentCount = null;
        }
      }

      const status = {
        providerId: "acp-prime-agent",
        displayName: "Prime Agent",
        launcher: launcherPath,
        launcherName: LAUNCHER_NAME,
        launcherOnPath,
        resolvedBinary,
        primeAgentVersion,
        daemon: daemonStatus,
        runningAgents: runningAgentCount,
        ready: resolvedBinary !== null && launcherOnPath !== null,
        hint:
          resolvedBinary === null
            ? "Prime Agent is not yet installed. Run `bb prime-agent install --yes` to download it."
            : launcherOnPath === null
              ? `Prime Agent binary found, but the ${LAUNCHER_NAME} launcher is missing from PATH. Re-run \`bb prime-agent install --yes\` to install it.`
              : "Ready. Prime Agent appears in bb provider list and agent selectors.",
      };

      return {
        exitCode: 0,
        stdout: json
          ? JSON.stringify(status, null, 2)
          : [
              `providerId:     ${status.providerId}`,
              `displayName:    ${status.displayName}`,
              `launcher:       ${status.launcher}`,
              `launcherOnPath: ${status.launcherOnPath ?? "NOT ON PATH"}`,
              `resolvedBinary: ${status.resolvedBinary ?? "NOT FOUND"}`,
              `version:        ${status.primeAgentVersion ?? "UNKNOWN"}`,
              `daemon:         ${
                Array.isArray(status.daemon) && status.daemon.length > 0
                  ? `RUNNING (pid ${(status.daemon as any[])[0]?.pid ?? "?"}, sessions ${(status.daemon as any[])[0]?.sessionCount ?? "?"})`
                  : "NOT RUNNING"
              }`,
              `runningAgents:  ${status.runningAgents ?? "UNKNOWN"}`,
              `status:         ${status.ready ? "READY" : "MISSING BINARY"}`,
              "",
              status.hint,
            ].join("\n"),
      };
    },
  });
}
