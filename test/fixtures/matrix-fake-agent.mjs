#!/usr/bin/env node
// Versatile fake ACP & Codex CLI fixture for test/agent-matrix.test.mjs.
// Supports positive and negative matrix scenarios without any external accounts or network calls.
import fs from "node:fs";
import readline from "node:readline";

const argv = process.argv.slice(2);
function flagValue(name, fallback = null) {
  const index = argv.indexOf(name);
  if (index === -1 || index + 1 >= argv.length) return fallback;
  return argv[index + 1];
}

const driver = flagValue("--driver", "acp");
const mode = flagValue("--mode", "pass-permission");
const stateFile = flagValue("--state", null);

function readState() {
  if (!stateFile) return { sessions: {}, turns: 0 };
  try {
    return JSON.parse(fs.readFileSync(stateFile, "utf8"));
  } catch {
    return { sessions: {}, turns: 0 };
  }
}

function writeState(state) {
  if (!stateFile) return;
  fs.writeFileSync(stateFile, JSON.stringify(state), "utf8");
}

function extractMatch(text, re) {
  const match = String(text ?? "").match(re);
  return match ? match[0] : null;
}

function promptTextOf(params) {
  if (typeof params?.prompt === "string") return params.prompt;
  if (Array.isArray(params?.prompt)) {
    return params.prompt
      .filter((block) => block && block.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join("\n");
  }
  return "";
}

async function runCodex() {
  if (argv.includes("--version")) {
    if (mode === "init-fail") {
      process.stderr.write("codex broken binary\n");
      process.exit(2);
    }
    process.stdout.write("codex-cli 0.172.0-matrix\n");
    process.exit(0);
  }
  if (argv.includes("--help")) {
    process.stdout.write("Usage: codex exec --json --skip-git-repo-check --sandbox <mode> -C <dir> [resume <id>] -\n");
    process.exit(0);
  }

  let prompt = "";
  for await (const chunk of process.stdin) {
    prompt += chunk.toString("utf8");
  }

  const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
  const resumeIdx = argv.indexOf("resume");
  const resumedId = resumeIdx !== -1 && argv[resumeIdx + 1] ? argv[resumeIdx + 1] : null;
  const state = readState();

  if (mode === "auth-required") {
    send({ type: "thread.started", thread_id: resumedId ?? "thread-auth-1" });
    send({ type: "turn.started" });
    send({ type: "turn.failed", error: { message: "401 Unauthorized: login required" } });
    process.exit(1);
  }

  const isCancel = /1200-word essay/i.test(prompt);
  if (isCancel) {
    send({ type: "thread.started", thread_id: "thread-cancel-1" });
    send({ type: "turn.started" });
    send({ type: "item.updated", item: { id: "c1", type: "agent_message", text: "Chapter 1: " } });
    if (mode === "cancel-unconfirmed") {
      send({ type: "item.completed", item: { id: "c1", type: "agent_message", text: "Finished immediately" } });
      send({ type: "turn.completed", usage: { input_tokens: 2, output_tokens: 2 } });
      process.exit(0);
    }
    process.on("SIGTERM", () => process.exit(143));
    setTimeout(() => process.exit(0), 20000);
    return;
  }

  const createNonce = extractMatch(prompt, /matrix_create_[a-f0-9]+/);
  const followNonce = extractMatch(prompt, /matrix_follow_[a-f0-9]+/);
  const restoreNonce = extractMatch(prompt, /matrix_restore_[a-f0-9]+/);
  const memToken = extractMatch(prompt, /matrix_mem_[a-f0-9]+/);

  let threadId = resumedId ?? `thread-matrix-${Object.keys(state.sessions).length + 1}`;
  if (resumedId && mode === "session-swap") {
    threadId = "thread-swapped-" + (state.turns + 1);
  }

  state.turns += 1;
  if (memToken) {
    state.sessions[threadId] = memToken;
  }
  writeState(state);

  send({ type: "thread.started", thread_id: threadId });
  send({ type: "turn.started" });

  if (mode === "empty-output") {
    send({ type: "turn.completed", usage: { input_tokens: 2, output_tokens: 0 } });
    process.exit(0);
  }

  if (restoreNonce && mode === "restore-fail") {
    send({ type: "turn.failed", error: { message: "failed to restore codex thread" } });
    process.exit(1);
  }

  const recalled = state.sessions[resumedId ?? threadId] ?? "";
  let reply = "ok";
  if (createNonce && memToken) reply = `${createNonce} ${memToken}`;
  else if (createNonce) reply = createNonce;
  else if (followNonce) reply = mode === "forget-memory" ? followNonce : `${followNonce} ${recalled}`;
  else if (restoreNonce) reply = `${restoreNonce} ${recalled}`;

  send({ type: "item.completed", item: { id: "m-" + state.turns, type: "agent_message", text: reply } });
  send({ type: "turn.completed", usage: { input_tokens: 4, output_tokens: 2 } });
  process.exit(0);
}

function runAcp() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
  let activePrompt = null;
  let pendingPermission = null;
  let permReqId = 100;

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    // Response to our outgoing session/request_permission
    if (msg.id !== undefined && msg.method === undefined && pendingPermission && msg.id === pendingPermission.reqId) {
      const current = pendingPermission;
      pendingPermission = null;
      if (mode === "permission-timeout") {
        // Deliberately hang after receiving permission response so matrix detects timeout.
        return;
      }
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: current.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "acp-matrix-ok" }
          }
        }
      });
      send({ jsonrpc: "2.0", id: current.promptId, result: { stopReason: "end_turn" } });
      return;
    }

    if (msg.method === "initialize") {
      if (mode === "init-fail") {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "initialize boom" } });
        return;
      }
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: "matrix-fake-acp", version: "1.0.0" },
          agentCapabilities: { loadSession: true },
          authMethods: []
        }
      });
      return;
    }

    if (msg.method === "session/new") {
      if (mode === "auth-required") {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Authentication required" } });
        return;
      }
      const state = readState();
      const sessionId = `acp-sess-${Object.keys(state.sessions).length + 1}`;
      state.sessions[sessionId] = state.sessions[sessionId] ?? null;
      writeState(state);
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId } });
      return;
    }

    if (msg.method === "session/load") {
      const sessionId = msg.params?.sessionId;
      const state = readState();
      if (mode === "restore-fail" && state.turns >= 2) {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "session/load unavailable after restart" } });
        return;
      }
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId } });
      return;
    }

    if (msg.method === "session/cancel") {
      if (activePrompt) {
        clearTimeout(activePrompt.timer);
        const promptId = activePrompt.id;
        activePrompt = null;
        if (mode === "cancel-unconfirmed") {
          // Deliberately ignore cancel semantics and respond with end_turn instead of cancelled.
          send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
        } else {
          send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "cancelled" } });
        }
      }
      return;
    }

    if (msg.method === "session/prompt") {
      const sessionId = msg.params?.sessionId;
      const text = promptTextOf(msg.params);
      const state = readState();
      state.turns += 1;

      if (/1200-word essay/i.test(text)) {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Chapter 1: " } }
          }
        });
        const timer = setTimeout(() => {
          activePrompt = null;
          send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        }, 15000);
        activePrompt = { id: msg.id, timer };
        return;
      }

      if (/acp-matrix-ok/i.test(text)) {
        if (mode === "pass-no-permission") {
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "acp-matrix-ok" } }
            }
          });
          send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
          return;
        }
        const reqId = ++permReqId;
        pendingPermission = { reqId, promptId: msg.id, sessionId };
        send({
          jsonrpc: "2.0",
          id: reqId,
          method: "session/request_permission",
          params: {
            sessionId,
            toolCall: {
              toolCallId: "tc-perm-1",
              kind: "execute",
              title: "echo acp-matrix-ok",
              status: "pending"
            },
            options: [
              { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
              { optionId: "reject-once", name: "Reject once", kind: "reject_once" }
            ]
          }
        });
        return;
      }

      const createNonce = extractMatch(text, /matrix_create_[a-f0-9]+/);
      const followNonce = extractMatch(text, /matrix_follow_[a-f0-9]+/);
      const restoreNonce = extractMatch(text, /matrix_restore_[a-f0-9]+/);
      const memToken = extractMatch(text, /matrix_mem_[a-f0-9]+/);

      if (memToken) {
        state.sessions[sessionId] = memToken;
      }
      writeState(state);

      if (mode === "empty-output") {
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        return;
      }

      const recalled = state.sessions[sessionId] ?? "";
      let reply = "ok";
      if (createNonce && memToken) reply = `${createNonce} ${memToken}`;
      else if (followNonce) reply = mode === "forget-memory" ? followNonce : `${followNonce} ${recalled}`;
      else if (restoreNonce) reply = `${restoreNonce} ${recalled}`;

      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } }
        }
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
  });
}

if (driver === "codex") {
  await runCodex();
} else {
  runAcp();
}
