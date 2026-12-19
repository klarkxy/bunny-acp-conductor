import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  createTempDir,
  removeTempDir,
  makeFakeProfile,
  readTrace,
  waitFor
} from "./fixtures/acp-test-helpers.mjs";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

function startServer({ dataDir, onStderr = null }) {
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: ROOT,
    env: { ...process.env, BUNNY_ACP_DATA_DIR: dataDir },
    stdio: ["pipe", "pipe", "pipe"]
  });
  let buffer = "";
  let stderr = "";
  const lines = [];
  const waiters = [];
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line !== "") {
        lines.push(line);
        for (const waiter of [...waiters]) {
          if (waiter.predicate(line)) {
            waiters.splice(waiters.indexOf(waiter), 1);
            waiter.resolve(JSON.parse(line));
          }
        }
      }
      newline = buffer.indexOf("\n");
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
    if (onStderr) onStderr(chunk);
  });
  const send = (message) => child.stdin.write(JSON.stringify(message) + "\n");
  const waitForId = (id, timeoutMs = 10000) => new Promise((resolve, reject) => {
    const existing = lines.find((line) => {
      try {
        const parsed = JSON.parse(line);
        return parsed.id === id;
      } catch {
        return false;
      }
    });
    if (existing !== undefined) {
      resolve(JSON.parse(existing));
      return;
    }
    const waiter = {
      predicate: (line) => {
        try {
          return JSON.parse(line).id === id;
        } catch {
          return false;
        }
      },
      resolve
    };
    const timer = setTimeout(() => {
      const index = waiters.indexOf(waiter);
      if (index !== -1) waiters.splice(index, 1);
      reject(new Error("Timed out waiting for id " + id + "; stdout: " + lines.join(" | ") + "; stderr: " + stderr));
    }, timeoutMs);
    const originalResolve = waiter.resolve;
    waiter.resolve = (value) => {
      clearTimeout(timer);
      originalResolve(value);
    };
    waiters.push(waiter);
  });
  const stop = async () => {
    const exited = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error("Server did not exit after stdin closed; stderr: " + stderr));
      }, 5000);
      child.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    child.stdin.end();
    return exited;
  };
  return { child, send, waitForId, stop, getStderr: () => stderr };
}

function readTaskDocument(dataDir, taskId) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dataDir, "tasks", `${taskId}.json`), "utf8"));
  } catch {
    return null;
  }
}

function deriveTurnPromptDelivered(turn) {
  const diagnostics = turn.diagnostics;
  if (diagnostics && [false, true, "unknown"].includes(diagnostics.prompt_delivered)) {
    return diagnostics.prompt_delivered;
  }
  if (turn.state === "completed") return true;
  if (turn.state === "cancelled") return turn.forced_cancel === true ? "unknown" : true;
  if (turn.state === "failed") return true;
  if (turn.state === "unknown" || turn.state === "interrupted") return "unknown";
  return false;
}

function readStateTask(dataDir, taskId) {
  const document = readTaskDocument(dataDir, taskId);
  if (!document) return null;
  return { ...document, status: document.lifecycle_state };
}

function readStateTurn(dataDir, turnId) {
  let names = [];
  try {
    names = fs.readdirSync(path.join(dataDir, "tasks")).filter((name) => name.endsWith(".json"));
  } catch {
    return null;
  }
  for (const name of names) {
    const document = readTaskDocument(dataDir, name.slice(0, -".json".length));
    if (!document) continue;
    const turn = document.turns?.find((entry) => entry.turn_id === turnId);
    if (turn) {
      return { ...turn, phase: turn.state, prompt_delivered: deriveTurnPromptDelivered(turn) };
    }
  }
  return null;
}

test("stdio MCP server exposes acp_create_task and acp_follow_up through the conductor runtime", async (t) => {
  const root = createTempDir("bac-conductor-mcp-");
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const trace = path.join(root, "trace.jsonl");
  fs.writeFileSync(
    path.join(dataDir, "config.json"),
    JSON.stringify({
      schemaVersion: 1,
      profiles: [makeFakeProfile(workspace, {
        profileId: "fake-acp",
        scenario: "normal",
        trace,
        allowedCwdRoots: [workspace]
      })]
    }, null, 2),
    "utf8"
  );
  const server = startServer({ dataDir });
  t.after(async () => {
    if (server.child.exitCode === null) server.child.kill();
    removeTempDir(root);
  });

  server.send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "0" } }
  });
  await server.waitForId(1);

  server.send({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "acp_create_task",
      arguments: {
        bunny_item_id: "item-mcp",
        bunny_task_id: "task-mcp",
        agent_profile_id: "fake-acp",
        cwd: workspace,
        prompt: [{ type: "text", text: "hello via mcp" }],
        idempotency_key: "mcp-create"
      }
    }
  });
  const createdResponse = await server.waitForId(2);
  assert.equal(createdResponse.result.isError, false, JSON.stringify(createdResponse));
  const created = createdResponse.result.structuredContent;
  assert.equal(created.ok, true);
  assert.equal(created.external_session_id, "fake-session-1");
  assert.equal(created.status, "running");
  await waitFor(() => readStateTask(dataDir, created.task_id)?.status === "completed", {
    timeoutMs: 5000,
    description: "MCP-created task to complete"
  });

  server.send({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {
      name: "acp_follow_up",
      arguments: {
        task_id: created.task_id,
        prompt: [{ type: "text", text: "follow via mcp" }],
        idempotency_key: "mcp-follow"
      }
    }
  });
  const followedResponse = await server.waitForId(3);
  assert.equal(followedResponse.result.isError, false, JSON.stringify(followedResponse));
  const followed = followedResponse.result.structuredContent;
  assert.equal(followed.ok, true);
  assert.equal(followed.task_id, created.task_id);
  assert.equal(followed.external_session_id, created.external_session_id);
  assert.notEqual(followed.turn_id, created.turn_id);
  assert.equal(followed.status, "running");
  await waitFor(() => readStateTurn(dataDir, followed.turn_id)?.phase === "completed", {
    timeoutMs: 5000,
    description: "MCP-followed turn to complete"
  });

  server.send({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: {
      name: "acp_get_status",
      arguments: { task_id: created.task_id, bunny_item_id: "item-mcp", bunny_task_id: "task-mcp" }
    }
  });
  const statusResponse = await server.waitForId(4);
  assert.equal(statusResponse.result.isError, false, JSON.stringify(statusResponse));
  const status = statusResponse.result.structuredContent;
  assert.equal(status.ok, true);
  assert.equal(status.status, "completed");
  assert.equal(status.prompt_delivered, true);
  assert.equal(status.external_session_id, created.external_session_id);
  assert.equal(status.current_turn.turn_id, followed.turn_id);
  assert.equal(status.current_turn.phase, "completed");
  assert.equal(status.last_event_seq, 4);

  server.send({
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: {
      name: "acp_list_events",
      arguments: { task_id: created.task_id, after_cursor: 0, limit: 100 }
    }
  });
  const eventsResponse = await server.waitForId(5);
  assert.equal(eventsResponse.result.isError, false, JSON.stringify(eventsResponse));
  const eventsPayload = eventsResponse.result.structuredContent;
  assert.equal(eventsPayload.ok, true);
  assert.deepEqual(eventsPayload.events.map((event) => event.seq), [1, 2, 3, 4]);
  assert.deepEqual(eventsPayload.events.map((event) => event.type), [
    "agent_message_chunk",
    "tool_call",
    "agent_message_chunk",
    "tool_call"
  ]);
  assert.equal(eventsPayload.events[0].payload.content.text, "hello from fake agent");
  assert.equal(eventsPayload.events[2].turn_id, followed.turn_id);
  assert.equal(eventsPayload.next_cursor, 4);
  assert.equal(eventsPayload.has_more, false);
  assert.equal(eventsPayload.gap, false);

  server.send({
    jsonrpc: "2.0",
    id: 6,
    method: "tools/call",
    params: {
      name: "acp_list_events",
      arguments: { task_id: created.task_id, after_cursor: 2, limit: 10 }
    }
  });
  const pageResponse = await server.waitForId(6);
  assert.equal(pageResponse.result.isError, false, JSON.stringify(pageResponse));
  assert.deepEqual(pageResponse.result.structuredContent.events.map((event) => event.seq), [3, 4]);
  assert.equal(pageResponse.result.structuredContent.next_cursor, 4);

  server.send({
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: {
      name: "acp_wait",
      arguments: { task_id: created.task_id, after_cursor: 4, timeout_ms: 50 }
    }
  });
  const waitResponse = await server.waitForId(7);
  assert.equal(waitResponse.result.isError, false, JSON.stringify(waitResponse));
  const waitPayload = waitResponse.result.structuredContent;
  assert.equal(waitPayload.ok, true);
  assert.equal(waitPayload.timed_out, true);
  assert.equal(waitPayload.changed, false);
  assert.equal(waitPayload.cursor, 4);
  assert.equal(waitPayload.status, "completed");

  server.send({
    jsonrpc: "2.0",
    id: 9,
    method: "tools/call",
    params: {
      name: "acp_get_result",
      arguments: { task_id: created.task_id, max_chars: 5 }
    }
  });
  const resultResponse = await server.waitForId(9);
  assert.equal(resultResponse.result.isError, false, JSON.stringify(resultResponse));
  const resultPayload = resultResponse.result.structuredContent;
  assert.equal(resultPayload.ok, true);
  assert.equal(resultPayload.final, true);
  assert.equal(resultPayload.turn_id, followed.turn_id);
  assert.equal(resultPayload.status, "completed");
  assert.equal(resultPayload.stop_reason, "end_turn");
  assert.equal(resultPayload.output_text, "hello");
  assert.equal(resultPayload.has_more, true);
  assert.equal(resultPayload.next_cursor, "5");

  server.send({
    jsonrpc: "2.0",
    id: 10,
    method: "tools/call",
    params: {
      name: "acp_get_transcript",
      arguments: { task_id: created.task_id, limit: 2 }
    }
  });
  const transcriptResponse = await server.waitForId(10);
  assert.equal(transcriptResponse.result.isError, false, JSON.stringify(transcriptResponse));
  const transcriptPayload = transcriptResponse.result.structuredContent;
  assert.equal(transcriptPayload.ok, true);
  assert.equal(transcriptPayload.items.length, 2);
  assert.equal(transcriptPayload.items[0].seq, 1);
  assert.equal(transcriptPayload.has_more, true);
  assert.equal(transcriptPayload.next_cursor, "2");

  server.send({
    jsonrpc: "2.0",
    id: 8,
    method: "tools/call",
    params: {
      name: "acp_get_status",
      arguments: { task_id: created.task_id, bunny_item_id: "wrong-item" }
    }
  });
  const mismatchResponse = await server.waitForId(8);
  assert.equal(mismatchResponse.result.isError, true);
  assert.equal(mismatchResponse.result.structuredContent.error.code, "task_mapping_mismatch");

  const exitCode = await server.stop();
  assert.equal(exitCode, 0, server.getStderr());
  const messages = readTrace(trace);
  assert.equal(messages.filter((message) => message.method === "session/new").length, 1);
  assert.equal(messages.filter((message) => message.method === "session/prompt").length, 2);

  const taskFiles = fs.readdirSync(path.join(dataDir, "tasks")).filter((name) => name.endsWith(".json"));
  assert.equal(taskFiles.length, 1);
  const taskDocument = readTaskDocument(dataDir, created.task_id);
  assert.equal(taskDocument.turns.length, 2);
});

test("stdio close during an in-flight follow-up restore waits for the handler, reaps the child and exits promptly", async (t) => {
  const root = createTempDir("bac-conductor-mcp-close-");
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const trace = path.join(root, "trace.jsonl");
  const writeProfile = (overrides) => {
    fs.writeFileSync(
      path.join(dataDir, "config.json"),
      JSON.stringify({
        schemaVersion: 1,
        profiles: [makeFakeProfile(workspace, {
          profileId: "fake-acp",
          trace,
          allowedCwdRoots: [workspace],
          ...overrides
        })]
      }, null, 2),
      "utf8"
    );
  };
  writeProfile({ scenario: "exit-after-prompt-response" });
  const server = startServer({ dataDir });
  t.after(async () => {
    if (server.child.exitCode === null) server.child.kill();
    removeTempDir(root);
  });

  server.send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "0" } }
  });
  await server.waitForId(1);
  server.send({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "acp_create_task",
      arguments: {
        bunny_item_id: "item-mcp-close",
        bunny_task_id: "task-mcp-close",
        agent_profile_id: "fake-acp",
        cwd: workspace,
        prompt: [{ type: "text", text: "first turn" }],
        idempotency_key: "mcp-close-create"
      }
    }
  });
  const createdResponse = await server.waitForId(2);
  assert.equal(createdResponse.result.isError, false, JSON.stringify(createdResponse));
  const created = createdResponse.result.structuredContent;
  assert.equal(created.ok, true);
  await waitFor(() => readStateTask(dataDir, created.task_id)?.status === "completed", {
    timeoutMs: 5000,
    description: "MCP-created task to complete"
  });

  writeProfile({ scenario: "resume-no-response", setup_timeout_ms: 5000 });
  server.send({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {
      name: "acp_follow_up",
      arguments: {
        task_id: created.task_id,
        prompt: [{ type: "text", text: "pending restore" }],
        idempotency_key: "mcp-close-follow"
      }
    }
  });
  await waitFor(
    () => readTrace(trace).some((message) => message.method === "session/resume"),
    { timeoutMs: 3000, description: "resume request in flight" }
  );
  const closeStarted = Date.now();
  const exitCode = await server.stop();
  const elapsed = Date.now() - closeStarted;
  assert.equal(exitCode, 0, server.getStderr());
  assert.ok(elapsed < 2500, "server took " + elapsed + " ms to exit");

  const taskDocument = readTaskDocument(dataDir, created.task_id);
  assert.equal(taskDocument.lifecycle_state, "failed");
  const turns = taskDocument.turns.slice().sort((a, b) => a.turn_index - b.turn_index);
  assert.equal(turns.length, 2);
  assert.equal(turns[1].state, "failed");
  assert.equal(turns[1].diagnostics.prompt_delivered, false);
  assert.equal(readTrace(trace).filter((message) => message.method === "session/prompt").length, 1);
});

test("stdio MCP server exposes acp_cancel_task with asynchronous idempotent cancellation", async (t) => {
  const root = createTempDir("bac-conductor-mcp-cancel-");
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const trace = path.join(root, "trace.jsonl");
  fs.writeFileSync(
    path.join(dataDir, "config.json"),
    JSON.stringify({
      schemaVersion: 1,
      profiles: [makeFakeProfile(workspace, {
        profileId: "fake-acp",
        scenario: "cancel-ignored",
        trace,
        allowedCwdRoots: [workspace],
        cancel_grace_ms: 1000
      })]
    }, null, 2),
    "utf8"
  );
  const server = startServer({ dataDir });
  t.after(async () => {
    if (server.child.exitCode === null) server.child.kill();
    removeTempDir(root);
  });
  server.send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "0" } }
  });
  await server.waitForId(1);
  server.send({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "acp_create_task",
      arguments: {
        bunny_item_id: "item-mcp-cancel",
        bunny_task_id: "task-mcp-cancel",
        agent_profile_id: "fake-acp",
        cwd: workspace,
        prompt: [{ type: "text", text: "cancel me via mcp" }],
        idempotency_key: "mcp-cancel-create"
      }
    }
  });
  const createdResponse = await server.waitForId(2);
  assert.equal(createdResponse.result.isError, false, JSON.stringify(createdResponse));
  const created = createdResponse.result.structuredContent;
  assert.equal(created.ok, true);
  server.send({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {
      name: "acp_cancel_task",
      arguments: { task_id: created.task_id, reason: "mcp cancel" }
    }
  });
  const cancelResponse = await server.waitForId(3);
  assert.equal(cancelResponse.result.isError, false, JSON.stringify(cancelResponse));
  const cancel = cancelResponse.result.structuredContent;
  assert.equal(cancel.ok, true);
  assert.equal(cancel.accepted, true);
  assert.equal(cancel.status, "cancelling");
  assert.equal(cancel.already_terminal, false);
  await waitFor(() => readStateTask(dataDir, created.task_id)?.status === "cancelled", {
    timeoutMs: 6000,
    description: "MCP-cancelled task to reach cancelled"
  });
  const turn = readStateTurn(dataDir, created.turn_id);
  assert.equal(turn.phase, "cancelled");
  assert.equal(turn.forced_cancel, true);
  assert.equal(turn.prompt_delivered, "unknown");
  server.send({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: {
      name: "acp_cancel_task",
      arguments: { task_id: created.task_id }
    }
  });
  const repeatResponse = await server.waitForId(4);
  const repeat = repeatResponse.result.structuredContent;
  assert.equal(repeat.ok, true);
  assert.equal(repeat.accepted, false);
  assert.equal(repeat.already_terminal, true);
  assert.equal(repeat.status, "cancelled");
});
