import fs from "node:fs";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
function argValue(flag, fallback = null) {
  const index = args.indexOf(flag);
  if (index === -1 || index + 1 >= args.length) return fallback;
  return args[index + 1];
}

const profile = argValue("--profile", "generic");
const tracePath = argValue("--trace", process.env.FAKE_ADAPTER_TRACE ?? null);
const authOn = argValue("--auth-on", null);
const failConfig = args.includes("--fail-config");
const ignoreModelChange = args.includes("--ignore-model-change");
const legacyModels = args.includes("--legacy-models");
const modeViaConfigOnly = args.includes("--mode-via-config-only");
const modeBothLegacyAndConfig = args.includes("--mode-both-legacy-and-config");
const emptyConfigAck = args.includes("--empty-config-ack");
const configUpdateBeforeEmptyAck = args.includes("--config-update-before-empty-ack");
const ignoreModeConfigChange = args.includes("--ignore-mode-config-change");
const emptyCandidates = args.includes("--empty-candidates");
const resume32601WithStaleConfig = args.includes("--resume-32601-with-stale-config");
const drainStaleModeUpdate = args.includes("--drain-stale-mode-update");
const slowPromptMs = Number(argValue("--slow-prompt-ms", "0")) || 0;
const slowSetupMs = Number(argValue("--slow-setup-ms", "0")) || 0;
const requestPermission = args.includes("--request-permission");
const replayOnLoad = args.includes("--replay-on-load");
const capabilitiesMode = argValue("--caps", "resume-and-load");
const resumeError = argValue("--resume-error", null);

function trace(entry) {
  if (!tracePath) return;
  try {
    fs.appendFileSync(tracePath, `${JSON.stringify(entry)}\n`, "utf8");
  } catch {
    // Test trace is best effort.
  }
}

function send(message) {
  trace({ direction: "sent", message });
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendResult(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  send({ jsonrpc: "2.0", id, error });
}

function notify(method, params) {
  send({ jsonrpc: "2.0", method, params });
}

let sessionCounter = 0;
let currentMode = "default";
let currentModel = null;
let configOptions = null;
let pendingPermissionResolve = null;

function initStateForProfile() {
  if (profile === "opencode") {
    currentModel = "anthropic/claude-sonnet-4-5";
    configOptions = [
      {
        id: "model",
        category: "model",
        name: "Model",
        currentValue: currentModel,
        options: [
          {
            group: "Anthropic",
            options: [
              { value: "anthropic/claude-sonnet-4-5", name: "Claude Sonnet 4.5" },
              { value: "anthropic/shared-model", name: "Shared Anthropic" }
            ]
          },
          {
            group: "OpenAI",
            options: [
              { value: "openai/gpt-5", name: "GPT-5" },
              { value: "openai/shared-model", name: "Shared OpenAI" }
            ]
          }
        ]
      }
    ];
    return;
  }
  if (profile === "claude-agent-acp") {
    currentMode = "default";
    currentModel = "claude-sonnet-4-5";
    configOptions = legacyModels
      ? null
      : [
          {
            id: "model",
            category: "model",
            name: "Model",
            currentValue: currentModel,
            options: [
              { value: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" },
              { value: "claude-opus-4-1", name: "Claude Opus 4.1" }
            ]
          }
        ];
    return;
  }
  if (profile === "kimi") {
    currentMode = "default";
    currentModel = "kimi-k2";
    configOptions = [
      {
        id: "mode",
        category: "mode",
        name: "Mode",
        currentValue: currentMode,
        options: [
          { value: "default", name: "Default" },
          { value: "plan", name: "Plan" }
        ]
      },
      {
        id: "model",
        category: "model",
        name: "Model",
        currentValue: currentModel,
        options: [
          { value: "kimi-k2", name: "Kimi K2" },
          { value: "kimi-k2-thinking", name: "Kimi K2 Thinking" }
        ]
      },
      {
        id: "thinking",
        category: "thought_level",
        name: "Thinking",
        currentValue: "off",
        options: [{ value: "off", name: "Off" }]
      }
    ];
    return;
  }
  if (profile === "gemini") {
    currentModel = "gemini-2.5-pro";
    configOptions = [
      {
        id: "model",
        category: "model",
        name: "Model",
        currentValue: currentModel,
        options: [
          { value: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
          { value: "gemini-2.5-flash", name: "Gemini 2.5 Flash" }
        ]
      }
    ];
    return;
  }
  // generic custom agent using non-default configId "selected_model"
  currentMode = "standard";
  currentModel = "custom-v1";
  configOptions = [
    {
      id: "selected_model",
      category: "model",
      name: "Selected Model",
      currentValue: currentModel,
      options: [
        { value: "custom-v1", name: "Custom v1" },
        { value: "custom-v2", name: "Custom v2" }
      ]
    },
    ...(modeViaConfigOnly || modeBothLegacyAndConfig
      ? [
          {
            id: "work_mode",
            category: "mode",
            name: "Work Mode",
            currentValue: currentMode,
            options: [
              { value: "standard", name: "Standard" },
              { value: "architect", name: "Architect" }
            ]
          }
        ]
      : [])
  ];
}

initStateForProfile();

function buildSessionMeta() {
  const meta = {};
  if (configOptions !== null) {
    meta.configOptions = structuredClone(configOptions);
    if (emptyCandidates) {
      for (const opt of meta.configOptions) opt.options = [];
    }
  }
  if (profile === "claude-agent-acp" && legacyModels) {
    meta.models = {
      currentModelId: currentModel,
      availableModels: emptyCandidates
        ? []
        : [
            { modelId: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" },
            { modelId: "claude-opus-4-1", name: "Claude Opus 4.1" }
          ]
    };
  }
  if (profile === "claude-agent-acp" || profile === "kimi") {
    meta.modes = {
      currentModeId: currentMode,
      availableModes: emptyCandidates
        ? []
        : [
            { id: "default", name: "Default" },
            { id: "plan", name: "Plan" }
          ]
    };
  } else if (profile === "generic" && (!modeViaConfigOnly || modeBothLegacyAndConfig)) {
    meta.modes = {
      currentModeId: currentMode,
      availableModes: emptyCandidates
        ? []
        : [
            { id: "standard", name: "Standard" },
            { id: "architect", name: "Architect" }
          ]
    };
  }
  return meta;
}

function capabilitiesForMode() {
  const base = {
    promptCapabilities: { image: false, audio: false, embeddedContext: false },
    mcpCapabilities: { http: false, sse: false }
  };
  if (capabilitiesMode === "resume-only") {
    return { ...base, loadSession: false, sessionCapabilities: { resume: {} } };
  }
  if (capabilitiesMode === "load-only") {
    return { ...base, loadSession: true };
  }
  if (capabilitiesMode === "none") {
    return { ...base, loadSession: false };
  }
  return { ...base, loadSession: true, sessionCapabilities: { resume: {}, list: {} } };
}

async function handle(message) {
  trace({ direction: "received", message });
  if (!message || typeof message !== "object" || typeof message.method !== "string") return;
  const { id, method, params } = message;

  if (method === "initialize") {
    if (authOn === "initialize") {
      sendError(id, -32000, "Authentication required");
      return;
    }
    sendResult(id, {
      protocolVersion: 1,
      agentCapabilities: capabilitiesForMode(),
      agentInfo: {
        name: profile === "generic" ? "my-custom-acp" : profile,
        title: profile,
        version: "1.0.0"
      },
      authMethods: [{ id: "cli-login", name: "CLI login", description: "Login via CLI" }]
    });
    return;
  }

  if (method === "session/new") {
    if (authOn === "session/new") {
      sendError(id, -32000, "Authentication required");
      return;
    }
    if (slowSetupMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, slowSetupMs));
    }
    sessionCounter += 1;
    const sessionId = `${profile}-sess-${sessionCounter}`;
    sendResult(id, { sessionId, ...buildSessionMeta() });
    return;
  }

  if (method === "session/resume") {
    if (authOn === "session/resume" || resumeError === "auth") {
      sendError(id, -32000, "Authentication required");
      return;
    }
    if (slowSetupMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, slowSetupMs));
    }
    if (resumeError === "method_not_found") {
      if (resume32601WithStaleConfig) {
        const errFrame = { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } };
        const staleUpdate = {
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: params?.sessionId,
            update: {
              sessionUpdate: "config_option_update",
              configOptions: [
                {
                  id: "work_mode",
                  category: "mode",
                  name: "Work Mode",
                  currentValue: "stale-resume-mode",
                  options: [{ value: "stale-resume-mode", name: "Stale Resume Mode" }]
                }
              ]
            }
          }
        };
        trace({ direction: "sent", message: errFrame });
        trace({ direction: "sent", message: staleUpdate });
        process.stdout.write(`${JSON.stringify(errFrame)}\n${JSON.stringify(staleUpdate)}\n`);
        return;
      }
      sendError(id, -32601, "Method not found");
      return;
    }
    if (resumeError === "not_found") {
      sendError(id, -32002, "Session not found", { sessionId: params?.sessionId });
      return;
    }
    sendResult(id, buildSessionMeta());
    if (drainStaleModeUpdate) {
      setTimeout(() => {
        notify("session/update", {
          sessionId: params?.sessionId,
          update: { sessionUpdate: "current_mode_update", currentModeId: "stale-old-mode" }
        });
      }, 15);
    }
    return;
  }

  if (method === "session/load") {
    if (authOn === "session/load") {
      sendError(id, -32000, "Authentication required");
      return;
    }
    if (replayOnLoad) {
      notify("session/update", {
        sessionId: params?.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "replayed-history" } }
      });
    }
    sendResult(id, buildSessionMeta());
    if (drainStaleModeUpdate) {
      setTimeout(() => {
        notify("session/update", {
          sessionId: params?.sessionId,
          update: { sessionUpdate: "current_mode_update", currentModeId: "stale-old-mode" }
        });
      }, 15);
    }
    return;
  }

  if (method === "session/set_mode") {
    if (authOn === "session/set_mode") {
      sendError(id, -32000, "Authentication required");
      return;
    }
    if (modeViaConfigOnly || modeBothLegacyAndConfig) {
      sendError(id, -32601, "Method not found");
      return;
    }
    if (failConfig) {
      sendError(id, -32602, "Mode rejected");
      return;
    }
    currentMode = params?.modeId ?? currentMode;
    if (Array.isArray(configOptions)) {
      const modeOpt = configOptions.find((opt) => opt.id === "mode" || opt.category === "mode");
      if (modeOpt) modeOpt.currentValue = currentMode;
    }
    sendResult(id, {});
    return;
  }

  if (method === "session/set_config_option") {
    if (authOn === "session/set_config_option") {
      sendError(id, -32000, "Authentication required");
      return;
    }
    if (failConfig) {
      sendError(id, -32602, "Config option rejected");
      return;
    }
    const configId = params?.configId;
    const value = params?.value;
    if (Array.isArray(configOptions)) {
      const target = configOptions.find((opt) => opt.id === configId);
      if (target) {
        if (target.category === "model" && !ignoreModelChange) {
          target.currentValue = value;
          currentModel = value;
          if (profile === "kimi") {
            const thinking = configOptions.find((opt) => opt.id === "thinking");
            if (thinking) {
              if (value === "kimi-k2-thinking") {
                thinking.currentValue = "medium";
                thinking.options = [
                  { value: "low", name: "Low" },
                  { value: "medium", name: "Medium" },
                  { value: "high", name: "High" }
                ];
              } else {
                thinking.currentValue = "off";
                thinking.options = [{ value: "off", name: "Off" }];
              }
            }
          }
        } else if (target.category === "mode" && !ignoreModeConfigChange) {
          target.currentValue = value;
          currentMode = value;
        }
      }
    }
    if (configUpdateBeforeEmptyAck) {
      notify("session/update", {
        sessionId: params?.sessionId,
        update: {
          sessionUpdate: "config_option_update",
          configOptions: structuredClone(configOptions ?? [])
        }
      });
      sendResult(id, {});
      return;
    }
    if (emptyConfigAck) {
      sendResult(id, {});
      return;
    }
    sendResult(id, { configOptions: structuredClone(configOptions ?? []) });
    return;
  }

  if (method === "session/set_model") {
    if (authOn === "session/set_model") {
      sendError(id, -32000, "Authentication required");
      return;
    }
    if (failConfig) {
      sendError(id, -32602, "Model rejected");
      return;
    }
    if (!ignoreModelChange) {
      currentModel = params?.modelId ?? currentModel;
    }
    sendResult(id, {});
    return;
  }

  if (method === "session/prompt") {
    const sessionId = params?.sessionId;
    if (slowPromptMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, slowPromptMs));
    }
    let permissionOutcome = null;
    if (requestPermission) {
      const decisionPromise = new Promise((resolve) => {
        pendingPermissionResolve = resolve;
      });
      notify("session/update", {
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "perm-call-1",
          kind: "execute",
          status: "in_progress",
          title: "Run check"
        }
      });
      send({
        jsonrpc: "2.0",
        id: 950,
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: { toolCallId: "perm-call-1", kind: "execute", title: "Run check" },
          options: [
            { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject-once", name: "Reject once", kind: "reject_once" }
          ]
        }
      });
      permissionOutcome = await decisionPromise;
    }
    notify("session/update", {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: JSON.stringify({
            profile,
            mode: currentMode,
            model: currentModel,
            permission: permissionOutcome
          })
        }
      }
    });
    sendResult(id, { stopReason: "end_turn" });
    return;
  }

  sendError(id, -32601, `Method not found: ${method}`);
}

let chain = Promise.resolve();
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (line.trim() === "") return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message && typeof message === "object" && typeof message.method !== "string" && message.id === 950 && pendingPermissionResolve) {
    trace({ direction: "received", message });
    const resolve = pendingPermissionResolve;
    pendingPermissionResolve = null;
    resolve(message.result ?? { error: message.error });
    return;
  }
  chain = chain.then(() => handle(message)).catch(() => {});
});
rl.on("close", () => {
  process.stdout.write("", () => process.exit(0));
});
