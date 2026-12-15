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

function options() {
  return {
    model: "target-model",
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

function construction(threadId) {
  return {
    threadId,
    cwd,
    options: options(),
    instructionMode: "append"
  };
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
