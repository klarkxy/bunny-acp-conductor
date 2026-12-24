import fs from "node:fs";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
// Node's test runner discovers every .mjs file under test/ on newer releases.
if (args.length === 0 && process.env.NODE_TEST_CONTEXT) process.exit(0);
function argValue(name) {
  const index = args.lastIndexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

const scenario = argValue("--scenario") ?? "normal";
const tracePath = argValue("--trace");
const delayMs = Number(argValue("--delay-ms") ?? "0");
const stderrBytes = Number(argValue("--stderr-bytes") ?? "0");
const eventBytes = Number(argValue("--event-bytes") ?? "0");
const stopReason = argValue("--stop-reason") ?? "end_turn";
const uniqueSessions = args.includes("--unique-sessions");
const grandchildPidFile = argValue("--grandchild-pid-file");
const crashMarker = argValue("--crash-marker");
const stayAliveScenarios = new Set([
  "hang",
  "init-hang",
  "prompt-hang",
  "session-new-hang",
  "cancel-ignored",
  "cancel-ignored-updates",
  "cancel-permission-after-cancel"
]);

function trace(entry) {
  if (!tracePath) return;
  try {
    fs.appendFileSync(tracePath, `${JSON.stringify(entry)}\n`, "utf8");
  } catch {
    // Tracing is a test-only diagnostic channel.
  }
}

function send(message) {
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

function writeAndExit(message, code = 0) {
  process.stdout.write(`${JSON.stringify(message)}\n`, () => {
    process.exit(code);
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

if (stayAliveScenarios.has(scenario)) {
  setInterval(() => {}, 1000);
}

if (grandchildPidFile) {
  const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
    windowsHide: true
  });
  try {
    fs.writeFileSync(grandchildPidFile, String(grandchild.pid), "utf8");
  } catch {
    // The pid file is a test-only diagnostic channel.
  }
}

if (scenario === "grandchild-holds-pipes") {
  const grandchild = spawn(process.execPath, ["-e", "setTimeout(() => {}, 700)"], {
    stdio: ["ignore", "inherit", "inherit"],
    windowsHide: true
  });
  grandchild.unref();
}

if (stderrBytes > 0) {
  const secret = process.env.FAKE_ACP_SECRET ?? "";
  const credentialSample = "Authorization: " + "Bearer " + "seededCredentialValue123";
  const assignmentSample = "token=" + "fakeTokenValue";
  process.stderr.write("x".repeat(stderrBytes));
  process.stderr.write(` secret=${secret} ${credentialSample} ${assignmentSample}\n`);
}

let sessionCounter = 0;
let promptCounter = 0;
let sessionCwd = "";
const knownSessions = new Set();
const pendingClientRequests = new Map();
let activePrompt = null;
const cancelScenarioState = { cancelPromptDone: false };

function requestClient(method, params, id) {
  return new Promise((resolve) => {
    pendingClientRequests.set(id, resolve);
    send({ jsonrpc: "2.0", id, method, params });
  });
}

function registerClientRequest(id) {
  return new Promise((resolve) => {
    pendingClientRequests.set(id, resolve);
  });
}

function requestMessage(method, params, id) {
  return { jsonrpc: "2.0", id, method, params };
}

function settleClientRequest(message) {
  if (!Object.prototype.hasOwnProperty.call(message, "id")) return false;
  const pending = pendingClientRequests.get(message.id);
  if (!pending) return false;
  pendingClientRequests.delete(message.id);
  if (message.error) pending({ error: message.error });
  else pending({ result: message.result });
  return true;
}

async function awaitClientResponse(promise, timeoutMs = 5000) {
  return Promise.race([
    promise,
    delay(timeoutMs).then(() => ({ timeout: true }))
  ]);
}

function handleSessionCancel() {
  const current = activePrompt;
  if (!current) return;
  activePrompt = null;
  if (typeof current.onCancel === "function") {
    try {
      Promise.resolve(current.onCancel()).catch(() => {});
    } catch {
      // Cancel handlers are test-only scenario logic.
    }
  }
}

async function runCancelPrompt(id, promptSessionId) {
  const finish = (message) => {
    send(message);
  };
  const respondResult = (value) => finish({ jsonrpc: "2.0", id, result: { stopReason: value } });
  const respondError = (code, message) => finish({ jsonrpc: "2.0", id, error: { code, message } });
  if (scenario === "cancel-responsive") {
    notify("session/update", {
      sessionId: promptSessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call-pending-1",
        kind: "read",
        status: "pending",
        title: "Read notes.txt",
        locations: [{ path: sessionCwd + "/notes.txt" }]
      }
    });
    notify("session/update", {
      sessionId: promptSessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call-completed-1",
        kind: "read",
        status: "completed",
        title: "Read done.txt",
        locations: [{ path: sessionCwd + "/done.txt" }]
      }
    });
    requestClient("session/request_permission", {
      sessionId: promptSessionId,
      toolCall: { toolCallId: "call-pending-1", kind: "read", locations: [{ path: sessionCwd + "/notes.txt" }] },
      options: [{ optionId: "allow-once-c1", name: "Allow once", kind: "allow_once" }]
    }, 871);
  } else if (scenario === "cancel-ignored" || scenario === "cancel-ignored-updates" || scenario === "cancel-permission-after-cancel") {
    notify("session/update", {
      sessionId: promptSessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call-ignored-1",
        kind: "read",
        status: "in_progress",
        title: "Long read",
        locations: [{ path: sessionCwd + "/notes.txt" }]
      }
    });
  }
  await new Promise((resolve) => {
    activePrompt = {
      id,
      sessionId: promptSessionId,
      onCancel: () => {
        if (scenario === "cancel-responsive") {
          notify("session/update", {
            sessionId: promptSessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "cancel acknowledged" } }
          });
          respondResult("cancelled");
          cancelScenarioState.cancelPromptDone = true;
          const lateDelay = delayMs > 0 ? delayMs : 40;
          setTimeout(() => {
            notify("session/update", {
              sessionId: promptSessionId,
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "late after cancel response" } }
            });
          }, lateDelay);
          resolve();
          return;
        }
        if (scenario === "cancel-end-turn") {
          respondResult("end_turn");
          cancelScenarioState.cancelPromptDone = true;
          resolve();
          return;
        }
        if (scenario === "cancel-error") {
          respondError(-32602, "Invalid params");
          cancelScenarioState.cancelPromptDone = true;
          resolve();
          return;
        }
        if (scenario === "cancel-error-cancelled") {
          respondError(-32800, "Request cancelled");
          cancelScenarioState.cancelPromptDone = true;
          resolve();
          return;
        }
        if (scenario === "cancel-crash") {
          process.exit(9);
        }
        if (scenario === "cancel-ignored") {
          notify("session/update", {
            sessionId: promptSessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "cancel ignored" } }
          });
          return;
        }
        if (scenario === "cancel-ignored-updates") {
          notify("session/update", {
            sessionId: promptSessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "cancel received before grace" } }
          });
          const updateDelay = delayMs > 0 ? delayMs : 1100;
          setTimeout(() => {
            notify("session/update", {
              sessionId: promptSessionId,
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "update after force start" } }
            });
          }, updateDelay);
          return;
        }
        if (scenario === "cancel-permission-after-cancel") {
          setTimeout(() => {
            send({
              jsonrpc: "2.0",
              id: 872,
              method: "session/request_permission",
              params: {
                sessionId: promptSessionId,
                toolCall: { toolCallId: "call-ignored-1", kind: "read", locations: [{ path: sessionCwd + "/notes.txt" }] },
                options: [{ optionId: "reject-once-late", name: "Reject once", kind: "reject_once" }]
              }
            });
          }, 30);
        }
      }
    };
  });
}

function initializeResponse() {
  if (scenario === "v2") {
    return { ok: true, result: { protocolVersion: 2, agentCapabilities: {} } };
  }
  if (scenario === "no-capabilities") {
    return { ok: true, result: { protocolVersion: 1, agentCapabilities: {} } };
  }
  if (scenario === "load-only" || scenario === "prompt-scopes" || scenario === "e2e-multi-turn") {
    return {
      ok: true,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: false, audio: false, embeddedContext: false },
          mcpCapabilities: { http: false, sse: false }
        },
        agentInfo: { name: "fake-acp-agent", title: "Fake ACP Agent", version: "1.2.3" },
        authMethods: [
          { id: "agent-login", name: "Agent CLI login", description: "Sign in with the agent CLI" }
        ]
      }
    };
  }
  if (scenario === "resume-only" || scenario === "resume-only-method-not-found") {
    return {
      ok: true,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: false,
          promptCapabilities: { image: false, audio: false, embeddedContext: false },
          mcpCapabilities: { http: false, sse: false },
          sessionCapabilities: { resume: {} }
        },
        agentInfo: { name: "fake-acp-agent", title: "Fake ACP Agent", version: "1.2.3" }
      }
    };
  }
  if (scenario === "load-not-found" || scenario === "load-auth-error" || scenario === "load-method-not-found") {
    return {
      ok: true,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: false, audio: false, embeddedContext: false },
          mcpCapabilities: { http: false, sse: false }
        },
        agentInfo: { name: "fake-acp-agent", title: "Fake ACP Agent", version: "1.2.3" }
      }
    };
  }
  if (scenario === "resume-method-not-found" || scenario === "resume-not-found") {
    return {
      ok: true,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {} }
        },
        agentInfo: { name: "fake-acp-agent", title: "Fake ACP Agent", version: "1.2.3" }
      }
    };
  }
  return {
    ok: true,
    result: {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: false, audio: false, embeddedContext: false },
        mcpCapabilities: { http: false, sse: false },
        sessionCapabilities: { resume: {}, list: {} }
      },
      agentInfo: { name: "fake-acp-agent", title: "Fake ACP Agent", version: "1.2.3" },
      authMethods: [
        { id: "agent-login", name: "Agent CLI login", description: "Sign in with the agent CLI" }
      ]
    }
  };
}

function scopeBatch(...frames) {
  process.stdout.write(frames.map(frame => JSON.stringify({ jsonrpc: "2.0", ...frame })).join("\n") + "\n");
}

function scopeFrames(sessionId) {
  const update = data => ({ method: "session/update", params: { sessionId, update: data } });
  return {
    text: text => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }),
    tool: toolCallId => update({ sessionUpdate: "tool_call", toolCallId, kind: "execute", status: "in_progress" }),
    usage: used => update({ sessionUpdate: "usage_update", used, size: 100 }),
    permission: id => requestMessage("session/request_permission", {
      sessionId, toolCall: { toolCallId: "call-" + id, kind: "execute", title: "Run " + id },
      options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }]
    }, id)
  };
}

async function handleMessage(message) {
  trace({ direction: "received", message });
  if (!message || typeof message !== "object" || typeof message.method !== "string") {
    return;
  }
  const { id, method, params } = message;
  const isRequest = id !== undefined && id !== null;

  if (method === "initialize") {
    if (scenario === "init-hang") return;
    if (scenario === "exit-after-init-response") {
      const response = initializeResponse();
      writeAndExit({ jsonrpc: "2.0", id, result: response.result }, 0);
      return;
    }
    if (scenario === "exit-after-auth-error") {
      writeAndExit({ jsonrpc: "2.0", id, error: { code: -32000, message: "Authentication required" } }, 0);
      return;
    }
    if (scenario === "exit-after-version-error") {
      writeAndExit({
        jsonrpc: "2.0",
        id,
        error: { code: -32022, message: "Unsupported protocol version", data: { requested: 1, returned: 2 } }
      }, 0);
      return;
    }
    if (scenario === "grandchild-holds-pipes") {
      const response = initializeResponse();
      process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result: response.result })}\n`, () => {
        process.exit(0);
      });
      return;
    }
    if (scenario === "init-auth-error") {
      sendError(id, -32000, "Authentication required");
      return;
    }
    if (scenario === "init-error") {
      sendError(id, -32603, "Internal failure during initialize token=" + "initSecretValue");
      return;
    }
    if (scenario === "init-version-error") {
      sendError(id, -32022, "Unsupported protocol version", { requested: 1, returned: 2 });
      return;
    }
    if (scenario === "invalid-json") {
      const secret = process.env.FAKE_ACP_SECRET ?? "";
      process.stdout.write(`not-json-payload ${secret} token=stdout-secret\n`);
    }
    const response = initializeResponse();
    if (response.ok) sendResult(id, response.result);
    else sendError(id, response.error.code, response.error.message, response.error.data);
    if (scenario === "exit-after-init") {
      setTimeout(() => process.exit(3), 20);
    }
    return;
  }

  if (method === "session/new") {
    if (scenario === "session-new-hang") return;
    if (scenario === "session-new-slow") {
      await delay(250);
      const sessionId = "sess-slow-new";
      knownSessions.add(sessionId);
      sendResult(id, { sessionId });
      return;
    }
    if (scenario === "session-new-exit") {
      process.stdout.end(() => {
        fs.writeSync(2, "discard-prefix" + "x".repeat(16000) + "\nsetup-marker token=setupSecretValue\n");
        process.exit(19);
      });
      return;
    }
    if (scenario === "auth-required-session-new") {
      sendError(id, -32000, "Authentication required");
      return;
    }
    sessionCwd = typeof params?.cwd === "string" ? params.cwd : "";
    sessionCounter += 1;
    const sessionId = argValue("--session-id") ?? (uniqueSessions ? `fake-session-${process.pid}-${sessionCounter}` : `fake-session-${sessionCounter}`);
    knownSessions.add(sessionId);
    if (scenario === "combined-session-new-update") {
      process.stdout.write(
        JSON.stringify({ jsonrpc: "2.0", id, result: { sessionId } }) + "\n" +
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "help" }] }
          }
        }) + "\n"
      );
      return;
    }
    if (scenario === "pre-response-session-new-update") {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "before-response" }] }
          }
        }) + "\n" +
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "foreign-before-new",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "foreign-before" } }
          }
        }) + "\n" +
        JSON.stringify({ jsonrpc: "2.0", id, result: { sessionId } }) + "\n" +
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "after-response" }] }
          }
        }) + "\n"
      );
      return;
    }
    sendResult(id, { sessionId });
    if (scenario === "agent-request-after-new") {
      send({ jsonrpc: "2.0", id: 900, method: "fs/read_text_file", params: { sessionId, path: "/tmp/example" } });
      send({ jsonrpc: "2.0", id: 901, method: "fs/read_text_file", params: { sessionId, path: "/tmp/example-2" } });
    }
    if (scenario === "agent-permission-request") {
      send({
        jsonrpc: "2.0",
        id: 777,
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: { toolCallId: "call-9" },
          options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }]
        }
      });
    }
    if (scenario === "unsupported-client-requests") {
      send({ jsonrpc: "2.0", id: 901, method: "fs/read_text_file", params: { sessionId, path: sessionCwd + "/a.txt" } });
      send({ jsonrpc: "2.0", id: 902, method: "fs/write_text_file", params: { sessionId, path: sessionCwd + "/b.txt", content: "x" } });
      send({ jsonrpc: "2.0", id: 903, method: "terminal/create", params: { sessionId, command: "echo hi" } });
      send({ jsonrpc: "2.0", id: 904, method: "elicitation/create", params: { sessionId, message: "confirm" } });
      send({ jsonrpc: "2.0", id: 905, method: "vendor/unknown_method", params: { sessionId } });
      send({ jsonrpc: "2.0", id: 906, method: "fs/read_text_file", params: { sessionId, path: sessionCwd + "/c.txt" } });
    }
    return;
  }

  if (method === "session/load") {
    if (scenario === "load-no-response") return;
    if (scenario === "load-auth-error") {
      sendError(id, -32000, "Authentication required");
      return;
    }
    if (scenario === "load-method-not-found") {
      sendError(id, -32601, "Method not found");
      return;
    }
    if (scenario === "load-not-found") {
      sendError(id, -32002, "Session not found", { sessionId: params?.sessionId });
      return;
    }
    const sessionId = params?.sessionId;
    knownSessions.add(sessionId);
    if (scenario === "prompt-scopes") {
      const local = scopeFrames(sessionId);
      const replay = registerClientRequest(910);
      const late = registerClientRequest(911);
      scopeBatch(local.text("replayed"), local.tool("historical"), local.usage(90), local.permission(910),
        { id, result: {} }, local.text("between"), local.permission(911));
      if (args.includes("--slow-replay")) {
        setTimeout(() => scopeBatch(local.text("slow-replay-1")), 120).unref();
        setTimeout(() => scopeBatch(local.text("slow-replay-2")), 240).unref();
      }
      if (args.includes("--keep-draining")) {
        setInterval(() => scopeBatch(local.text("draining")), 15).unref();
      }
      await Promise.all([replay, late]);
      return;
    }
    notify("session/update", {
      sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "replayed" } }
    });
    notify("session/update", {
      sessionId: "ghost-session-load",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ghost" } }
    });
    sendResult(id, {});
    setTimeout(() => {
      notify("session/update", {
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "post-load" } }
      });
    }, 10);
    return;
  }

  if (method === "session/resume") {
    if (scenario === "resume-no-response") return;
    if (scenario === "resume-exit") process.exit(7);
    if (scenario === "resume-auth-error") {
      sendError(id, -32000, "Authentication required");
      return;
    }
    if (scenario === "resume-method-not-found" || scenario === "resume-only-method-not-found") {
      sendError(id, -32601, "Method not found");
      return;
    }
    if (scenario === "resume-not-found") {
      sendError(id, -32002, "Resource not found", { sessionId: params?.sessionId });
      return;
    }
    knownSessions.add(params?.sessionId);
    sendResult(id, {});
    return;
  }

  if (method === "session/prompt") {
    const activeSessionId = params?.sessionId;
    if (scenario === "prompt-disconnect") process.exit(23);
    if (scenario === "prompt-oversized-line") {
      process.stdout.write("x".repeat(4 * 1024 * 1024 + 1024) + "\n");
      return;
    }
    if (scenario === "permission-activity") {
      await delay(40);
      const permReq = requestClient("session/request_permission", {
        sessionId: activeSessionId,
        toolCall: { toolCallId: "perm-act-1", kind: "execute", title: "Run build" },
        options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }]
      }, 901);
      await delay(30);
      notify("session/update", {
        sessionId: activeSessionId,
        update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "still thinking" } }
      });
      await awaitClientResponse(permReq);
      sendResult(id, { stopReason: "end_turn" });
      return;
    }
    if (scenario === "code-output") {
      notify("session/update", {
        sessionId: activeSessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "const token=readToken();" } }
      });
      sendResult(id, { stopReason: "end_turn" });
      return;
    }
    if (scenario === "cancel-tail") {
      const local = scopeFrames(activeSessionId);
      activePrompt = { onCancel: async () => {
        const denied = registerClientRequest(916);
        scopeBatch(local.permission(916));
        await denied;
        scopeBatch(local.text(" tail"), local.usage(8), { id, result: { stopReason: "cancelled" } },
          local.text("late"), local.usage(99));
      } };
      registerClientRequest(915);
      scopeBatch(local.text("start"), local.permission(915));
      return;
    }
    if (scenario === "prompt-scopes") {
      const local = scopeFrames(activeSessionId);
      if (params.prompt[0].text === "hello") {
        scopeBatch(local.text("first"), { id, result: { stopReason: "end_turn" } });
        return;
      }
      const other = scopeFrames(params.prompt[0].text);
      const wrong = registerClientRequest(912);
      scopeBatch(other.text("foreign"), other.tool("foreign"), other.usage(91), other.permission(912));
      await wrong;
      const approval = registerClientRequest(913);
      scopeBatch(local.text(activeSessionId), local.tool("call-913"), local.permission(913));
      await approval;
      const usage = args.includes("--omit-usage") ? [] : [local.usage(7)];
      scopeBatch(...usage, local.text(" tail"), { id, result: { stopReason: "end_turn" } },
        local.text("late"), local.tool("late"), local.usage(92), local.permission(914));
      return;
    }
    if (scenario === "e2e-multi-turn") {
      promptCounter += 1;
      const secret = process.env.E2E_MARKER_VALUE ?? "";
      notify("session/update", {
        sessionId: activeSessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `turn ${promptCounter} alpha ` } }
      });
      notify("session/update", {
        sessionId: activeSessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `turn ${promptCounter} beta ${secret}` } }
      });
      notify("session/update", {
        sessionId: activeSessionId,
        update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "planning next step" } }
      });
      notify("session/update", {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: `call-e2e-${promptCounter}`,
          kind: "read",
          status: "in_progress",
          title: `Read notes.txt for turn ${promptCounter}`,
          locations: [{ path: sessionCwd + "/notes.txt", line: 1 }]
        }
      });
      notify("session/update", {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: `call-e2e-${promptCounter}`,
          status: "failed",
          rawOutput: `turn ${promptCounter} output ${secret}`
        }
      });
      notify("session/update", {
        sessionId: activeSessionId,
        update: { sessionUpdate: "future_unknown_update", value: promptCounter, secret }
      });
      notify("x/unknown_notification", { sessionId: activeSessionId, secret });
      sendResult(id, { stopReason });
      return;
    }
    if (scenario === "crash-once") {
      if (crashMarker && !fs.existsSync(crashMarker)) {
        try {
          fs.writeFileSync(crashMarker, "crashed-once", "utf8");
        } catch {
          // The crash marker is a test-only diagnostic channel.
        }
        process.exit(7);
      }
      notify("session/update", {
        sessionId: activeSessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "restarted after crash" } }
      });
      sendResult(id, { stopReason });
      return;
    }
    if (scenario === "unknown-messages") {
      notify("session/update", {
        sessionId: activeSessionId,
        update: { sessionUpdate: "future_unknown_update", nested: { value: 1 } }
      });
      notify("session/update", { sessionId: activeSessionId, update: "not-an-object" });
      notify("x/unknown_notification", { sessionId: activeSessionId });
      const requestPromise = registerClientRequest(991);
      send({ jsonrpc: "2.0", id: 991, method: "vendor/unknown_request", params: { sessionId: activeSessionId } });
      const requestResponse = await awaitClientResponse(requestPromise, 3000);
      notify("session/update", {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "unknown messages handled " + JSON.stringify(requestResponse) }
        }
      });
      sendResult(id, { stopReason });
      return;
    }
    if (scenario === "prompt-hang") {
      const ready = argValue("--ready");
      if (ready) {
        fs.writeFileSync(ready + ".tmp", String(process.pid));
        fs.renameSync(ready + ".tmp", ready);
        setInterval(() => {
          if (fs.existsSync(ready + ".stop") || !fs.existsSync(ready)) process.exit(4);
        }, 50).unref();
      }
      await new Promise(() => {});
      return;
    }
    if (scenario === "cancel-responsive" || scenario === "cancel-end-turn" || scenario === "cancel-error" || scenario === "cancel-error-cancelled" || scenario === "cancel-crash" || scenario === "cancel-ignored" || scenario === "cancel-ignored-updates" || scenario === "cancel-permission-after-cancel") {
      const reusable = scenario === "cancel-responsive" || scenario === "cancel-end-turn" || scenario === "cancel-error" || scenario === "cancel-error-cancelled";
      if (!(reusable && cancelScenarioState.cancelPromptDone)) {
        await runCancelPrompt(id, activeSessionId);
        return;
      }
    }
    if (scenario === "no-updates") {
      sendResult(id, { stopReason });
      return;
    }
    if (scenario === "streaming-slow") {
      notify("session/update", {
        sessionId: activeSessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working" } }
      });
      await delay(delayMs > 0 ? delayMs : 200);
      notify("session/update", {
        sessionId: activeSessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } }
      });
      sendResult(id, { stopReason });
      return;
    }
    if (scenario === "combined-update-then-response") {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: activeSessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "before response same write" } }
          }
        }) + "\n" +
        JSON.stringify({ jsonrpc: "2.0", id, result: { stopReason } }) + "\n"
      );
      return;
    }
    if (scenario === "combined-response-then-update") {
      process.stdout.write(
        JSON.stringify({ jsonrpc: "2.0", id, result: { stopReason } }) + "\n" +
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: activeSessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "after response same write" } }
          }
        }) + "\n"
      );
      return;
    }
    if (scenario === "combined-error-response-then-update") {
      process.stdout.write(
        JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid params" } }) + "\n" +
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: activeSessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "after error same write" } }
          }
        }) + "\n"
      );
      return;
    }
    if (scenario === "late-update-same-tick") {
      sendResult(id, { stopReason });
      notify("session/update", {
        sessionId: activeSessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "same tick late" } }
      });
      return;
    }
    if (scenario === "late-update-after-response") {
      sendResult(id, { stopReason });
      setTimeout(() => {
        notify("session/update", {
          sessionId: activeSessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "late after response" } }
        });
      }, delayMs > 0 ? delayMs : 60);
      return;
    }
    if (scenario === "large-event") {
      notify("session/update", {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "x".repeat(eventBytes > 0 ? eventBytes : 4096) }
        }
      });
      sendResult(id, { stopReason });
      return;
    }
    if (scenario === "events-rich") {
      notify("session/update", {
        sessionId: activeSessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "alpha " } }
      });
      notify("session/update", {
        sessionId: activeSessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "beta" } }
      });
      notify("session/update", {
        sessionId: activeSessionId,
        update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } }
      });
      notify("session/update", {
        sessionId: activeSessionId,
        update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "echo" } }
      });
      notify("session/update", {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-rich-1",
          kind: "read",
          status: "pending",
          title: "Read file",
          locations: [{ path: "/tmp/workspace/a.txt", line: 1 }]
        }
      });
      notify("session/update", {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "call-rich-1",
          status: "failed",
          rawOutput: "tool output token=" + "fakeTokenValue"
        }
      });
      notify("session/update", {
        sessionId: activeSessionId,
        update: { sessionUpdate: "plan", entries: [{ content: "step", status: "pending", priority: "medium" }] }
      });
      notify("session/update", {
        sessionId: activeSessionId,
        update: { sessionUpdate: "current_mode_update", currentModeId: "code" }
      });
      notify("session/update", {
        sessionId: activeSessionId,
        update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "help" }] }
      });
      notify("session/update", {
        sessionId: activeSessionId,
        update: { sessionUpdate: "future_unknown_update", value: 42, token: "unknownSecretValue" }
      });
      sendResult(id, { stopReason });
      return;
    }
    if (scenario === "prompt-auth-error") {
      sendError(id, -32000, "Authentication required");
      return;
    }
    if (scenario === "prompt-error") {
      sendError(id, -32602, "Invalid params token=" + "promptSecretValue");
      return;
    }
    if (scenario === "prompt-error-internal") {
      sendError(id, -32603, "Internal agent failure");
      return;
    }
    if (scenario === "exit-after-prompt-response") {
      writeAndExit({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } }, 0);
      return;
    }
    if (scenario === "exit-on-prompt") {
      process.exit(7);
    }
    if (scenario === "exit-on-prompt-delayed") {
      await delay(delayMs > 0 ? delayMs : 50);
      process.exit(7);
      return;
    }
    if (scenario === "slow-prompt") {
      await delay(delayMs);
      sendResult(id, { stopReason });
      return;
    }
    if (scenario === "echo-prompt") {
      if (delayMs > 0) await delay(delayMs);
      const promptText = Array.isArray(params?.prompt)
        ? params.prompt.filter((block) => block && block.type === "text" && typeof block.text === "string").map((block) => block.text).join("")
        : "";
      const marker = argValue("--marker") ?? "";
      notify("session/update", {
        sessionId: params?.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: (marker ? marker + ":" : "") + promptText }
        }
      });
      sendResult(id, { stopReason });
      return;
    }
    if (scenario === "concurrent-permissions") {
      const promptSessionId = params?.sessionId;
      const buildA = sessionCwd + "/build-a";
      const buildB = sessionCwd + "/build-b";
      notify("session/update", {
        sessionId: promptSessionId,
        update: { sessionUpdate: "tool_call", toolCallId: "call-a", kind: "execute", title: "Run step A", locations: [{ path: buildA }] }
      });
      notify("session/update", {
        sessionId: promptSessionId,
        update: { sessionUpdate: "tool_call", toolCallId: "call-b", kind: "execute", title: "Run step B", locations: [{ path: buildB }] }
      });
      const reqA = requestClient("session/request_permission", {
        sessionId: promptSessionId,
        toolCall: { toolCallId: "call-a", kind: "execute", title: "Run step A", locations: [{ path: buildA }] },
        options: [
          { optionId: "allow-once-a", name: "Allow once A", kind: "allow_once" },
          { optionId: "reject-once-a", name: "Reject once A", kind: "reject_once" }
        ]
      }, 861);
      const reqB = requestClient("session/request_permission", {
        sessionId: promptSessionId,
        toolCall: { toolCallId: "call-b", kind: "execute", title: "Run step B", locations: [{ path: buildB }] },
        options: [
          { optionId: "allow-once-b", name: "Allow once B", kind: "allow_once" },
          { optionId: "reject-once-b", name: "Reject once B", kind: "reject_once" }
        ]
      }, 862);
      const [resA, resB] = await Promise.all([
        awaitClientResponse(reqA, 10000),
        awaitClientResponse(reqB, 10000)
      ]);
      notify("session/update", {
        sessionId: promptSessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "concurrent-permissions:" + JSON.stringify([resA, resB]) }
        }
      });
      sendResult(id, { stopReason: "end_turn" });
      return;
    }
    if (scenario === "unicode-output") {
      notify("session/update", {
        sessionId: params?.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\u{1F600}a\u{1F600}b\u{1F600}" } }
      });
      sendResult(id, { stopReason });
      return;
    }
    const promptSessionId = params?.sessionId;
    if (scenario === "permission-prompt") {
      const insidePath = sessionCwd + "/notes.txt";
      const buildPath = sessionCwd + "/build";
      notify("session/update", {
        sessionId: promptSessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-1",
          kind: "read",
          title: "Read notes.txt",
          locations: [{ path: insidePath }]
        }
      });
      const first = await awaitClientResponse(requestClient("session/request_permission", {
        sessionId: promptSessionId,
        toolCall: { toolCallId: "call-1", kind: "read", title: "Read notes.txt", locations: [{ path: insidePath }] },
        options: [
          { optionId: "allow-always-1", name: "Always allow", kind: "allow_always" },
          { optionId: "allow-once-1", name: "Allow once", kind: "allow_once" },
          { optionId: "reject-once-1", name: "Reject once", kind: "reject_once" }
        ]
      }, 801));
      notify("session/update", {
        sessionId: promptSessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-2",
          kind: "execute",
          title: "Run build token=supersecret123",
          locations: [{ path: buildPath }]
        }
      });
      const second = await awaitClientResponse(requestClient("session/request_permission", {
        sessionId: promptSessionId,
        toolCall: { toolCallId: "call-2", kind: "execute", title: "Run build token=supersecret123", locations: [{ path: buildPath }] },
        options: [
          { optionId: "allow-always-2", name: "Always allow", kind: "allow_always" }
        ]
      }, 802));
      notify("session/update", {
        sessionId: promptSessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "permissions handled " + JSON.stringify([first, second]) }
        }
      });
      sendResult(id, { stopReason: "end_turn" });
      return;
    }
    if (scenario === "permission-default-deny") {
      const insidePath = sessionCwd + "/notes.txt";
      notify("session/update", {
        sessionId: promptSessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-deny-1",
          kind: "read",
          title: "Read notes.txt",
          locations: [{ path: insidePath }]
        }
      });
      const first = await awaitClientResponse(requestClient("session/request_permission", {
        sessionId: promptSessionId,
        toolCall: { toolCallId: "call-deny-1", kind: "read", locations: [{ path: insidePath }] },
        options: [
          { optionId: "allow-always-d1", name: "Always allow", kind: "allow_always" },
          { optionId: "reject-once-d1", name: "Reject once", kind: "reject_once" },
          { optionId: "reject-always-d1", name: "Reject always", kind: "reject_always" }
        ]
      }, 811));
      const second = await awaitClientResponse(requestClient("session/request_permission", {
        sessionId: promptSessionId,
        toolCall: { toolCallId: "ghost-call", kind: "read", locations: [{ path: insidePath }] },
        options: [
          { optionId: "reject-always-d2", name: "Reject always", kind: "reject_always" }
        ]
      }, 812));
      notify("session/update", {
        sessionId: promptSessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "default deny handled " + JSON.stringify([first, second]) }
        }
      });
      sendResult(id, { stopReason: "end_turn" });
      return;
    }
    if (scenario === "permission-cancel-pending") {
      const insidePath = sessionCwd + "/notes.txt";
      notify("session/update", {
        sessionId: promptSessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-cancel-1",
          kind: "read",
          title: "Read notes.txt",
          locations: [{ path: insidePath }]
        }
      });
      notify("session/update", {
        sessionId: promptSessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-cancel-2",
          kind: "read",
          title: "Read notes.txt",
          locations: [{ path: insidePath }]
        }
      });
      const cancelledPromise = registerClientRequest(821);
      const allowedPromise = registerClientRequest(822);
      const batch = [
        requestMessage("session/request_permission", {
          sessionId: promptSessionId,
          toolCall: { toolCallId: "call-cancel-1", kind: "read", locations: [{ path: insidePath }] },
          options: [{ optionId: "allow-once-c1", name: "Allow once", kind: "allow_once" }]
        }, 821),
        { jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: 821 } },
        requestMessage("session/request_permission", {
          sessionId: promptSessionId,
          toolCall: { toolCallId: "call-cancel-2", kind: "read", locations: [{ path: insidePath }] },
          options: [{ optionId: "allow-once-c2", name: "Allow once", kind: "allow_once" }]
        }, 822),
        { jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: 999 } }
      ];
      process.stdout.write(batch.map((message) => JSON.stringify(message)).join("\n") + "\n");
      const first = await awaitClientResponse(cancelledPromise, 3000);
      const second = await awaitClientResponse(allowedPromise, 3000);
      notify("session/update", {
        sessionId: promptSessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "cancel handled " + JSON.stringify([first, second]) }
        }
      });
      sendResult(id, { stopReason: "end_turn" });
      return;
    }
    if (scenario === "permission-secret-fields") {
      const insidePath = sessionCwd + "/notes.txt";
      const secretRequestId = "req-token=promptTokenValue123 exact-secret-value-" + "q".repeat(160);
      const secretOptionId = "token=promptTokenValue123 exact-secret-value-" + "z".repeat(160);
      const secretMethod = "fs/read_text_file?token=promptTokenValue123 exact-secret-value-" + "m".repeat(160);
      notify("session/update", {
        sessionId: promptSessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-secret",
          kind: "read",
          title: "Read token=promptTokenValue123 exact-secret-value",
          locations: [{ path: insidePath }]
        }
      });
      send({ jsonrpc: "2.0", id: 841, method: secretMethod, params: { sessionId: promptSessionId } });
      const responsePromise = registerClientRequest(secretRequestId);
      process.stdout.write(JSON.stringify(requestMessage("session/request_permission", {
        sessionId: promptSessionId,
        toolCall: {
          toolCallId: "call-secret",
          kind: "read",
          title: "Read token=promptTokenValue123 exact-secret-value",
          locations: [{ path: insidePath }]
        },
        options: [{ optionId: secretOptionId, name: "Allow once", kind: "allow_once" }]
      }, secretRequestId)) + "\n");
      const response = await awaitClientResponse(responsePromise, 3000);
      notify("session/update", {
        sessionId: promptSessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "secret fields handled " + JSON.stringify(response) }
        }
      });
      sendResult(id, { stopReason: "end_turn" });
      return;
    }
    if (scenario === "permission-unknown-session") {
      const insidePath = sessionCwd + "/notes.txt";
      notify("session/update", {
        sessionId: promptSessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-u",
          kind: "read",
          title: "Read notes.txt",
          locations: [{ path: insidePath }]
        }
      });
      const unknownResponse = await awaitClientResponse(requestClient("session/request_permission", {
        sessionId: "ghost-" + promptSessionId,
        toolCall: { toolCallId: "call-u", kind: "read", locations: [{ path: insidePath }] },
        options: [{ optionId: "allow-once-u", name: "Allow once", kind: "allow_once" }]
      }, 851), 3000);
      const knownResponse = await awaitClientResponse(requestClient("session/request_permission", {
        sessionId: promptSessionId,
        toolCall: { toolCallId: "call-u", kind: "read", locations: [{ path: insidePath }] },
        options: [{ optionId: "allow-once-u2", name: "Allow once", kind: "allow_once" }]
      }, 852), 3000);
      notify("session/update", {
        sessionId: promptSessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "unknown session handled " + JSON.stringify([unknownResponse, knownResponse]) }
        }
      });
      sendResult(id, { stopReason: "end_turn" });
      return;
    }
    if (scenario === "permission-then-exit") {
      const insidePath = sessionCwd + "/notes.txt";
      const updateLine = JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: promptSessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "call-exit",
            kind: "read",
            title: "Read notes.txt",
            locations: [{ path: insidePath }]
          }
        }
      }) + "\n";
      const permissionLine = JSON.stringify(requestMessage("session/request_permission", {
        sessionId: promptSessionId,
        toolCall: { toolCallId: "call-exit", kind: "read", locations: [{ path: insidePath }] },
        options: [{ optionId: "allow-once-exit", name: "Allow once", kind: "allow_once" }]
      }, 861)) + "\n";
      fs.writeSync(1, updateLine + permissionLine);
      process.kill(process.pid, "SIGKILL");
      return;
    }
    if (scenario === "unsupported-requests-each-prompt") {
      send({ jsonrpc: "2.0", id: 941, method: "fs/read_text_file", params: { sessionId: promptSessionId, path: sessionCwd + "/a.txt" } });
      notify("session/update", {
        sessionId: promptSessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "unsupported request sent" }
        }
      });
      sendResult(id, { stopReason: "end_turn" });
      return;
    }
    const sessionId = params?.sessionId;
    notify("session/update", {
      sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello from fake agent" } }
    });
    notify("session/update", {
      sessionId,
      update: { sessionUpdate: "tool_call", toolCallId: "call-1", kind: "read", status: "pending" }
    });
    notify("session/update", {
      sessionId: "ghost-session",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ghost" } }
    });
    notify("x/unknown_notification", { sessionId });
    sendResult(id, { stopReason: "end_turn" });
    return;
  }

  if (method === "session/cancel") {
    return;
  }

  if (
    (method === "session/set_mode" || method === "session/set_config_option") &&
    args.includes("--hang-config-after-load") &&
    knownSessions.size > 0 &&
    sessionCounter === 0
  ) {
    return;
  }

  if (isRequest) {
    sendError(id, -32601, `Method not found: ${method}`);
  }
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
  if (message && typeof message === "object" && typeof message.method !== "string" && settleClientRequest(message)) {
    trace({ direction: "received", message });
    return;
  }
  if (message && typeof message === "object" && message.method === "session/cancel") {
    trace({ direction: "received", message });
    handleSessionCancel();
    return;
  }
  chain = chain.then(() => handleMessage(message)).catch(() => {});
});
rl.on("close", () => {
  if (stayAliveScenarios.has(scenario)) return;
  process.stdout.write("", () => {
    process.exit(0);
  });
});
