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
    currentModelId: currentModelId
  };
}

let currentModelId = "old-model";

// The turn-switch scenarios advertise the live model picker; the plain resume
// scenarios have no config options (model chosen at launch only).
const CONFIG_SCENARIOS = new Set(["turn-model-switch", "turn-model-pair", "config-fail", "turn-unchanged", "turn-env-change"]);

function exposesConfigOptions() {
  return CONFIG_SCENARIOS.has(scenario);
}

function configModelValue(modelId) {
  return scenario === "turn-model-pair" ? JSON.stringify(["fixture", modelId]) : modelId;
}

function configOptions() {
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: configModelValue(currentModelId),
      options: [
        { value: configModelValue("old-model"), name: "Old model" },
        { value: configModelValue("target-model"), name: "Target model" }
      ]
    }
  ];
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
            loadSession: scenario !== "turn-model-rebuild-noload",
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
        result(request.id, {
          sessionId: `new-acp-${process.pid}-${newCounter}`,
          models: models(),
          ...exposesConfigOptions() ? { configOptions: configOptions() } : {}
        });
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
          result(request.id, {
            sessionId: request.params.sessionId,
            models: models(),
            ...exposesConfigOptions() ? { configOptions: configOptions() } : {}
          });
        }
        break;
      case "session/set_config_option": {
        if (scenario === "config-fail" && request.params.configId === "model") {
          send({ jsonrpc: "2.0", id: request.id, error: { code: -32002, message: "config option rejected" } });
          break;
        }
        if (request.params.configId === "model") {
          let parsed = request.params.value;
          try {
            const pair = JSON.parse(request.params.value);
            if (Array.isArray(pair)) parsed = pair[1];
          } catch {
            // bare model id
          }
          currentModelId = parsed;
        }
        result(request.id, { configOptions: configOptions() });
        break;
      }
      case "session/set_model":
      case "session/unstable_set_model":
        if (scenario === "model-select-error") {
          send({ jsonrpc: "2.0", id: request.id, error: { code: -32001, message: "model selection failed; PROMPT_CONTENT_MUST_NOT_APPEAR_IN_LOGS" } });
        } else {
          result(request.id, {});
        }
        break;
      case "session/prompt":
        result(request.id, { stopReason: "end_turn" });
        break;
      case "session/cancel":
        result(request.id, {});
        break;
      default:
        send({ jsonrpc: "2.0", id: request.id, error: { code: -32601, message: `Unexpected method ${request.method}` } });
    }
  }
});
