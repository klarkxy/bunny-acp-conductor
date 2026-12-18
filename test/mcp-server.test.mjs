import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

function createServerProcess(envOverrides = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bac-mcp-"));
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: ROOT,
    env: { ...process.env, BUNNY_ACP_DATA_DIR: dataDir, ...envOverrides },
    stdio: ["pipe", "pipe", "pipe"]
  });
  child.once("exit", () => {
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      // Temporary test directory cleanup is best effort.
    }
  });
  let buffer = "";
  let stderr = "";
  const lines = [];
  const waiters = [];
  let fatal = null;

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
  child.on("error", (error) => {
    fatal = error;
  });

  function send(message) {
    child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  function waitFor(predicate, timeoutMs = 5000) {
    const existing = lines.find((line) => predicate(line));
    if (existing !== undefined) return Promise.resolve(JSON.parse(existing));
    if (fatal) return Promise.reject(fatal);
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve };
      waiters.push(waiter);
      const timer = setTimeout(() => {
        const index = waiters.indexOf(waiter);
        if (index !== -1) waiters.splice(index, 1);
        reject(new Error(`Timed out waiting for response. stdout lines: ${lines.join(" | ")}; stderr: ${stderr}`));
      }, timeoutMs);
      const originalResolve = waiter.resolve;
      waiter.resolve = (value) => {
        clearTimeout(timer);
        originalResolve(value);
      };
    });
  }

  function waitForId(id) {
    return waitFor((line) => {
      try {
        const message = JSON.parse(line);
        return Object.prototype.hasOwnProperty.call(message, "id") && message.id === id;
      } catch {
        return false;
      }
    });
  }

  async function stop() {
    child.stdin.end();
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error("Server did not exit after stdin closed"));
      }, 5000);
      child.once("exit", (exitCode) => {
        clearTimeout(timer);
        resolve(exitCode);
      });
    });
    return { code, stderr, lines };
  }

  return { child, dataDir, send, waitFor, waitForId, stop, getStderr: () => stderr, getLines: () => lines };
}

test("stdio MCP server performs initialize, tools/list and structured tools/call results", async (t) => {
  const server = createServerProcess();
  t.after(async () => {
    if (server.child.exitCode === null) {
      server.child.kill();
    }
  });

  server.send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "test-client", version: "0.0.0" }
    }
  });
  const init = await server.waitForId(1);
  assert.equal(init.result.protocolVersion, "2025-11-25");
  assert.equal(init.result.serverInfo.name, "bunny-acp-conductor");
  assert.equal(init.result.serverInfo.version, "0.1.0");
  assert.equal(typeof init.result.capabilities.tools, "object");

  server.send({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
  server.send({ jsonrpc: "2.0", id: 2, method: "ping" });
  const ping = await server.waitForId(2);
  assert.deepEqual(ping.result, {});

  server.send({ jsonrpc: "2.0", id: 3, method: "tools/list" });
  const listed = await server.waitForId(3);
  assert.deepEqual(
    listed.result.tools.map((tool) => tool.name),
    [
      "acp_list_agents",
      "acp_create_task",
      "acp_follow_up",
      "acp_get_status",
      "acp_wait",
      "acp_list_events",
      "acp_get_result",
      "acp_get_transcript",
      "acp_cancel_task"
    ]
  );
  for (const tool of listed.result.tools) {
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(tool.inputSchema.additionalProperties, false);
  }

  server.send({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "acp_list_agents", arguments: {} }
  });
  const notImplemented = await server.waitForId(4);
  assert.equal(notImplemented.result.isError, true);
  assert.deepEqual(notImplemented.result.structuredContent, {
    ok: false,
    error: {
      code: "not_implemented",
      message: "Tool acp_list_agents is defined but its business handler is not implemented yet.",
      retryable: false,
      details: { tool: "acp_list_agents" }
    }
  });
  assert.equal(notImplemented.result.content[0].type, "text");
  assert.deepEqual(JSON.parse(notImplemented.result.content[0].text), notImplemented.result.structuredContent);

  server.send({
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { name: "acp_create_task", arguments: {} }
  });
  const invalid = await server.waitForId(5);
  assert.equal(invalid.result.isError, true);
  const invalidPayload = invalid.result.structuredContent;
  assert.equal(invalidPayload.ok, false);
  assert.equal(invalidPayload.error.code, "invalid_params");
  assert.equal(invalidPayload.error.retryable, false);
  assert.ok(Array.isArray(invalidPayload.error.details.errors));
  assert.ok(invalidPayload.error.details.errors.length >= 6);

  server.send({
    jsonrpc: "2.0",
    id: 6,
    method: "tools/call",
    params: { name: "acp_list_events", arguments: { task_id: "task-1", limit: 10 } }
  });
  const validCall = await server.waitForId(6);
  assert.equal(validCall.result.isError, true);
  assert.equal(validCall.result.structuredContent.error.code, "task_not_found");
  assert.equal(validCall.result.structuredContent.error.retryable, false);
  assert.equal(validCall.result.structuredContent.error.details.task_id, "task-1");

  server.send({
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: { name: "acp_unknown", arguments: {} }
  });
  const unknownTool = await server.waitForId(7);
  assert.equal(unknownTool.result.isError, true);
  assert.equal(unknownTool.result.structuredContent.error.code, "invalid_params");
  assert.deepEqual(unknownTool.result.structuredContent.error.details, { tool: "acp_unknown" });

  server.send({ jsonrpc: "2.0", id: 8, method: "unknown/method" });
  const unknownMethod = await server.waitForId(8);
  assert.equal(unknownMethod.error.code, -32601);

  server.send({
    jsonrpc: "2.0",
    id: 9,
    method: "tools/call",
    params: { name: "acp_wait", arguments: { task_id: "task-1", timeout_ms: 30001 } }
  });
  const rangeError = await server.waitForId(9);
  assert.equal(rangeError.result.structuredContent.error.code, "invalid_params");

  const stopped = await server.stop();
  assert.equal(stopped.code, 0);
  for (const line of stopped.lines) {
    assert.doesNotThrow(() => JSON.parse(line), `stdout line must be JSON: ${line}`);
  }
  const logLines = stopped.stderr.trim().split(/\r?\n/).filter(Boolean);
  assert.ok(logLines.some((line) => {
    const record = JSON.parse(line);
    return record.event === "server_started" && record.level === "info";
  }));
});

test("stdio MCP server returns JSON-RPC errors for malformed input and pre-initialize requests", async (t) => {
  const server = createServerProcess();
  t.after(async () => {
    if (server.child.exitCode === null) {
      server.child.kill();
    }
  });

  server.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const notInitialized = await server.waitForId(1);
  assert.equal(notInitialized.error.code, -32002);

  server.child.stdin.write("{invalid json\n");
  const parseError = await server.waitFor((line) => {
    try {
      const message = JSON.parse(line);
      return message.error && message.error.code === -32700;
    } catch {
      return false;
    }
  });
  assert.equal(parseError.id, null);
  assert.equal(parseError.error.code, -32700);

  server.send({ jsonrpc: "1.0", id: 2, method: "ping" });
  const invalidRequest = await server.waitFor((line) => {
    try {
      const message = JSON.parse(line);
      return message.error && message.error.code === -32600;
    } catch {
      return false;
    }
  });
  assert.equal(invalidRequest.id, null);

  server.send({
    jsonrpc: "2.0",
    id: 3,
    method: "initialize",
    params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } }
  });
  const init = await server.waitForId(3);
  assert.equal(init.result.protocolVersion, "2024-11-05");

  server.send({
    jsonrpc: "2.0",
    id: 4,
    method: "initialize",
    params: { protocolVersion: "2025-11-25" }
  });
  const duplicateInit = await server.waitForId(4);
  assert.equal(duplicateInit.error.code, -32600);

  const stopped = await server.stop();
  assert.equal(stopped.code, 0);
});

test("stdio MCP server negotiates its latest protocol version when the requested version is unknown", async (t) => {
  const server = createServerProcess();
  t.after(async () => {
    if (server.child.exitCode === null) {
      server.child.kill();
    }
  });

  server.send({
    jsonrpc: "2.0",
    id: "init-1",
    method: "initialize",
    params: { protocolVersion: "1999-01-01", capabilities: {}, clientInfo: { name: "test", version: "1" } }
  });
  const init = await server.waitForId("init-1");
  assert.equal(init.result.protocolVersion, "2025-11-25");

  const stopped = await server.stop();
  assert.equal(stopped.code, 0);
});

test("stdio tools/call enforces 128-character bunny identifier limits before handler dispatch", async (t) => {
  const server = createServerProcess();
  t.after(async () => {
    if (server.child.exitCode === null) {
      server.child.kill();
    }
  });
  fs.writeFileSync(
    path.join(server.dataDir, "config.json"),
    JSON.stringify({ schemaVersion: 1, settings: {}, profiles: [] }),
    "utf8"
  );

  server.send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "test-client", version: "0.0.0" }
    }
  });
  await server.waitForId(1);
  server.send({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });

  const baseArgs = {
    bunny_item_id: "i".repeat(128),
    bunny_task_id: "t".repeat(128),
    agent_profile_id: "example-agent",
    cwd: "/absolute/path/to/workspace",
    prompt: [{ type: "text", text: "Implement the change." }],
    idempotency_key: "create-boundary-1"
  };

  server.send({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "acp_create_task", arguments: baseArgs }
  });
  const accepted = await server.waitForId(2);
  assert.equal(accepted.result.isError, true);
  assert.equal(accepted.result.structuredContent.error.code, "profile_not_found");

  const cases = [
    [3, "bunny_item_id", "i".repeat(129)],
    [4, "bunny_task_id", "t".repeat(129)]
  ];
  for (const [id, field, value] of cases) {
    server.send({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "acp_create_task", arguments: { ...baseArgs, [field]: value } }
    });
    const response = await server.waitForId(id);
    assert.equal(response.result.isError, true);
    const payload = response.result.structuredContent;
    assert.equal(payload.ok, false);
    assert.equal(payload.error.code, "invalid_params");
    assert.equal(payload.error.retryable, false);
    assert.ok(payload.error.details.errors.some((error) => error.path === "$." + field));
  }

  const stopped = await server.stop();
  assert.equal(stopped.code, 0);
});
