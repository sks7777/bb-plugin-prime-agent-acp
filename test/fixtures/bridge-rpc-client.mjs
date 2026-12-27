import { experimental_acpProviderBridge as bridge } from "../../vendor/provider-bridge-acp.js";

const [scenario, cwd] = process.argv.slice(2);
const responses = [];
const pending = new Map();
let requestCounter = 0;
const originalWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, encoding, callback) => {
  const text = String(chunk);
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const message = JSON.parse(line);
      responses.push(message);
      if (message.id !== undefined && pending.has(message.id)) {
        const { resolve, timer } = pending.get(message.id);
        clearTimeout(timer);
        pending.delete(message.id);
        resolve(message);
      }
    } catch {
      // Only bridge JSON-RPC is expected on stdout.
    }
  }
  return originalWrite(chunk, encoding, callback);
};

await bridge.start({ dataDir: cwd, pluginId: "prime-agent-acp-test" });

function options(model = "target-model") {
  return {
    model,
    instructions: "PROMPT_CONTENT_MUST_NOT_APPEAR_IN_LOGS",
    permissionMode: "accept-edits",
    permissionScope: "workspace",
    approvalReviewer: "user",
    permissionEscalation: "ask",
    providerOptions: {
      acpLaunchSpec: {
        displayName: "Fixture ACP",
        command: process.execPath,
        args: [new URL("./mock-acp-agent.mjs", import.meta.url).pathname, scenario, `${cwd}/trace.jsonl`],
        env: {}
      }
    }
  };
}

async function call(method, params) {
  const id = ++requestCounter;
  const response = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Timed out waiting for ${method}`));
    }, 5000);
    pending.set(id, { resolve, timer });
  });
  bridge.handleLine(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  return response;
}

function construction(threadId, model) {
  return {
    threadId,
    cwd,
    options: options(model),
    instructionMode: "append"
  };
}

async function waitForTurnCompleted(threadId) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const completed = responses.some((message) =>
      message.method === "thread/delta" &&
      message.params?.threadId === threadId &&
      message.params?.deltas?.some((delta) =>
        delta.kind === "turn.boundary" && delta.status === "completed"
      )
    );
    if (completed) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for turn completion on ${threadId}`);
}

async function startTurn(threadId, model, extraOptions = {}) {
  return call("turn/start", {
    threadId,
    providerThreadId: threadId,
    input: [{ type: "text", text: "hello" }],
    clientRequestId: "creq_222222222d",
    options: { ...options(model), ...extraOptions }
  });
}

async function release(response) {
  const providerThreadId = response.result?.providerThreadId;
  const threadId = response.result?.threadId;
  if (!providerThreadId || !threadId) return;
  await call("thread/stop", {
    threadId,
    providerThreadId,
    intent: "release",
    activeTurnId: null
  });
}

try {
  if (scenario === "two-starts") {
    const first = await call("thread/start", construction("bb-start-one"));
    const second = await call("thread/start", construction("bb-start-two"));
    await release(first);
    await release(second);
  } else if (scenario === "turn-model-switch" || scenario === "turn-model-pair" ||
             scenario === "config-fail" || scenario === "turn-unchanged" ||
             scenario === "turn-model-rebuild" || scenario === "turn-env-change" ||
             scenario === "turn-model-rebuild-noload") {
    const started = await call("thread/start", construction("bb-turn", "old-model"));
    const nextModel = scenario === "turn-model-pair"
      ? "fixture/target-model"
      : scenario === "turn-unchanged" || scenario === "turn-env-change"
        ? "old-model"
        : "target-model";
    const extraOptions = scenario === "turn-env-change" ? { envVars: { FIXTURE_ENV: "changed" } } : {};
    await startTurn("bb-turn", nextModel, extraOptions);
    if (scenario === "turn-model-switch") {
      // Wait for the first turn to settle, then a second turn with the
      // already-applied model must not re-apply it.
      await waitForTurnCompleted("bb-turn");
      await startTurn("bb-turn", "target-model", {});
    }
    await release(started);
  } else {
    const response = await call("thread/resume", {
      ...construction("bb-resume"),
      providerThreadId: "old-acp-id"
    });
    await release(response);
  }
} catch (error) {
  originalWrite(`${JSON.stringify({ testHarnessError: String(error) })}\n`);
  process.exitCode = 1;
}

// Released ACP agents are intentionally kept alive by the dialect.
process.exit(process.exitCode ?? 0);
