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

function readStateTask(dataDir, taskId) {
  try {
    const state = JSON.parse(fs.readFileSync(path.join(dataDir, "store", "state.json"), "utf8"));
    return state.tasks?.[taskId] ?? null;
  } catch {
    return null;
  }
}

function readStateTurn(dataDir, turnId) {
  try {
    const state = JSON.parse(fs.readFileSync(path.join(dataDir, "store", "state.json"), "utf8"));
    return state.turns?.[turnId] ?? null;
  } catch {
    return null;
  }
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

  const exitCode = await server.stop();
  assert.equal(exitCode, 0, server.getStderr());
  const messages = readTrace(trace);
  assert.equal(messages.filter((message) => message.method === "session/new").length, 1);
  assert.equal(messages.filter((message) => message.method === "session/prompt").length, 2);

  const state = JSON.parse(fs.readFileSync(path.join(dataDir, "store", "state.json"), "utf8"));
  assert.equal(Object.keys(state.tasks).length, 1);
  assert.equal(Object.keys(state.turns).length, 2);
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

  const state = JSON.parse(fs.readFileSync(path.join(dataDir, "store", "state.json"), "utf8"));
  assert.equal(state.tasks[created.task_id].status, "failed");
  const turns = Object.values(state.turns)
    .filter((turn) => turn.task_id === created.task_id)
    .sort((a, b) => a.seq - b.seq);
  assert.equal(turns.length, 2);
  assert.equal(turns[1].phase, "failed");
  assert.equal(turns[1].prompt_delivered, false);
  assert.equal(readTrace(trace).filter((message) => message.method === "session/prompt").length, 1);
});
