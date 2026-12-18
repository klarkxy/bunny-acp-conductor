import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { JsonRpcTransport } from "../src/acp/jsonrpc.mjs";
import { AcpError } from "../src/acp/errors.mjs";
import { ALLOWED_LOG_FIELDS, createLogger } from "../src/log.mjs";
import { createLogCapture, sleep, waitFor } from "./fixtures/acp-test-helpers.mjs";

function createHarness(options = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const outputMessages = [];
  let outputBuffer = "";
  output.on("data", (chunk) => {
    outputBuffer += chunk.toString("utf8");
    let index = outputBuffer.indexOf("\n");
    while (index !== -1) {
      const line = outputBuffer.slice(0, index);
      outputBuffer = outputBuffer.slice(index + 1);
      if (line.length > 0) outputMessages.push(line);
      index = outputBuffer.indexOf("\n");
    }
  });
  const issues = [];
  const logs = createLogCapture();
  const logger = createLogger({
    stream: logs.stream,
    now: () => "2026-12-19T00:00:00.000Z",
    secrets: ["transport-secret-value"]
  });
  const transport = new JsonRpcTransport({
    input,
    output,
    requestTimeoutMs: 1000,
    secrets: ["transport-secret-value"],
    logger,
    onProtocolIssue: (issue) => issues.push(issue),
    ...options
  });
  return {
    transport,
    input,
    output,
    outputMessages,
    frames() {
      return outputMessages.map((line) => JSON.parse(line));
    },
    issues,
    logs
  };
}

function cleanupHarness(h) {
  try {
    h.transport.close();
  } catch {
    // Already closed.
  }
  h.input.destroy();
  h.output.destroy();
}

test("transport frames newline-delimited JSON and matches out-of-order responses across split chunks", async () => {
  const h = createHarness({ maxLineBytes: 4096 });
  try {
    const first = h.transport.request("initialize", { protocolVersion: 1 }, { phase: "initialize" });
    const second = h.transport.request("session/new", { cwd: "/example", mcpServers: [] });
    await waitFor(() => h.outputMessages.length === 2, { description: "two outgoing request frames" });
    for (const line of h.outputMessages) {
      assert.equal(line.includes("\n"), false);
      assert.equal(line.includes("\r"), false);
    }
    const frames = h.frames();
    assert.deepEqual(frames[0], {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: 1 }
    });
    assert.deepEqual(frames[1], {
      jsonrpc: "2.0",
      id: 2,
      method: "session/new",
      params: { cwd: "/example", mcpServers: [] }
    });
    assert.equal(h.transport.pendingCount, 2);

    h.input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, result: { sessionId: "s-1" } })}\r\n`);
    h.input.write('{"jsonrpc":"2.0","id":1,"res');
    h.input.write('ult":{"protocolVersion":1}}\n');
    assert.deepEqual(await second, { sessionId: "s-1" });
    assert.deepEqual(await first, { protocolVersion: 1 });
    assert.equal(h.transport.pendingCount, 0);
    assert.equal(h.issues.length, 0);
  } finally {
    cleanupHarness(h);
  }
});

test("transport sends notifications without ids and delivers incoming notifications", async () => {
  const notifications = [];
  const h = createHarness({
    onNotification: (method, params) => {
      notifications.push({ method, params });
    }
  });
  try {
    h.transport.notify("session/cancel", { sessionId: "s-1" });
    await waitFor(() => h.outputMessages.length === 1, { description: "cancel notification frame" });
    const [frame] = h.frames();
    assert.deepEqual(frame, {
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId: "s-1" }
    });
    assert.equal(Object.prototype.hasOwnProperty.call(frame, "id"), false);

    h.input.write(`${JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "s-1", update: { sessionUpdate: "agent_message_chunk" } }
    })}\n`);
    await waitFor(() => notifications.length === 1, { description: "routed notification" });
    assert.deepEqual(notifications[0], {
      method: "session/update",
      params: { sessionId: "s-1", update: { sessionUpdate: "agent_message_chunk" } }
    });
    assert.equal(h.issues.length, 0);
  } finally {
    cleanupHarness(h);
  }
});

test("transport reports unknown notifications once when no handler is installed", async () => {
  const h = createHarness();
  try {
    h.input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "x/unknown" })}\n`);
    h.input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "x/unknown" })}\n`);
    await sleep(20);
    assert.equal(h.issues.length, 1);
    assert.equal(h.issues[0].type, "unknown_notification");
    assert.equal(h.issues[0].detail, "x/unknown");
  } finally {
    cleanupHarness(h);
  }
});

test("transport maps request timeout to structured request_timeout and remains usable", async () => {
  const h = createHarness();
  try {
    await assert.rejects(
      h.transport.request("session/prompt", { sessionId: "s-1", prompt: [] }, { timeoutMs: 25, phase: "turn_running" }),
      (error) => {
        assert.ok(error instanceof AcpError);
        assert.equal(error.code, "request_timeout");
        assert.equal(error.retryable, false);
        assert.equal(error.details.method, "session/prompt");
        assert.equal(error.details.phase, "turn_running");
        assert.equal(error.details.timeout_ms, 25);
        assert.ok(Number.isInteger(error.details.request_id));
        return true;
      }
    );
    assert.equal(h.transport.pendingCount, 0);

    const next = h.transport.request("session/new", { cwd: "/example", mcpServers: [] }, { phase: "session_new" });
    await waitFor(() => h.frames().some((frame) => frame.id === 2), { description: "next request frame" });
    h.input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, result: { sessionId: "s-2" } })}\n`);
    assert.deepEqual(await next, { sessionId: "s-2" });
  } finally {
    cleanupHarness(h);
  }
});

test("transport request with timeoutMs null stays pending beyond a 30-second default timeout", async (t) => {
  const h = createHarness({ requestTimeoutMs: 30000 });
  try {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let settled = false;
    const pending = h.transport.request(
      "session/prompt",
      { sessionId: "s-1", prompt: [{ type: "text", text: "long turn" }] },
      { phase: "turn_running", timeoutMs: null }
    );
    pending.then(
      () => { settled = true; },
      () => { settled = true; }
    );
    t.mock.timers.tick(31000);
    await Promise.resolve();
    assert.equal(settled, false);
    assert.equal(h.transport.pendingCount, 1);
    h.input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { stopReason: "end_turn" } })}\n`);
    assert.deepEqual(await pending, { stopReason: "end_turn" });
    assert.equal(h.transport.pendingCount, 0);
  } finally {
    t.mock.timers.reset();
    cleanupHarness(h);
  }
});

test("transport maps JSON-RPC error responses into structured errors", async () => {
  const h = createHarness({ requestTimeoutMs: 1000 });
  try {
    const pending = h.transport.request("session/new", { cwd: "/example", mcpServers: [] }, { phase: "session_new" });
    await waitFor(() => h.outputMessages.length === 1, { description: "session/new frame" });
    h.input.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32000, message: "Authentication required" }
    })}\n`);
    await assert.rejects(pending, (error) => {
      assert.ok(error instanceof AcpError);
      assert.equal(error.code, "auth_required");
      assert.equal(error.details.phase, "session_new");
      assert.equal(error.details.method, "session/new");
      assert.equal(error.details.jsonrpc_code, -32000);
      return true;
    });
  } finally {
    cleanupHarness(h);
  }
});

test("transport records invalid JSON with bounded redacted diagnostics while keeping the connection alive", async () => {
  const h = createHarness({ requestTimeoutMs: 1000 });
  try {
    const pending = h.transport.request("initialize", { protocolVersion: 1 }, { phase: "initialize" });
    await waitFor(() => h.outputMessages.length === 1, { description: "initialize frame" });
    const invalidLine = `not-json transport-secret-value token=${"lineTokenSecret"} ${"y".repeat(400)}\n`;
    h.input.write(invalidLine);
    h.input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } })}\n`);
    assert.deepEqual(await pending, { protocolVersion: 1 });

    assert.equal(h.issues.length, 1);
    const issue = h.issues[0];
    assert.equal(issue.code, "protocol_error");
    assert.equal(issue.type, "invalid_json");
    assert.ok(issue.detail.length <= 257);
    assert.equal(issue.detail.includes("transport-secret-value"), false);
    assert.equal(issue.detail.includes("lineTokenSecret"), false);
    assert.ok(issue.detail.includes("[REDACTED]"));

    const records = h.logs.records();
    assert.ok(records.length >= 1);
    for (const record of records) {
      assert.equal(record.level, "warn");
      assert.equal(record.event, "acp_protocol_issue");
      assert.equal(record.error_code, "protocol_error");
      for (const key of Object.keys(record)) {
        assert.ok(["ts", "level", "event", ...ALLOWED_LOG_FIELDS].includes(key), `unexpected log field ${key}`);
      }
    }
    const logText = h.logs.lines().join("\n");
    assert.equal(logText.includes("transport-secret-value"), false);
    assert.equal(logText.includes("lineTokenSecret"), false);
  } finally {
    cleanupHarness(h);
  }
});

test("transport answers unsupported agent requests with -32601 and reports each method once", async () => {
  const h = createHarness();
  try {
    h.input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 900, method: "fs/read_text_file", params: { path: "/tmp/x" } })}\n`);
    h.input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 901, method: "fs/read_text_file", params: { path: "/tmp/y" } })}\n`);
    await waitFor(() => h.outputMessages.length === 2, { description: "two error responses" });
    const frames = h.frames();
    assert.deepEqual(frames[0], {
      jsonrpc: "2.0",
      id: 900,
      error: { code: -32601, message: "Method not found: fs/read_text_file" }
    });
    assert.equal(frames[1].id, 901);
    assert.equal(frames[1].error.code, -32601);
    const unsupported = h.issues.filter((issue) => issue.type === "unsupported_request");
    assert.equal(unsupported.length, 1);
    assert.equal(unsupported[0].detail, "fs/read_text_file");
  } finally {
    cleanupHarness(h);
  }
});

test("transport passes the real requestId through handler context for deferred responses", async () => {
  const seen = [];
  const h = createHarness({
    onRequest: async (method, params, context) => {
      seen.push({ method, params, requestId: context.requestId, context });
      return { deferred: true };
    }
  });
  try {
    const inboundId = `agent-req-${Date.now()}`;
    h.input.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: inboundId,
      method: "session/request_permission",
      params: { sessionId: "s-1" }
    })}\n`);
    await waitFor(() => seen.length === 1, { description: "deferred handler invocation" });
    assert.equal(seen[0].method, "session/request_permission");
    assert.equal(seen[0].requestId, inboundId);
    assert.equal(typeof seen[0].context.respondResult, "function");
    assert.equal(typeof seen[0].context.respondError, "function");
    assert.equal(h.outputMessages.length, 0);

    seen[0].context.respondResult({ outcome: { outcome: "cancelled" } });
    await waitFor(() => h.outputMessages.length === 1, { description: "deferred response frame" });
    assert.deepEqual(h.frames()[0], {
      jsonrpc: "2.0",
      id: seen[0].requestId,
      result: { outcome: { outcome: "cancelled" } }
    });
    assert.throws(
      () => h.transport.respondResult(seen[0].requestId, {}),
      (error) => error instanceof AcpError && error.code === "protocol_error" && error.details.reason === "unknown_request_id"
    );
    assert.throws(
      () => h.transport.respondError("missing-id", -32603, "Internal error"),
      (error) => error instanceof AcpError && error.code === "protocol_error" && error.details.reason === "unknown_request_id"
    );
  } finally {
    cleanupHarness(h);
  }
});

test("transport rejects a duplicate in-flight request id without disturbing the original pending request", async () => {
  const seen = [];
  const h = createHarness({
    onRequest: async (method, params, context) => {
      seen.push({ method, params, requestId: context.requestId, context });
      if (method === "session/request_permission") return { deferred: true };
      return { result: { unexpected: true } };
    }
  });
  try {
    const requestId = `agent-duplicate-${Date.now()}`;
    h.input.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: requestId,
      method: "session/request_permission",
      params: { sessionId: "s-1" }
    })}\n`);
    await waitFor(() => seen.length === 1, { description: "original deferred request" });
    assert.equal(seen[0].requestId, requestId);

    h.input.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: requestId,
      method: "fs/read_text_file",
      params: { path: "/tmp/x" }
    })}\n`);
    await waitFor(() => h.outputMessages.length === 1, { description: "duplicate id rejection" });
    assert.deepEqual(h.frames()[0], {
      jsonrpc: "2.0",
      id: requestId,
      error: { code: -32600, message: "Invalid Request: duplicate in-flight request id" }
    });
    assert.equal(seen.length, 1);
    assert.ok(h.issues.some((issue) => issue.type === "duplicate_request_id"));

    seen[0].context.respondResult({ outcome: { outcome: "cancelled" } });
    await waitFor(() => h.outputMessages.length === 2, { description: "original request response after duplicate" });
    assert.deepEqual(h.frames()[1], {
      jsonrpc: "2.0",
      id: seen[0].requestId,
      result: { outcome: { outcome: "cancelled" } }
    });
    assert.throws(
      () => h.transport.respondResult(seen[0].requestId, {}),
      (error) => error instanceof AcpError && error.code === "protocol_error" && error.details.reason === "unknown_request_id"
    );
  } finally {
    cleanupHarness(h);
  }
});

test("transport rejects pending requests with protocol_error when an incoming line exceeds the byte limit", async () => {
  let closeError = null;
  const h = createHarness({
    maxLineBytes: 32,
    onClose: (error) => {
      closeError = error;
    }
  });
  try {
    const pending = h.transport.request("initialize", { protocolVersion: 1 }, { phase: "initialize" });
    await waitFor(() => h.outputMessages.length === 1, { description: "initialize frame" });
    h.input.write("x".repeat(100));
    await assert.rejects(pending, (error) => {
      assert.ok(error instanceof AcpError);
      assert.equal(error.code, "protocol_error");
      assert.equal(error.details.reason, "line_too_long");
      assert.equal(error.details.max_line_bytes, 32);
      assert.equal(error.details.method, "initialize");
      return true;
    });
    assert.equal(h.transport.closed, true);
    assert.ok(closeError);
    assert.equal(closeError.code, "protocol_error");
    assert.equal(h.issues.some((issue) => issue.type === "line_too_long"), true);
  } finally {
    cleanupHarness(h);
  }
});

test("transport rejects pending requests when the peer closes stdout", async () => {
  let closeError = null;
  const h = createHarness({
    requestTimeoutMs: 5000,
    onClose: (error) => {
      closeError = error;
    }
  });
  try {
    const pending = h.transport.request("session/prompt", { sessionId: "s-1", prompt: [] }, { phase: "turn_running" });
    await waitFor(() => h.outputMessages.length === 1, { description: "prompt frame" });
    h.input.end();
    await assert.rejects(pending, (error) => {
      assert.ok(error instanceof AcpError);
      assert.equal(error.code, "process_exited");
      assert.equal(error.details.reason, "stdout_closed");
      assert.equal(error.details.method, "session/prompt");
      return true;
    });
    assert.ok(closeError);
    assert.equal(closeError.code, "process_exited");
    assert.equal(h.transport.closed, true);
  } finally {
    cleanupHarness(h);
  }
});

test("transport close rejects pending requests, blocks later writes and is idempotent", async () => {
  const h = createHarness({ requestTimeoutMs: 5000 });
  try {
    const pending = h.transport.request("session/new", { cwd: "/example", mcpServers: [] }, { phase: "session_new" });
    await waitFor(() => h.outputMessages.length === 1, { description: "session/new frame" });
    h.transport.close();
    await assert.rejects(pending, (error) => {
      assert.ok(error instanceof AcpError);
      assert.equal(error.code, "process_exited");
      assert.equal(error.details.reason, "connection_closed");
      assert.equal(error.details.method, "session/new");
      return true;
    });
    assert.equal(h.transport.closed, true);
    await assert.rejects(
      h.transport.request("initialize", {}),
      (error) => error instanceof AcpError && error.code === "process_exited" && error.details.reason === "connection_closed"
    );
    assert.throws(
      () => h.transport.notify("session/cancel", { sessionId: "s-1" }),
      (error) => error instanceof AcpError && error.code === "process_exited"
    );
    h.transport.close();
  } finally {
    cleanupHarness(h);
  }
});
