import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const runner = fileURLToPath(new URL("./fixtures/bridge-rpc-client.mjs", import.meta.url));

async function runScenario(t, scenario) {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), `acp-${scenario}-`));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  if (scenario === "two-starts") {
    const registryDir = path.join(cwd, ".prime", "agent", "sessions");
    await fs.mkdir(registryDir, { recursive: true });
    await fs.writeFile(path.join(registryDir, "acp-session-registry.json"), JSON.stringify({
      "seeded-acp-id": { cwd, createdAt: Date.now() }
    }));
  }
  const child = spawn(process.execPath, [runner, scenario, cwd], {
    cwd: path.dirname(path.dirname(import.meta.filename)),
    env: { ...process.env, HOME: cwd },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const exit = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`${scenario} timed out\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, 15000);
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
  assert.equal(exit.code, 0, `${scenario} runner failed\nstdout:\n${stdout}\nstderr:\n${stderr}`);
  const messages = stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(messages.find((message) => message.testHarnessError), undefined, stderr);
  const traceText = await fs.readFile(path.join(cwd, "trace.jsonl"), "utf8");
  const trace = traceText.trim().split("\n").map((line) => JSON.parse(line));
  return { messages, trace, stderr };
}

function response(messages, id) {
  const message = messages.find((candidate) => candidate.id === id);
  assert.ok(message, `missing JSON-RPC response ${id}`);
  return message;
}

test("resume success loads and keeps the requested ACP identity", async (t) => {
  const { messages, trace, stderr } = await runScenario(t, "resume-success");
  assert.equal(response(messages, 1).error, undefined);
  assert.equal(response(messages, 1).result.providerThreadId, "old-acp-id");
  assert.deepEqual(trace.filter((entry) => entry.method === "session/new"), []);
  assert.equal(trace.filter((entry) => entry.method === "session/load").length, 1);
  assert.match(stderr, /"phase":"load_started"/);
  assert.match(stderr, /"requestId":1/);
  assert.match(stderr, /"bbThreadId":"bb-resume"/);
  assert.match(stderr, /"phase":"identity_preserved","providerThreadId":"old-acp-id"/);
  assert.doesNotMatch(stderr, /PROMPT_CONTENT_MUST_NOT_APPEAR_IN_LOGS/);
});

test("ordinary resume load failure returns JSON-RPC error and never creates a session", async (t) => {
  const { messages, trace, stderr } = await runScenario(t, "load-error");
  const resume = response(messages, 1);
  assert.match(stderr, /"errorName":"AcpAgentResponseError"/);
  assert.match(stderr, /"errorCode":-32000/);
  // Provider error messages are not logged: they embed prompts and MCP
  // secrets in JSON-escaped form that substring redaction cannot match.
  assert.doesNotMatch(stderr, /saved session not found/);
  assert.doesNotMatch(stderr, /PROMPT_CONTENT_MUST_NOT_APPEAR_IN_LOGS/);
  assert.ok(resume.error, `expected resume error, got ${JSON.stringify(resume)}`);
  assert.equal(resume.result, undefined);
  assert.equal(trace.filter((entry) => entry.method === "session/load").length, 1);
  assert.deepEqual(trace.filter((entry) => entry.method === "session/new"), []);
  assert.deepEqual(messages.filter((message) => message.method === "acp/warning" || message.method === "session/update" && message.params?.update?.sessionUpdate === "warning"), []);
});

test("post-load model selection failure warns and preserves the loaded ACP identity", async (t) => {
  const { messages, trace, stderr } = await runScenario(t, "model-select-error");
  const resume = response(messages, 1);
  assert.match(stderr, /"phase":"identity_preserved","providerThreadId":"old-acp-id"/);
  assert.doesNotMatch(stderr, /PROMPT_CONTENT_MUST_NOT_APPEAR_IN_LOGS/);
  assert.equal(resume.error, undefined, JSON.stringify(resume));
  assert.equal(resume.result.providerThreadId, "old-acp-id");
  assert.equal(trace.filter((entry) => entry.method === "session/load").length, 1);
  assert.deepEqual(trace.filter((entry) => entry.method === "session/new"), []);
  assert.ok(messages.some((message) =>
    message.method === "thread/delta" && message.params?.deltas?.some((delta) =>
      delta.kind === "provider.warning" && delta.summary?.includes("old-model")
    )
  ), JSON.stringify(messages));
});

test("two plain starts in one cwd create independent sessions without registry resume", async (t) => {
  const { messages, trace } = await runScenario(t, "two-starts");
  const first = response(messages, 1);
  const second = response(messages, 2);
  assert.equal(first.error, undefined);
  assert.equal(second.error, undefined);
  assert.notEqual(first.result.providerThreadId, second.result.providerThreadId);
  assert.equal(trace.filter((entry) => entry.method === "session/new").length, 2);
  assert.deepEqual(trace.filter((entry) => entry.method === "session/load"), []);
});

function sessionReplaced(messages) {
  return messages.filter((message) => message.method === "session/replaced");
}

function promptSessionIds(trace) {
  return trace.filter((entry) => entry.method === "session/prompt").map((entry) => entry.params.sessionId);
}

test("a changed turn model is applied through set_config_option on the live session", async (t) => {
  const { messages, trace } = await runScenario(t, "turn-model-switch");
  const setCalls = trace.filter((entry) => entry.method === "session/set_config_option");
  assert.equal(setCalls.length, 1);
  assert.equal(setCalls[0].params.configId, "model");
  assert.equal(setCalls[0].params.value, "target-model");
  assert.equal(trace.filter((entry) => entry.method === "session/load").length, 0);
  assert.equal(trace.filter((entry) => entry.method === "session/new").length, 1);
  assert.equal(sessionReplaced(messages).length, 0);
  const promptSessions = promptSessionIds(trace);
  assert.equal(promptSessions.length, 2);
  assert.equal(promptSessions[0], promptSessions[1]);
  assert.match(promptSessions[0], /^new-acp-/);
  const secondStart = response(messages, 2);
  assert.equal(secondStart.error, undefined);
});

test("a provider/model selector resolves to the agent's [provider, model] option value", async (t) => {
  const { messages, trace } = await runScenario(t, "turn-model-pair");
  const setCalls = trace.filter((entry) => entry.method === "session/set_config_option");
  assert.ok(setCalls.some((entry) =>
    entry.params.value === JSON.stringify(["fixture", "target-model"])
  ), JSON.stringify(setCalls));
  assert.equal(sessionReplaced(messages).length, 0);
  assert.equal(response(messages, 2).error, undefined);
});

test("an unchanged turn selection sends the prompt without config calls or rebuilds", async (t) => {
  const { messages, trace } = await runScenario(t, "turn-unchanged");
  assert.deepEqual(trace.filter((entry) => entry.method === "session/set_config_option"), []);
  assert.equal(trace.filter((entry) => entry.method === "session/load").length, 0);
  assert.equal(sessionReplaced(messages).length, 0);
  assert.equal(response(messages, 2).error, undefined);
});

test("a failed config option update falls back to a session rebuild", async (t) => {
  const { messages, trace } = await runScenario(t, "config-fail");
  assert.ok(trace.filter((entry) => entry.method === "session/set_config_option").length >= 1);
  const replacements = sessionReplaced(messages);
  assert.equal(replacements.length, 1);
  assert.equal(replacements[0].params.threadId, "bb-turn");
  assert.equal(replacements[0].params.contextLost, false);
  assert.equal(response(messages, 2).error, undefined);
  // The rebuilt session resumes the previous provider session id.
  const loads = trace.filter((entry) => entry.method === "session/load");
  assert.equal(loads.length, 1);
  assert.equal(promptSessionIds(trace).length, 1);
});

test("a model change without a model config option rebuilds the session", async (t) => {
  const { messages, trace } = await runScenario(t, "turn-model-rebuild");
  assert.deepEqual(trace.filter((entry) => entry.method === "session/set_config_option"), []);
  assert.equal(sessionReplaced(messages).length, 1);
  assert.equal(trace.filter((entry) => entry.method === "session/load").length, 1);
  assert.equal(response(messages, 2).error, undefined);
});

test("an env change with an unchanged selection rebuilds the session without config calls", async (t) => {
  const { messages, trace } = await runScenario(t, "turn-env-change");
  assert.deepEqual(trace.filter((entry) => entry.method === "session/set_config_option"), []);
  assert.equal(sessionReplaced(messages).length, 1);
  assert.equal(trace.filter((entry) => entry.method === "session/load").length, 1);
  assert.equal(response(messages, 2).error, undefined);
});

test("a rebuild without session/load reports provider context loss", async (t) => {
  const { messages, trace } = await runScenario(t, "turn-model-rebuild-noload");
  const replacements = sessionReplaced(messages);
  assert.equal(replacements.length, 1);
  assert.equal(replacements[0].params.contextLost, true);
  assert.equal(trace.filter((entry) => entry.method === "session/load").length, 0);
  assert.equal(trace.filter((entry) => entry.method === "session/new").length, 2);
  assert.equal(response(messages, 2).error, undefined);
});
