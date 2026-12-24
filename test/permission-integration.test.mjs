import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { connectAcpAgent } from "../src/acp/index.mjs";
import { PermissionController, PermissionCoordinator } from "../src/permissions.mjs";
import {
  createTempDir,
  removeTempDir,
  makeFakeProfile,
  readTrace,
  waitFor
} from "./fixtures/acp-test-helpers.mjs";

function responseFor(trace, id) {
  return readTrace(trace).find((message) =>
    !message.method &&
    message.id === id &&
    (Object.prototype.hasOwnProperty.call(message, "result") || Object.prototype.hasOwnProperty.call(message, "error")));
}

test("adapter.cancel cancels pending permission requests through the session-cancel hook", async () => {
  const tempDir = createTempDir("bac-perm-adapter-");
  const trace = path.join(tempDir, "trace.jsonl");
  let adapter = null;
  try {
    const pending = [];
    const hookCalls = [];
    adapter = await connectAcpAgent({
      profile: makeFakeProfile(tempDir, { scenario: "agent-permission-request", trace }),
      cwd: tempDir,
      requestTimeoutMs: 3000,
      onAgentRequest: (method, params, context) => {
        pending.push({ method, params, context });
        return { deferred: true };
      },
      onSessionCancel: (sessionId) => {
        hookCalls.push(sessionId);
        adapter.respondPermission(pending[0].context.requestId, { outcome: "cancelled" });
      }
    });
    const session = await adapter.newSession(tempDir);
    await waitFor(() => pending.length === 1, { description: "deferred permission request" });
    assert.equal(pending[0].method, "session/request_permission");

    adapter.cancel(session.sessionId);
    await waitFor(
      () => readTrace(trace).some((message) => message.method === "session/cancel" && message.params?.sessionId === session.sessionId),
      { description: "session/cancel notification" }
    );
    await waitFor(
      () => readTrace(trace).some((message) => !message.method && message.id === pending[0].context.requestId),
      { description: "cancelled permission response" }
    );
    const response = readTrace(trace).find((message) => !message.method && message.id === pending[0].context.requestId);
    assert.deepEqual(response.result, { outcome: { outcome: "cancelled" } });
    assert.deepEqual(hookCalls, [session.sessionId]);
    await adapter.shutdown();
  } finally {
    if (adapter) {
      try {
        await adapter.shutdown();
      } catch {
        // Best effort teardown.
      }
    }
    removeTempDir(tempDir);
  }
});

test("on-request execute permission suspends in PermissionCoordinator, resumes on approval and completes the turn", async () => {
  const tempDir = createTempDir("bac-perm-onrequest-int-");
  const trace = path.join(tempDir, "trace.jsonl");
  const activeTimers = new Set();
  const coordinator = new PermissionCoordinator({
    setTimeout: (fn, ms) => {
      const handle = setTimeout(fn, ms);
      activeTimers.add(handle);
      return handle;
    },
    clearTimeout: (handle) => {
      activeTimers.delete(handle);
      clearTimeout(handle);
    }
  });
  const states = [];
  const controller = new PermissionController({
    profile: {},
    taskId: "ct_on_request",
    cwd: tempDir,
    permissionMode: "on-request",
    coordinator,
    onPermissionStateChange: (state, snapshot) => states.push({ state, snapshot }),
    beforeRespond: () => Promise.resolve()
  });
  let adapter = null;
  try {
    adapter = await connectAcpAgent({
      profile: makeFakeProfile(tempDir, { scenario: "permission-prompt", trace }),
      cwd: tempDir,
      requestTimeoutMs: 5000,
      onAgentRequest: (method, params, context) => controller.handleAgentRequest(method, params, context),
      onSessionUpdate: (sessionId, update, meta) => controller.observeSessionUpdate(sessionId, update, meta)
    });
    const session = await adapter.newSession(tempDir);
    const updates = [];
    session.onUpdate((event) => updates.push(event.update));
    const promptPromise = adapter.prompt(session.sessionId, [{ type: "text", text: "run build" }]);

    await waitFor(() => states.some((entry) => entry.state === "waiting_permission"), {
      timeoutMs: 5000,
      description: "waiting_permission coordinator callback"
    });
    const waiting = states.find((entry) => entry.state === "waiting_permission");
    assert.equal(waiting.snapshot.kind, "execute");
    assert.equal(waiting.snapshot.tool_call_id, "call-2");
    assert.match(waiting.snapshot.title, /^Run build/);
    assert.ok(waiting.snapshot.locations.some((location) => location.endsWith("build")));
    assert.deepEqual(waiting.snapshot.available_decisions, [
      { option_id: "allow-always-2", kind: "allow_always", name: "Always allow" }
    ]);
    const pending = coordinator.listPending("ct_on_request");
    assert.equal(pending.length, 1);
    assert.equal(pending[0].request_id, waiting.snapshot.request_id);
    assert.equal(pending[0].tool_call_id, "call-2");
    assert.equal(activeTimers.size, 1);

    const outcome = coordinator.respond({
      taskId: "ct_on_request",
      requestId: pending[0].request_id,
      decision: "allow_always"
    });
    assert.deepEqual(outcome, { outcome: "selected", optionId: "allow-always-2" });

    const result = await promptPromise;
    assert.deepEqual(result, { stop_reason: "end_turn" });
    assert.deepEqual(responseFor(trace, 801).result, { outcome: { outcome: "selected", optionId: "allow-once-1" } });
    assert.deepEqual(responseFor(trace, 802).result, { outcome: { outcome: "selected", optionId: "allow-always-2" } });
    const outputText = updates
      .filter((update) => update.sessionUpdate === "agent_message_chunk")
      .map((update) => update.content?.text ?? "")
      .join("");
    assert.match(outputText, /permissions handled/);
    assert.ok(outputText.includes("allow-always-2"));
    assert.deepEqual(coordinator.listPending("ct_on_request"), []);
    assert.equal(controller.pendingCount, 0);
    assert.equal(activeTimers.size, 0);
    assert.equal(states[0].state, "waiting_permission");
    assert.equal(states[states.length - 1].state, "running");
    await adapter.shutdown();
  } finally {
    if (adapter) {
      try {
        await adapter.shutdown();
      } catch {
        // Best effort teardown.
      }
    }
    removeTempDir(tempDir);
  }
});

test("cancelTaskRequests releases a suspended on-request promise immediately and clears its timer", async () => {
  const tempDir = createTempDir("bac-perm-onrequest-cancel-");
  const trace = path.join(tempDir, "trace.jsonl");
  const activeTimers = new Set();
  const clearedTimers = [];
  const coordinator = new PermissionCoordinator({
    setTimeout: (fn, ms) => {
      const handle = setTimeout(fn, ms);
      activeTimers.add(handle);
      return handle;
    },
    clearTimeout: (handle) => {
      if (activeTimers.delete(handle)) clearedTimers.push(handle);
      clearTimeout(handle);
    }
  });
  const states = [];
  const controller = new PermissionController({
    profile: {},
    taskId: "ct_on_request_cancel",
    cwd: tempDir,
    permissionMode: "on-request",
    coordinator,
    onPermissionStateChange: (state, snapshot) => states.push({ state, snapshot }),
    beforeRespond: () => Promise.resolve()
  });
  let adapter = null;
  try {
    adapter = await connectAcpAgent({
      profile: makeFakeProfile(tempDir, { scenario: "permission-prompt", trace }),
      cwd: tempDir,
      requestTimeoutMs: 5000,
      onAgentRequest: (method, params, context) => controller.handleAgentRequest(method, params, context),
      onSessionUpdate: (sessionId, update, meta) => controller.observeSessionUpdate(sessionId, update, meta)
    });
    const session = await adapter.newSession(tempDir);
    const updates = [];
    session.onUpdate((event) => updates.push(event.update));
    const promptPromise = adapter.prompt(session.sessionId, [{ type: "text", text: "run build" }]);

    await waitFor(() => coordinator.listPending("ct_on_request_cancel").length === 1, {
      timeoutMs: 5000,
      description: "pending execute permission request"
    });
    assert.equal(activeTimers.size, 1);
    assert.deepEqual(coordinator.listPending("ct_on_request_cancel").map((entry) => entry.kind), ["execute"]);

    assert.equal(coordinator.cancelTaskRequests("ct_on_request_cancel"), 1);
    assert.equal(activeTimers.size, 0);
    assert.equal(clearedTimers.length, 1);
    assert.deepEqual(coordinator.listPending("ct_on_request_cancel"), []);

    const result = await promptPromise;
    assert.deepEqual(result, { stop_reason: "end_turn" });
    assert.deepEqual(responseFor(trace, 801).result, { outcome: { outcome: "selected", optionId: "allow-once-1" } });
    assert.deepEqual(responseFor(trace, 802).result, { outcome: { outcome: "cancelled" } });
    const outputText = updates
      .filter((update) => update.sessionUpdate === "agent_message_chunk")
      .map((update) => update.content?.text ?? "")
      .join("");
    assert.match(outputText, /permissions handled/);
    assert.ok(outputText.includes("cancelled"));
    assert.equal(controller.pendingCount, 0);
    assert.equal(states.some((entry) => entry.state === "waiting_permission"), true);
    await adapter.shutdown();
  } finally {
    if (adapter) {
      try {
        await adapter.shutdown();
      } catch {
        // Best effort teardown.
      }
    }
    removeTempDir(tempDir);
  }
});
