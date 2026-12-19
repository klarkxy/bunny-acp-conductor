import fs from "node:fs";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
function argValue(name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

const scenario = argValue("--scenario") ?? "normal";
const tracePath = argValue("--trace");
const delayMs = Number(argValue("--delay-ms") ?? "0");
const stderrBytes = Number(argValue("--stderr-bytes") ?? "0");
const eventBytes = Number(argValue("--event-bytes") ?? "0");
const stopReason = argValue("--stop-reason") ?? "end_turn";
const uniqueSessions = args.includes("--unique-sessions");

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

if (scenario === "hang") {
  setInterval(() => {}, 1000);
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
const knownSessions = new Set();

function initializeResponse() {
  if (scenario === "v2") {
    return { ok: true, result: { protocolVersion: 2, agentCapabilities: {} } };
  }
  if (scenario === "no-capabilities") {
    return { ok: true, result: { protocolVersion: 1, agentCapabilities: {} } };
  }
  if (scenario === "load-only") {
    return {
      ok: true,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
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

async function handleMessage(message) {
  trace({ direction: "received", message });
  if (!message || typeof message !== "object" || typeof message.method !== "string") {
    return;
  }
  const { id, method, params } = message;
  const isRequest = id !== undefined && id !== null;

  if (method === "initialize") {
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
    if (scenario === "auth-required-session-new") {
      sendError(id, -32000, "Authentication required");
      return;
    }
    sessionCounter += 1;
    const sessionId = uniqueSessions ? `fake-session-${process.pid}-${sessionCounter}` : `fake-session-${sessionCounter}`;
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
    return;
  }

  if (method === "session/load") {
    if (scenario === "load-no-response") return;
    const sessionId = params?.sessionId;
    knownSessions.add(sessionId);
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
    if (scenario === "resume-method-not-found") {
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
  chain = chain.then(() => handleMessage(message)).catch(() => {});
});
rl.on("close", () => {
  if (scenario === "hang") return;
  process.stdout.write("", () => {
    process.exit(0);
  });
});
