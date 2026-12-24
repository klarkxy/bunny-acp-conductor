import { simulateRestart } from "./fixtures/departed-owner.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createConductorRuntime } from "../src/conductor/runtime.mjs";
import { createLogger } from "../src/log.mjs";
import { AcpConnection, AcpV1Adapter, getTrackedProcessCount } from "../src/acp/index.mjs";
import { openStore } from "../src/store.mjs";
import { computeRequestFingerprint } from "../src/store/domain.mjs";
import { getProcessStartTimeAsync } from "../src/store/process-info.mjs";
import {
  createTempDir,
  removeTempDir,
  makeFakeProfile,
  readTrace,
  waitFor,
  sleep,
  isProcessAlive,
  createLogCapture
} from "./fixtures/acp-test-helpers.mjs";

const silentLogger = createLogger({ stream: { write() { return true; } } });
const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const crashHelperPath = path.join(ROOT, "test", "fixtures", "conductor-crash-helper.mjs");

function writeConfig(dataDir, profiles, settings) {
  fs.mkdirSync(dataDir, { recursive: true });
  const config = { schemaVersion: 1, profiles };
  if (settings !== undefined) config.settings = settings;
  fs.writeFileSync(path.join(dataDir, "config.json"), JSON.stringify(config, null, 2), "utf8");
}

function setupRoot(prefix = "bac-cancel-") {
  const root = createTempDir(prefix);
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  const dataDir = path.join(root, "data");
  return { root, workspace, dataDir };
}

function makeRuntime(dataDir, options = {}) {
  return createConductorRuntime({ dataDir, logger: silentLogger, ...options });
}

function createArgs(workspace, overrides = {}) {
  return {
    bunny_item_id: "item-1",
    bunny_task_id: "task-1",
    agent_profile_id: "fake-acp",
    cwd: workspace,
    prompt: [{ type: "text", text: "hello" }],
    idempotency_key: "create-1",
    ...overrides
  };
}

function followArgs(taskId, overrides = {}) {
  return {
    task_id: taskId,
    prompt: [{ type: "text", text: "follow up" }],
    idempotency_key: "follow-1",
    ...overrides
  };
}

async function waitTaskStatus(store, taskId, status, timeoutMs = 8000) {
  await waitFor(() => store.getTask(taskId)?.status === status, {
    timeoutMs,
    description: "task " + taskId + " status " + status
  });
  return store.getTask(taskId);
}

async function waitTurnPhase(store, turnId, phase, timeoutMs = 8000) {
  await waitFor(() => store.getTurn(turnId)?.phase === phase, {
    timeoutMs,
    description: "turn " + turnId + " phase " + phase
  });
  return store.getTurn(turnId);
}

async function collectEvents(runtime, taskId) {
  const events = [];
  let afterCursor = 0;
  for (let pageIndex = 0; pageIndex < 50; pageIndex += 1) {
    const page = await runtime.handlers.acp_list_events({ task_id: taskId, after_cursor: afterCursor, limit: 500 });
    assert.equal(page.ok, true, JSON.stringify(page));
    events.push(...page.events);
    if (!page.has_more) break;
    afterCursor = page.next_cursor;
  }
  return events;
}

function taskFilePath(dataDir, taskId) {
  return path.join(dataDir, "tasks", taskId + ".json");
}

function readTaskDocument(dataDir, taskId) {
  try {
    return JSON.parse(fs.readFileSync(taskFilePath(dataDir, taskId), "utf8"));
  } catch {
    return null;
  }
}

function readActiveChild(dataDir, taskId) {
  const document = readTaskDocument(dataDir, taskId);
  return document?.active_child ?? null;
}

async function waitActiveChild(dataDir, taskId, { timeoutMs = 5000, requireStartedAt = true } = {}) {
  let record = null;
  await waitFor(() => {
    const candidate = readActiveChild(dataDir, taskId);
    if (!candidate || !Number.isInteger(candidate.pid)) return false;
    if (requireStartedAt && typeof candidate.started_at !== "string") return false;
    record = candidate;
    return true;
  }, { timeoutMs, description: "active_child record for " + taskId });
  return record;
}

async function waitPidDead(pid, timeoutMs = 5000, description = "pid " + pid + " dead") {
  await waitFor(() => !isProcessAlive(pid), { timeoutMs, description });
}

function readPidFile(pidFile) {
  try {
    const value = Number(fs.readFileSync(pidFile, "utf8").trim());
    return Number.isInteger(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

function spawnSleeper() {
  return spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
    windowsHide: true
  });
}

test("acp_cancel_task confirms cancellation, premarks unfinished tool calls and keeps the session usable", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "cancel-responsive",
    trace,
    uniqueSessions: true,
    env: { CANCEL_SAMPLE: "cancel-exact-secret" },
    allowedCwdRoots: [workspace]
  })]);
  const runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });
  const created = await runtime.handlers.acp_create_task(createArgs(workspace, {
    bunny_task_id: "task-responsive",
    idempotency_key: "responsive-create"
  }));
  assert.equal(created.ok, true, JSON.stringify(created));
  await waitFor(async () => {
    const events = await collectEvents(runtime, created.task_id);
    return events.some((event) => event.type === "tool_call" && event.payload?.toolCallId === "call-pending-1");
  }, { timeoutMs: 5000, description: "fake cancel-responsive prompt ready" });

  const cancelled = await runtime.handlers.acp_cancel_task({
    task_id: created.task_id,
    bunny_item_id: "item-1",
    bunny_task_id: "task-responsive",
    reason: "operator stop cancel-exact-secret token=rawSecret123"
  });
  assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
  assert.equal(cancelled.accepted, true);
  assert.equal(cancelled.status, "cancelling");
  assert.equal(cancelled.already_terminal, false);
  assert.equal(typeof cancelled.cancel_requested_at, "string");
  assert.equal(cancelled.cancel_grace_ms, 10000);

  const task = await waitTaskStatus(runtime.store, created.task_id, "cancelled");
  const turn = runtime.store.getTurn(created.turn_id);
  assert.equal(turn.phase, "cancelled");
  assert.equal(turn.forced_cancel, false);
  assert.equal(turn.stop_reason, "cancelled");
  assert.equal(turn.prompt_delivered, true);
  assert.equal(turn.error, null);
  assert.equal(task.prompt_delivered, true);
  assert.equal(task.last_error, null);
  assert.equal(typeof task.cancel_requested_at, "string");

  await waitFor(async () => {
    const events = await collectEvents(runtime, created.task_id);
    return events.some((event) => event.payload?.content?.text === "late after cancel response");
  }, { timeoutMs: 4000, description: "late update after cancelled response" });

  const events = await collectEvents(runtime, created.task_id);
  const requested = events.find((event) => event.type === "cancel_requested");
  assert.ok(requested, "cancel_requested event must exist");
  assert.equal(requested.turn_id, created.turn_id);
  assert.equal(requested.late, false);
  assert.equal(typeof requested.payload.reason, "string");
  assert.equal(requested.payload.reason.includes("cancel-exact-secret"), true);
  assert.equal(requested.payload.reason.includes("rawSecret123"), false);
  assert.match(requested.payload.reason, /\[REDACTED\]/);
  assert.equal(requested.payload.cancel_grace_ms, 10000);

  const premarked = events.filter((event) => event.type === "tool_call_update" && event.payload?.premarked === true);
  assert.equal(premarked.length, 1, JSON.stringify(premarked));
  assert.equal(premarked[0].payload.toolCallId, "call-pending-1");
  assert.equal(premarked[0].payload.status, "cancelled");
  assert.equal(premarked[0].turn_id, created.turn_id);
  assert.equal(premarked[0].late, false);
  assert.equal(events.some((event) => event.payload?.toolCallId === "call-completed-1" && event.payload?.status === "cancelled"), false);

  const late = events.find((event) => event.payload?.content?.text === "late after cancel response");
  assert.equal(late.late, true);
  assert.equal(late.turn_id, null);
  assert.equal(runtime.store.getTask(created.task_id).status, "cancelled");

  const eventCount = events.length;
  const repeat = await runtime.handlers.acp_cancel_task({ task_id: created.task_id });
  assert.equal(repeat.ok, true);
  assert.equal(repeat.accepted, false);
  assert.equal(repeat.already_terminal, true);
  assert.equal(repeat.status, "cancelled");
  await sleep(40);
  assert.equal((await collectEvents(runtime, created.task_id)).length, eventCount);
  assert.equal(readTrace(trace).filter((message) => message.method === "session/cancel").length, 1);

  const missing = await runtime.handlers.acp_cancel_task({ task_id: "ct_missing" });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, "task_not_found");
  const mismatch = await runtime.handlers.acp_cancel_task({ task_id: created.task_id, bunny_item_id: "other-item" });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.error.code, "task_mapping_mismatch");

  const followed = await runtime.handlers.acp_follow_up(followArgs(created.task_id, {
    prompt: [{ type: "text", text: "hello after cancel" }],
    idempotency_key: "responsive-follow"
  }));
  assert.equal(followed.ok, true, JSON.stringify(followed));
  assert.equal(followed.external_session_id, created.external_session_id);
  assert.equal(followed.status, "running");
  const secondTurn = await waitTurnPhase(runtime.store, followed.turn_id, "completed");
  assert.equal(secondTurn.stop_reason, "end_turn");
  const messages = readTrace(trace);
  assert.equal(messages.filter((message) => message.method === "initialize").length, 1);
  assert.equal(messages.filter((message) => message.method === "session/new").length, 1);
  assert.equal(messages.filter((message) => message.method === "session/prompt").length, 2);
  assert.equal(messages.filter((message) => message.method === "session/cancel").length, 1);
});

test("repeated cancel is idempotent while an ignoring agent is force-terminated with its process tree and diagnostics", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  const grandchildPidFile = path.join(root, "grandchild.pid");
  const capture = createLogCapture();
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "cancel-ignored",
    trace,
    grandchildPidFile,
    allowedCwdRoots: [workspace],
    cancel_grace_ms: 1000
  })]);
  const runtime = createConductorRuntime({ dataDir, logger: createLogger({ stream: capture.stream }) });
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });
  const created = await runtime.handlers.acp_create_task(createArgs(workspace, {
    bunny_task_id: "task-ignored",
    idempotency_key: "ignored-create"
  }));
  assert.equal(created.ok, true, JSON.stringify(created));
  await waitFor(async () => {
    const events = await collectEvents(runtime, created.task_id);
    return events.some((event) => event.type === "tool_call" && event.payload?.toolCallId === "call-ignored-1");
  }, { timeoutMs: 5000, description: "fake cancel-ignored prompt ready" });
  const record = await waitActiveChild(dataDir, created.task_id);
  const grandchildPid = await waitFor(() => readPidFile(grandchildPidFile), { timeoutMs: 4000, description: "grandchild pid file" });
  assert.equal(isProcessAlive(record.pid), true);
  assert.equal(isProcessAlive(grandchildPid), true);

  const first = await runtime.handlers.acp_cancel_task({ task_id: created.task_id, reason: "stop ignoring" });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.accepted, true);
  assert.equal(first.status, "cancelling");
  assert.equal(first.already_terminal, false);
  assert.equal(first.cancel_grace_ms, 1000);
  const second = await runtime.handlers.acp_cancel_task({ task_id: created.task_id });
  assert.equal(second.ok, true);
  assert.equal(second.status, "cancelling");
  assert.equal(second.already_terminal, false);

  const task = await waitTaskStatus(runtime.store, created.task_id, "cancelled", 9000);
  const turn = runtime.store.getTurn(created.turn_id);
  assert.equal(turn.phase, "cancelled");
  assert.equal(turn.forced_cancel, true);
  assert.equal(turn.prompt_delivered, "unknown");
  assert.equal(turn.stop_reason, null);
  assert.equal(turn.reason, "cancel_grace_expired");
  assert.equal(task.prompt_delivered, "unknown");
  assert.equal(task.last_error, null);

  await waitPidDead(record.pid, 4000, "agent pid dead after forced cancel");
  await waitPidDead(grandchildPid, 4000, "grandchild pid dead after forced cancel");
  await waitFor(() => readActiveChild(dataDir, created.task_id) === null, { timeoutMs: 3000, description: "active_child cleared" });

  const events = await collectEvents(runtime, created.task_id);
  const diagnostics = events.find((event) => event.type === "cancel_diagnostics");
  assert.ok(diagnostics, "cancel_diagnostics event must exist");
  assert.equal(diagnostics.payload.outcome, "cancelled");
  assert.equal(diagnostics.payload.forced_cancel, true);
  assert.equal(diagnostics.payload.prompt_delivered, "unknown");
  assert.equal(diagnostics.payload.reason, "cancel_grace_expired");
  assert.equal(diagnostics.payload.grace_ms, 1000);
  assert.equal(diagnostics.payload.forced_termination.confirmed, true);
  assert.equal(diagnostics.payload.forced_termination.pid, record.pid);
  assert.equal(diagnostics.payload.forced_termination.process_alive, false);
  assert.equal(typeof diagnostics.payload.forced_termination.stderr_summary, "object");
  const ignored = events.find((event) => event.payload?.content?.text === "cancel ignored");
  assert.ok(ignored);
  assert.equal(ignored.turn_id, created.turn_id);
  assert.equal(ignored.late, false);

  const logs = capture.records();
  assert.ok(logs.some((entry) => entry.event === "task_cancel_requested"));
  assert.ok(logs.some((entry) => entry.event === "task_cancel_forced"));
  const messages = readTrace(trace);
  assert.equal(messages.filter((message) => message.method === "session/prompt").length, 1);
  assert.equal(messages.filter((message) => message.method === "session/cancel").length, 1);

  const follow = await runtime.handlers.acp_follow_up(followArgs(created.task_id, { idempotency_key: "ignored-follow" }));
  assert.equal(follow.ok, false);
  assert.equal(follow.error.code, "task_not_followable");
  const repeat = await runtime.handlers.acp_cancel_task({ task_id: created.task_id });
  assert.equal(repeat.ok, true);
  assert.equal(repeat.accepted, false);
  assert.equal(repeat.already_terminal, true);
  assert.equal(readTrace(trace).filter((message) => message.method === "session/cancel").length, 1);
});

test("updates arriving after forced termination begins are recorded as late events without changing the terminal state", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "cancel-ignored-updates",
    delayMs: 1200,
    trace,
    allowedCwdRoots: [workspace],
    cancel_grace_ms: 1000
  })]);
  const originalTerminate = AcpConnection.prototype.terminate;
  let terminateCalls = 0;
  AcpConnection.prototype.terminate = function patchedTerminate(options) {
    terminateCalls += 1;
    return sleep(800).then(() => originalTerminate.call(this, options));
  };
  const runtime = makeRuntime(dataDir);
  t.after(async () => {
    AcpConnection.prototype.terminate = originalTerminate;
    await runtime.close();
    removeTempDir(root);
  });
  const created = await runtime.handlers.acp_create_task(createArgs(workspace, {
    bunny_task_id: "task-late-force",
    idempotency_key: "late-force-create"
  }));
  assert.equal(created.ok, true, JSON.stringify(created));
  await waitFor(async () => {
    const events = await collectEvents(runtime, created.task_id);
    return events.some((event) => event.type === "tool_call" && event.payload?.toolCallId === "call-ignored-1");
  }, { timeoutMs: 5000, description: "fake cancel-ignored-updates prompt ready" });
  const cancel = await runtime.handlers.acp_cancel_task({ task_id: created.task_id });
  assert.equal(cancel.ok, true);
  const task = await waitTaskStatus(runtime.store, created.task_id, "cancelled", 10000);
  assert.equal(task.prompt_delivered, "unknown");
  const turn = runtime.store.getTurn(created.turn_id);
  assert.equal(turn.forced_cancel, true);
  assert.equal(turn.reason, "cancel_grace_expired");
  assert.ok(terminateCalls >= 1);
  await waitFor(async () => {
    const events = await collectEvents(runtime, created.task_id);
    return events.some((event) => event.payload?.content?.text === "update after force start");
  }, { timeoutMs: 5000, description: "post-force late update persisted" });
  const events = await collectEvents(runtime, created.task_id);
  const beforeGrace = events.find((event) => event.payload?.content?.text === "cancel received before grace");
  assert.ok(beforeGrace);
  assert.equal(beforeGrace.turn_id, created.turn_id);
  assert.equal(beforeGrace.late, false);
  const afterForce = events.find((event) => event.payload?.content?.text === "update after force start");
  assert.ok(afterForce);
  assert.equal(afterForce.turn_id, null);
  assert.equal(afterForce.late, true);
  assert.equal(runtime.store.getTask(created.task_id).status, "cancelled");
  assert.equal(runtime.store.getTurn(created.turn_id).forced_cancel, true);
});

test("an agent crash during cancellation converges to unknown without replay", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "cancel-crash",
    trace,
    allowedCwdRoots: [workspace],
    cancel_grace_ms: 1000
  })]);
  const runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });
  const created = await runtime.handlers.acp_create_task(createArgs(workspace, {
    bunny_task_id: "task-crash-cancel",
    idempotency_key: "crash-cancel-create"
  }));
  assert.equal(created.ok, true);
  await sleep(40);
  const cancel = await runtime.handlers.acp_cancel_task({ task_id: created.task_id });
  assert.equal(cancel.ok, true);
  const task = await waitTaskStatus(runtime.store, created.task_id, "unknown");
  const turn = runtime.store.getTurn(created.turn_id);
  assert.equal(turn.phase, "unknown");
  assert.equal(turn.prompt_delivered, "unknown");
  assert.equal(turn.forced_cancel, null);
  assert.equal(turn.reason, "prompt_response_unknown");
  assert.equal(task.prompt_delivered, "unknown");
  assert.equal(task.last_error.code, "process_exited");
  const follow = await runtime.handlers.acp_follow_up(followArgs(created.task_id, { idempotency_key: "crash-cancel-follow" }));
  assert.equal(follow.ok, false);
  assert.equal(follow.error.code, "task_not_followable");
  const messages = readTrace(trace);
  assert.equal(messages.filter((message) => message.method === "session/prompt").length, 1);
  assert.equal(messages.filter((message) => message.method === "session/cancel").length, 1);
  await waitFor(() => readActiveChild(dataDir, created.task_id) === null, { timeoutMs: 3000, description: "active_child cleared after crash" });
});

test("a non-cancelled stop reason received during cancellation is preserved as completed", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "cancel-end-turn",
    trace,
    allowedCwdRoots: [workspace],
    cancel_grace_ms: 1000
  })]);
  const runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });
  const created = await runtime.handlers.acp_create_task(createArgs(workspace, {
    bunny_task_id: "task-end-turn",
    idempotency_key: "end-turn-create"
  }));
  assert.equal(created.ok, true);
  await sleep(40);
  const cancel = await runtime.handlers.acp_cancel_task({ task_id: created.task_id });
  assert.equal(cancel.ok, true);
  const task = await waitTaskStatus(runtime.store, created.task_id, "completed");
  const turn = runtime.store.getTurn(created.turn_id);
  assert.equal(turn.phase, "completed");
  assert.equal(turn.stop_reason, "end_turn");
  assert.equal(turn.forced_cancel, null);
  assert.equal(turn.prompt_delivered, true);
  assert.equal(task.prompt_delivered, true);
  const followed = await runtime.handlers.acp_follow_up(followArgs(created.task_id, {
    prompt: [{ type: "text", text: "after completed cancellation" }],
    idempotency_key: "end-turn-follow"
  }));
  assert.equal(followed.ok, true, JSON.stringify(followed));
  const secondTurn = await waitTurnPhase(runtime.store, followed.turn_id, "completed");
  assert.equal(secondTurn.stop_reason, "end_turn");
  const messages = readTrace(trace);
  assert.equal(messages.filter((message) => message.method === "session/prompt").length, 2);
  assert.equal(messages.filter((message) => message.method === "session/cancel").length, 1);
});

test("a JSON-RPC error received during cancellation fails the turn with prompt_delivered=true", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "cancel-error",
    trace,
    allowedCwdRoots: [workspace],
    cancel_grace_ms: 1000
  })]);
  const runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });
  const created = await runtime.handlers.acp_create_task(createArgs(workspace, {
    bunny_task_id: "task-cancel-error",
    idempotency_key: "cancel-error-create"
  }));
  assert.equal(created.ok, true);
  await sleep(40);
  const cancel = await runtime.handlers.acp_cancel_task({ task_id: created.task_id });
  assert.equal(cancel.ok, true);
  const task = await waitTaskStatus(runtime.store, created.task_id, "failed");
  const turn = runtime.store.getTurn(created.turn_id);
  assert.equal(turn.phase, "failed");
  assert.equal(turn.forced_cancel, null);
  assert.equal(turn.prompt_delivered, true);
  assert.equal(turn.error.code, "agent_error");
  assert.equal(turn.error.details.jsonrpc_code, -32602);
  assert.equal(task.prompt_delivered, true);
  const follow = await runtime.handlers.acp_follow_up(followArgs(created.task_id, { idempotency_key: "cancel-error-follow" }));
  assert.equal(follow.ok, false);
  assert.equal(follow.error.code, "task_not_followable");
});

test("a -32800 JSON-RPC cancellation error confirms cancellation and allows follow-up", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "cancel-error-cancelled",
    trace,
    allowedCwdRoots: [workspace],
    cancel_grace_ms: 1000
  })]);
  const runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });
  const created = await runtime.handlers.acp_create_task(createArgs(workspace, {
    bunny_task_id: "task-cancel-32800",
    idempotency_key: "cancel-32800-create"
  }));
  assert.equal(created.ok, true);
  await sleep(40);
  const cancel = await runtime.handlers.acp_cancel_task({ task_id: created.task_id });
  assert.equal(cancel.ok, true);
  const task = await waitTaskStatus(runtime.store, created.task_id, "cancelled");
  const turn = runtime.store.getTurn(created.turn_id);
  assert.equal(turn.phase, "cancelled");
  assert.equal(turn.forced_cancel, false);
  assert.equal(turn.stop_reason, "cancelled");
  assert.equal(turn.prompt_delivered, true);
  assert.equal(task.prompt_delivered, true);
  const followed = await runtime.handlers.acp_follow_up(followArgs(created.task_id, {
    prompt: [{ type: "text", text: "after 32800" }],
    idempotency_key: "cancel-32800-follow"
  }));
  assert.equal(followed.ok, true, JSON.stringify(followed));
  const secondTurn = await waitTurnPhase(runtime.store, followed.turn_id, "completed");
  assert.equal(secondTurn.stop_reason, "end_turn");
  const messages = readTrace(trace);
  assert.equal(messages.filter((message) => message.method === "session/prompt").length, 2);
  assert.equal(messages.filter((message) => message.method === "session/cancel").length, 1);
});

test("pre-dispatch cancellation during the initialize handshake reaps the process before any session exists", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "init-hang",
    trace,
    allowedCwdRoots: [workspace],
    setup_timeout_ms: 8000
  })]);
  const runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });
  const store = await runtime.open();
  const createPromise = runtime.handlers.acp_create_task(createArgs(workspace, {
    bunny_task_id: "task-init-hang",
    idempotency_key: "init-hang-create"
  }));
  await waitFor(() => store.listTasksByBunny("item-1", "task-init-hang").length === 1, {
    timeoutMs: 5000,
    description: "task created before initialize hang"
  });
  const snapshot = store.listTasksByBunny("item-1", "task-init-hang")[0];
  await waitFor(() => readTrace(trace).some((message) => message.method === "initialize"), {
    timeoutMs: 5000,
    description: "initialize request in flight"
  });
  const record = await waitActiveChild(dataDir, snapshot.task_id);
  assert.equal(isProcessAlive(record.pid), true);
  const cancel = await runtime.handlers.acp_cancel_task({ task_id: snapshot.task_id });
  assert.equal(cancel.ok, true);
  assert.equal(cancel.status, "cancelling");
  const createResult = await createPromise;
  assert.equal(createResult.ok, false);
  assert.equal(createResult.error.details.prompt_delivered, false);
  assert.ok(["cancelled", "cancelling"].includes(createResult.error.details.status), JSON.stringify(createResult));
  const task = await waitTaskStatus(store, snapshot.task_id, "cancelled");
  const turn = store.getTurn(snapshot.current_turn_id);
  assert.equal(turn.phase, "cancelled");
  assert.equal(turn.forced_cancel, true);
  assert.equal(turn.prompt_delivered, false);
  assert.equal(turn.reason, "cancelled_before_dispatch");
  assert.equal(task.prompt_delivered, false);
  assert.equal(store.getBinding(snapshot.task_id), null);
  await waitPidDead(record.pid);
  const messages = readTrace(trace);
  assert.equal(messages.filter((message) => message.method === "session/new").length, 0);
  assert.equal(messages.filter((message) => message.method === "session/prompt").length, 0);
  assert.equal(messages.filter((message) => message.method === "session/cancel").length, 0);
});

test("pre-dispatch cancellation during session setup reaps the process, keeps retry safety and sends no session/cancel or prompt", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "session-new-hang",
    trace,
    uniqueSessions: true,
    allowedCwdRoots: [workspace],
    setup_timeout_ms: 8000
  })]);
  const runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });
  const args = createArgs(workspace, {
    bunny_task_id: "task-pre-dispatch",
    idempotency_key: "pre-dispatch-create"
  });
  const store = await runtime.open();
  const createPromise = runtime.handlers.acp_create_task(args);
  await waitFor(() => store.listTasksByBunny("item-1", "task-pre-dispatch").length === 1, {
    timeoutMs: 5000,
    description: "task created before session_new hang"
  });
  const taskSnapshot = store.listTasksByBunny("item-1", "task-pre-dispatch")[0];
  await waitFor(() => readTrace(trace).some((message) => message.method === "session/new"), {
    timeoutMs: 5000,
    description: "session/new request in flight"
  });
  const record = await waitActiveChild(dataDir, taskSnapshot.task_id);
  assert.equal(isProcessAlive(record.pid), true);
  const cancel = await runtime.handlers.acp_cancel_task({ task_id: taskSnapshot.task_id });
  assert.equal(cancel.ok, true, JSON.stringify(cancel));
  assert.equal(cancel.accepted, true);
  assert.equal(cancel.status, "cancelling");
  const createResult = await createPromise;
  assert.equal(createResult.ok, false);
  assert.equal(createResult.error.details.task_id, taskSnapshot.task_id);
  assert.equal(createResult.error.details.prompt_delivered, false);
  assert.ok(["cancelled", "cancelling"].includes(createResult.error.details.status), JSON.stringify(createResult));

  const task = await waitTaskStatus(runtime.store, taskSnapshot.task_id, "cancelled");
  const turn = runtime.store.getTurn(taskSnapshot.current_turn_id);
  assert.equal(turn.phase, "cancelled");
  assert.equal(turn.forced_cancel, true);
  assert.equal(turn.prompt_delivered, false);
  assert.equal(turn.stop_reason, null);
  assert.equal(turn.reason, "cancelled_before_dispatch");
  assert.equal(task.prompt_delivered, false);
  assert.equal(runtime.store.getBinding(taskSnapshot.task_id), null);
  await waitPidDead(record.pid);
  const messages = readTrace(trace);
  assert.equal(messages.filter((message) => message.method === "session/cancel").length, 0);
  assert.equal(messages.filter((message) => message.method === "session/prompt").length, 0);

  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "normal",
    trace,
    uniqueSessions: true,
    allowedCwdRoots: [workspace]
  })]);
  const retried = await runtime.handlers.acp_create_task(args);
  assert.equal(retried.ok, true, JSON.stringify(retried));
  assert.equal(retried.reused, false);
  assert.equal(retried.reattempt, true);
  assert.equal(retried.previous_task_id, taskSnapshot.task_id);
  assert.notEqual(retried.task_id, taskSnapshot.task_id);
  await waitTurnPhase(runtime.store, retried.turn_id, "completed");
  assert.equal(runtime.store.getTask(taskSnapshot.task_id).superseded_by_task_id, retried.task_id);
});

test("pre-dispatch cancellation during follow-up restore keeps the binding and allows a later follow-up", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "normal",
    trace,
    uniqueSessions: true,
    allowedCwdRoots: [workspace]
  })]);
  let runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });
  const created = await runtime.handlers.acp_create_task(createArgs(workspace, {
    bunny_task_id: "task-pre-follow",
    idempotency_key: "pre-follow-create"
  }));
  assert.equal(created.ok, true);
  await waitTurnPhase(runtime.store, created.turn_id, "completed");
  await runtime.close();

  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "resume-no-response",
    trace,
    uniqueSessions: true,
    allowedCwdRoots: [workspace],
    setup_timeout_ms: 8000
  })]);
  runtime = makeRuntime(dataDir);
  const followPromise = runtime.handlers.acp_follow_up(followArgs(created.task_id, {
    prompt: [{ type: "text", text: "resume gets cancelled" }],
    idempotency_key: "pre-follow-cancelled"
  }));
  await waitFor(() => readTrace(trace).some((message) => message.method === "session/resume"), {
    timeoutMs: 5000,
    description: "session/resume request in flight"
  });
  const secondTurn = runtime.store.listTurns(created.task_id)[1];
  assert.equal(secondTurn.phase, "prepared");
  assert.equal(runtime.store.getTask(created.task_id).status, "starting");
  const cancel = await runtime.handlers.acp_cancel_task({ task_id: created.task_id });
  assert.equal(cancel.ok, true);
  const followResult = await followPromise;
  assert.equal(followResult.ok, false);
  assert.equal(followResult.error.details.prompt_delivered, false);
  const task = await waitTaskStatus(runtime.store, created.task_id, "cancelled");
  const cancelledTurn = runtime.store.getTurn(secondTurn.turn_id);
  assert.equal(cancelledTurn.phase, "cancelled");
  assert.equal(cancelledTurn.forced_cancel, true);
  assert.equal(cancelledTurn.prompt_delivered, false);
  assert.equal(cancelledTurn.reason, "cancelled_before_dispatch");
  assert.equal(task.prompt_delivered, false);
  const binding = runtime.store.getBinding(created.task_id);
  assert.ok(binding);
  assert.equal(binding.external_session_id, created.external_session_id);

  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "normal",
    trace,
    uniqueSessions: true,
    allowedCwdRoots: [workspace]
  })]);
  const followed = await runtime.handlers.acp_follow_up(followArgs(created.task_id, {
    prompt: [{ type: "text", text: "follow after pre-dispatch cancel" }],
    idempotency_key: "pre-follow-after-cancel"
  }));
  assert.equal(followed.ok, true, JSON.stringify(followed));
  assert.equal(followed.external_session_id, created.external_session_id);
  const thirdTurn = await waitTurnPhase(runtime.store, followed.turn_id, "completed");
  assert.equal(thirdTurn.stop_reason, "end_turn");
  const messages = readTrace(trace);
  assert.equal(messages.filter((message) => message.method === "session/prompt").length, 2);
});

test("cancel accepted while dispatching waits for the dispatch write, then cancels through session/cancel", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "cancel-responsive",
    trace,
    uniqueSessions: true,
    allowedCwdRoots: [workspace],
    setup_timeout_ms: 5000
  })]);
  const runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });
  const store = await runtime.open();
  const originalTransition = store.transitionTurn.bind(store);
  let releaseGate;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  let held = false;
  store.transitionTurn = async (input, options) => {
    const result = await originalTransition(input, options);
    if (!held && input.to === "dispatching") {
      held = true;
      await gate;
    }
    return result;
  };
  const createPromise = runtime.handlers.acp_create_task(createArgs(workspace, {
    bunny_task_id: "task-dispatching-cancel",
    idempotency_key: "dispatching-cancel-create"
  }));
  await waitFor(() => {
    const tasks = store.listTasksByBunny("item-1", "task-dispatching-cancel");
    if (tasks.length !== 1) return false;
    const turn = store.getTurn(tasks[0].current_turn_id);
    return turn?.phase === "dispatching";
  }, { timeoutMs: 5000, description: "turn persisted dispatching while beforeWrite is held" });
  const taskSnapshot = store.listTasksByBunny("item-1", "task-dispatching-cancel")[0];
  const turnId = taskSnapshot.current_turn_id;
  const cancel = await runtime.handlers.acp_cancel_task({ task_id: taskSnapshot.task_id });
  assert.equal(cancel.ok, true);
  assert.equal(cancel.status, "cancelling");
  assert.equal(readTrace(trace).filter((message) => message.method === "session/cancel").length, 0);
  assert.equal(readTrace(trace).filter((message) => message.method === "session/prompt").length, 0);
  releaseGate();
  const createResult = await createPromise;
  assert.equal(createResult.ok, true, JSON.stringify(createResult));
  assert.equal(createResult.status, "cancelling");
  const task = await waitTaskStatus(store, taskSnapshot.task_id, "cancelled");
  const turn = store.getTurn(turnId);
  assert.equal(turn.phase, "cancelled");
  assert.equal(turn.forced_cancel, false);
  assert.equal(turn.stop_reason, "cancelled");
  assert.equal(turn.prompt_delivered, true);
  assert.equal(task.prompt_delivered, true);
  const methods = readTrace(trace).filter((message) => typeof message.method === "string").map((message) => message.method);
  const promptIndex = methods.indexOf("session/prompt");
  const cancelIndex = methods.indexOf("session/cancel");
  assert.ok(promptIndex >= 0 && cancelIndex > promptIndex, JSON.stringify(methods));
});

test("cancel during dispatching with setup_timeout expiry converges unknown and reaps the process without writing the prompt", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "cancel-responsive",
    trace,
    allowedCwdRoots: [workspace],
    setup_timeout_ms: 1000
  })]);
  const runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });
  const store = await runtime.open();
  const originalTransition = store.transitionTurn.bind(store);
  let releaseGate;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  let held = false;
  store.transitionTurn = async (input, options) => {
    const result = await originalTransition(input, options);
    if (!held && input.to === "dispatching") {
      held = true;
      await gate;
    }
    return result;
  };
  try {
    const createPromise = runtime.handlers.acp_create_task(createArgs(workspace, {
      bunny_task_id: "task-dispatching-timeout",
      idempotency_key: "dispatching-timeout-create"
    }));
    await waitFor(() => {
      const tasks = store.listTasksByBunny("item-1", "task-dispatching-timeout");
      if (tasks.length !== 1) return false;
      const turn = store.getTurn(tasks[0].current_turn_id);
      return turn?.phase === "dispatching";
    }, { timeoutMs: 4000, description: "turn persisted dispatching before timeout cancel" });
    const taskSnapshot = store.listTasksByBunny("item-1", "task-dispatching-timeout")[0];
    const record = await waitActiveChild(dataDir, taskSnapshot.task_id);
    const cancel = await runtime.handlers.acp_cancel_task({ task_id: taskSnapshot.task_id });
    assert.equal(cancel.ok, true);
    assert.equal(cancel.status, "cancelling");
    const task = await waitTaskStatus(store, taskSnapshot.task_id, "unknown", 5000);
    const turn = store.getTurn(taskSnapshot.current_turn_id);
    assert.equal(turn.phase, "unknown");
    assert.equal(turn.prompt_delivered, "unknown");
    assert.equal(turn.reason, "prompt_dispatch_unknown");
    assert.equal(task.prompt_delivered, "unknown");
    assert.equal(turn.forced_cancel, null);
    await waitPidDead(record.pid);
    releaseGate();
    const createResult = await createPromise;
    assert.equal(createResult.ok, false);
    assert.equal(createResult.error.code, "request_timeout");
    assert.equal(createResult.error.details.status, "unknown");
    assert.equal(createResult.error.details.prompt_delivered, "unknown");
    assert.equal(readTrace(trace).filter((message) => message.method === "session/prompt").length, 0);
    assert.equal(readTrace(trace).filter((message) => message.method === "session/cancel").length, 0);
  } finally {
    releaseGate();
  }
});

test("unconfirmed forced termination converges to unknown with diagnostics", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "cancel-ignored",
    trace,
    allowedCwdRoots: [workspace],
    cancel_grace_ms: 1000
  })]);
  const originalTerminate = AcpConnection.prototype.terminate;
  AcpConnection.prototype.terminate = async function patchedTerminate(options) {
    const result = await originalTerminate.call(this, options);
    return { ...result, confirmed: false, process_alive: true };
  };
  const runtime = makeRuntime(dataDir);
  t.after(async () => {
    AcpConnection.prototype.terminate = originalTerminate;
    await runtime.close();
    removeTempDir(root);
  });
  const created = await runtime.handlers.acp_create_task(createArgs(workspace, {
    bunny_task_id: "task-unconfirmed",
    idempotency_key: "unconfirmed-create"
  }));
  assert.equal(created.ok, true);
  await waitFor(async () => {
    const events = await collectEvents(runtime, created.task_id);
    return events.some((event) => event.type === "tool_call" && event.payload?.toolCallId === "call-ignored-1");
  }, { timeoutMs: 5000, description: "fake cancel-ignored prompt ready" });
  const cancel = await runtime.handlers.acp_cancel_task({ task_id: created.task_id });
  assert.equal(cancel.ok, true);
  const task = await waitTaskStatus(runtime.store, created.task_id, "unknown", 9000);
  const turn = runtime.store.getTurn(created.turn_id);
  assert.equal(turn.phase, "unknown");
  assert.equal(turn.prompt_delivered, "unknown");
  assert.equal(turn.reason, "forced_cancel_exit_unconfirmed");
  assert.equal(turn.forced_cancel, null);
  assert.equal(turn.error.code, "process_exited");
  assert.equal(turn.error.details.phase, "cancel");
  assert.equal(turn.error.details.reason, "forced_cancel_exit_unconfirmed");
  assert.equal(turn.error.details.retry_safe, false);
  assert.equal(turn.error.details.forced_termination.confirmed, false);
  assert.equal(task.prompt_delivered, "unknown");
  const events = await collectEvents(runtime, created.task_id);
  const diagnostics = events.find((event) => event.type === "cancel_diagnostics");
  assert.ok(diagnostics);
  assert.equal(diagnostics.payload.outcome, "unknown");
  assert.equal(diagnostics.payload.forced_termination.confirmed, false);
});

test("unconfirmed termination keeps active_child so restart recovery can reap the surviving child", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "cancel-ignored",
    trace,
    allowedCwdRoots: [workspace],
    cancel_grace_ms: 1000
  })]);
  const originalTerminate = AcpConnection.prototype.terminate;
  AcpConnection.prototype.terminate = async function patchedUnconfirmedTerminate() {
    return {
      confirmed: false,
      method: "patched_unconfirmed",
      pid: this.pid,
      exit_code: null,
      signal: null,
      process_alive: true,
      taskkill_code: null,
      signal_sent: null
    };
  };
  let runtime = makeRuntime(dataDir);
  let recoveredRuntime = null;
  let childPid = null;
  t.after(async () => {
    AcpConnection.prototype.terminate = originalTerminate;
    if (Number.isInteger(childPid) && isProcessAlive(childPid)) {
      try { process.kill(childPid, "SIGKILL"); } catch { /* already gone */ }
    }
    await runtime.close();
    if (recoveredRuntime) await recoveredRuntime.close();
    removeTempDir(root);
  });
  const created = await runtime.handlers.acp_create_task(createArgs(workspace, {
    bunny_task_id: "task-unconfirmed-preserve",
    idempotency_key: "unconfirmed-preserve-create"
  }));
  assert.equal(created.ok, true, JSON.stringify(created));
  const record = await waitActiveChild(dataDir, created.task_id);
  childPid = record.pid;
  assert.equal(isProcessAlive(record.pid), true);
  await waitFor(async () => {
    const events = await collectEvents(runtime, created.task_id);
    return events.some((event) => event.type === "tool_call" && event.payload?.toolCallId === "call-ignored-1");
  }, { timeoutMs: 5000, description: "fake cancel-ignored prompt ready for unconfirmed termination" });
  const cancel = await runtime.handlers.acp_cancel_task({ task_id: created.task_id });
  assert.equal(cancel.ok, true);
  const task = await waitTaskStatus(runtime.store, created.task_id, "unknown", 9000);
  assert.equal(task.prompt_delivered, "unknown");
  const turn = runtime.store.getTurn(created.turn_id);
  assert.equal(turn.reason, "forced_cancel_exit_unconfirmed");
  assert.equal(isProcessAlive(record.pid), true, "child should still be alive under unconfirmed termination");
  const preserved = await waitActiveChild(dataDir, created.task_id);
  assert.equal(preserved.pid, record.pid);
  assert.equal(preserved.started_at, record.started_at);
  assert.equal(runtime.store.getTask(created.task_id).active_child?.pid, record.pid);
  await runtime.close();

  simulateRestart(dataDir, created.task_id);
  recoveredRuntime = makeRuntime(dataDir);
  const store = await recoveredRuntime.open();
  await waitPidDead(record.pid, 6000, "surviving child killed by restart recovery");
  const recoveredTask = store.getTask(created.task_id);
  assert.equal(recoveredTask.status, "unknown");
  assert.equal(recoveredTask.external_session_id, created.external_session_id);
  assert.equal(recoveredTask.active_child, null);
  const recoveredTurn = store.getTurn(created.turn_id);
  assert.equal(recoveredTurn.phase, "unknown");
  assert.equal(recoveredTurn.reason, "forced_cancel_exit_unconfirmed");
  const recoveredDocument = readTaskDocument(dataDir, created.task_id);
  assert.equal(recoveredDocument.lifecycle_state, "unknown");
  assert.equal(recoveredDocument.active_child, null);
  assert.equal(recoveredDocument.turns[0].state, "unknown");
});

test("preparation failure keeps active_child when termination is unconfirmed so restart recovery can reap the child", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "init-hang",
    allowedCwdRoots: [workspace],
    setup_timeout_ms: 1000
  })]);
  const originalTerminate = AcpConnection.prototype.terminate;
  AcpConnection.prototype.terminate = async function patchedUnconfirmedTerminate() {
    return {
      confirmed: false,
      method: "patched_unconfirmed",
      pid: this.pid,
      exit_code: null,
      signal: null,
      process_alive: true,
      taskkill_code: null,
      signal_sent: null
    };
  };
  let runtime = makeRuntime(dataDir);
  let recoveredRuntime = null;
  let childPid = null;
  t.after(async () => {
    AcpConnection.prototype.terminate = originalTerminate;
    if (Number.isInteger(childPid) && isProcessAlive(childPid)) {
      try { process.kill(childPid, "SIGKILL"); } catch { /* already gone */ }
    }
    await runtime.close();
    if (recoveredRuntime) await recoveredRuntime.close();
    removeTempDir(root);
  });
  const created = await runtime.handlers.acp_create_task(createArgs(workspace, {
    bunny_task_id: "task-prepare-unconfirmed",
    idempotency_key: "prepare-unconfirmed-create"
  }));
  assert.equal(created.ok, false, JSON.stringify(created));
  assert.equal(created.error.code, "request_timeout");
  assert.equal(created.error.details.status, "failed");
  const taskId = created.error.details.task_id;
  const document = await waitFor(() => {
    const candidate = readTaskDocument(dataDir, taskId);
    return candidate?.lifecycle_state === "failed" && candidate?.active_child ? candidate : null;
  }, { timeoutMs: 5000, description: "failed task keeps active_child without started_at null" });
  childPid = document.active_child.pid;
  assert.equal(Number.isInteger(childPid) && childPid > 0, true);
  assert.equal(isProcessAlive(childPid), true);
  await runtime.close();

  simulateRestart(dataDir, taskId);
  recoveredRuntime = makeRuntime(dataDir);
  const store = await recoveredRuntime.open();
  await waitPidDead(childPid, 6000, "prepare failure orphan killed by recovery");
  const recoveredTask = store.getTask(taskId);
  assert.equal(recoveredTask.status, "failed");
  assert.equal(recoveredTask.active_child, null);
  const recoveredDocument = readTaskDocument(dataDir, taskId);
  assert.equal(recoveredDocument.lifecycle_state, "failed");
  assert.equal(recoveredDocument.active_child, null);
});

test("dispatch timeout keeps active_child when termination is unconfirmed so restart recovery can reap the child", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "normal",
    allowedCwdRoots: [workspace],
    setup_timeout_ms: 1000
  })]);
  const originalTerminate = AcpConnection.prototype.terminate;
  const originalClose = AcpConnection.prototype.close;
  AcpConnection.prototype.terminate = async function patchedUnconfirmedTerminate() {
    return {
      confirmed: false,
      method: "patched_unconfirmed",
      pid: this.pid,
      exit_code: null,
      signal: null,
      process_alive: true,
      taskkill_code: null,
      signal_sent: null
    };
  };
  AcpConnection.prototype.close = async function patchedClose() {};
  let runtime = makeRuntime(dataDir);
  let recoveredRuntime = null;
  let childPid = null;
  t.after(async () => {
    AcpConnection.prototype.terminate = originalTerminate;
    AcpConnection.prototype.close = originalClose;
    if (Number.isInteger(childPid) && isProcessAlive(childPid)) {
      try { process.kill(childPid, "SIGKILL"); } catch { /* already gone */ }
    }
    await runtime.close();
    if (recoveredRuntime) await recoveredRuntime.close();
    removeTempDir(root);
  });
  const store = await runtime.open();
  const originalTransitionTurn = store.transitionTurn.bind(store);
  let delayed = false;
  store.transitionTurn = async (input, options) => {
    if (!delayed && input?.to === "dispatching") {
      delayed = true;
      await sleep(1500);
    }
    return originalTransitionTurn(input, options);
  };
  const created = await runtime.handlers.acp_create_task(createArgs(workspace, {
    bunny_task_id: "task-dispatch-timeout-unconfirmed",
    idempotency_key: "dispatch-timeout-unconfirmed-create"
  }));
  assert.equal(created.ok, false, JSON.stringify(created));
  assert.equal(created.error.code, "request_timeout");
  const taskId = created.error.details.task_id;
  const document = await waitFor(() => {
    const candidate = readTaskDocument(dataDir, taskId);
    return candidate?.lifecycle_state === "unknown" && candidate?.active_child ? candidate : null;
  }, { timeoutMs: 6000, description: "dispatch timeout task keeps active_child" });
  childPid = document.active_child.pid;
  assert.equal(Number.isInteger(childPid) && childPid > 0, true);
  assert.equal(isProcessAlive(childPid), true);
  await runtime.close();

  simulateRestart(dataDir, taskId);
  recoveredRuntime = makeRuntime(dataDir);
  const recoveredStore = await recoveredRuntime.open();
  await waitPidDead(childPid, 6000, "dispatch timeout orphan killed by recovery");
  const recoveredTask = recoveredStore.getTask(taskId);
  assert.equal(recoveredTask.status, "unknown");
  assert.equal(recoveredTask.active_child, null);
  const recoveredDocument = readTaskDocument(dataDir, taskId);
  assert.equal(recoveredDocument.lifecycle_state, "unknown");
  assert.equal(recoveredDocument.active_child, null);
});

test("follow-up launch failure keeps active_child when termination of the live child is unconfirmed", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const other = path.join(root, "other");
  fs.mkdirSync(other, { recursive: true });
  const trace = path.join(root, "trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "slow-prompt",
    delayMs: 800,
    trace,
    allowedCwdRoots: [workspace]
  })]);
  const originalTerminate = AcpConnection.prototype.terminate;
  const originalClose = AcpConnection.prototype.close;
  AcpConnection.prototype.terminate = async function patchedUnconfirmedTerminate() {
    return {
      confirmed: false,
      method: "patched_unconfirmed",
      pid: this.pid,
      exit_code: null,
      signal: null,
      process_alive: true,
      taskkill_code: null,
      signal_sent: null
    };
  };
  // Simulate a CLI that does not exit when stdin closes or termination is unconfirmed.
  AcpConnection.prototype.close = async function patchedClose() {};
  let runtime = makeRuntime(dataDir);
  let recoveredRuntime = null;
  let childPid = null;
  t.after(async () => {
    AcpConnection.prototype.terminate = originalTerminate;
    AcpConnection.prototype.close = originalClose;
    if (Number.isInteger(childPid) && isProcessAlive(childPid)) {
      try { process.kill(childPid, "SIGKILL"); } catch { /* already gone */ }
    }
    await runtime.close();
    if (recoveredRuntime) await recoveredRuntime.close();
    removeTempDir(root);
  });
  const created = await runtime.handlers.acp_create_task(createArgs(workspace, {
    bunny_task_id: "task-follow-plan-unconfirmed",
    idempotency_key: "follow-plan-unconfirmed-create"
  }));
  assert.equal(created.ok, true, JSON.stringify(created));
  const firstChild = await waitActiveChild(dataDir, created.task_id);
  childPid = firstChild.pid;
  await waitTaskStatus(runtime.store, created.task_id, "completed", 8000);
  await waitFor(() => readActiveChild(dataDir, created.task_id) === null, {
    timeoutMs: 4000,
    description: "active_child cleared after first turn"
  });
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    trace,
    allowedCwdRoots: [other]
  })]);
  const failed = await runtime.handlers.acp_follow_up(followArgs(created.task_id, {
    idempotency_key: "follow-plan-unconfirmed-follow"
  }));
  assert.equal(failed.ok, false, JSON.stringify(failed));
  assert.equal(failed.error.code, "cwd_not_allowed");
  assert.equal(isProcessAlive(childPid), true);
  const failedDocument = readTaskDocument(dataDir, created.task_id);
  assert.equal(failedDocument.lifecycle_state, "failed");
  assert.equal(failedDocument.active_child?.pid, childPid);
  assert.equal(failedDocument.active_child?.started_at, firstChild.started_at);
  await runtime.close();

  simulateRestart(dataDir, created.task_id);
  recoveredRuntime = makeRuntime(dataDir);
  const store = await recoveredRuntime.open();
  await waitPidDead(childPid, 6000, "follow-up plan failure orphan killed by recovery");
  const recoveredTask = store.getTask(created.task_id);
  assert.equal(recoveredTask.status, "failed");
  assert.equal(recoveredTask.active_child, null);
});

test("slow process start-time capture does not consume the setup_timeout_ms budget", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "normal",
    allowedCwdRoots: [workspace],
    setup_timeout_ms: 1000
  })]);
  const runtime = makeRuntime(dataDir, {
    processStartTimeAsync: async () => {
      await sleep(1300);
      return new Date(Date.now() - 1300).toISOString();
    }
  });
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });
  const created = await runtime.handlers.acp_create_task(createArgs(workspace, {
    bunny_task_id: "task-slow-capture",
    idempotency_key: "slow-capture-create"
  }));
  assert.equal(created.ok, true, JSON.stringify(created));
  await waitTaskStatus(runtime.store, created.task_id, "completed", 6000);
  await waitFor(() => readActiveChild(dataDir, created.task_id) === null, {
    timeoutMs: 4000,
    description: "active_child cleared after slow-capture turn"
  });
});

test("runtime close reaps the owned process tree and restart recovers interrupted without replay", async (t) => {
  const baseline = getTrackedProcessCount();
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  const grandchildPidFile = path.join(root, "grandchild.pid");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "prompt-hang",
    trace,
    grandchildPidFile,
    allowedCwdRoots: [workspace]
  })]);
  let runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });
  const args = createArgs(workspace, {
    bunny_task_id: "task-close-reap",
    idempotency_key: "close-reap-create"
  });
  const created = await runtime.handlers.acp_create_task(args);
  assert.equal(created.ok, true, JSON.stringify(created));
  const record = await waitActiveChild(dataDir, created.task_id);
  const grandchildPid = await waitFor(() => readPidFile(grandchildPidFile), { timeoutMs: 4000, description: "grandchild pid file for close test" });
  assert.equal(isProcessAlive(record.pid), true);
  assert.equal(isProcessAlive(grandchildPid), true);
  await runtime.close();
  assert.equal(getTrackedProcessCount(), baseline);
  await waitPidDead(record.pid);
  await waitPidDead(grandchildPid);
  await waitFor(() => readActiveChild(dataDir, created.task_id) === null, { timeoutMs: 3000, description: "active_child cleared on runtime close" });
  assert.equal(readTrace(trace).filter((message) => message.method === "session/prompt").length, 1);

  simulateRestart(dataDir, created.task_id);
  runtime = makeRuntime(dataDir);
  const store = await runtime.open();
  const recoveredTask = store.getTask(created.task_id);
  assert.ok(["interrupted", "unknown"].includes(recoveredTask.status), recoveredTask.status);
  assert.equal(recoveredTask.prompt_delivered, "unknown");
  const recoveredTurn = store.getTurn(created.turn_id);
  assert.equal(recoveredTurn.phase, recoveredTask.status);
  assert.equal(recoveredTurn.prompt_delivered, "unknown");
  const follow = await runtime.handlers.acp_follow_up(followArgs(created.task_id, { idempotency_key: "close-reap-follow" }));
  assert.equal(follow.ok, false);
  assert.equal(follow.error.code, "task_not_followable");
  assert.equal(readTrace(trace).filter((message) => message.method === "session/prompt").length, 1);
});

test("runtime registers active_child and startup recovery kills the orphan while preserving session and prior output", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "normal",
    allowedCwdRoots: [workspace]
  })]);
  let runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });
  const created = await runtime.handlers.acp_create_task(createArgs(workspace, {
    bunny_task_id: "task-production-crash",
    idempotency_key: "production-crash-create"
  }));
  assert.equal(created.ok, true, JSON.stringify(created));
  await waitTurnPhase(runtime.store, created.turn_id, "completed");
  assert.match(runtime.store.readTurnResult(created.turn_id).output_text, /hello from fake agent/);
  await runtime.close();

  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "prompt-hang",
    allowedCwdRoots: [workspace]
  })]);
  const helper = spawn(process.execPath, [
    crashHelperPath,
    JSON.stringify({
      dataDir,
      taskId: created.task_id,
      followUp: followArgs(created.task_id, { idempotency_key: "production-crash-follow" }),
      releaseStore: true,
      keepAlive: true
    })
  ], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  helper.stdout.setEncoding("utf8");
  helper.stderr.setEncoding("utf8");
  helper.stdout.on("data", (chunk) => { stdout += chunk; });
  helper.stderr.on("data", (chunk) => { stderr += chunk; });
  t.after(async () => {
    if (helper.exitCode === null && helper.signalCode === null) {
      await new Promise((resolve) => {
        helper.once("exit", resolve);
        try { helper.kill("SIGKILL"); } catch { resolve(); }
      });
    }
  });
  const helperLine = await new Promise((resolve, reject) => {
    let settled = false;
    helper.once("error", reject);
    helper.once("exit", (code, signal) => {
      if (settled) return;
      settled = true;
      reject(new Error(`crash helper exited before reporting result (code=${code}, signal=${signal}): ${stderr}`));
    });
    helper.stdout.on("data", () => {
      if (settled) return;
      const newline = stdout.indexOf("\n");
      if (newline < 0) return;
      settled = true;
      resolve(stdout.slice(0, newline).trim());
    });
  });
  const followResult = JSON.parse(helperLine);
  assert.equal(followResult.ok, true, stdout);
  assert.equal(followResult.status, "running");
  assert.equal(followResult.external_session_id, created.external_session_id);

  const activeChild = await waitActiveChild(dataDir, created.task_id);
  t.after(() => {
    if (Number.isInteger(activeChild.pid) && isProcessAlive(activeChild.pid)) {
      try { process.kill(activeChild.pid, "SIGKILL"); } catch { /* already gone */ }
    }
  });
  assert.equal(Number.isInteger(activeChild.pid) && activeChild.pid > 0, true);
  assert.equal(isProcessAlive(activeChild.pid), true);
  const actualStart = await waitFor(async () => {
    const value = await getProcessStartTimeAsync(activeChild.pid);
    return typeof value === "string" ? value : null;
  }, { timeoutMs: 6000, description: "real process start time for active_child" });
  assert.ok(
    Math.abs(Date.parse(activeChild.started_at) - Date.parse(actualStart)) <= 5000,
    "active_child.started_at must match the real process identity"
  );
  assert.equal(typeof activeChild.command, "string");
  assert.ok(activeChild.command.length > 0);
  assert.equal(fs.existsSync(path.join(dataDir, "store", "processes.json")), false);
  assert.equal(fs.existsSync(path.join(dataDir, "store")), false);
  const runningDocument = readTaskDocument(dataDir, created.task_id);
  assert.equal(runningDocument.turns.length, 2);
  assert.ok(!["completed", "cancelled", "failed", "interrupted", "unknown"].includes(runningDocument.turns[1].state), "persisted follow-up turn must be non-terminal while the child runs");
  assert.deepEqual(runningDocument.turns[1].prompt, [{ type: "text", text: "follow up" }]);

  assert.equal(activeChild.process_started_at, actualStart);
  assert.equal(runningDocument.owner.pid, helper.pid);
  await new Promise((resolve) => {
    helper.once("exit", resolve);
    helper.kill("SIGKILL");
  });
  runtime = makeRuntime(dataDir);
  const store = await runtime.open();
  await waitPidDead(activeChild.pid, 6000, "orphan child killed by runtime.open recovery");
  const recoveredTask = store.getTask(created.task_id);
  assert.equal(recoveredTask.status, "interrupted");
  assert.equal(recoveredTask.external_session_id, created.external_session_id);
  assert.equal(recoveredTask.active_child, null);
  const recoveredFollowTurn = store.getTurn(followResult.turn_id);
  assert.equal(recoveredFollowTurn.phase, "interrupted");
  assert.equal(recoveredFollowTurn.prompt_delivered, "unknown");
  assert.equal(store.readTurnResult(created.turn_id).output_text.includes("hello from fake agent"), true);
  const firstResult = await runtime.handlers.acp_get_result({ task_id: created.task_id, turn_id: created.turn_id });
  assert.equal(firstResult.ok, true, JSON.stringify(firstResult));
  assert.equal(firstResult.status, "completed");
  assert.match(firstResult.output_text, /hello from fake agent/);
  const recoveredDocument = readTaskDocument(dataDir, created.task_id);
  assert.equal(recoveredDocument.lifecycle_state, "interrupted");
  assert.equal(recoveredDocument.external_session_id, created.external_session_id);
  assert.equal(recoveredDocument.active_child, null);
  assert.equal(recoveredDocument.turns.length, 2);
  assert.equal(recoveredDocument.turns[0].state, "completed");
  assert.match(recoveredDocument.turns[0].output_text, /hello from fake agent/);
  assert.equal(recoveredDocument.turns[1].state, "interrupted");
  assert.equal(recoveredDocument.turns[1].diagnostics.interrupted_reason, "host_restarted");
  assert.deepEqual(recoveredDocument.turns[1].prompt, [{ type: "text", text: "follow up" }]);
  const recoveredRequest = store.readTurnRequest(followResult.turn_id);
  assert.equal(recoveredRequest?.prompt?.[0]?.text, "follow up");
  assert.equal(fs.existsSync(path.join(dataDir, "store", "processes.json")), false);
});

test("runtime persists active_child while running and clears it after success, cancel, failure and abnormal exit", async (t) => {
  const cases = [
    {
      name: "success",
      scenario: "slow-prompt",
      delayMs: 400,
      observeActive: true,
      expectedStatus: "completed",
      action: async (runtime, created) => {
        await waitTaskStatus(runtime.store, created.task_id, "completed", 8000);
      }
    },
    {
      name: "forced cancel",
      scenario: "cancel-ignored",
      cancelGraceMs: 1000,
      observeActive: true,
      expectedStatus: "cancelled",
      action: async (runtime, created) => {
        const cancel = await runtime.handlers.acp_cancel_task({ task_id: created.task_id, reason: "lifecycle test" });
        assert.equal(cancel.ok, true, JSON.stringify(cancel));
        await waitTaskStatus(runtime.store, created.task_id, "cancelled", 9000);
      }
    },
    {
      name: "failure",
      scenario: "prompt-error",
      observeActive: false,
      expectedStatus: "failed",
      action: async (runtime, created) => {
        await waitTaskStatus(runtime.store, created.task_id, "failed", 8000);
      }
    },
    {
      name: "abnormal exit",
      scenario: "exit-on-prompt-delayed",
      delayMs: 2000,
      observeActive: true,
      expectedStatus: "unknown",
      action: async (runtime, created) => {
        await waitTaskStatus(runtime.store, created.task_id, "unknown", 8000);
      }
    }
  ];

  for (const [index, entry] of cases.entries()) {
    const { root, workspace, dataDir } = setupRoot("bac-active-child-");
    const overrides = {
      profileId: "fake-acp",
      scenario: entry.scenario,
      trace: path.join(root, "trace.jsonl"),
      allowedCwdRoots: [workspace]
    };
    if (entry.delayMs !== undefined) overrides.delayMs = entry.delayMs;
    if (entry.cancelGraceMs !== undefined) overrides.cancel_grace_ms = entry.cancelGraceMs;
    writeConfig(dataDir, [makeFakeProfile(workspace, overrides)]);
    const runtime = makeRuntime(dataDir);
    try {
      const created = await runtime.handlers.acp_create_task(createArgs(workspace, {
        bunny_task_id: "task-active-" + index,
        idempotency_key: "active-child-create-" + index
      }));
      assert.equal(created.ok, true, JSON.stringify(created));
      let activeChild = null;
      if (entry.observeActive) {
        activeChild = await waitActiveChild(dataDir, created.task_id);
        assert.equal(Number.isInteger(activeChild.pid) && activeChild.pid > 0, true);
        assert.equal(isProcessAlive(activeChild.pid), true);
        const actualStart = await waitFor(async () => {
          const value = await getProcessStartTimeAsync(activeChild.pid);
          return typeof value === "string" ? value : null;
        }, { timeoutMs: 6000, description: entry.name + ": real process start time" });
        assert.ok(
          Math.abs(Date.parse(activeChild.started_at) - Date.parse(actualStart)) <= 5000,
          entry.name + ": started_at must match real process identity"
        );
        assert.equal(typeof activeChild.command, "string");
        assert.ok(activeChild.command.length > 0);
        assert.equal(fs.existsSync(path.join(dataDir, "store", "processes.json")), false);
      }
      await entry.action(runtime, created);
      assert.equal(runtime.store.getTask(created.task_id).status, entry.expectedStatus);
      await waitFor(() => readActiveChild(dataDir, created.task_id) === null, {
        timeoutMs: 5000,
        description: entry.name + " active_child cleared"
      });
      assert.equal(runtime.store.getTask(created.task_id).active_child, null);
      if (activeChild && (entry.name === "forced cancel" || entry.name === "abnormal exit")) {
        await waitPidDead(activeChild.pid, 5000, entry.name + " child exited");
      }
      assert.equal(fs.existsSync(path.join(dataDir, "store", "processes.json")), false);
    } finally {
      await runtime.close();
      removeTempDir(root);
    }
  }
});

test("live connection follow-up re-registers active_child and clears it when the reused turn completes", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "slow-prompt",
    delayMs: 500,
    trace,
    allowedCwdRoots: [workspace]
  })]);
  const runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });
  const created = await runtime.handlers.acp_create_task(createArgs(workspace, {
    bunny_task_id: "task-live-reuse",
    idempotency_key: "live-reuse-create"
  }));
  assert.equal(created.ok, true, JSON.stringify(created));
  const firstChild = await waitActiveChild(dataDir, created.task_id);
  await waitTaskStatus(runtime.store, created.task_id, "completed", 8000);
  await waitFor(() => readActiveChild(dataDir, created.task_id) === null, {
    timeoutMs: 4000,
    description: "active_child cleared after first turn"
  });
  const followed = await runtime.handlers.acp_follow_up(followArgs(created.task_id, {
    idempotency_key: "live-reuse-follow"
  }));
  assert.equal(followed.ok, true, JSON.stringify(followed));
  assert.equal(followed.status, "running");
  const secondChild = await waitActiveChild(dataDir, created.task_id);
  assert.equal(secondChild.pid, firstChild.pid);
  assert.equal(isProcessAlive(secondChild.pid), true);
  await waitTaskStatus(runtime.store, created.task_id, "completed", 8000);
  await waitFor(() => readActiveChild(dataDir, created.task_id) === null, {
    timeoutMs: 4000,
    description: "active_child cleared after reused turn"
  });
  assert.equal(runtime.store.getTask(created.task_id).active_child, null);
  const messages = readTrace(trace);
  assert.equal(messages.filter((message) => message.method === "initialize").length, 1);
  assert.equal(messages.filter((message) => message.method === "session/new").length, 1);
  assert.equal(messages.filter((message) => message.method === "session/prompt").length, 2);
});

test("permission requests arriving after cancellation are answered cancelled with session_cancelling audit", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "cancel-permission-after-cancel",
    trace,
    allowedCwdRoots: [workspace],
    cancel_grace_ms: 1000
  })]);
  const runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });
  const created = await runtime.handlers.acp_create_task(createArgs(workspace, {
    bunny_task_id: "task-permission-cancel",
    idempotency_key: "permission-cancel-create"
  }));
  assert.equal(created.ok, true);
  await waitFor(async () => {
    const events = await collectEvents(runtime, created.task_id);
    return events.some((event) => event.type === "tool_call" && event.payload?.toolCallId === "call-ignored-1");
  }, { timeoutMs: 5000, description: "fake cancel-permission prompt ready" });
  const cancel = await runtime.handlers.acp_cancel_task({ task_id: created.task_id });
  assert.equal(cancel.ok, true);
  await waitFor(async () => {
    const events = await collectEvents(runtime, created.task_id);
    return events.some((event) => event.type === "permission_decision" && event.payload?.tool_call?.tool_call_id === "call-ignored-1");
  }, { timeoutMs: 4000, description: "permission decision during cancellation" });
  const events = await collectEvents(runtime, created.task_id);
  const decision = events.find((event) => event.type === "permission_decision" && event.payload?.tool_call?.tool_call_id === "call-ignored-1");
  assert.equal(decision.payload.decision, "cancelled");
  assert.equal(decision.payload.policy, "cancelled");
  assert.equal(decision.payload.reason, "session_cancelling");
  assert.deepEqual(decision.payload.outcome, { outcome: "cancelled" });
  assert.equal(decision.late, false);
  const task = await waitTaskStatus(runtime.store, created.task_id, "cancelled", 9000);
  assert.equal(task.prompt_delivered, "unknown");
  assert.equal(runtime.store.getTurn(created.turn_id).forced_cancel, true);
});

test("pre-dispatch cancellation with unconfirmed termination converges the prepared turn to unknown", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "session-new-hang",
    trace,
    allowedCwdRoots: [workspace],
    setup_timeout_ms: 8000
  })]);
  const originalTerminate = AcpConnection.prototype.terminate;
  AcpConnection.prototype.terminate = async function patchedTerminate(options) {
    const result = await originalTerminate.call(this, options);
    return { ...result, confirmed: false, process_alive: true };
  };
  const runtime = makeRuntime(dataDir);
  t.after(async () => {
    AcpConnection.prototype.terminate = originalTerminate;
    await runtime.close();
    removeTempDir(root);
  });
  const store = await runtime.open();
  const createPromise = runtime.handlers.acp_create_task(createArgs(workspace, {
    bunny_task_id: "task-pre-unconfirmed",
    idempotency_key: "pre-unconfirmed-create"
  }));
  await waitFor(() => store.listTasksByBunny("item-1", "task-pre-unconfirmed").length === 1, {
    timeoutMs: 5000,
    description: "task created before unconfirmed pre-dispatch cancel"
  });
  const snapshot = store.listTasksByBunny("item-1", "task-pre-unconfirmed")[0];
  await waitFor(() => readTrace(trace).some((message) => message.method === "session/new"), {
    timeoutMs: 5000,
    description: "session/new request in flight before cancel"
  });
  const cancel = await runtime.handlers.acp_cancel_task({ task_id: snapshot.task_id });
  assert.equal(cancel.ok, true);
  const createResult = await createPromise;
  assert.equal(createResult.ok, false);
  assert.ok([false, "unknown"].includes(createResult.error.details.prompt_delivered), JSON.stringify(createResult));
  const task = await waitTaskStatus(store, snapshot.task_id, "unknown");
  const turn = store.getTurn(snapshot.current_turn_id);
  assert.equal(turn.phase, "unknown");
  assert.equal(turn.prompt_delivered, "unknown");
  assert.equal(turn.reason, "cancel_termination_unconfirmed");
  assert.equal(turn.forced_cancel, null);
  assert.equal(turn.error.code, "process_exited");
  assert.equal(turn.error.details.reason, "cancel_termination_unconfirmed");
  assert.equal(turn.error.details.retry_safe, false);
  assert.equal(task.prompt_delivered, "unknown");
  assert.equal(readTrace(trace).filter((message) => message.method === "session/prompt").length, 0);
});

test("store allows cancelling prepared turns to converge unknown while rejecting other prepared-to-unknown paths", async (t) => {
  const root = createTempDir("bac-cancel-store-");
  t.after(() => removeTempDir(root));
  const store = await openStore({ dataDir: path.join(root, "data") });
  t.after(() => store.close());
  const input = {
    bunny_item_id: "item-store",
    bunny_task_id: "task-store",
    agent_profile_id: "example-agent",
    cwd: path.join(root, "ws"),
    idempotency_key: "store-cancel-idem",
    request_fingerprint: computeRequestFingerprint({
      agent_profile_id: "example-agent",
      cwd: path.join(root, "ws"),
      prompt_sha256: "a".repeat(64)
    }),
    prompt_sha256: "a".repeat(64),
    prompt_bytes: 5,
    prompt_summary: "hello"
  };
  const cancelling = await store.createTask(input);
  await store.transitionTask({ task_id: cancelling.task.task_id, to: "starting" });
  await store.transitionTask({ task_id: cancelling.task.task_id, to: "cancelling" });
  const converged = await store.transitionTurn({
    task_id: cancelling.task.task_id,
    turn_id: cancelling.turn.turn_id,
    to: "unknown",
    patch: {
      error: { code: "process_exited", message: "termination unconfirmed", retryable: false, details: { phase: "cancel" } },
      prompt_delivered: "unknown",
      reason: "cancel_termination_unconfirmed"
    }
  });
  assert.equal(converged.turn.phase, "unknown");
  assert.equal(converged.turn.prompt_delivered, "unknown");
  assert.equal(converged.task.status, "unknown");

  const starting = await store.createTask({ ...input, bunny_task_id: "task-store-starting", idempotency_key: "store-cancel-idem-2" });
  await store.transitionTask({ task_id: starting.task.task_id, to: "starting" });
  await assert.rejects(
    () => store.transitionTurn({
      task_id: starting.task.task_id,
      turn_id: starting.turn.turn_id,
      to: "unknown",
      patch: { prompt_delivered: "unknown" }
    }),
    (error) => error.code === "invalid_state_transition" && error.details.from === "prepared"
  );
});

test("forced cancellation reaps helper grandchildren and leaves no tracked processes", { timeout: 20000 }, async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  const grandchildPidFile = path.join(root, "helper-grandchild.pid");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "cancel-ignored",
    trace,
    grandchildPidFile,
    allowedCwdRoots: [workspace],
    cancel_grace_ms: 1000
  })]);
  const runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });
  const created = await runtime.handlers.acp_create_task(createArgs(workspace, {
    bunny_task_id: "task-helper-tree",
    idempotency_key: "helper-tree-create"
  }));
  assert.equal(created.ok, true);
  const record = await waitActiveChild(dataDir, created.task_id);
  const grandchildPid = await waitFor(() => readPidFile(grandchildPidFile), { timeoutMs: 4000, description: "helper grandchild pid" });
  await sleep(20);
  const cancel = await runtime.handlers.acp_cancel_task({ task_id: created.task_id });
  assert.equal(cancel.ok, true);
  await waitTaskStatus(runtime.store, created.task_id, "cancelled", 9000);
  await waitPidDead(record.pid);
  await waitPidDead(grandchildPid);
  assert.equal(getTrackedProcessCount(), 0);
});

test("dispatching cancel timeout commits cancel diagnostics atomically with the terminal result under delayed terminate", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "cancel-responsive",
    trace,
    stderrBytes: 600,
    allowedCwdRoots: [workspace],
    setup_timeout_ms: 1000
  })]);
  const originalTerminate = AcpConnection.prototype.terminate;
  let terminateCalls = 0;
  AcpConnection.prototype.terminate = async function delayedTerminate(options) {
    terminateCalls += 1;
    if (terminateCalls === 1) await sleep(1200);
    return originalTerminate.call(this, options);
  };
  const runtime = makeRuntime(dataDir, { stderrLimitBytes: 256 });
  t.after(async () => {
    AcpConnection.prototype.terminate = originalTerminate;
    await runtime.close();
    removeTempDir(root);
  });
  const store = await runtime.open();
  const originalTransition = store.transitionTurn.bind(store);
  let releaseGate;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  let held = false;
  store.transitionTurn = async (input, options) => {
    const result = await originalTransition(input, options);
    if (!held && input.to === "dispatching") {
      held = true;
      await gate;
    }
    return result;
  };
  try {
    const createPromise = runtime.handlers.acp_create_task(createArgs(workspace, {
      bunny_task_id: "task-dispatch-cancel-atomic-result",
      idempotency_key: "dispatch-cancel-atomic-result-create"
    }));
    await waitFor(() => {
      const tasks = store.listTasksByBunny("item-1", "task-dispatch-cancel-atomic-result");
      if (tasks.length !== 1) return false;
      return store.getTurn(tasks[0].current_turn_id)?.phase === "dispatching";
    }, { timeoutMs: 4000, description: "turn persisted dispatching before delayed cancel timeout" });
    const taskSnapshot = store.listTasksByBunny("item-1", "task-dispatch-cancel-atomic-result")[0];
    const record = await waitActiveChild(dataDir, taskSnapshot.task_id);
    const cancel = await runtime.handlers.acp_cancel_task({ task_id: taskSnapshot.task_id });
    assert.equal(cancel.ok, true);
    assert.equal(cancel.status, "cancelling");

    let status = await runtime.handlers.acp_get_status({ task_id: taskSnapshot.task_id });
    let waitPayload = null;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      waitPayload = await runtime.handlers.acp_wait({
        task_id: taskSnapshot.task_id,
        after_cursor: status.last_event_seq,
        timeout_ms: 6000
      });
      assert.equal(waitPayload.ok, true, JSON.stringify(waitPayload));
      if (waitPayload.status === "unknown") break;
      status = waitPayload;
    }
    assert.equal(waitPayload.status, "unknown");
    assert.equal(waitPayload.changed, true);

    const immediate = await runtime.handlers.acp_get_result({ task_id: taskSnapshot.task_id });
    assert.equal(immediate.ok, true, JSON.stringify(immediate));
    assert.equal(immediate.final, true);
    assert.equal(immediate.status, "unknown");
    assert.equal(immediate.outcome, "unknown");
    assert.equal(immediate.prompt_delivered, "unknown");
    assert.equal(immediate.forced_cancel, null);
    assert.equal(immediate.reason, "prompt_dispatch_unknown");
    assert.equal(immediate.diagnostics.phase, "cancel");
    assert.equal(immediate.diagnostics.error_class, "request_timeout");
    assert.equal(immediate.diagnostics.prompt_delivered, "unknown");
    assert.equal(immediate.diagnostics.retry_safe, false);
    assert.equal(immediate.diagnostics.uncertain, true);
    assert.ok(immediate.diagnostics.cancel_diagnostics, "immediate result must include cancel_diagnostics");
    assert.equal(immediate.diagnostics.cancel_diagnostics.outcome, "unknown");
    assert.equal(immediate.diagnostics.cancel_diagnostics.reason, "prompt_dispatch_unknown");
    assert.equal(immediate.diagnostics.cancel_diagnostics.forced_cancel, null);
    assert.equal(immediate.diagnostics.cancel_diagnostics.prompt_delivered, "unknown");
    assert.equal(immediate.diagnostics.cancel_diagnostics.termination.confirmed, true);
    assert.equal(immediate.diagnostics.cancel_diagnostics.termination.pid, record.pid);
    assert.equal(Object.prototype.hasOwnProperty.call(immediate.diagnostics, "exit_code"), true);
    assert.ok(Number.isInteger(immediate.diagnostics.exit_code) || typeof immediate.diagnostics.signal === "string");
    if (Number.isInteger(immediate.diagnostics.cancel_diagnostics.termination.exit_code)) {
      assert.equal(immediate.diagnostics.exit_code, immediate.diagnostics.cancel_diagnostics.termination.exit_code);
    }
    assert.equal(immediate.diagnostics.stderr_summary.truncated, true);
    assert.ok(Buffer.byteLength(immediate.diagnostics.stderr_summary.text, "utf8") <= 256);
    assert.equal(immediate.diagnostics.stderr_summary.text.includes("seededCredentialValue123"), false);
    assert.match(immediate.diagnostics.stderr_summary.text, /\[REDACTED\]/);
    assert.ok(terminateCalls >= 1);

    const events = await collectEvents(runtime, taskSnapshot.task_id);
    const cancelDiagnostics = events.find((event) => event.type === "cancel_diagnostics");
    assert.ok(cancelDiagnostics, "cancel_diagnostics event must exist");
    assert.equal(cancelDiagnostics.payload.reason, "prompt_dispatch_unknown");
    assert.equal(cancelDiagnostics.payload.forced_termination.confirmed, true);
    assert.equal(cancelDiagnostics.payload.forced_termination.pid, record.pid);

    const repeat = await runtime.handlers.acp_get_result({ task_id: taskSnapshot.task_id });
    assert.deepEqual(repeat, immediate);
    await waitPidDead(record.pid);
    assert.equal(readTrace(trace).filter((message) => message.method === "session/prompt").length, 0);
    assert.equal(readTrace(trace).filter((message) => message.method === "session/cancel").length, 0);

    releaseGate();
    const createResult = await createPromise;
    assert.equal(createResult.ok, false);
    assert.equal(createResult.error.code, "request_timeout");
  } finally {
    releaseGate();
  }
});

test("dispatch-side deadline during cancelling dispatching converges through shared cancel finalization", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "cancel-responsive",
    trace,
    stderrBytes: 600,
    allowedCwdRoots: [workspace],
    setup_timeout_ms: 1000
  })]);
  const originalDispatchPrompt = AcpV1Adapter.prototype.dispatchPrompt;
  let releaseDispatch;
  const dispatchGate = new Promise((resolve) => { releaseDispatch = resolve; });
  let intercepted = false;
  AcpV1Adapter.prototype.dispatchPrompt = async function pendingDispatch(sessionId, blocks, options = {}) {
    if (!intercepted) {
      intercepted = true;
      await options.beforeWrite({ requestId: 9001 });
      await dispatchGate;
      throw new Error("simulated pending dispatch after beforeWrite");
    }
    return originalDispatchPrompt.call(this, sessionId, blocks, options);
  };
  const runtime = makeRuntime(dataDir, { stderrLimitBytes: 256 });
  t.after(async () => {
    AcpV1Adapter.prototype.dispatchPrompt = originalDispatchPrompt;
    releaseDispatch();
    await runtime.close();
    removeTempDir(root);
  });
  const store = await runtime.open();
  try {
    const createPromise = runtime.handlers.acp_create_task(createArgs(workspace, {
      bunny_task_id: "task-dispatch-side-timeout",
      idempotency_key: "dispatch-side-timeout-create"
    }));
    await waitFor(() => {
      const tasks = store.listTasksByBunny("item-1", "task-dispatch-side-timeout");
      if (tasks.length !== 1) return false;
      return store.getTurn(tasks[0].current_turn_id)?.phase === "dispatching";
    }, { timeoutMs: 4000, description: "turn persisted dispatching after beforeWrite" });
    const taskSnapshot = store.listTasksByBunny("item-1", "task-dispatch-side-timeout")[0];
    const record = await waitActiveChild(dataDir, taskSnapshot.task_id);
    const cancel = await runtime.handlers.acp_cancel_task({ task_id: taskSnapshot.task_id });
    assert.equal(cancel.ok, true, JSON.stringify(cancel));
    assert.equal(cancel.status, "cancelling");

    let status = await runtime.handlers.acp_get_status({ task_id: taskSnapshot.task_id });
    let waitPayload = null;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      waitPayload = await runtime.handlers.acp_wait({
        task_id: taskSnapshot.task_id,
        after_cursor: status.last_event_seq,
        timeout_ms: 6000
      });
      assert.equal(waitPayload.ok, true, JSON.stringify(waitPayload));
      if (waitPayload.status === "unknown") break;
      status = waitPayload;
    }
    assert.equal(waitPayload.status, "unknown");

    const immediate = await runtime.handlers.acp_get_result({ task_id: taskSnapshot.task_id });
    assert.equal(immediate.ok, true, JSON.stringify(immediate));
    assert.equal(immediate.final, true);
    assert.equal(immediate.status, "unknown");
    assert.equal(immediate.outcome, "unknown");
    assert.equal(immediate.prompt_delivered, "unknown");
    assert.equal(immediate.forced_cancel, null);
    assert.equal(immediate.reason, "prompt_dispatch_unknown");
    assert.equal(immediate.diagnostics.phase, "cancel");
    assert.equal(immediate.diagnostics.error_class, "request_timeout");
    assert.equal(immediate.diagnostics.prompt_delivered, "unknown");
    assert.equal(immediate.diagnostics.retry_safe, false);
    assert.equal(immediate.diagnostics.uncertain, true);
    assert.ok(immediate.diagnostics.cancel_diagnostics, "immediate result must include cancel_diagnostics");
    assert.equal(immediate.diagnostics.cancel_diagnostics.outcome, "unknown");
    assert.equal(immediate.diagnostics.cancel_diagnostics.reason, "prompt_dispatch_unknown");
    assert.equal(immediate.diagnostics.cancel_diagnostics.forced_cancel, null);
    assert.equal(immediate.diagnostics.cancel_diagnostics.prompt_delivered, "unknown");
    assert.equal(immediate.diagnostics.cancel_diagnostics.termination.confirmed, true);
    assert.equal(immediate.diagnostics.cancel_diagnostics.termination.pid, record.pid);
    assert.equal(Object.prototype.hasOwnProperty.call(immediate.diagnostics, "exit_code"), true);
    assert.ok(Number.isInteger(immediate.diagnostics.exit_code) || typeof immediate.diagnostics.signal === "string");
    if (Number.isInteger(immediate.diagnostics.cancel_diagnostics.termination.exit_code)) {
      assert.equal(immediate.diagnostics.exit_code, immediate.diagnostics.cancel_diagnostics.termination.exit_code);
    }
    assert.equal(immediate.diagnostics.stderr_summary.truncated, true);
    assert.ok(Buffer.byteLength(immediate.diagnostics.stderr_summary.text, "utf8") <= 256);
    assert.equal(immediate.diagnostics.stderr_summary.text.includes("seededCredentialValue123"), false);
    assert.match(immediate.diagnostics.stderr_summary.text, /\[REDACTED\]/);

    const events = await collectEvents(runtime, taskSnapshot.task_id);
    const cancelDiagnostics = events.filter((event) => event.type === "cancel_diagnostics");
    assert.equal(cancelDiagnostics.length, 1, JSON.stringify(cancelDiagnostics));
    assert.equal(cancelDiagnostics[0].payload.turn_id, taskSnapshot.current_turn_id);
    assert.equal(cancelDiagnostics[0].payload.reason, "prompt_dispatch_unknown");
    assert.equal(cancelDiagnostics[0].payload.forced_termination.confirmed, true);
    assert.equal(cancelDiagnostics[0].payload.forced_termination.pid, record.pid);
    assert.equal(cancelDiagnostics[0].late, false);

    const repeat = await runtime.handlers.acp_get_result({ task_id: taskSnapshot.task_id });
    assert.deepEqual(repeat, immediate);
    await waitPidDead(record.pid);
    await waitFor(() => readActiveChild(dataDir, taskSnapshot.task_id) === null, {
      timeoutMs: 3000,
      description: "active_child cleared after shared dispatching cancel finalization"
    });
    assert.equal(readTrace(trace).filter((message) => message.method === "session/prompt").length, 0);

    releaseDispatch();
    const createResult = await createPromise;
    assert.equal(createResult.ok, false);
    assert.equal(createResult.error.code, "request_timeout");
    assert.equal(createResult.error.details.status, "unknown");
    assert.equal(createResult.error.details.prompt_delivered, "unknown");
  } finally {
    releaseDispatch();
  }
});
