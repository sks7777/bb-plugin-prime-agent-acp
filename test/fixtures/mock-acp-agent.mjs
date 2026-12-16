import fs from "node:fs";

const [scenario = "resume-success", tracePath] = process.argv.slice(2);
let buffer = "";
let newCounter = 0;

function trace(entry) {
  if (tracePath) fs.appendFileSync(tracePath, `${JSON.stringify(entry)}\n`);
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function result(id, value) {
  send({ jsonrpc: "2.0", id, result: value });
}

function models() {
  return {
    availableModels: [
      { modelId: "old-model", name: "Old model", description: "Fixture model" },
      { modelId: "target-model", name: "Target model", description: "Fixture model" }
    ],
    currentModelId: "old-model"
  };
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  while (true) {
    const newline = buffer.indexOf("\n");
    if (newline < 0) break;
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    const request = JSON.parse(line);
    if (request.id === undefined) continue;
    trace({ method: request.method, params: request.params });
    switch (request.method) {
      case "initialize":
        result(request.id, {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: false, audio: false, embeddedContext: false }
          },
          authMethods: []
        });
        break;
      case "authenticate":
        result(request.id, {});
        break;
      case "session/new": {
        newCounter += 1;
        result(request.id, { sessionId: `new-acp-${process.pid}-${newCounter}`, models: models() });
        break;
      }
      case "session/load":
        if (scenario === "load-error") {
          // The provider error embeds the prompt twice: raw and JSON-escaped
          // inside serialized params (AgentError formatting appends
          // JSON.stringify(error.data)); neither may reach the bridge logs.
          const prompt = "PROMPT_CONTENT_MUST_NOT_APPEAR_IN_LOGS";
          send({ jsonrpc: "2.0", id: request.id, error: { code: -32000, message: `saved session not found; ${prompt}; data={"instructions":"${prompt}"}` } });
        } else {
          result(request.id, { sessionId: request.params.sessionId, models: models() });
        }
        break;
      case "session/set_model":
      case "session/unstable_set_model":
        if (scenario === "model-select-error") {
          send({ jsonrpc: "2.0", id: request.id, error: { code: -32001, message: "model selection failed; PROMPT_CONTENT_MUST_NOT_APPEAR_IN_LOGS" } });
        } else {
          result(request.id, {});
        }
        break;
      case "session/cancel":
        result(request.id, {});
        break;
      default:
        send({ jsonrpc: "2.0", id: request.id, error: { code: -32601, message: `Unexpected method ${request.method}` } });
    }
  }
});
