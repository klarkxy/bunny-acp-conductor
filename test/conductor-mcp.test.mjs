import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { waitFor } from "./fixtures/acp-test-helpers.mjs";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const FAKE_AGENT = path.join(ROOT, "test", "fixtures", "fake-acp-agent.mjs");
const TERMINAL = new Set(["completed", "cancelled", "failed", "interrupted", "unknown"]);

function startServer({ dataDir }) {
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
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      lines.push(line);
      for (const waiter of [...waiters]) {
        if (waiter.predicate(line)) {
          waiters.splice(waiters.indexOf(waiter), 1);
          waiter.resolve(JSON.parse(line));
        }
      }
      newline = buffer.indexOf("\n");
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const send = (message) => child.stdin.write(JSON.stringify(message) + "\n");
  const waitForId = (id, timeoutMs = 15000) => new Promise((resolve, reject) => {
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
    waiters.push(waiter);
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
  });
  const stop = async () => {
    const exited = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error("Server did not exit after stdin closed; stderr: " + stderr));
      }, 6000);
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

function setup(t, prefix) {
  const root = fs.mkdtempSync(path.join(process.env.TEMP || process.env.TMP || "/tmp", prefix));
  const workspace = path.join(root, "workspace");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  t.after(() => {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // Temporary test directory cleanup is best effort.
    }
  });
  return { root, workspace, dataDir };
}

function readTaskDocument(dataDir, taskId) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dataDir, "tasks", taskId + ".json"), "utf8"));
  } catch {
    return null;
  }
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === "EPERM");
  }
}

async function initialize(server) {
  server.send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "0" } }
  });
  const response = await server.waitForId(1);
  assert.equal(response.result.serverInfo.name, "bunny-acp-conductor");
}

test("stdio MCP server dispatches, follows up and inspects a v2 task through the conductor runtime", async (t) => {
  const { workspace, dataDir } = setup(t, "bac-conductor-mcp-v2-");
  const server = startServer({ dataDir });
  t.after(() => {
    if (server.child.exitCode === null) server.child.kill();
  });
  await initialize(server);

  server.send({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "acp_dispatch",
      arguments: {
        command: process.execPath,
        args: [FAKE_AGENT, "--scenario", "normal"],
        cwd: workspace,
        prompt: "hello via mcp",
        metadata: { bunny_item_id: "item-mcp", bunny_task_id: "task-mcp" },
        wait_ms: 10000
      }
    }
  });
  const createdResponse = await server.waitForId(2);
  assert.equal(createdResponse.result.isError, false, JSON.stringify(createdResponse));
  const created = createdResponse.result.structuredContent;
  assert.equal(created.ok, true);
  assert.equal(created.state, "completed");
  assert.equal(created.stop_reason, "end_turn");
  assert.ok(created.output_text.includes("hello from fake agent"), created.output_text);
  assert.equal(typeof created.external_session_id, "string");

  server.send({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {
      name: "acp_dispatch",
      arguments: {
        task_id: created.task_id,
        prompt: "follow via mcp",
        metadata: { bunny_item_id: "item-mcp-2" },
        wait_ms: 10000
      }
    }
  });
  const followedResponse = await server.waitForId(3);
  assert.equal(followedResponse.result.isError, false, JSON.stringify(followedResponse));
  const followed = followedResponse.result.structuredContent;
  assert.equal(followed.ok, true);
  assert.equal(followed.task_id, created.task_id);
  assert.equal(followed.state, "completed");
  assert.equal(followed.external_session_id, created.external_session_id);
  assert.notEqual(followed.turn_id, created.turn_id);

  server.send({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: {
      name: "acp_inspect",
      arguments: { task_id: created.task_id, include_events: true, after_cursor: 0, limit: 100 }
    }
  });
  const inspectedResponse = await server.waitForId(4);
  assert.equal(inspectedResponse.result.isError, false, JSON.stringify(inspectedResponse));
  const inspected = inspectedResponse.result.structuredContent;
  assert.equal(inspected.ok, true);
  assert.equal(inspected.task.task_id, created.task_id);
  assert.equal(inspected.task.state, "completed");
  assert.equal(inspected.task.metadata.bunny_item_id, "item-mcp-2");
  assert.equal(inspected.task.metadata.bunny_task_id, "task-mcp");
  assert.equal(inspected.task.turns.length, 2);
  assert.deepEqual(inspected.task.turns.map((turn) => turn.turn_index), [1, 2]);
  assert.equal(inspected.result.final, true);
  assert.equal(inspected.result.stop_reason, "end_turn");
  assert.ok(inspected.result.output_text.includes("hello from fake agent"));
  assert.ok(inspected.events.events.length >= 2);
  assert.ok(inspected.events.events.some((event) => event.kind === "agent_message_chunk"));
  assert.ok(inspected.events.events.some((event) => event.kind === "end_turn"));

  server.send({
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { name: "acp_inspect", arguments: { list_history: true, limit: 10 } }
  });
  const historyResponse = await server.waitForId(5);
  assert.equal(historyResponse.result.isError, false, JSON.stringify(historyResponse));
  const history = historyResponse.result.structuredContent;
  assert.equal(history.ok, true);
  assert.ok(history.tasks.some((task) => task.task_id === created.task_id && task.state === "completed"));

  server.send({
    jsonrpc: "2.0",
    id: 6,
    method: "tools/call",
    params: { name: "acp_cancel", arguments: { task_id: created.task_id, reason: "already done" } }
  });
  const cancelResponse = await server.waitForId(6);
  assert.equal(cancelResponse.result.isError, false, JSON.stringify(cancelResponse));
  const cancel = cancelResponse.result.structuredContent;
  assert.equal(cancel.ok, true);
  assert.equal(cancel.accepted, false);
  assert.equal(cancel.already_terminal, true);
  assert.equal(cancel.state, "completed");

  const exitCode = await server.stop();
  assert.equal(exitCode, 0, server.getStderr());

  const taskDocument = readTaskDocument(dataDir, created.task_id);
  assert.ok(taskDocument);
  assert.equal(taskDocument.schema_version, 2);
  assert.equal(taskDocument.lifecycle_state, "completed");
  assert.equal(taskDocument.active_child, null);
  assert.equal(taskDocument.turns.length, 2);
  assert.equal(taskDocument.metadata.bunny_item_id, "item-mcp-2");
  assert.equal(taskDocument.metadata.bunny_task_id, "task-mcp");
  assert.equal(taskDocument.metadata.idempotency_key, undefined);
});

test("stdio close during an active v2 turn reaps the child and exits promptly", async (t) => {
  const { workspace, dataDir } = setup(t, "bac-conductor-mcp-close-");
  const server = startServer({ dataDir });
  t.after(() => {
    if (server.child.exitCode === null) server.child.kill();
  });
  await initialize(server);

  server.send({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "acp_dispatch",
      arguments: {
        command: process.execPath,
        args: [FAKE_AGENT, "--scenario", "slow-prompt", "--delay-ms", "60000"],
        cwd: workspace,
        prompt: "in-flight close",
        wait_ms: 150
      }
    }
  });
  const startedResponse = await server.waitForId(2);
  assert.equal(startedResponse.result.isError, false, JSON.stringify(startedResponse));
  const started = startedResponse.result.structuredContent;
  assert.equal(started.ok, true);
  assert.equal(started.state, "running");

  server.send({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "acp_inspect", arguments: { task_id: started.task_id } }
  });
  const activeResponse = await server.waitForId(3);
  const active = activeResponse.result.structuredContent;
  assert.ok(active.task.active_child, "running task should expose active_child");
  const pid = active.task.active_child.pid;
  assert.equal(isProcessAlive(pid), true);

  const closeStarted = Date.now();
  const exitCode = await server.stop();
  const elapsed = Date.now() - closeStarted;
  assert.equal(exitCode, 0, server.getStderr());
  assert.ok(elapsed < 4000, "server took " + elapsed + " ms to exit");

  const deadline = Date.now() + 4000;
  while (Date.now() < deadline && isProcessAlive(pid)) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(isProcessAlive(pid), false, "active child should be reaped after server close");

  const taskDocument = readTaskDocument(dataDir, started.task_id);
  assert.ok(taskDocument);
  assert.equal(TERMINAL.has(taskDocument.lifecycle_state), true, "unexpected close state " + taskDocument.lifecycle_state);
  assert.equal(taskDocument.active_child, null);
  assert.equal(taskDocument.active_turn_id, null);
});

test("stdio MCP server exposes acp_cancel with asynchronous cancellation and idempotent terminal repeat", async (t) => {
  const { workspace, dataDir } = setup(t, "bac-conductor-mcp-cancel-");
  const server = startServer({ dataDir });
  t.after(() => {
    if (server.child.exitCode === null) server.child.kill();
  });
  await initialize(server);

  server.send({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "acp_dispatch",
      arguments: {
        command: process.execPath,
        args: [FAKE_AGENT, "--scenario", "cancel-responsive"],
        cwd: workspace,
        prompt: "cancel me via mcp",
        wait_ms: 150
      }
    }
  });
  const startedResponse = await server.waitForId(2);
  assert.equal(startedResponse.result.isError, false, JSON.stringify(startedResponse));
  const started = startedResponse.result.structuredContent;
  assert.equal(started.ok, true);
  assert.equal(started.state, "running");

  let nextId = 3;
  await waitFor(async () => {
    const id = nextId++;
    server.send({
      jsonrpc: "2.0", id, method: "tools/call",
      params: { name: "acp_inspect", arguments: { task_id: started.task_id, include_events: true, after_cursor: 0 } }
    });
    const response = await server.waitForId(id);
    assert.equal(response.result.isError, false, JSON.stringify(response));
    const snapshot = response.result.structuredContent;
    assert.ok(!TERMINAL.has(snapshot.task.state), JSON.stringify(snapshot));
    if (!snapshot.events.events.some(event => event.kind === "tool_call")) return false;
    assert.equal(snapshot.task.state, "running");
    return true;
  }, { timeoutMs: 10000, description: "cancel-responsive prompt tool call" });

  const cancelId = nextId++;
  server.send({
    jsonrpc: "2.0",
    id: cancelId,
    method: "tools/call",
    params: { name: "acp_cancel", arguments: { task_id: started.task_id, reason: "mcp cancel" } }
  });
  const cancelResponse = await server.waitForId(cancelId);
  assert.equal(cancelResponse.result.isError, false, JSON.stringify(cancelResponse));
  const cancel = cancelResponse.result.structuredContent;
  assert.equal(cancel.ok, true);
  assert.equal(cancel.accepted, true);
  assert.equal(cancel.already_terminal, false);
  assert.equal(cancel.state, "cancelling");

  let terminal = null;
  const deadline = Date.now() + 9000;
  while (Date.now() < deadline) {
    const inspectId = nextId;
    nextId += 1;
    server.send({
      jsonrpc: "2.0",
      id: inspectId,
      method: "tools/call",
      params: { name: "acp_inspect", arguments: { task_id: started.task_id, wait_ms: 500, include_result: true } }
    });
    const inspectedResponse = await server.waitForId(inspectId);
    assert.equal(inspectedResponse.result.isError, false, JSON.stringify(inspectedResponse));
    const inspected = inspectedResponse.result.structuredContent;
    assert.equal(inspected.ok, true);
    assert.notEqual(inspected.task.state, "running");
    if (TERMINAL.has(inspected.task.state)) {
      terminal = inspected;
      break;
    }
  }
  assert.ok(terminal, "task did not reach a terminal cancel state");
  assert.equal(terminal.task.state, "cancelled");
  assert.equal(terminal.result.final, true);
  assert.equal(terminal.result.stop_reason, "cancelled");
  assert.equal(terminal.result.diagnostics.forced_cancel, false, JSON.stringify(terminal));
  assert.deepEqual(terminal.pending_permissions, []);

  const repeatId = nextId;
  server.send({
    jsonrpc: "2.0",
    id: repeatId,
    method: "tools/call",
    params: { name: "acp_cancel", arguments: { task_id: started.task_id } }
  });
  const repeatResponse = await server.waitForId(repeatId);
  assert.equal(repeatResponse.result.isError, false, JSON.stringify(repeatResponse));
  const repeat = repeatResponse.result.structuredContent;
  assert.equal(repeat.ok, true);
  assert.equal(repeat.accepted, false);
  assert.equal(repeat.already_terminal, true);
  assert.equal(repeat.state, "cancelled");

  const exitCode = await server.stop();
  assert.equal(exitCode, 0, server.getStderr());
  const taskDocument = readTaskDocument(dataDir, started.task_id);
  assert.equal(taskDocument.lifecycle_state, "cancelled");
  assert.equal(taskDocument.active_child, null);
  assert.equal(taskDocument.turns[0].state, "cancelled");
  assert.equal(taskDocument.turns[0].diagnostics.forced_cancel, false);
});
