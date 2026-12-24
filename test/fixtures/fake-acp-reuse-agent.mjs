import fs from "node:fs";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
function argValue(flag, fallback = null) {
  const index = args.indexOf(flag);
  if (index === -1 || index + 1 >= args.length) return fallback;
  return args[index + 1];
}

const tracePath = argValue("--trace", process.env.FAKE_REUSE_TRACE ?? null);
const coldDelayMs = Number(argValue("--cold-delay-ms", "0")) || 0;

function trace(entry) {
  if (!tracePath) return;
  try {
    fs.appendFileSync(tracePath, `${JSON.stringify({ pid: process.pid, ...entry })}\n`, "utf8");
  } catch {
    // Trace writes are best effort.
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
let promptCounter = 0;
let pendingPermissionResolve = null;

function extractPromptText(prompt) {
  if (typeof prompt === "string") return prompt;
  if (!Array.isArray(prompt)) return "";
  return prompt
    .filter((block) => block && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}

async function handle(message) {
  trace({ direction: "received", message });
  if (!message || typeof message !== "object" || typeof message.method !== "string") return;
  const { id, method, params } = message;

  if (method === "initialize") {
    if (coldDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, coldDelayMs));
    }
    sendResult(id, {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { resume: {} },
        promptCapabilities: { image: false, audio: false, embeddedContext: false },
        mcpCapabilities: { http: false, sse: false }
      },
      agentInfo: { name: "fake-reuse-acp", title: "Fake Reuse ACP", version: "1.0.0" },
      authMethods: []
    });
    return;
  }

  if (method === "session/new") {
    sessionCounter += 1;
    sendResult(id, { sessionId: `reuse-sess-${process.pid}-${sessionCounter}` });
    return;
  }

  if (method === "session/resume") {
    sendResult(id, {});
    return;
  }

  if (method === "session/load") {
    sendResult(id, {});
    return;
  }

  if (method === "session/prompt") {
    promptCounter += 1;
    const sessionId = params?.sessionId;
    const promptText = extractPromptText(params?.prompt);
    const toolCallId = `tool-${process.pid}-${promptCounter}`;

    if (promptText.includes("CRASH_MID_PROMPT")) {
      notify("session/update", {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `partial-before-crash:${process.pid}:${promptCounter}` }
        }
      });
      setTimeout(() => process.exit(42), 25);
      return;
    }

    let permissionOutcome = null;
    if (promptText.includes("NEED_PERMISSION")) {
      const decisionPromise = new Promise((resolve) => {
        pendingPermissionResolve = resolve;
      });
      notify("session/update", {
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId,
          kind: "execute",
          status: "in_progress",
          title: `Exec ${promptCounter}`
        }
      });
      send({
        jsonrpc: "2.0",
        id: 970 + promptCounter,
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: { toolCallId, kind: "execute", title: `Exec ${promptCounter}` },
          options: [
            { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject-once", name: "Reject once", kind: "reject_once" }
          ]
        }
      });
      permissionOutcome = await decisionPromise;
      notify("session/update", {
        sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: "completed"
        }
      });
    } else {
      notify("session/update", {
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId,
          kind: "read",
          status: "completed",
          title: `Read ${promptCounter}`
        }
      });
    }

    notify("session/update", {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: JSON.stringify({
            pid: process.pid,
            prompt_seq: promptCounter,
            prompt: promptText,
            tool_call_id: toolCallId,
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
  if (
    message &&
    typeof message === "object" &&
    typeof message.method !== "string" &&
    typeof message.id === "number" &&
    message.id >= 970 &&
    pendingPermissionResolve
  ) {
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
