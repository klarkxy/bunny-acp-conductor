// Unified lifecycle, cancellation, permission settlement, and exit confirmation tests.
// Includes test cases ported from:
// - openclaw/acpx@efc2088abc49b0cb4fb867b4df9707b5ce90f72e (test/client.test.ts:975-1060),
//   MIT License, Copyright (c) 2025 OpenClaw Team (see ../src/acp/acpx-LICENSE.txt and ../THIRD_PARTY_NOTICES.md).
// - Fei-Craft/Agent-Bridge@50f154f21fb7df37aaf65dfa0883a8b771e91911 (tests/test_registry.py:1355-1395),
//   MIT License (see ./Agent-Bridge.LICENSE and ../THIRD_PARTY_NOTICES.md).

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { AcpConnection } from "../src/acp/connection.mjs";
import { createConductorRuntime } from "../src/conductor/runtime.mjs";
import { AcpDriver } from "../src/drivers/acp-driver.mjs";
import { CodexDriver } from "../src/drivers/codex-driver.mjs";
import { PermissionCoordinator } from "../src/permissions.mjs";

const FAKE_ACP_AGENT = fileURLToPath(new URL("./fixtures/fake-acp-agent.mjs", import.meta.url));
const FAKE_CODEX_CLI = fileURLToPath(new URL("./fixtures/fake-codex-cli.mjs", import.meta.url));
const STDIO_CODEX_CLI = fileURLToPath(new URL("./fixtures/stdio-codex.mjs", import.meta.url));
const SERVER_PATH = fileURLToPath(new URL("../server.mjs", import.meta.url));

function makeTempDir(t, prefix = "bunny-lifecycle-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort cleanup on Windows where handles can linger briefly.
    }
  });
  return dir;
}

async function pollUntil(check, { timeoutMs = 8000, intervalMs = 25, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

function readTrace(tracePath) {
  if (!fs.existsSync(tracePath)) return [];
  return fs.readFileSync(tracePath, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));
}

function readTaskRecord(dataDir, taskId) {
  const filePath = path.join(dataDir, "tasks", `${taskId}.json`);
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createV2Core(options) {
  const runtime = createConductorRuntime(options);
  return {
    handleDispatch: (args) => runtime.handlers.acp_dispatch(args),
    handleInspect: (args) => runtime.handlers.acp_inspect(args),
    handleRespondPermission: (args) => runtime.handlers.acp_respond_permission(args),
    handleCancel: (args) => runtime.handlers.acp_cancel(args),
    close: () => runtime.close()
  };
}

function writeInlineAgent(dir, filename, source) {
  const filePath = path.join(dir, filename);
  fs.writeFileSync(filePath, source, "utf8");
  return filePath;
}

// ---------------------------------------------------------------------------
// 1. Ported from openclaw/acpx@efc2088a test/client.test.ts:975-1060
// ---------------------------------------------------------------------------

test("AcpDriver aborts onPermissionRequest AbortSignal on cancel and rejects late allow_once decision as cancelled", async (t) => {
  const dir = makeTempDir(t);
  const tracePath = path.join(dir, "trace.jsonl");
  const agentScript = writeInlineAgent(dir, "perm-late-agent.mjs", `
import fs from "node:fs";
import { createInterface } from "node:readline";
const tracePath = process.argv[2];
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
const log = (entry) => fs.appendFileSync(tracePath, JSON.stringify(entry) + "\\n");
let promptId = null;
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  log(msg);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-perm-1" } });
    return;
  }
  if (msg.method === "session/prompt") {
    promptId = msg.id;
    send({
      jsonrpc: "2.0",
      id: 901,
      method: "session/request_permission",
      params: {
        sessionId: "sess-perm-1",
        toolCall: { toolCallId: "tc-1", kind: "execute", title: "Run build" },
        options: [{ optionId: "allow-once-c1", name: "Allow once", kind: "allow_once" }]
      }
    });
    return;
  }
  if (msg.id === 901) {
    // Wait until session/cancel arrives, or finish right away if already cancelled.
    if (promptId !== null) {
      send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "cancelled" } });
      promptId = null;
    }
    return;
  }
  if (msg.method === "session/cancel") {
    if (promptId !== null) {
      send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "cancelled" } });
      promptId = null;
    }
  }
});
`);

  const driver = new AcpDriver({
    launchPlan: { command: process.execPath, args: [agentScript, tracePath], cwd: dir }
  });
  t.after(async () => {
    await driver.close();
  });

  let capturedSignal = null;
  const hostDecision = createDeferred();
  const permissionSeen = createDeferred();

  const turnPromise = driver.runTurn({
    cwd: dir,
    promptBlocks: [{ type: "text", text: "run command" }],
    onPermissionRequest: async (_params, ctx) => {
      capturedSignal = ctx?.signal ?? null;
      permissionSeen.resolve();
      return await hostDecision.promise;
    }
  });

  await permissionSeen.promise;
  assert.ok(capturedSignal instanceof AbortSignal, "onPermissionRequest must receive an AbortSignal");
  assert.equal(capturedSignal.aborted, false);

  let abortFired = 0;
  capturedSignal.addEventListener("abort", () => {
    abortFired += 1;
  });

  const cancelPromise = driver.cancel({ reason: "user_cancel", graceMs: 1500 });
  assert.equal(capturedSignal.aborted, true);
  assert.equal(abortFired, 1);

  // Simulate late host approval arriving AFTER cancel has aborted the permission signal.
  hostDecision.resolve({ outcome: "selected", optionId: "allow-once-c1" });

  const [cancelResult, turnResult] = await Promise.all([cancelPromise, turnPromise]);
  assert.equal(cancelResult.cancelled, true);
  assert.equal(turnResult.stopReason, "cancelled");

  const closeStatus = await driver.close();
  assert.equal(closeStatus.exitConfirmed, true);

  const trace = readTrace(tracePath);
  const permReply = trace.find((msg) => msg.id === 901 && msg.result);
  assert.ok(permReply, "agent must receive permission response");
  assert.deepEqual(permReply.result.outcome, { outcome: "cancelled" });
});

test("AcpDriver treats AbortError rejection from onPermissionRequest during cancel as cancelled", async (t) => {
  const dir = makeTempDir(t);
  const tracePath = path.join(dir, "trace.jsonl");
  const agentScript = writeInlineAgent(dir, "perm-abort-reject-agent.mjs", `
import fs from "node:fs";
import { createInterface } from "node:readline";
const tracePath = process.argv[2];
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
const log = (entry) => fs.appendFileSync(tracePath, JSON.stringify(entry) + "\\n");
let promptId = null;
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  log(msg);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-perm-2" } });
    return;
  }
  if (msg.method === "session/prompt") {
    promptId = msg.id;
    send({
      jsonrpc: "2.0",
      id: 902,
      method: "session/request_permission",
      params: {
        sessionId: "sess-perm-2",
        toolCall: { toolCallId: "tc-2", kind: "execute", title: "Run deploy" },
        options: [{ optionId: "allow-once-c2", name: "Allow once", kind: "allow_once" }]
      }
    });
    return;
  }
  if (msg.method === "session/cancel" && promptId !== null) {
    send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "cancelled" } });
    promptId = null;
  }
});
`);

  const warnings = [];
  const driver = new AcpDriver({
    launchPlan: { command: process.execPath, args: [agentScript, tracePath], cwd: dir },
    logger: { info() {}, warn(event) { warnings.push(event); }, error() {} }
  });
  t.after(async () => {
    await driver.close();
  });

  const permissionSeen = createDeferred();
  const turnPromise = driver.runTurn({
    cwd: dir,
    promptBlocks: [{ type: "text", text: "deploy" }],
    onPermissionRequest: (_params, { signal }) => new Promise((_resolve, reject) => {
      permissionSeen.resolve();
      signal.addEventListener("abort", () => {
        const err = new Error("Permission aborted");
        err.name = "AbortError";
        reject(err);
      }, { once: true });
    })
  });

  await permissionSeen.promise;
  const [cancelResult, turnResult] = await Promise.all([
    driver.cancel({ reason: "abort_test", graceMs: 1500 }),
    turnPromise
  ]);
  assert.equal(cancelResult.cancelled, true);
  assert.equal(turnResult.stopReason, "cancelled");
  assert.equal(warnings.includes("driver_permission_handler_error"), false);

  const permReply = await pollUntil(
    () => readTrace(tracePath).find((msg) => msg.id === 902 && msg.result) ?? null,
    { timeoutMs: 3000, label: "permission cancelled reply written to agent trace" }
  );
  assert.ok(permReply);
  assert.deepEqual(permReply.result.outcome, { outcome: "cancelled" });
  const closeStatus = await driver.close();
  assert.equal(closeStatus.exitConfirmed, true);
});

test("PermissionCoordinator honors already-aborted and live AbortSignal without leaks", async () => {
  const coordinator = new PermissionCoordinator({ timeoutMs: 30000 });
  const preAborted = new AbortController();
  preAborted.abort();
  let stateChanges = 0;

  const immediate = await coordinator.enqueuePendingRequest({
    taskId: "task-aborted",
    requestId: "req-1",
    toolCall: { toolCallId: "tc-1", kind: "execute", title: "Test" },
    options: [{ optionId: "allow", kind: "allow_once" }],
    signal: preAborted.signal,
    onStateChange: () => {
      stateChanges += 1;
    }
  });
  assert.deepEqual(immediate, { outcome: { outcome: "cancelled" } });
  assert.equal(stateChanges, 0);
  assert.deepEqual(coordinator.listPending("task-aborted"), []);

  const liveAbort = new AbortController();
  const events = [];
  const pendingPromise = coordinator.enqueuePendingRequest({
    taskId: "task-live",
    requestId: "req-2",
    toolCall: { toolCallId: "tc-2", kind: "execute", title: "Live" },
    options: [{ optionId: "allow", kind: "allow_once" }],
    signal: liveAbort.signal,
    onStateChange: (kind) => events.push(kind)
  });
  assert.equal(coordinator.listPending("task-live").length, 1);
  assert.deepEqual(events, ["waiting_permission"]);

  liveAbort.abort();
  const settled = await pendingPromise;
  assert.deepEqual(settled, { outcome: { outcome: "cancelled" } });
  assert.deepEqual(coordinator.listPending("task-live"), []);
  // Abort settles silently without flipping a cancelling task back to "running".
  assert.deepEqual(events, ["waiting_permission"]);

  assert.throws(
    () => coordinator.respond({ taskId: "task-live", requestId: "req-2", decision: "allow_once" }),
    (error) => error?.code === "permission_request_not_found"
  );
});

// ---------------------------------------------------------------------------
// 2. Pre-spawn AbortSignal cancellation for AcpDriver and CodexDriver
// ---------------------------------------------------------------------------

test("pre-spawn AbortSignal prevents spawning child processes in AcpDriver and CodexDriver", async (t) => {
  const dir = makeTempDir(t);
  const markerPath = path.join(dir, "spawned.marker");
  const canaryScript = writeInlineAgent(dir, "canary.mjs", `
import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(markerPath)}, "spawned", "utf8");
process.exit(0);
`);

  const acpAbort = new AbortController();
  acpAbort.abort();
  const acpDriver = new AcpDriver({
    launchPlan: { command: process.execPath, args: [canaryScript], cwd: dir }
  });
  let acpSpawned = false;
  const acpResult = await acpDriver.runTurn({
    cwd: dir,
    promptBlocks: [{ type: "text", text: "never run" }],
    signal: acpAbort.signal,
    onChildSpawned: () => {
      acpSpawned = true;
    }
  });
  assert.equal(acpSpawned, false);
  assert.equal(acpResult.stopReason, "cancelled");
  assert.equal(acpResult.diagnostics.prompt_delivered, false);
  assert.equal(acpDriver.exitStatus?.exitConfirmed, true);
  assert.equal(fs.existsSync(markerPath), false);

  const codexAbort = new AbortController();
  codexAbort.abort();
  const codexDriver = new CodexDriver({
    launchPlan: { command: process.execPath, args: [canaryScript], cwd: dir }
  });
  let codexSpawned = false;
  const codexResult = await codexDriver.runTurn({
    cwd: dir,
    promptBlocks: [{ type: "text", text: "never run codex" }],
    signal: codexAbort.signal,
    onChildSpawned: () => {
      codexSpawned = true;
    }
  });
  assert.equal(codexSpawned, false);
  assert.equal(codexResult.stopReason, "cancelled");
  assert.equal(codexResult.diagnostics.prompt_delivered, false);
  assert.equal(codexDriver.exitStatus?.exitConfirmed, true);
  assert.equal(fs.existsSync(markerPath), false);
});

// ---------------------------------------------------------------------------
// 3. Ported from Agent-Bridge@50f154f2 tests/test_registry.py:1355-1395
//    Terminal state precedence: cancel-first vs late end_turn, completion-first vs late cancel
// ---------------------------------------------------------------------------

test("cancel-first wins over late end_turn and preserves partial output and tool_calls_summary", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const agentScript = writeInlineAgent(dir, "cancel-race-end-turn.mjs", `
import { createInterface } from "node:readline";
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
let promptId = null;
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-race-1" } });
    return;
  }
  if (msg.method === "session/prompt") {
    promptId = msg.id;
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-race-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-done-1",
          kind: "read",
          status: "completed",
          title: "Read README.md"
        }
      }
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-race-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "partial before cancel" }
        }
      }
    });
    return;
  }
  if (msg.method === "session/cancel" && promptId !== null) {
    // Deliberately return end_turn instead of cancelled, plus a late chunk in the same burst.
    const id = promptId;
    promptId = null;
    send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-race-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: " late after end_turn" }
        }
      }
    });
  }
});
`);

  const core = createV2Core({ dataDir });
  t.after(async () => {
    await core.close();
  });

  const dispatched = await core.handleDispatch({
    command: process.execPath,
    args: [agentScript],
    cwd: dir,
    prompt: "work until cancelled",
    wait_ms: 0
  });
  assert.equal(dispatched.ok, true);

  await pollUntil(async () => {
    const inspected = await core.handleInspect({ task_id: dispatched.task_id, wait_ms: 0 });
    return inspected.result?.output_text?.includes("partial before cancel");
  }, { label: "partial output before cancel" });

  const cancelled = await core.handleCancel({ task_id: dispatched.task_id, reason: "stop_now" });
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.accepted, true);
  assert.equal(cancelled.state, "cancelling");

  const finalInspect = await pollUntil(async () => {
    const res = await core.handleInspect({ task_id: dispatched.task_id, wait_ms: 0 });
    return res.task?.state === "cancelled" ? res : null;
  }, { label: "cancelled terminal state" });

  assert.equal(finalInspect.task.state, "cancelled");
  assert.equal(finalInspect.result.state, "cancelled");
  assert.equal(finalInspect.result.stop_reason, "cancelled");
  assert.match(finalInspect.result.output_text, /partial before cancel/);
  assert.equal(finalInspect.result.output_text.includes("late after end_turn"), false);
  assert.ok(finalInspect.result.tool_calls_summary.some((tc) => tc.tool_call_id === "tc-done-1"));

  const record = readTaskRecord(dataDir, dispatched.task_id);
  assert.equal(record.lifecycle_state, "cancelled");
  // Per ADR 0002, a non-"cancelled" stopReason during cancel grace escalates to forced termination.
  assert.equal(record.forced_cancel, true);
  assert.equal(record.turns.at(-1).forced_cancel, true);
  assert.equal(record.active_child, null);

  const followBlocked = await core.handleDispatch({
    task_id: dispatched.task_id,
    prompt: "resume without force_resume",
    wait_ms: 0
  });
  assert.equal(followBlocked.ok, false);
  assert.equal(followBlocked.error.code, "task_resume_confirmation_required");
});

test("completion-first wins over late acp_cancel and returns already_terminal", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const core = createV2Core({ dataDir });
  t.after(async () => {
    await core.close();
  });

  const dispatched = await core.handleDispatch({
    command: process.execPath,
    args: [FAKE_ACP_AGENT, "--scenario", "normal"],
    cwd: dir,
    prompt: "quick finish",
    wait_ms: 8000
  });
  assert.equal(dispatched.ok, true);
  assert.equal(dispatched.state, "completed");

  const lateCancel = await core.handleCancel({ task_id: dispatched.task_id });
  assert.equal(lateCancel.ok, true);
  assert.equal(lateCancel.accepted, false);
  assert.equal(lateCancel.already_terminal, true);
  assert.equal(lateCancel.state, "completed");

  const record = readTaskRecord(dataDir, dispatched.task_id);
  assert.equal(record.lifecycle_state, "completed");
  assert.equal(record.active_child, null);
});

// ---------------------------------------------------------------------------
// 4. Cancel during initialize, session/new, session/load, and waiting_permission
// ---------------------------------------------------------------------------

for (const phaseCase of [
  { name: "initialize", scenario: "init-hang", waitMethod: "initialize" },
  { name: "session/new", scenario: "session-new-hang", waitMethod: "session/new" }
]) {
  test(`acp_cancel during ${phaseCase.name} converges cleanly with prompt_delivered=false and reaps child`, async (t) => {
    const dir = makeTempDir(t);
    const dataDir = path.join(dir, "data");
    const tracePath = path.join(dir, "trace.jsonl");
    const core = createV2Core({ dataDir });
    t.after(async () => {
      await core.close();
    });

    const dispatched = await core.handleDispatch({
      command: process.execPath,
      args: [FAKE_ACP_AGENT, "--scenario", phaseCase.scenario, "--trace", tracePath],
      cwd: dir,
      prompt: `cancel during ${phaseCase.name}`,
      wait_ms: 0
    });
    assert.equal(dispatched.ok, true);

    await pollUntil(() => readTrace(tracePath).some((entry) => entry.message?.method === phaseCase.waitMethod), {
      label: `${phaseCase.waitMethod} reached`
    });

    const cancelled = await core.handleCancel({ task_id: dispatched.task_id });
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.accepted, true);

    const record = await pollUntil(() => {
      const rec = readTaskRecord(dataDir, dispatched.task_id);
      return rec && rec.lifecycle_state === "cancelled" ? rec : null;
    }, { label: `cancelled during ${phaseCase.name}` });

    const turn = record.turns.at(-1);
    assert.equal(turn.state, "cancelled");
    assert.equal(turn.stop_reason, "cancelled");
    assert.equal(turn.diagnostics.prompt_delivered, false);
    assert.equal(turn.diagnostics.retry_safe, true);
    assert.equal(turn.forced_cancel, false);
    assert.equal(record.active_child, null);

    const trace = readTrace(tracePath);
    assert.equal(trace.filter((entry) => entry.message?.method === "session/prompt").length, 0);
  });
}

test("acp_cancel during session/load on follow-up converges cleanly and preserves external_session_id", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const tracePath = path.join(dir, "trace.jsonl");
  const loadHangAgent = writeInlineAgent(dir, "load-hang-agent.mjs", `
import fs from "node:fs";
import { createInterface } from "node:readline";
const tracePath = process.argv[2];
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
const log = (entry) => fs.appendFileSync(tracePath, JSON.stringify(entry) + "\\n");
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  log(msg);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-load-keep" } });
    return;
  }
  if (msg.method === "session/load") {
    // Deliberately hang until cancelled.
    setInterval(() => {}, 1000);
    return;
  }
  if (msg.method === "session/prompt") {
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`);

  const core = createV2Core({ dataDir });
  t.after(async () => {
    await core.close();
  });

  const first = await core.handleDispatch({
    command: process.execPath,
    args: [loadHangAgent, tracePath],
    cwd: dir,
    prompt: "first turn",
    wait_ms: 8000
  });
  assert.equal(first.ok, true);
  assert.equal(first.state, "completed");
  assert.equal(first.external_session_id, "sess-load-keep");

  const second = await core.handleDispatch({
    task_id: first.task_id,
    prompt: "follow-up cancelled during session/load",
    wait_ms: 0
  });
  assert.equal(second.ok, true);

  await pollUntil(() => readTrace(tracePath).some((entry) => entry.method === "session/load"), {
    label: "session/load in flight"
  });

  const cancelled = await core.handleCancel({ task_id: first.task_id });
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.accepted, true);

  const record = await pollUntil(() => {
    const rec = readTaskRecord(dataDir, first.task_id);
    return rec && rec.turns.length === 2 && rec.lifecycle_state === "cancelled" ? rec : null;
  }, { label: "follow-up cancelled during session/load" });

  const turn2 = record.turns[1];
  assert.equal(turn2.state, "cancelled");
  assert.equal(turn2.diagnostics.prompt_delivered, false);
  assert.equal(turn2.diagnostics.retry_safe, true);
  assert.equal(turn2.forced_cancel, false);
  assert.equal(record.external_session_id, "sess-load-keep");
  assert.equal(record.active_child, null);

  const trace = readTrace(tracePath);
  assert.equal(trace.filter((entry) => entry.method === "session/prompt").length, 1);
});

test("acp_cancel during waiting_permission settles pending request once and rejects late approval", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const tracePath = path.join(dir, "trace.jsonl");
  const permWaitAgent = writeInlineAgent(dir, "perm-wait-execute.mjs", `
import fs from "node:fs";
import { createInterface } from "node:readline";
const tracePath = process.argv[2];
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
const log = (entry) => fs.appendFileSync(tracePath, JSON.stringify(entry) + "\\n");
let promptId = null;
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  log(msg);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-wait-perm" } });
    return;
  }
  if (msg.method === "session/prompt") {
    promptId = msg.id;
    send({
      jsonrpc: "2.0",
      id: 871,
      method: "session/request_permission",
      params: {
        sessionId: "sess-wait-perm",
        toolCall: { toolCallId: "tc-exec-1", kind: "execute", title: "Run build" },
        options: [{ optionId: "allow-once-exec", name: "Allow once", kind: "allow_once" }]
      }
    });
    return;
  }
  if (msg.method === "session/cancel" && promptId !== null) {
    send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "cancelled" } });
    promptId = null;
  }
});
`);
  const core = createV2Core({ dataDir });
  t.after(async () => {
    await core.close();
  });

  const dispatched = await core.handleDispatch({
    command: process.execPath,
    args: [permWaitAgent, tracePath],
    cwd: dir,
    prompt: "trigger execute permission",
    permission_mode: "on-request",
    wait_ms: 5000
  });
  assert.equal(dispatched.ok, true);
  assert.equal(dispatched.state, "waiting_permission");
  assert.equal(dispatched.pending_permissions.length, 1);
  const requestId = dispatched.pending_permissions[0].request_id;

  const cancelled = await core.handleCancel({ task_id: dispatched.task_id });
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.accepted, true);

  // Immediately after cancel, pending permission must be gone so late approval fails.
  const lateApproval = await core.handleRespondPermission({
    task_id: dispatched.task_id,
    request_id: requestId,
    decision: "allow_once",
    wait_ms: 0
  });
  assert.equal(lateApproval.ok, false);
  assert.equal(lateApproval.error.code, "permission_request_not_found");

  const finalInspect = await pollUntil(async () => {
    const res = await core.handleInspect({ task_id: dispatched.task_id, wait_ms: 0 });
    return res.task?.state === "cancelled" ? res : null;
  }, { label: "cancelled from waiting_permission" });

  assert.deepEqual(finalInspect.pending_permissions, []);
  const record = readTaskRecord(dataDir, dispatched.task_id);
  assert.equal(record.active_child, null);

  // Verify the agent received exactly 1 permission response and it was cancelled.
  const permReplies = readTrace(tracePath).filter((entry) => entry.id === 871 && entry.result);
  assert.equal(permReplies.length, 1);
  assert.deepEqual(permReplies[0].result.outcome, { outcome: "cancelled" });
});

// ---------------------------------------------------------------------------
// 5. Double-click acp_cancel does not restart grace timer; forced kill kills grandchild & requires force_resume
// ---------------------------------------------------------------------------

test("double-click acp_cancel runs one grace window, force-kills stubborn process tree, and enforces force_resume", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const tracePath = path.join(dir, "trace.jsonl");
  const grandchildPidFile = path.join(dir, "grandchild.pid");
  const core = createV2Core({ dataDir });
  t.after(async () => {
    await core.close();
    if (fs.existsSync(grandchildPidFile)) {
      const pid = Number(fs.readFileSync(grandchildPidFile, "utf8").trim());
      if (isPidAlive(pid)) {
        try { process.kill(pid, "SIGKILL"); } catch {}
      }
    }
  });

  const dispatched = await core.handleDispatch({
    command: process.execPath,
    args: [FAKE_ACP_AGENT, "--scenario", "cancel-ignored", "--trace", tracePath, "--grandchild-pid-file", grandchildPidFile],
    cwd: dir,
    prompt: "ignore cancel",
    wait_ms: 0
  });
  assert.equal(dispatched.ok, true);

  const grandchildPid = await pollUntil(() => {
    if (!fs.existsSync(grandchildPidFile)) return null;
    const pid = Number(fs.readFileSync(grandchildPidFile, "utf8").trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  }, { label: "grandchild pid written" });

  await pollUntil(() => readTrace(tracePath).some((entry) => entry.message?.method === "session/prompt"), {
    label: "session/prompt received"
  });

  // Fire two concurrent acp_cancel calls and a third 300ms later to prove grace is NOT restarted.
  const startedAt = Date.now();
  const [c1, c2] = await Promise.all([
    core.handleCancel({ task_id: dispatched.task_id, reason: "first_click" }),
    core.handleCancel({ task_id: dispatched.task_id, reason: "second_click" })
  ]);
  assert.equal(c1.ok, true);
  assert.equal(c1.accepted, true);
  assert.equal(c1.state, "cancelling");
  assert.equal(c2.ok, true);
  assert.equal(c2.accepted, true);
  assert.equal(c2.state, "cancelling");

  await new Promise((resolve) => setTimeout(resolve, 300));
  const c3 = await core.handleCancel({ task_id: dispatched.task_id, reason: "third_click" });
  assert.equal(c3.ok, true);

  const record = await pollUntil(() => {
    const rec = readTaskRecord(dataDir, dispatched.task_id);
    return rec && rec.lifecycle_state === "cancelled" ? rec : null;
  }, { timeoutMs: 12000, label: "forced cancel terminal state" });

  const elapsedMs = Date.now() - startedAt;
  // Single 3000ms grace + kill confirm must complete well under 2x grace.
  assert.ok(elapsedMs < 8000, `expected single grace window without reset, took ${elapsedMs}ms`);
  assert.equal(record.lifecycle_state, "cancelled");
  assert.equal(record.forced_cancel, true);
  assert.equal(record.turns.at(-1).forced_cancel, true);
  assert.equal(record.active_child, null);

  await pollUntil(() => !isPidAlive(grandchildPid), { timeoutMs: 5000, label: "grandchild terminated" });

  // Trace must show strictly ONE session/cancel notification.
  const cancelFrames = readTrace(tracePath).filter((entry) => entry.message?.method === "session/cancel");
  assert.equal(cancelFrames.length, 1);

  // Follow-up without force_resume must be rejected.
  const blocked = await core.handleDispatch({
    task_id: dispatched.task_id,
    prompt: "resume without confirmation",
    wait_ms: 0
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error.code, "task_resume_confirmation_required");
});

// ---------------------------------------------------------------------------
// 6. Unconfirmed exit precedence: unknown, forced_cancel=false, active_child retained, blocks parallel follow-up
// ---------------------------------------------------------------------------

test("unconfirmed termination writes unknown with forced_cancel=false, retains active_child, and blocks follow-up", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const tracePath = path.join(dir, "trace.jsonl");
  let spawnedPid = null;
  let simulateAlive = true;

  const originalTerminate = AcpConnection.prototype.terminate;
  AcpConnection.prototype.terminate = async function patchedTerminate(options) {
    const real = await originalTerminate.call(this, options);
    return { ...real, confirmed: false, process_alive: true, method: "unconfirmed" };
  };
  t.after(() => {
    AcpConnection.prototype.terminate = originalTerminate;
  });

  const fixedStartTime = "2026-12-25T00:00:00.000Z";
  const processProbe = {
    isAlive: (pid) => (simulateAlive && pid === spawnedPid) ? true : isPidAlive(pid),
    getStartTime: () => fixedStartTime
  };

  const core = createV2Core({
    dataDir,
    processProbe,
    processStartTimeAsync: async () => fixedStartTime
  });
  t.after(async () => {
    simulateAlive = false;
    await core.close();
  });

  const dispatched = await core.handleDispatch({
    command: process.execPath,
    args: [FAKE_ACP_AGENT, "--scenario", "cancel-ignored", "--trace", tracePath],
    cwd: dir,
    prompt: "stubborn unconfirmed exit",
    wait_ms: 0
  });
  assert.equal(dispatched.ok, true);

  spawnedPid = await pollUntil(() => {
    const rec = readTaskRecord(dataDir, dispatched.task_id);
    return rec?.active_child?.pid ?? null;
  }, { label: "active_child recorded" });

  await pollUntil(() => readTrace(tracePath).some((entry) => entry.message?.method === "session/prompt"), {
    label: "session/prompt received"
  });

  const cancelRes = await core.handleCancel({ task_id: dispatched.task_id });
  assert.equal(cancelRes.ok, true);

  const record = await pollUntil(() => {
    const rec = readTaskRecord(dataDir, dispatched.task_id);
    return rec && rec.lifecycle_state === "unknown" ? rec : null;
  }, { timeoutMs: 12000, label: "unknown terminal state on unconfirmed exit" });

  assert.equal(record.lifecycle_state, "unknown");
  assert.equal(record.forced_cancel, false);
  assert.equal(record.turns.at(-1).state, "unknown");
  assert.equal(record.turns.at(-1).forced_cancel, false);
  assert.equal(record.turns.at(-1).diagnostics.forced_cancel, false);
  assert.ok(record.active_child, "active_child must be retained when exit is unconfirmed");
  assert.equal(record.active_child.pid, spawnedPid);

  // Follow-up (even with force_resume: true) must be blocked while active_child may still be alive.
  const follow = await core.handleDispatch({
    task_id: dispatched.task_id,
    prompt: "must not run in parallel",
    force_resume: true,
    wait_ms: 0
  });
  assert.equal(follow.ok, false);
  assert.equal(follow.error.code, "task_owner_unknown");
});

// ---------------------------------------------------------------------------
// 7. CodexDriver double cancel & verifiable close() exit confirmation
// ---------------------------------------------------------------------------

test("CodexDriver memoizes double cancel through forced termination and preserves forced exitStatus on close()", async (t) => {
  const dir = makeTempDir(t);
  const driver = new CodexDriver({
    launchPlan: {
      command: process.execPath,
      args: [FAKE_CODEX_CLI],
      cwd: dir,
      env: {
        ...process.env,
        FAKE_CODEX_SCENARIO: "slow",
        FAKE_CODEX_IGNORE_SIGTERM: "1"
      }
    }
  });
  t.after(async () => {
    await driver.close();
  });

  let childPid = null;
  let sawChunk = false;
  const turnPromise = driver.runTurn({
    cwd: dir,
    promptBlocks: [{ type: "text", text: "hang codex" }],
    onChildSpawned: (info) => {
      childPid = info.pid;
    },
    onSessionUpdate: (event) => {
      if (event.type === "agent_message_chunk") sawChunk = true;
    }
  });

  await pollUntil(() => childPid !== null && sawChunk, { label: "codex child streaming in slow scenario" });
  const child = driver._activeRun?.child;
  let sigtermCalls = 0;
  if (child && typeof child.kill === "function") {
    const originalKill = child.kill.bind(child);
    child.kill = (...args) => {
      if (args[0] === "SIGTERM") sigtermCalls += 1;
      return originalKill(...args);
    };
  }
  const startedAt = Date.now();
  const [c1, c2] = await Promise.all([
    driver.cancel({ reason: "first", graceMs: 0 }),
    driver.cancel({ reason: "second", graceMs: 0 })
  ]);
  assert.deepEqual(c1, c2);
  assert.deepEqual(c1, { cancelled: true, forcedCancel: true });
  // Only one SIGTERM attempt from the memoized cancel (never duplicated by the 2nd concurrent call).
  assert.ok(sigtermCalls <= 1, `expected at most 1 SIGTERM call, got ${sigtermCalls}`);

  const result = await turnPromise;
  assert.equal(result.stopReason, "cancelled");
  assert.ok(Date.now() - startedAt < 5000);

  const closeStatus1 = await driver.close();
  const closeStatus2 = await driver.close();
  assert.equal(closeStatus1.exitConfirmed, true);
  assert.equal(closeStatus1.forced, true);
  assert.deepEqual(closeStatus2, closeStatus1);
  assert.equal(driver.exitStatus.exitConfirmed, true);
  assert.equal(driver.exitStatus.forced, true);
  assert.equal(isPidAlive(childPid), false);
});

// ---------------------------------------------------------------------------
// 7b. Regression tests for bounded shutdown, setup-phase cancel error clearing,
//     and late cancel after terminal JSON-RPC failure
// ---------------------------------------------------------------------------

test("runtime.close() stays bounded even when an ignoring agent already started a 3000ms acp_cancel grace window", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const tracePath = path.join(dir, "trace.jsonl");
  const core = createV2Core({ dataDir });
  t.after(async () => {
    await core.close();
  });

  const dispatched = await core.handleDispatch({
    command: process.execPath,
    args: [FAKE_ACP_AGENT, "--scenario", "cancel-ignored", "--trace", tracePath],
    cwd: dir,
    prompt: "ignore cancel then host closes",
    wait_ms: 0
  });
  assert.equal(dispatched.ok, true);

  await pollUntil(() => readTrace(tracePath).some((entry) => entry.message?.method === "session/prompt"), {
    label: "session/prompt reached"
  });

  const cancelRes = await core.handleCancel({ task_id: dispatched.task_id });
  assert.equal(cancelRes.ok, true);
  assert.equal(cancelRes.state, "cancelling");

  const closeStart = Date.now();
  await core.close();
  const closeElapsed = Date.now() - closeStart;
  // Must NOT wait for the full 3000ms grace + 2000ms terminate window.
  assert.ok(closeElapsed < 2200, `expected bounded runtime.close(), took ${closeElapsed}ms`);

  const record = readTaskRecord(dataDir, dispatched.task_id);
  assert.ok(record);
  assert.ok(["cancelled", "unknown"].includes(record.lifecycle_state), `unexpected state: ${record.lifecycle_state}`);
  assert.equal(record.active_child, null);
});

test("acp_cancel during hung session/set_mode clears error fields on cancelled task", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const tracePath = path.join(dir, "trace.jsonl");
  const modeHangAgent = writeInlineAgent(dir, "set-mode-hang.mjs", `
import fs from "node:fs";
import { createInterface } from "node:readline";
const tracePath = process.argv[2];
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
const log = (entry) => fs.appendFileSync(tracePath, JSON.stringify(entry) + "\\n");
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  log(msg);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-mode-hang" } });
    return;
  }
  if (msg.method === "session/set_mode") {
    setInterval(() => {}, 1000);
  }
});
`);

  const core = createV2Core({ dataDir });
  t.after(async () => {
    await core.close();
  });

  const dispatched = await core.handleDispatch({
    command: process.execPath,
    args: [modeHangAgent, tracePath],
    cwd: dir,
    prompt: "cancel during set_mode",
    mode: "plan",
    wait_ms: 0
  });
  assert.equal(dispatched.ok, true);

  await pollUntil(() => readTrace(tracePath).some((entry) => entry.method === "session/set_mode"), {
    label: "session/set_mode in flight"
  });

  const cancelled = await core.handleCancel({ task_id: dispatched.task_id });
  assert.equal(cancelled.ok, true);

  const record = await pollUntil(() => {
    const rec = readTaskRecord(dataDir, dispatched.task_id);
    return rec && rec.lifecycle_state === "cancelled" ? rec : null;
  }, { label: "cancelled during set_mode" });

  assert.equal(record.lifecycle_state, "cancelled");
  assert.equal(record.forced_cancel, false);
  assert.equal(record.last_error, null);
  assert.equal(record.turns.at(-1).error, null);
  assert.equal(record.turns.at(-1).diagnostics.prompt_delivered, false);
  assert.equal(record.turns.at(-1).diagnostics.error_code, null);
  assert.equal(record.active_child, null);
});

test("late acp_cancel arriving after agent returns JSON-RPC auth error does not overwrite failed state", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const authErrorAgent = writeInlineAgent(dir, "auth-error-stay-alive.mjs", `
import { createInterface } from "node:readline";
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
setInterval(() => {}, 1000);
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-auth-err" } });
    return;
  }
  if (msg.method === "session/prompt") {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Authentication required" } });
  }
});
`);

  const originalCollect = AcpConnection.prototype.collectDiagnostics;
  const diagStarted = createDeferred();
  const diagRelease = createDeferred();
  AcpConnection.prototype.collectDiagnostics = async function patchedCollect(options) {
    diagStarted.resolve();
    await diagRelease.promise;
    return await originalCollect.call(this, options);
  };
  t.after(() => {
    diagRelease.resolve();
    AcpConnection.prototype.collectDiagnostics = originalCollect;
  });

  const core = createV2Core({ dataDir });
  t.after(async () => {
    await core.close();
  });

  const dispatched = await core.handleDispatch({
    command: process.execPath,
    args: [authErrorAgent],
    cwd: dir,
    prompt: "trigger auth error",
    wait_ms: 0
  });
  assert.equal(dispatched.ok, true);

  // Wait until prompt already returned -32000 and AcpDriver is inside catch/collectDiagnostics.
  await diagStarted.promise;
  await core.handleCancel({ task_id: dispatched.task_id, reason: "late_cancel" });
  diagRelease.resolve();

  const record = await pollUntil(() => {
    const rec = readTaskRecord(dataDir, dispatched.task_id);
    return rec && ["failed", "cancelled", "unknown"].includes(rec.lifecycle_state) ? rec : null;
  }, { label: "terminal state after late cancel on auth error" });

  assert.equal(record.lifecycle_state, "failed");
  assert.equal(record.forced_cancel, false);
  assert.equal(record.turns.at(-1).error?.code, "auth_required");
  assert.equal(record.active_child, null);
});

// ---------------------------------------------------------------------------
// 8. Host MCP stdio EOF cleans up active ACP (waiting_permission) and Codex turns cleanly
// ---------------------------------------------------------------------------

test("MCP server stdin EOF cleanly terminates active ACP waiting_permission and Codex turns without SIGKILL", { timeout: 30000 }, async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const env = {
    ...process.env,
    BUNNY_ACP_DATA_DIR: dataDir
  };

  const server = spawn(process.execPath, [SERVER_PATH], {
    cwd: dir,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true
  });
  const serverExited = new Promise((resolve) => server.once("close", (code, signal) => resolve({ code, signal })));
  t.after(async () => {
    try { fs.writeFileSync(path.join(dir, "finish"), "ok"); } catch {}
    if (server.exitCode === null && server.signalCode === null) {
      server.kill("SIGKILL");
      await serverExited;
    }
  });

  let nextId = 0;
  const pending = new Map();
  const rl = createInterface({ input: server.stdout });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    const waiter = pending.get(msg.id);
    if (waiter) {
      pending.delete(msg.id);
      waiter(msg);
    }
  });

  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`RPC timeout for ${method}`));
    }, 10000);
    pending.set(id, (msg) => {
      clearTimeout(timer);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
    });
    server.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });

  await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "eof-test", version: "1" }
  });
  server.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

  const callTool = async (name, args) => (await rpc("tools/call", { name, arguments: args })).structuredContent;

  const permWaitAgent = writeInlineAgent(dir, "eof-perm-agent.mjs", `
import { createInterface } from "node:readline";
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
let promptId = null;
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-eof-perm" } });
    return;
  }
  if (msg.method === "session/prompt") {
    promptId = msg.id;
    send({
      jsonrpc: "2.0",
      id: 881,
      method: "session/request_permission",
      params: {
        sessionId: "sess-eof-perm",
        toolCall: { toolCallId: "tc-eof-1", kind: "execute", title: "Run build" },
        options: [{ optionId: "allow-once-eof", name: "Allow once", kind: "allow_once" }]
      }
    });
    return;
  }
  if (msg.method === "session/cancel" && promptId !== null) {
    send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "cancelled" } });
    promptId = null;
  }
});
`);

  const acpTask = await callTool("acp_dispatch", {
    command: process.execPath,
    args: [permWaitAgent],
    cwd: dir,
    prompt: "wait permission then EOF",
    permission_mode: "on-request",
    wait_ms: 5000
  });
  assert.equal(acpTask.ok, true);
  assert.equal(acpTask.state, "waiting_permission");

  const codexTask = await callTool("acp_dispatch", {
    command: process.execPath,
    driver: "codex",
    args: [STDIO_CODEX_CLI, "hold", dir],
    cwd: dir,
    prompt: "hold codex until EOF",
    wait_ms: 0
  });
  assert.equal(codexTask.ok, true);

  const acpPid = await pollUntil(() => readTaskRecord(dataDir, acpTask.task_id)?.active_child?.pid ?? null, {
    label: "acp child pid recorded"
  });
  const codexPid = await pollUntil(() => readTaskRecord(dataDir, codexTask.task_id)?.active_child?.pid ?? null, {
    label: "codex child pid recorded"
  });

  // Simulate host crash / MCP client disconnect via stdin EOF.
  server.stdin.end();

  const exitInfo = await Promise.race([
    serverExited,
    new Promise((_, reject) => setTimeout(() => reject(new Error("MCP server did not exit cleanly after stdin EOF")), 8000))
  ]);
  assert.equal(exitInfo.signal, null);
  assert.equal(exitInfo.code, 0);

  await pollUntil(() => !isPidAlive(acpPid) && !isPidAlive(codexPid), {
    timeoutMs: 5000,
    label: "both child processes reaped after MCP stdin EOF"
  });

  const acpFinal = readTaskRecord(dataDir, acpTask.task_id);
  const codexFinal = readTaskRecord(dataDir, codexTask.task_id);
  assert.equal(acpFinal.active_child, null);
  assert.equal(codexFinal.active_child, null);
  assert.ok(["cancelled", "interrupted"].includes(acpFinal.lifecycle_state), `unexpected ACP state: ${acpFinal.lifecycle_state}`);
  assert.ok(["cancelled", "interrupted"].includes(codexFinal.lifecycle_state), `unexpected Codex state: ${codexFinal.lifecycle_state}`);
});
