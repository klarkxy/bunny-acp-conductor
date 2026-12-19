import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createConductorRuntime } from "../src/conductor/runtime.mjs";
import { createLogger } from "../src/log.mjs";
import {
  createTempDir,
  removeTempDir,
  makeFakeProfile,
  readTrace,
  waitFor,
  createLogCapture
} from "./fixtures/acp-test-helpers.mjs";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const crashHelperPath = path.join(ROOT, "test", "fixtures", "conductor-crash-helper.mjs");
const silentLogger = createLogger({ stream: { write() { return true; } } });
const TERMINAL = new Set(["completed", "cancelled", "failed", "interrupted", "unknown"]);

function writeConfig(dataDir, profiles, settings) {
  fs.mkdirSync(dataDir, { recursive: true });
  const config = { schemaVersion: 1, profiles };
  if (settings !== undefined) config.settings = settings;
  fs.writeFileSync(path.join(dataDir, "config.json"), JSON.stringify(config, null, 2), "utf8");
}

function setupRoot(prefix = "bac-e2e-") {
  const root = createTempDir(prefix);
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  const dataDir = path.join(root, "data");
  return { root, workspace, dataDir };
}

function createArgs(workspace, overrides = {}) {
  return {
    bunny_item_id: "item-e2e",
    bunny_task_id: "task-e2e",
    agent_profile_id: "fake-acp",
    cwd: workspace,
    prompt: [{ type: "text", text: "hello e2e" }],
    idempotency_key: "create-e2e",
    ...overrides
  };
}

function followArgs(taskId, overrides = {}) {
  return {
    task_id: taskId,
    prompt: [{ type: "text", text: "follow up e2e" }],
    idempotency_key: "follow-e2e",
    ...overrides
  };
}

async function waitTerminal(runtime, taskId, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const waited = await runtime.handlers.acp_wait({ task_id: taskId, timeout_ms: 500 });
    assert.equal(waited.ok, true, JSON.stringify(waited));
    if (TERMINAL.has(waited.status)) return waited;
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for terminal task status; last=" + waited.status);
    }
  }
}

async function collectEvents(runtime, taskId, limit = 500) {
  const events = [];
  let afterCursor = 0;
  for (let pageIndex = 0; pageIndex < 50; pageIndex += 1) {
    const page = await runtime.handlers.acp_list_events({ task_id: taskId, after_cursor: afterCursor, limit });
    assert.equal(page.ok, true, JSON.stringify(page));
    events.push(...page.events);
    if (!page.has_more) break;
    afterCursor = page.next_cursor;
  }
  return events;
}

async function collectTranscript(runtime, args) {
  const items = [];
  let cursor = "0";
  for (let index = 0; index < 100; index += 1) {
    const page = await runtime.handlers.acp_get_transcript({ ...args, cursor });
    assert.equal(page.ok, true, JSON.stringify(page));
    items.push(...page.items);
    if (!page.has_more) break;
    assert.notEqual(page.next_cursor, cursor, "transcript pagination did not advance");
    cursor = page.next_cursor;
  }
  return items;
}

function readTreeText(directory) {
  const chunks = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) chunks.push(readTreeText(full));
    else if (entry.isFile()) chunks.push(fs.readFileSync(full, "utf8"));
  }
  return chunks.join("\n");
}

test("end-to-end lifecycle: create, status/events, follow-up, result, transcript with idempotency and redaction", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  const marker = "e2e-marker-value-7f3a9c";
  const capture = createLogCapture();
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "e2e-multi-turn",
    trace,
    env: { E2E_MARKER_VALUE: marker },
    allowedCwdRoots: [workspace]
  })]);
  const runtime = createConductorRuntime({ dataDir, logger: createLogger({ stream: capture.stream }) });
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });

  const created = await runtime.handlers.acp_create_task(createArgs(workspace));
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.equal(created.status, "running");
  assert.equal(created.external_session_id, "fake-session-1");
  assert.equal(created.reused, false);

  const firstTerminal = await waitTerminal(runtime, created.task_id);
  assert.equal(firstTerminal.status, "completed");

  const status = await runtime.handlers.acp_get_status({ task_id: created.task_id });
  assert.equal(status.ok, true, JSON.stringify(status));
  assert.equal(status.status, "completed");
  assert.equal(status.external_session_id, "fake-session-1");
  assert.equal(status.current_turn.turn_id, created.turn_id);
  assert.equal(status.current_turn.phase, "completed");
  assert.equal(status.current_turn.stop_reason, "end_turn");
  assert.equal(status.current_turn.prompt_delivered, true);
  assert.equal(status.blocking_reason, null);

  const events = await collectEvents(runtime, created.task_id, 3);
  assert.ok(events.length >= 6);
  assert.deepEqual(events.map((event) => event.seq), events.map((_, index) => index + 1));
  const types = events.map((event) => event.type);
  assert.equal(types.filter((type) => type === "agent_message_chunk").length, 2);
  assert.equal(types.includes("agent_thought_chunk"), true);
  assert.equal(types.includes("tool_call"), true);
  assert.equal(types.includes("tool_call_update"), true);
  assert.equal(types.includes("unknown_update"), true);
  const unknownUpdate = events.find((event) => event.type === "unknown_update");
  assert.equal(unknownUpdate.unknown, true);
  assert.equal(unknownUpdate.payload.secret, marker);
  assert.equal(JSON.stringify(events).includes(marker), true);

  const result = await runtime.handlers.acp_get_result({ task_id: created.task_id });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.status, "completed");
  assert.equal(result.outcome, "completed");
  assert.equal(result.stop_reason, "end_turn");
  assert.equal(result.output_text, "turn 1 alpha turn 1 beta " + marker);
  assert.equal(result.tool_calls.length, 1);
  assert.equal(result.tool_calls[0].tool_call_id, "call-e2e-1");
  assert.equal(result.tool_calls[0].status, "failed");
  assert.equal(result.tool_calls[0].output_summary, "turn 1 output " + marker);
  assert.equal(JSON.stringify(result).includes(marker), true);
  assert.equal(result.diagnostics.uncertain, false);

  const transcript1 = await collectTranscript(runtime, { task_id: created.task_id, turn_id: created.turn_id, limit: 2 });
  assert.equal(transcript1.some((item) => item.type === "unknown_update"), true);
  assert.equal(JSON.stringify(transcript1).includes(marker), true);
  const assistantText = transcript1.filter((item) => item.type === "agent_message_chunk").map((item) => item.text).join("");
  assert.equal(assistantText, "turn 1 alpha turn 1 beta " + marker);

  const replayCreate = await runtime.handlers.acp_create_task(createArgs(workspace));
  assert.equal(replayCreate.ok, true, JSON.stringify(replayCreate));
  assert.equal(replayCreate.reused, true);
  assert.equal(replayCreate.task_id, created.task_id);
  assert.equal(replayCreate.turn_id, created.turn_id);
  assert.equal(replayCreate.status, "completed");

  const followed = await runtime.handlers.acp_follow_up(followArgs(created.task_id, {
    prompt: [{ type: "text", text: "second e2e" }],
    idempotency_key: "follow-e2e-1"
  }));
  assert.equal(followed.ok, true, JSON.stringify(followed));
  assert.equal(followed.status, "running");
  assert.equal(followed.external_session_id, "fake-session-1");
  assert.notEqual(followed.turn_id, created.turn_id);

  const secondTerminal = await waitTerminal(runtime, created.task_id);
  assert.equal(secondTerminal.status, "completed");
  const result2 = await runtime.handlers.acp_get_result({ task_id: created.task_id, turn_id: followed.turn_id });
  assert.equal(result2.ok, true, JSON.stringify(result2));
  assert.equal(result2.status, "completed");
  assert.equal(result2.output_text, "turn 2 alpha turn 2 beta " + marker);
  assert.equal(result2.tool_calls[0].tool_call_id, "call-e2e-2");
  assert.equal(result2.diagnostics.uncertain, false);

  const replayFollow = await runtime.handlers.acp_follow_up(followArgs(created.task_id, {
    prompt: [{ type: "text", text: "second e2e" }],
    idempotency_key: "follow-e2e-1"
  }));
  assert.equal(replayFollow.ok, true, JSON.stringify(replayFollow));
  assert.equal(replayFollow.reused, true);
  assert.equal(replayFollow.turn_id, followed.turn_id);
  assert.equal(replayFollow.status, "completed");

  const conflictFollow = await runtime.handlers.acp_follow_up(followArgs(created.task_id, {
    prompt: [{ type: "text", text: "different prompt" }],
    idempotency_key: "follow-e2e-1"
  }));
  assert.equal(conflictFollow.ok, false);
  assert.equal(conflictFollow.error.code, "idempotency_conflict");

  const transcript2 = await collectTranscript(runtime, { task_id: created.task_id, turn_id: followed.turn_id, limit: 3 });
  assert.equal(transcript2.every((item) => item.turn_id === followed.turn_id), true);
  assert.equal(transcript2.some((item) => item.type === "agent_message_chunk"), true);

  const messages = readTrace(trace);
  assert.equal(messages.filter((message) => message.method === "initialize").length, 1);
  assert.equal(messages.filter((message) => message.method === "session/new").length, 1);
  assert.equal(messages.filter((message) => message.method === "session/prompt").length, 2);

  const stored = readTreeText(path.join(dataDir, "store"));
  assert.equal(stored.includes(marker), true);
  assert.equal(capture.lines().join("\n").includes(marker), false);
});

test("permission requests are audited and enforced through the end-to-end flow", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "permission-prompt",
    trace,
    allowedCwdRoots: [workspace],
    permission: {
      default: "deny",
      allow: [{ id: "read-workspace", tool_kinds: ["read"], path_prefixes: [workspace] }]
    }
  })]);
  const runtime = createConductorRuntime({ dataDir, logger: silentLogger });
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });

  const created = await runtime.handlers.acp_create_task(createArgs(workspace));
  assert.equal(created.ok, true, JSON.stringify(created));
  const terminal = await waitTerminal(runtime, created.task_id);
  assert.equal(terminal.status, "completed");

  const events = await collectEvents(runtime, created.task_id);
  const decisions = events.filter((event) => event.type === "permission_decision");
  assert.equal(decisions.length, 2);
  const allowed = decisions[0].payload;
  assert.equal(allowed.decision, "allowed");
  assert.equal(allowed.reason, "allowlist_match");
  assert.equal(allowed.matched_rule, "read-workspace");
  assert.deepEqual(allowed.outcome, { outcome: "selected", optionId: "allow-once-1" });
  const denied = decisions[1].payload;
  assert.equal(denied.decision, "denied");
  assert.equal(denied.reason, "default_deny");
  assert.deepEqual(denied.outcome, { outcome: "cancelled" });
  assert.equal(denied.option, null);
  assert.equal(denied.delivered, true);

  const result = await runtime.handlers.acp_get_result({ task_id: created.task_id });
  assert.equal(result.status, "completed");
  assert.equal(result.output_text.startsWith("permissions handled "), true);
  assert.equal(result.diagnostics.uncertain, false);

  const traceMessages = readTrace(trace);
  const response801 = traceMessages.find((message) => message.id === 801 && message.result !== undefined);
  const response802 = traceMessages.find((message) => message.id === 802 && message.result !== undefined);
  assert.deepEqual(response801.result, { outcome: { outcome: "selected", optionId: "allow-once-1" } });
  assert.deepEqual(response802.result, { outcome: { outcome: "cancelled" } });
});

test("normal cancel and ignored cancel both converge to results and transcripts", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const responsiveTrace = path.join(root, "responsive-trace.jsonl");
  const ignoredTrace = path.join(root, "ignored-trace.jsonl");
  const cancelSecret = "cancel-reason-marker-91ab";
  writeConfig(dataDir, [
    makeFakeProfile(workspace, {
      profileId: "fake-responsive",
      scenario: "cancel-responsive",
      trace: responsiveTrace,
      delayMs: 30,
      uniqueSessions: true,
      envPassthrough: ["CANCEL_MARKER"],
      allowedCwdRoots: [workspace],
      cancel_grace_ms: 2000
    }),
    makeFakeProfile(workspace, {
      profileId: "fake-ignored",
      scenario: "cancel-ignored",
      trace: ignoredTrace,
      uniqueSessions: true,
      allowedCwdRoots: [workspace],
      cancel_grace_ms: 1000
    })
  ]);
  const runtime = createConductorRuntime({ dataDir, env: { ...process.env, CANCEL_MARKER: cancelSecret }, logger: silentLogger });
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });

  const responsive = await runtime.handlers.acp_create_task(createArgs(workspace, {
    bunny_task_id: "task-responsive",
    agent_profile_id: "fake-responsive",
    idempotency_key: "responsive-create"
  }));
  assert.equal(responsive.ok, true, JSON.stringify(responsive));
  await waitFor(async () => {
    const events = await collectEvents(runtime, responsive.task_id);
    return events.some((event) => event.type === "tool_call" && event.payload?.toolCallId === "call-pending-1");
  }, { timeoutMs: 5000, description: "cancel-responsive prompt ready" });

  const accepted = await runtime.handlers.acp_cancel_task({
    task_id: responsive.task_id,
    reason: "operator stop " + cancelSecret + " token=" + cancelSecret
  });
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.status, "cancelling");
  assert.equal(accepted.already_terminal, false);

  const responsiveTerminal = await waitTerminal(runtime, responsive.task_id, 8000);
  assert.equal(responsiveTerminal.status, "cancelled");
  const responsiveResult = await runtime.handlers.acp_get_result({ task_id: responsive.task_id });
  assert.equal(responsiveResult.ok, true, JSON.stringify(responsiveResult));
  assert.equal(responsiveResult.status, "cancelled");
  assert.equal(responsiveResult.stop_reason, "cancelled");
  assert.equal(responsiveResult.forced_cancel, false);
  assert.equal(responsiveResult.output_text, "cancel acknowledged");

  await waitFor(async () => {
    const events = await collectEvents(runtime, responsive.task_id);
    return events.some((event) => event.payload?.content?.text === "late after cancel response");
  }, { timeoutMs: 4000, description: "late update after cancel response" });
  const responsiveEvents = await collectEvents(runtime, responsive.task_id);
  const lateEvent = responsiveEvents.find((event) => event.payload?.content?.text === "late after cancel response");
  assert.equal(lateEvent.late, true);
  assert.equal(lateEvent.turn_id, null);
  const cancelRequested = responsiveEvents.find((event) => event.type === "cancel_requested");
  assert.ok(cancelRequested);
  assert.equal(JSON.stringify(cancelRequested).includes(cancelSecret), false);
  const responsiveTranscript = await collectTranscript(runtime, { task_id: responsive.task_id, limit: 3 });
  assert.equal(responsiveTranscript.some((item) => item.late === true), true);

  const ignored = await runtime.handlers.acp_create_task(createArgs(workspace, {
    bunny_task_id: "task-ignored",
    agent_profile_id: "fake-ignored",
    idempotency_key: "ignored-create"
  }));
  assert.equal(ignored.ok, true, JSON.stringify(ignored));
  await waitFor(async () => {
    const events = await collectEvents(runtime, ignored.task_id);
    return events.some((event) => event.type === "tool_call" && event.payload?.toolCallId === "call-ignored-1");
  }, { timeoutMs: 5000, description: "cancel-ignored prompt ready" });
  const ignoredCancel = await runtime.handlers.acp_cancel_task({ task_id: ignored.task_id, reason: "stop ignoring" });
  assert.equal(ignoredCancel.ok, true, JSON.stringify(ignoredCancel));
  assert.equal(ignoredCancel.status, "cancelling");
  const ignoredTerminal = await waitTerminal(runtime, ignored.task_id, 9000);
  assert.equal(ignoredTerminal.status, "cancelled");
  const ignoredResult = await runtime.handlers.acp_get_result({ task_id: ignored.task_id });
  assert.equal(ignoredResult.ok, true, JSON.stringify(ignoredResult));
  assert.equal(ignoredResult.status, "cancelled");
  assert.equal(ignoredResult.forced_cancel, true);
  assert.equal(ignoredResult.reason, "cancel_grace_expired");
  assert.equal(ignoredResult.stop_reason, null);
  assert.equal(ignoredResult.prompt_delivered, "unknown");
  assert.equal(ignoredResult.output_text, "cancel ignored");
  assert.equal(ignoredResult.error, null);

  const ignoredEvents = await collectEvents(runtime, ignored.task_id);
  const diagnostics = ignoredEvents.find((event) => event.type === "cancel_diagnostics");
  assert.ok(diagnostics);
  assert.equal(diagnostics.payload.forced_cancel, true);
  assert.equal(diagnostics.payload.reason, "cancel_grace_expired");
  assert.equal(diagnostics.payload.forced_termination.confirmed, true);

  const ignoredFollow = await runtime.handlers.acp_follow_up(followArgs(ignored.task_id, { idempotency_key: "ignored-follow" }));
  assert.equal(ignoredFollow.ok, false);
  assert.equal(ignoredFollow.error.code, "task_not_followable");
  assert.equal(readTrace(responsiveTrace).filter((message) => message.method === "session/cancel").length, 1);
  assert.equal(readTrace(ignoredTrace).filter((message) => message.method === "session/cancel").length, 1);
});

test("slow responses, crash-once restart and unknown messages keep state consistent", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const slowTrace = path.join(root, "slow-trace.jsonl");
  const crashMarker = path.join(root, "crash-once.marker");
  const crashTrace = path.join(root, "crash-trace.jsonl");
  const unknownTrace = path.join(root, "unknown-trace.jsonl");
  writeConfig(dataDir, [
    makeFakeProfile(workspace, {
      profileId: "fake-slow",
      scenario: "streaming-slow",
      delayMs: 350,
      trace: slowTrace,
      uniqueSessions: true,
      allowedCwdRoots: [workspace],
      setup_timeout_ms: 10000
    }),
    makeFakeProfile(workspace, {
      profileId: "fake-crash-once",
      scenario: "crash-once",
      crashMarker,
      trace: crashTrace,
      uniqueSessions: true,
      allowedCwdRoots: [workspace]
    }),
    makeFakeProfile(workspace, {
      profileId: "fake-unknown",
      scenario: "unknown-messages",
      trace: unknownTrace,
      uniqueSessions: true,
      allowedCwdRoots: [workspace]
    })
  ]);
  const runtime = createConductorRuntime({ dataDir, logger: silentLogger });
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });

  const slow = await runtime.handlers.acp_create_task(createArgs(workspace, {
    bunny_task_id: "task-slow",
    agent_profile_id: "fake-slow",
    idempotency_key: "slow-create"
  }));
  assert.equal(slow.ok, true, JSON.stringify(slow));
  assert.equal(slow.status, "running");
  const slowStatus = await runtime.handlers.acp_get_status({ task_id: slow.task_id });
  assert.equal(slowStatus.status, "running");
  const slowTerminal = await waitTerminal(runtime, slow.task_id);
  assert.equal(slowTerminal.status, "completed");
  const slowResult = await runtime.handlers.acp_get_result({ task_id: slow.task_id });
  assert.equal(slowResult.output_text, "workingdone");
  assert.equal(slowResult.diagnostics.uncertain, false);

  const crashOnce = await runtime.handlers.acp_create_task(createArgs(workspace, {
    bunny_task_id: "task-crash-once",
    agent_profile_id: "fake-crash-once",
    idempotency_key: "crash-once-create"
  }));
  assert.equal(crashOnce.ok, true, JSON.stringify(crashOnce));
  const crashTerminal = await waitTerminal(runtime, crashOnce.task_id);
  assert.equal(crashTerminal.status, "unknown");
  const crashResult = await runtime.handlers.acp_get_result({ task_id: crashOnce.task_id });
  assert.equal(crashResult.ok, true, JSON.stringify(crashResult));
  assert.equal(crashResult.status, "unknown");
  assert.equal(crashResult.prompt_delivered, "unknown");
  assert.equal(crashResult.diagnostics.uncertain, true);
  const crashFollow = await runtime.handlers.acp_follow_up(followArgs(crashOnce.task_id));
  assert.equal(crashFollow.ok, false);
  assert.equal(crashFollow.error.code, "task_not_followable");

  const restarted = await runtime.handlers.acp_create_task(createArgs(workspace, {
    bunny_item_id: "item-restarted",
    bunny_task_id: "task-restarted",
    agent_profile_id: "fake-crash-once",
    idempotency_key: "restarted-create"
  }));
  assert.equal(restarted.ok, true, JSON.stringify(restarted));
  await waitTerminal(runtime, restarted.task_id);
  const restartedResult = await runtime.handlers.acp_get_result({ task_id: restarted.task_id });
  assert.equal(restartedResult.status, "completed");
  assert.equal(restartedResult.output_text, "restarted after crash");

  const unknown = await runtime.handlers.acp_create_task(createArgs(workspace, {
    bunny_task_id: "task-unknown",
    agent_profile_id: "fake-unknown",
    idempotency_key: "unknown-create"
  }));
  assert.equal(unknown.ok, true, JSON.stringify(unknown));
  const unknownTerminal = await waitTerminal(runtime, unknown.task_id);
  assert.equal(unknownTerminal.status, "completed");
  const unknownEvents = await collectEvents(runtime, unknown.task_id);
  const unknownUpdates = unknownEvents.filter((event) => event.type === "unknown_update");
  assert.equal(unknownUpdates.length, 1);
  assert.equal(unknownUpdates[0].unknown, true);
  assert.equal(unknownUpdates[0].payload.sessionUpdate, "future_unknown_update");
  assert.deepEqual(unknownUpdates[0].payload.nested, { value: 1 });
  const unknownResult = await runtime.handlers.acp_get_result({ task_id: unknown.task_id });
  assert.equal(unknownResult.status, "completed");
  assert.match(unknownResult.output_text, /unknown messages handled/);
  assert.match(unknownResult.output_text, /-32601/);
});

test("conductor crash after dispatch recovers an interrupted uncertain state without replaying the prompt", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "hang-trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-hang",
    scenario: "slow-prompt",
    delayMs: 5000,
    trace,
    allowedCwdRoots: [workspace]
  })]);
  const args = createArgs(workspace, {
    bunny_task_id: "task-crash-helper",
    agent_profile_id: "fake-hang",
    idempotency_key: "crash-helper-create"
  });
  const child = spawn(process.execPath, [crashHelperPath, JSON.stringify({ dataDir, args, exitDelayMs: 120 })], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"]
  });
  let helperStdout = "";
  let helperStderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { helperStdout += chunk; });
  child.stderr.on("data", (chunk) => { helperStderr += chunk; });
  const helperCode = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", resolve);
  });
  assert.equal(helperCode, 0, helperStderr);
  const helperCreated = JSON.parse(helperStdout.trim().split(/\r?\n/).pop());
  assert.equal(helperCreated.ok, true, helperStdout);
  assert.equal(helperCreated.status, "running");
  await waitFor(
    () => readTrace(trace).filter((message) => message.method === "session/prompt").length === 1,
    { timeoutMs: 3000, description: "first prompt received before crash" }
  );

  const recoveredRuntime = createConductorRuntime({ dataDir, logger: silentLogger });
  t.after(async () => {
    await recoveredRuntime.close();
    removeTempDir(root);
  });
  const store = await recoveredRuntime.open();
  const recoveredTask = store.getTask(helperCreated.task_id);
  assert.equal(recoveredTask.status, "interrupted");
  assert.equal(recoveredTask.prompt_delivered, "unknown");
  const recoveredResult = await recoveredRuntime.handlers.acp_get_result({ task_id: helperCreated.task_id });
  assert.equal(recoveredResult.ok, true, JSON.stringify(recoveredResult));
  assert.equal(recoveredResult.status, "interrupted");
  assert.equal(recoveredResult.prompt_delivered, "unknown");
  assert.equal(recoveredResult.diagnostics.uncertain, true);
  assert.equal(recoveredResult.reason, "conductor_restarted_while_running");
  const recoveredStatus = await recoveredRuntime.handlers.acp_get_status({ task_id: helperCreated.task_id });
  assert.equal(recoveredStatus.ok, true, JSON.stringify(recoveredStatus));
  assert.equal(recoveredStatus.status, "interrupted");
  assert.equal(recoveredStatus.current_turn.reason, "conductor_restarted_while_running");
  const recoveredFollow = await recoveredRuntime.handlers.acp_follow_up(followArgs(helperCreated.task_id));
  assert.equal(recoveredFollow.ok, false);
  assert.equal(recoveredFollow.error.code, "task_not_followable");
  const retryCreate = await recoveredRuntime.handlers.acp_create_task(args);
  assert.equal(retryCreate.ok, true, JSON.stringify(retryCreate));
  assert.equal(retryCreate.reused, true);
  assert.equal(retryCreate.status, "interrupted");
  const replayMessages = readTrace(trace);
  assert.equal(replayMessages.filter((message) => message.method === "session/new").length, 1);
  assert.equal(replayMessages.filter((message) => message.method === "session/prompt").length, 1);
});

test("session/resume and session/load capability differences decide how a restarted conductor resumes", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const traces = {
    resume: path.join(root, "resume-trace.jsonl"),
    loadOnly: path.join(root, "load-only-trace.jsonl"),
    fallback: path.join(root, "fallback-trace.jsonl"),
    none: path.join(root, "none-trace.jsonl")
  };
  writeConfig(dataDir, [
    makeFakeProfile(workspace, { profileId: "fake-resume", scenario: "normal", trace: traces.resume, uniqueSessions: true, allowedCwdRoots: [workspace] }),
    makeFakeProfile(workspace, { profileId: "fake-load-only", scenario: "load-only", trace: traces.loadOnly, uniqueSessions: true, allowedCwdRoots: [workspace] }),
    makeFakeProfile(workspace, { profileId: "fake-fallback", scenario: "resume-method-not-found", trace: traces.fallback, uniqueSessions: true, allowedCwdRoots: [workspace] }),
    makeFakeProfile(workspace, { profileId: "fake-none", scenario: "no-capabilities", trace: traces.none, uniqueSessions: true, allowedCwdRoots: [workspace] })
  ]);
  const firstRuntime = createConductorRuntime({ dataDir, logger: silentLogger });
  t.after(async () => {
    await firstRuntime.close();
    removeTempDir(root);
  });

  const tasks = {};
  for (const profileId of ["fake-resume", "fake-load-only", "fake-fallback", "fake-none"]) {
    const created = await firstRuntime.handlers.acp_create_task(createArgs(workspace, {
      bunny_task_id: "task-" + profileId,
      agent_profile_id: profileId,
      idempotency_key: "create-" + profileId
    }));
    assert.equal(created.ok, true, profileId + " " + JSON.stringify(created));
    const terminal = await waitTerminal(firstRuntime, created.task_id);
    assert.equal(terminal.status, "completed", profileId);
    tasks[profileId] = created;
  }
  await firstRuntime.close();

  const secondRuntime = createConductorRuntime({ dataDir, logger: silentLogger });
  t.after(async () => {
    await secondRuntime.close();
  });
  await secondRuntime.open();

  const resumed = await secondRuntime.handlers.acp_follow_up(followArgs(tasks["fake-resume"].task_id, { idempotency_key: "follow-resume" }));
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.equal(resumed.external_session_id, tasks["fake-resume"].external_session_id);
  assert.equal((await waitTerminal(secondRuntime, tasks["fake-resume"].task_id)).status, "completed");
  const resumeMessages = readTrace(traces.resume);
  assert.equal(resumeMessages.filter((message) => message.method === "session/resume").length, 1);
  assert.equal(resumeMessages.filter((message) => message.method === "session/load").length, 0);
  assert.equal(resumeMessages.filter((message) => message.method === "session/new").length, 1);

  const loaded = await secondRuntime.handlers.acp_follow_up(followArgs(tasks["fake-load-only"].task_id, { idempotency_key: "follow-load-only" }));
  assert.equal(loaded.ok, true, JSON.stringify(loaded));
  assert.equal((await waitTerminal(secondRuntime, tasks["fake-load-only"].task_id)).status, "completed");
  const loadMessages = readTrace(traces.loadOnly);
  assert.equal(loadMessages.filter((message) => message.method === "session/load").length, 1);
  assert.equal(loadMessages.filter((message) => message.method === "session/resume").length, 0);
  assert.equal(loadMessages.filter((message) => message.method === "session/new").length, 1);
  const loadEvents = await collectEvents(secondRuntime, tasks["fake-load-only"].task_id);
  const replayed = loadEvents.filter((event) => event.replay === true);
  assert.ok(replayed.length >= 1);
  assert.equal(replayed.some((event) => event.payload?.content?.text === "replayed"), true);
  const loadResult = await secondRuntime.handlers.acp_get_result({ task_id: tasks["fake-load-only"].task_id, turn_id: loaded.turn_id });
  assert.equal(loadResult.output_text.endsWith("hello from fake agent"), true);
  assert.equal(loadResult.output_text.includes("replayed"), false);
  assert.equal(loadResult.output_text.includes("ghost"), false);

  const fallback = await secondRuntime.handlers.acp_follow_up(followArgs(tasks["fake-fallback"].task_id, { idempotency_key: "follow-fallback" }));
  assert.equal(fallback.ok, true, JSON.stringify(fallback));
  assert.equal((await waitTerminal(secondRuntime, tasks["fake-fallback"].task_id)).status, "completed");
  const fallbackMessages = readTrace(traces.fallback);
  assert.equal(fallbackMessages.filter((message) => message.method === "session/resume").length, 1);
  assert.equal(fallbackMessages.filter((message) => message.method === "session/load").length, 1);
  assert.equal(fallbackMessages.filter((message) => message.method === "session/new").length, 1);

  const unresumable = await secondRuntime.handlers.acp_follow_up(followArgs(tasks["fake-none"].task_id, { idempotency_key: "follow-none" }));
  assert.equal(unresumable.ok, false);
  assert.equal(unresumable.error.code, "session_unresumable");
  const noneMessages = readTrace(traces.none);
  assert.equal(noneMessages.filter((message) => message.method === "session/new").length, 1);
  assert.equal(noneMessages.filter((message) => message.method === "session/prompt").length, 1);
  const noneResult = await secondRuntime.handlers.acp_get_result({ task_id: tasks["fake-none"].task_id });
  assert.equal(noneResult.ok, true, JSON.stringify(noneResult));
  assert.equal(noneResult.status, "failed");
  assert.equal(noneResult.error.code, "session_unresumable");
  assert.equal(noneResult.prompt_delivered, false);
  assert.equal(noneResult.diagnostics.uncertain, false);
  const noneStatus = await secondRuntime.handlers.acp_get_status({ task_id: tasks["fake-none"].task_id });
  assert.equal(noneStatus.ok, true, JSON.stringify(noneStatus));
  assert.equal(noneStatus.external_session_id, tasks["fake-none"].external_session_id);
});

test("concurrent duplicate creates converge and in-flight or profile-limit conflicts are rejected", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "streaming-slow",
    delayMs: 300,
    trace,
    allowedCwdRoots: [workspace],
    max_concurrent_turns: 1
  })]);
  const runtime = createConductorRuntime({ dataDir, logger: silentLogger });
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });

  const args = createArgs(workspace, {
    bunny_task_id: "task-concurrent",
    idempotency_key: "concurrent-create"
  });
  const [first, second] = await Promise.all([
    runtime.handlers.acp_create_task(args),
    runtime.handlers.acp_create_task(args)
  ]);
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(first.task_id, second.task_id);
  assert.equal(first.turn_id, second.turn_id);
  assert.equal([first.reused, second.reused].filter((value) => value === false).length, 1);

  const conflictPrompt = await runtime.handlers.acp_create_task({ ...args, prompt: [{ type: "text", text: "different" }] });
  assert.equal(conflictPrompt.ok, false);
  assert.equal(conflictPrompt.error.code, "idempotency_conflict");

  const parallelTask = await runtime.handlers.acp_create_task(createArgs(workspace, {
    bunny_item_id: "item-2",
    bunny_task_id: "task-parallel",
    idempotency_key: "parallel-create",
    prompt: [{ type: "text", text: "parallel" }]
  }));
  assert.equal(parallelTask.ok, false);
  assert.equal(parallelTask.error.code, "profile_concurrency_limit");
  assert.equal(parallelTask.error.retryable, true);

  await waitTerminal(runtime, first.task_id);

  const followSlow = await runtime.handlers.acp_follow_up(followArgs(first.task_id, {
    prompt: [{ type: "text", text: "second" }],
    idempotency_key: "concurrent-follow-1"
  }));
  assert.equal(followSlow.ok, true, JSON.stringify(followSlow));
  const followConflict = await runtime.handlers.acp_follow_up(followArgs(first.task_id, {
    prompt: [{ type: "text", text: "third" }],
    idempotency_key: "concurrent-follow-2"
  }));
  assert.equal(followConflict.ok, false);
  assert.equal(followConflict.error.code, "turn_in_progress");
  assert.equal(followConflict.error.retryable, true);
  const [dupA, dupB] = await Promise.all([
    runtime.handlers.acp_follow_up(followArgs(first.task_id, {
      prompt: [{ type: "text", text: "second" }],
      idempotency_key: "concurrent-follow-1"
    })),
    runtime.handlers.acp_follow_up(followArgs(first.task_id, {
      prompt: [{ type: "text", text: "second" }],
      idempotency_key: "concurrent-follow-1"
    }))
  ]);
  assert.equal(dupA.ok, true, JSON.stringify(dupA));
  assert.equal(dupB.ok, true, JSON.stringify(dupB));
  assert.equal(dupA.turn_id, followSlow.turn_id);
  assert.equal(dupB.turn_id, followSlow.turn_id);

  await waitTerminal(runtime, first.task_id);
  const messages = readTrace(trace);
  assert.equal(messages.filter((message) => message.method === "session/new").length, 1);
  assert.equal(messages.filter((message) => message.method === "session/prompt").length, 2);
});

test("business code output and profile.env constants stay lossless end to end while stderr diagnostics stay redacted", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const snippet = "const token = lexer.next();\nconst password = input.password;\nconst api_key = cfg.apiKey;";
  const modelName = "profile-env-model-constant";
  const agentPath = path.join(root, "lossless-agent.mjs");
  fs.writeFileSync(agentPath, "import { createInterface } from \"node:readline\";\r\n\r\nconst rl = createInterface({ input: process.stdin });\r\nconst send = (message) => process.stdout.write(JSON.stringify(message) + \"\\n\");\r\n\r\nrl.on(\"line\", (line) => {\r\n  if (!line.trim()) return;\r\n  let message;\r\n  try {\r\n    message = JSON.parse(line);\r\n  } catch {\r\n    return;\r\n  }\r\n  if (!message || typeof message.method !== \"string\") return;\r\n  const id = message.id;\r\n  const method = message.method;\r\n  if (method === \"initialize\") {\r\n    send({\r\n      jsonrpc: \"2.0\",\r\n      id,\r\n      result: {\r\n        protocolVersion: 1,\r\n        agentCapabilities: {\r\n          loadSession: false,\r\n          promptCapabilities: { image: false, audio: false, embeddedContext: false },\r\n          mcpCapabilities: { http: false, sse: false }\r\n        },\r\n        agentInfo: { name: \"lossless-agent\", title: \"Lossless Agent\", version: \"1.0.0\" },\r\n        authMethods: []\r\n      }\r\n    });\r\n    return;\r\n  }\r\n  if (method === \"session/new\") {\r\n    send({ jsonrpc: \"2.0\", id, result: { sessionId: \"lossless-session-1\" } });\r\n    return;\r\n  }\r\n  if (method === \"session/prompt\") {\r\n    const sessionId = message.params && message.params.sessionId;\r\n    process.stderr.write(\"Error: api_key=sk-secret-value\\n\");\r\n    const text = (process.env.CODE_PAYLOAD || \"\") + \"\\nmodel=\" + (process.env.MODEL_NAME || \"\");\r\n    setTimeout(() => {\r\n      send({\r\n        jsonrpc: \"2.0\",\r\n        method: \"session/update\",\r\n        params: {\r\n          sessionId,\r\n          update: { sessionUpdate: \"agent_message_chunk\", content: { type: \"text\", text } }\r\n        }\r\n      });\r\n      send({ jsonrpc: \"2.0\", id, result: { stopReason: \"end_turn\" } });\r\n    }, 20);\r\n  }\r\n});\r\n", "utf8");
  writeConfig(dataDir, [
    makeFakeProfile(workspace, {
      profileId: "lossless",
      command: process.execPath,
      args: [agentPath],
      env: { MODEL_NAME: modelName, CODE_PAYLOAD: snippet },
      allowedCwdRoots: [workspace]
    })
  ]);
  const runtime = createConductorRuntime({ dataDir, logger: silentLogger });
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });

  const created = await runtime.handlers.acp_create_task(createArgs(workspace, {
    bunny_task_id: "task-lossless",
    idempotency_key: "lossless-create",
    agent_profile_id: "lossless",
    prompt: [{ type: "text", text: "show the code " + modelName }]
  }));
  assert.equal(created.ok, true, JSON.stringify(created));
  const terminal = await waitTerminal(runtime, created.task_id);
  assert.equal(terminal.status, "completed");

  const expectedText = snippet + "\nmodel=" + modelName;
  const events = await collectEvents(runtime, created.task_id);
  const chunk = events.find((event) => event.type === "agent_message_chunk");
  assert.ok(chunk, "expected agent_message_chunk event");
  assert.equal(chunk.payload.content.text, expectedText);

  const result = await runtime.handlers.acp_get_result({ task_id: created.task_id });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.output_text, expectedText);
  assert.equal(JSON.stringify(result).includes("sk-secret-value"), false);
  assert.match(result.diagnostics.stderr_summary.text, /\[REDACTED\]/);
  assert.equal(result.diagnostics.stderr_summary.text.includes("sk-secret-value"), false);

  const transcript = await collectTranscript(runtime, { task_id: created.task_id, limit: 10 });
  const assistant = transcript.filter((item) => item.type === "agent_message_chunk").map((item) => item.text).join("");
  assert.equal(assistant, expectedText);
  const promptItem = transcript.find((item) => item.prompt_summary !== undefined && item.prompt !== undefined);
  if (promptItem) {
    assert.equal(promptItem.prompt_summary.includes(modelName), true);
  }

  const stored = readTreeText(path.join(dataDir, "store"));
  for (const line of snippet.split("\n")) {
    assert.equal(stored.includes(line), true);
  }
  assert.equal(stored.includes(modelName), true);
});

test("unsupported stopReason credentials are redacted in the top-level result error without touching business output", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const credential = "stopReasonSecretValue123";
  const rawStopReason = "token=" + credential;
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-invalid-stop",
    scenario: "streaming-slow",
    stopReason: rawStopReason,
    allowedCwdRoots: [workspace]
  })]);
  const runtime = createConductorRuntime({ dataDir, logger: silentLogger });
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });

  const created = await runtime.handlers.acp_create_task(createArgs(workspace, {
    bunny_task_id: "task-invalid-stop",
    idempotency_key: "invalid-stop-create",
    agent_profile_id: "fake-invalid-stop"
  }));
  assert.equal(created.ok, true, JSON.stringify(created));
  const terminal = await waitTerminal(runtime, created.task_id);
  assert.equal(terminal.status, "failed");
  const result = await runtime.handlers.acp_get_result({ task_id: created.task_id });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.status, "failed");
  assert.equal(result.error.code, "protocol_error");
  assert.equal(result.error.message.includes(credential), false);
  assert.equal(result.error.details.stop_reason.includes(credential), false);
  assert.equal(result.error.details.stop_reason.includes(rawStopReason), false);
  assert.match(result.error.details.stop_reason, /\[REDACTED\]/);
  assert.equal(result.output_text, "workingdone");
  const events = await collectEvents(runtime, created.task_id);
  assert.deepEqual(events.filter((event) => event.type === "agent_message_chunk").map((event) => event.payload.content.text), ["working", "done"]);
  const transcript = await collectTranscript(runtime, { task_id: created.task_id, limit: 10 });
  assert.equal(transcript.filter((item) => item.type === "agent_message_chunk").map((item) => item.text).join(""), "workingdone");
  const persistedResult = fs.readFileSync(runtime.store.paths.resultFile(created.turn_id), "utf8");
  assert.equal(persistedResult.includes(credential), false);
  assert.equal(persistedResult.includes(rawStopReason), false);
  assert.match(persistedResult, /\[REDACTED\]/);
  const stateFile = path.join(dataDir, "store", "state.json");
  const stateText = fs.readFileSync(stateFile, "utf8");
  assert.equal(stateText.includes(credential), false);
  assert.equal(stateText.includes(rawStopReason), false);
  assert.match(stateText, /\[REDACTED\]/);
  const storedTree = readTreeText(path.join(dataDir, "store"));
  assert.equal(storedTree.includes(credential), false);
  assert.equal(storedTree.includes(rawStopReason), false);
  assert.equal(storedTree.includes("workingdone"), true);
});
