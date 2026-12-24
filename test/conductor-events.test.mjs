import { simulateRestart } from "./fixtures/departed-owner.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { createConductorRuntime } from "../src/conductor/runtime.mjs";
import { normalizeSessionUpdate } from "../src/conductor/events.mjs";
import { JsonRpcTransport } from "../src/acp/jsonrpc.mjs";
import { createLogger } from "../src/log.mjs";
import {
  createTempDir,
  removeTempDir,
  makeFakeProfile,
  sleep,
  waitFor
} from "./fixtures/acp-test-helpers.mjs";

const silentLogger = createLogger({ stream: { write() { return true; } } });

function writeConfig(dataDir, profiles, settings) {
  fs.mkdirSync(dataDir, { recursive: true });
  const config = { schemaVersion: 1, profiles };
  if (settings !== undefined) config.settings = settings;
  fs.writeFileSync(path.join(dataDir, "config.json"), JSON.stringify(config, null, 2), "utf8");
}

function setupRoot(prefix = "bac-conductor-events-") {
  const root = createTempDir(prefix);
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  const dataDir = path.join(root, "data");
  return { root, workspace, dataDir };
}

function makeRuntime(dataDir) {
  return createConductorRuntime({ dataDir, logger: silentLogger });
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

async function waitTurnPhase(store, turnId, phase, timeoutMs = 5000) {
  await waitFor(() => store.getTurn(turnId)?.phase === phase, {
    timeoutMs,
    description: "turn phase " + phase
  });
  return store.getTurn(turnId);
}

async function collectAllEvents(runtime, taskId, limit = 4) {
  const events = [];
  let afterCursor = 0;
  let pages = 0;
  for (;;) {
    const page = await runtime.handlers.acp_list_events({ task_id: taskId, after_cursor: afterCursor, limit });
    assert.equal(page.ok, true, JSON.stringify(page));
    events.push(...page.events);
    pages += 1;
    if (!page.has_more) break;
    afterCursor = page.next_cursor;
    assert.ok(pages < 100, "pagination did not converge");
  }
  return { events, pages };
}

test("normalizeSessionUpdate maps known updates, summarizes tool calls and preserves business payloads without redaction", () => {
  const chunk = normalizeSessionUpdate({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "hello my-exact-secret-value" }
  }, { secrets: ["my-exact-secret-value"] });
  assert.equal(chunk.type, "agent_message_chunk");
  assert.equal(chunk.unknown, false);
  assert.deepEqual(chunk.payload, { content: { type: "text", text: "hello my-exact-secret-value" } });

  const codeText = "const token = lexer.next();\nconst password = input.password;\nconst api_key = cfg.apiKey;";
  const codeChunk = normalizeSessionUpdate({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: codeText },
    token: "object-property-token-value"
  }, { secrets: ["claude-sonnet-4-5"] });
  assert.equal(codeChunk.payload.content.text, codeText);
  assert.equal(codeChunk.payload.token, "object-property-token-value");

  const thought = normalizeSessionUpdate({
    sessionUpdate: "agent_thought_chunk",
    content: { type: "text", text: "thinking" }
  });
  assert.equal(thought.type, "agent_thought_chunk");
  assert.equal(thought.payload.content.text, "thinking");

  const toolCall = normalizeSessionUpdate({
    sessionUpdate: "tool_call",
    toolCallId: "call-1",
    kind: "read",
    status: "pending",
    title: "Read workspace file",
    locations: [{ path: "/tmp/workspace/a.txt", line: 3 }, { path: "/tmp/workspace/b.txt" }],
    rawInput: { secret: "ignored" }
  });
  assert.equal(toolCall.type, "tool_call");
  assert.equal(toolCall.unknown, false);
  assert.deepEqual(toolCall.payload, {
    toolCallId: "call-1",
    kind: "read",
    status: "pending",
    title: "Read workspace file",
    locations: [{ path: "/tmp/workspace/a.txt", line: 3 }, { path: "/tmp/workspace/b.txt" }]
  });

  const toolUpdateRaw = {
    sessionUpdate: "tool_call_update",
    toolCallId: "call-1",
    status: "failed",
    rawOutput: "command output token=" + "fakeTokenValue"
  };
  const toolUpdate = normalizeSessionUpdate(toolUpdateRaw);
  assert.equal(toolUpdate.type, "tool_call_update");
  assert.equal(toolUpdate.payload.status, "failed");
  assert.equal(toolUpdate.payload.output_summary, toolUpdateRaw.rawOutput);

  const plan = normalizeSessionUpdate({ sessionUpdate: "plan", entries: [{ content: "step", status: "pending" }] });
  assert.equal(plan.type, "plan");
  assert.deepEqual(plan.payload, { entries: [{ content: "step", status: "pending" }] });
  const mode = normalizeSessionUpdate({ sessionUpdate: "current_mode_update", currentModeId: "code" });
  assert.equal(mode.type, "current_mode_update");
  assert.equal(mode.payload.currentModeId, "code");
  const commands = normalizeSessionUpdate({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "help" }] });
  assert.equal(commands.type, "available_commands_update");
  assert.deepEqual(commands.payload.availableCommands, [{ name: "help" }]);

  const unknown = normalizeSessionUpdate({ sessionUpdate: "future_unknown_update", value: 42, token: "unknownSecretValue" });
  assert.equal(unknown.type, "unknown_update");
  assert.equal(unknown.unknown, true);
  assert.equal(unknown.payload.sessionUpdate, "future_unknown_update");
  assert.equal(unknown.payload.value, 42);
  assert.equal(unknown.payload.token, "unknownSecretValue");

  const malformed = normalizeSessionUpdate("not-an-object");
  assert.equal(malformed.type, "unknown_update");
  assert.equal(malformed.unknown, true);
  assert.equal(malformed.payload, "not-an-object");

  const badTool = normalizeSessionUpdate({ sessionUpdate: "tool_call", kind: "read" });
  assert.equal(badTool.type, "unknown_update");
  assert.equal(badTool.unknown, true);
  assert.equal(badTool.payload.sessionUpdate, "tool_call");
});

test("runtime persists normalized session updates and exposes them through acp_get_status and acp_list_events", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "events-rich",
    allowedCwdRoots: [workspace]
  })]);
  const runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });

  const created = await runtime.handlers.acp_create_task(createArgs(workspace));
  assert.equal(created.ok, true);
  await waitTurnPhase(runtime.store, created.turn_id, "completed");

  const status = await runtime.handlers.acp_get_status({
    task_id: created.task_id,
    bunny_item_id: "item-1",
    bunny_task_id: "task-1"
  });
  assert.equal(status.ok, true);
  assert.equal(status.task_id, created.task_id);
  assert.equal(status.bunny_item_id, "item-1");
  assert.equal(status.bunny_task_id, "task-1");
  assert.equal(status.agent_profile_id, "fake-acp");
  assert.equal(status.cwd, workspace);
  assert.equal(status.status, "completed");
  assert.equal(status.prompt_delivered, true);
  assert.equal(status.external_session_id, "fake-session-1");
  assert.equal(status.last_event_seq, 10);
  assert.equal(status.earliest_cursor, 1);
  assert.equal(typeof status.last_event_at, "string");
  assert.equal(status.last_error, null);
  assert.equal(status.blocking_reason, null);
  assert.equal(status.cancel_requested_at, null);
  assert.equal(status.superseded_by_task_id, null);
  assert.equal(status.current_turn.turn_id, created.turn_id);
  assert.equal(status.current_turn.seq, 1);
  assert.equal(status.current_turn.phase, "completed");
  assert.equal(status.current_turn.stop_reason, "end_turn");
  assert.equal(status.current_turn.prompt_delivered, true);

  const mismatch = await runtime.handlers.acp_get_status({ task_id: created.task_id, bunny_item_id: "other-item" });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.error.code, "task_mapping_mismatch");
  const missing = await runtime.handlers.acp_get_status({ task_id: "ct_missing" });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, "task_not_found");

  const { events, pages } = await collectAllEvents(runtime, created.task_id, 4);
  assert.ok(pages >= 3, "expected multiple pages for 10 events with limit 4");
  assert.deepEqual(events.map((event) => event.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(new Set(events.map((event) => event.seq)).size, events.length);
  assert.deepEqual(events.map((event) => event.type), [
    "agent_message_chunk",
    "agent_message_chunk",
    "agent_thought_chunk",
    "user_message_chunk",
    "tool_call",
    "tool_call_update",
    "plan",
    "current_mode_update",
    "available_commands_update",
    "unknown_update"
  ]);
  for (const event of events) {
    assert.equal(event.turn_id, created.turn_id);
    assert.equal(event.late, false);
    assert.equal(event.replay, false);
    assert.equal(typeof event.ts, "string");
  }
  assert.equal(events[0].payload.content.text, "alpha ");
  assert.equal(events[1].payload.content.text, "beta");
  assert.equal(events[2].payload.content.text, "thinking");
  assert.equal(events[4].payload.toolCallId, "call-rich-1");
  assert.equal(events[4].payload.kind, "read");
  assert.deepEqual(events[4].payload.locations, [{ path: "/tmp/workspace/a.txt", line: 1 }]);
  assert.equal(events[5].payload.output_summary, "tool output token=fakeTokenValue");
  assert.equal(events[6].payload.entries[0].content, "step");
  assert.equal(events[7].payload.currentModeId, "code");
  assert.equal(events[8].payload.availableCommands[0].name, "help");
  assert.equal(events[9].unknown, true);
  assert.equal(events[9].payload.sessionUpdate, "future_unknown_update");
  assert.equal(events[9].payload.value, 42);
  assert.equal(events[9].payload.token, "unknownSecretValue");

  const singlePage = await runtime.handlers.acp_list_events({ task_id: created.task_id, after_cursor: 0, limit: 500 });
  assert.equal(singlePage.ok, true);
  assert.deepEqual(singlePage.events.map((event) => event.seq), events.map((event) => event.seq));
  assert.equal(singlePage.next_cursor, 10);
  assert.equal(singlePage.has_more, false);
  assert.equal(singlePage.earliest_cursor, 1);
  assert.equal(singlePage.gap, false);
  assert.equal(singlePage.trimmed_before, false);
});

test("acp_wait handles immediate backlog, new events, status changes and safe timeouts", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const writeProfile = (scenario, overrides = {}) => {
    writeConfig(dataDir, [makeFakeProfile(workspace, {
      profileId: "fake-acp",
      scenario,
      uniqueSessions: true,
      allowedCwdRoots: [workspace],
      ...overrides
    })]);
  };

  writeProfile("no-updates");
  const runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });

  const created = await runtime.handlers.acp_create_task(createArgs(workspace, { idempotency_key: "wait-create" }));
  assert.equal(created.ok, true);
  await waitTurnPhase(runtime.store, created.turn_id, "completed");

  const timeoutStarted = Date.now();
  const timeoutResult = await runtime.handlers.acp_wait({ task_id: created.task_id, timeout_ms: 80 });
  const timeoutElapsed = Date.now() - timeoutStarted;
  assert.equal(timeoutResult.ok, true);
  assert.equal(timeoutResult.timed_out, true);
  assert.equal(timeoutResult.changed, false);
  assert.equal(timeoutResult.cursor, 0);
  assert.equal(timeoutResult.status, "completed");
  assert.equal(timeoutResult.last_event_seq, 0);
  assert.ok(timeoutElapsed >= 60, "expected wait to honor timeout, elapsed " + timeoutElapsed);

  const zero = await runtime.handlers.acp_wait({ task_id: created.task_id, timeout_ms: 0 });
  assert.equal(zero.ok, true);
  assert.equal(zero.timed_out, true);
  assert.equal(zero.changed, false);

  writeProfile("slow-prompt", { delayMs: 250 });
  const slow = await runtime.handlers.acp_create_task(createArgs(workspace, {
    idempotency_key: "wait-slow",
    bunny_task_id: "task-wait-slow"
  }));
  assert.equal(slow.ok, true);
  const statusWaitStarted = Date.now();
  const statusWait = await runtime.handlers.acp_wait({ task_id: slow.task_id, timeout_ms: 4000 });
  const statusWaitElapsed = Date.now() - statusWaitStarted;
  assert.equal(statusWait.ok, true);
  assert.equal(statusWait.timed_out, false);
  assert.equal(statusWait.changed, true);
  assert.equal(statusWait.status, "completed");
  assert.equal(statusWait.cursor, 0);
  assert.ok(statusWaitElapsed < 4000, "status wait returned only after timeout");
  await waitTurnPhase(runtime.store, slow.turn_id, "completed");

  writeProfile("streaming-slow", { delayMs: 300 });
  const streaming = await runtime.handlers.acp_create_task(createArgs(workspace, {
    idempotency_key: "wait-streaming",
    bunny_task_id: "task-wait-streaming"
  }));
  assert.equal(streaming.ok, true);
  await waitFor(() => runtime.store.getTask(streaming.task_id)?.last_event_seq >= 1, {
    timeoutMs: 3000,
    description: "first streamed event"
  });
  const baselineCursor = runtime.store.getTask(streaming.task_id).last_event_seq;
  const eventWait = await runtime.handlers.acp_wait({ task_id: streaming.task_id, timeout_ms: 4000 });
  assert.equal(eventWait.ok, true);
  assert.equal(eventWait.timed_out, false);
  assert.equal(eventWait.changed, true);
  assert.ok(eventWait.cursor > baselineCursor, "expected cursor to advance on new event");
  await waitTurnPhase(runtime.store, streaming.turn_id, "completed");

  const backlog = await runtime.handlers.acp_wait({
    task_id: streaming.task_id,
    after_cursor: 0,
    timeout_ms: 2000
  });
  assert.equal(backlog.ok, true);
  assert.equal(backlog.timed_out, false);
  assert.equal(backlog.changed, true);
  assert.equal(backlog.cursor, backlog.last_event_seq);
  assert.ok(backlog.cursor >= 2);
  const backlogEvents = await runtime.handlers.acp_list_events({ task_id: streaming.task_id, after_cursor: 0 });
  assert.deepEqual(backlogEvents.events.map((event) => event.payload.content.text), ["working", "done"]);
});

test("replayed session/load updates are buffered with replay=true and unknown replay sessions are dropped", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "resume-method-not-found",
    allowedCwdRoots: [workspace]
  })]);
  const firstRuntime = makeRuntime(dataDir);
  const created = await firstRuntime.handlers.acp_create_task(createArgs(workspace, {
    bunny_task_id: "task-replay",
    idempotency_key: "replay-create",
    prompt: [{ type: "text", text: "first" }]
  }));
  assert.equal(created.ok, true);
  await waitTurnPhase(firstRuntime.store, created.turn_id, "completed");
  await firstRuntime.close();

  const secondRuntime = makeRuntime(dataDir);
  t.after(async () => {
    await secondRuntime.close();
    removeTempDir(root);
  });
  const followed = await secondRuntime.handlers.acp_follow_up({
    task_id: created.task_id,
    prompt: [{ type: "text", text: "second" }],
    idempotency_key: "replay-follow"
  });
  assert.equal(followed.ok, true, JSON.stringify(followed));
  await waitTurnPhase(secondRuntime.store, followed.turn_id, "completed");

  const { events } = await collectAllEvents(secondRuntime, created.task_id, 50);
  const replayed = events.find((event) => event.payload?.content?.text === "replayed");
  assert.ok(replayed, "expected replayed event");
  assert.equal(replayed.type, "agent_message_chunk");
  assert.equal(replayed.replay, true);
  assert.equal(replayed.turn_id, followed.turn_id);
  assert.equal(replayed.late, false);
  assert.equal(events.some((event) => event.payload?.content?.text === "ghost"), false);
  assert.equal(events.some((event) => event.payload?.content?.text === "post-load"), true);
  // The event buffer lives in memory only, so the previous process's first-turn
  // events are released after restart.
  const firstTurnEvents = events.filter((event) => event.turn_id === created.turn_id);
  assert.equal(firstTurnEvents.length, 0);
});

test("session updates after prompt completion are stored as task-level late events without changing the terminal turn", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "late-update-after-response",
    delayMs: 80,
    allowedCwdRoots: [workspace]
  })]);
  const runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });

  const created = await runtime.handlers.acp_create_task(createArgs(workspace, {
    bunny_task_id: "task-late",
    idempotency_key: "late-create"
  }));
  assert.equal(created.ok, true);
  await waitTurnPhase(runtime.store, created.turn_id, "completed");
  await waitFor(async () => {
    const page = await runtime.handlers.acp_list_events({ task_id: created.task_id, after_cursor: 0, limit: 50 });
    return page.events.some((event) => event.payload?.content?.text === "late after response");
  }, { timeoutMs: 3000, description: "late event persisted" });

  const page = await runtime.handlers.acp_list_events({ task_id: created.task_id, after_cursor: 0, limit: 50 });
  assert.equal(page.events.length, 1);
  const late = page.events[0];
  assert.equal(late.type, "agent_message_chunk");
  assert.equal(late.late, true);
  assert.equal(late.turn_id, null);
  assert.equal(late.payload.content.text, "late after response");
  const status = await runtime.handlers.acp_get_status({ task_id: created.task_id });
  assert.equal(status.status, "completed");
  assert.equal(status.current_turn.phase, "completed");
  assert.equal(status.current_turn.stop_reason, "end_turn");
  assert.equal(status.last_event_seq, 1);
});

test("runtime close wakes a pending acp_wait and rejects it with runtime_closing", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "no-updates",
    allowedCwdRoots: [workspace]
  })]);
  const runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });
  const created = await runtime.handlers.acp_create_task(createArgs(workspace, {
    bunny_task_id: "task-wait-close",
    idempotency_key: "wait-close-create"
  }));
  assert.equal(created.ok, true);
  await waitTurnPhase(runtime.store, created.turn_id, "completed");

  const waiting = runtime.handlers.acp_wait({ task_id: created.task_id, timeout_ms: 30000 });
  await sleep(20);
  const closeStarted = Date.now();
  await runtime.close();
  const closeElapsed = Date.now() - closeStarted;
  const result = await waiting;
  assert.ok(closeElapsed < 3000, "runtime close waited on acp_wait for " + closeElapsed + " ms");
  assert.equal(result.ok, false);
  assert.equal(result.error.details.reason, "runtime_closing");
});

test("a late update written immediately after the prompt response is classified as late even before the watch transition runs", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "late-update-same-tick",
    uniqueSessions: true,
    allowedCwdRoots: [workspace]
  })]);
  const runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });
  const created = await runtime.handlers.acp_create_task(createArgs(workspace, {
    bunny_task_id: "task-late-same-tick",
    idempotency_key: "late-same-tick-create"
  }));
  assert.equal(created.ok, true);
  await waitTurnPhase(runtime.store, created.turn_id, "completed");
  await waitFor(async () => {
    const page = await runtime.handlers.acp_list_events({ task_id: created.task_id, after_cursor: 0, limit: 50 });
    return page.events.some((event) => event.payload?.content?.text === "same tick late");
  }, { timeoutMs: 3000, description: "same-tick late event persisted" });
  const page = await runtime.handlers.acp_list_events({ task_id: created.task_id, after_cursor: 0, limit: 50 });
  assert.equal(page.events.length, 1);
  assert.equal(page.events[0].late, true);
  assert.equal(page.events[0].turn_id, null);
  const status = await runtime.handlers.acp_get_status({ task_id: created.task_id });
  assert.equal(status.status, "completed");
  assert.equal(status.last_event_seq, 1);
});

test("runtime restart clears in-memory events but preserves completed task status", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  t.after(() => removeTempDir(root));
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "events-rich",
    allowedCwdRoots: [workspace]
  })]);
  const firstRuntime = makeRuntime(dataDir);
  const created = await firstRuntime.handlers.acp_create_task(createArgs(workspace, {
    bunny_task_id: "task-restart",
    idempotency_key: "restart-create"
  }));
  assert.equal(created.ok, true);
  await waitTurnPhase(firstRuntime.store, created.turn_id, "completed");
  const beforeEvents = (await firstRuntime.handlers.acp_list_events({ task_id: created.task_id, after_cursor: 0, limit: 500 })).events;
  const beforeStatus = await firstRuntime.handlers.acp_get_status({ task_id: created.task_id });
  await firstRuntime.close();

  const restarted = makeRuntime(dataDir);
  const afterStatus = await restarted.handlers.acp_get_status({ task_id: created.task_id });
  assert.equal(afterStatus.ok, true);
  assert.equal(afterStatus.status, "completed");
  assert.equal(beforeEvents.length > 0, true);
  assert.equal(afterStatus.last_event_seq, 0);
  assert.equal(afterStatus.earliest_cursor, 1);
  assert.equal(afterStatus.last_event_at, null);
  const afterEvents = (await restarted.handlers.acp_list_events({ task_id: created.task_id, after_cursor: 0, limit: 500 })).events;
  assert.deepEqual(afterEvents, []);
  await restarted.close();
});

test("config retention/truncation limits are applied to new tasks", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "large-event",
    eventBytes: 2048,
    uniqueSessions: true,
    allowedCwdRoots: [workspace]
  })], {
    max_event_bytes: 512,
    max_events_per_task: 3
  });
  const limited = makeRuntime(dataDir);
  t.after(async () => {
    await limited.close();
    removeTempDir(root);
  });
  const largeTask = await limited.handlers.acp_create_task(createArgs(workspace, {
    bunny_task_id: "task-large",
    idempotency_key: "large-create"
  }));
  assert.equal(largeTask.ok, true, JSON.stringify(largeTask));
  await waitTurnPhase(limited.store, largeTask.turn_id, "completed");
  const largePage = await limited.handlers.acp_list_events({ task_id: largeTask.task_id, after_cursor: 0, limit: 10 });
  assert.equal(largePage.ok, true);
  assert.equal(largePage.events.length, 1);
  assert.equal(largePage.events[0].truncated, true);
  assert.deepEqual(largePage.events[0].payload, { truncated: true });
  assert.equal(largePage.events.length, 1);
  assert.ok(Buffer.byteLength(JSON.stringify(largePage.events[0]) + "\n", "utf8") <= 512);
  assert.equal(largePage.earliest_cursor, 1);

  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "events-rich",
    uniqueSessions: true,
    allowedCwdRoots: [workspace]
  })], {
    max_event_bytes: 65536,
    max_events_per_task: 3
  });
  const richTask = await limited.handlers.acp_create_task(createArgs(workspace, {
    bunny_task_id: "task-retained",
    idempotency_key: "retained-create"
  }));
  assert.equal(richTask.ok, true);
  await waitTurnPhase(limited.store, richTask.turn_id, "completed");
  const retainedStatus = await limited.handlers.acp_get_status({ task_id: richTask.task_id });
  assert.equal(retainedStatus.last_event_seq, 10);
  assert.equal(retainedStatus.earliest_cursor, 8);
  const gapPage = await limited.handlers.acp_list_events({ task_id: richTask.task_id, after_cursor: 0, limit: 10 });
  assert.equal(gapPage.gap, true);
  assert.equal(gapPage.trimmed_before, true);
  assert.equal(gapPage.earliest_cursor, 8);
  assert.deepEqual(gapPage.events.map((event) => event.seq), [8, 9, 10]);
  assert.deepEqual(gapPage.events.map((event) => event.type), ["current_mode_update", "available_commands_update", "unknown_update"]);
  const edgePage = await limited.handlers.acp_list_events({ task_id: richTask.task_id, after_cursor: 7, limit: 10 });
  assert.equal(edgePage.gap, false);
  assert.equal(edgePage.events[0].seq, 8);
});

test("acp_get_status reports failed and cancelled task summaries with blocking reason and turn details", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "v2",
    allowedCwdRoots: [workspace]
  })]);
  const runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });

  const failed = await runtime.handlers.acp_create_task(createArgs(workspace, {
    bunny_task_id: "task-failed",
    idempotency_key: "failed-create"
  }));
  assert.equal(failed.ok, false);
  const failedTaskId = failed.error.details.task_id;
  const failedStatus = await runtime.handlers.acp_get_status({ task_id: failedTaskId });
  assert.equal(failedStatus.ok, true);
  assert.equal(failedStatus.status, "failed");
  assert.equal(failedStatus.prompt_delivered, false);
  assert.equal(failedStatus.external_session_id, null);
  assert.equal(failedStatus.last_error.code, "protocol_version_unsupported");
  assert.equal(failedStatus.blocking_reason, "protocol_version_unsupported");
  assert.equal(failedStatus.current_turn.phase, "failed");
  assert.equal(failedStatus.current_turn.error.code, "protocol_version_unsupported");

  const retried = await runtime.handlers.acp_create_task(createArgs(workspace, {
    bunny_task_id: "task-failed",
    idempotency_key: "failed-create"
  }));
  assert.equal(retried.ok, false);
  const retriedTaskId = retried.error.details.task_id;
  assert.notEqual(retriedTaskId, failedTaskId);
  const supersededStatus = await runtime.handlers.acp_get_status({ task_id: failedTaskId });
  assert.equal(supersededStatus.superseded_by_task_id, retriedTaskId);
  assert.equal(supersededStatus.blocking_reason, "protocol_version_unsupported");

  const store = runtime.store;
  const crypto = await import("node:crypto");
  const sha = (seed) => crypto.createHash("sha256").update(seed).digest("hex");
  const promptSha = sha("cancel-prompt");
  const profileId = "fake-acp";
  const requestFingerprint = (await import("../src/store/domain.mjs")).computeRequestFingerprint({
    agent_profile_id: profileId,
    cwd: workspace,
    prompt_sha256: promptSha
  });
  const created = await store.createTask({
    bunny_item_id: "item-cancel",
    bunny_task_id: "task-cancel",
    agent_profile_id: profileId,
    cwd: workspace,
    idempotency_key: "cancel-create",
    request_fingerprint: requestFingerprint,
    prompt_sha256: promptSha,
    prompt_bytes: 4,
    prompt_summary: "test"
  });
  await store.transitionTask({ task_id: created.task.task_id, to: "cancelling" });
  const cancellingStatus = await runtime.handlers.acp_get_status({ task_id: created.task.task_id });
  assert.equal(cancellingStatus.status, "cancelling");
  assert.equal(typeof cancellingStatus.cancel_requested_at, "string");
  await store.transitionTurn({
    task_id: created.task.task_id,
    turn_id: created.turn.turn_id,
    to: "cancelled",
    patch: { forced_cancel: true, prompt_delivered: false, stop_reason: null }
  });
  const cancelledStatus = await runtime.handlers.acp_get_status({ task_id: created.task.task_id });
  assert.equal(cancelledStatus.status, "cancelled");
  assert.equal(cancelledStatus.prompt_delivered, false);
  assert.equal(cancelledStatus.current_turn.phase, "cancelled");
  assert.equal(cancelledStatus.current_turn.forced_cancel, true);
  assert.equal(cancelledStatus.blocking_reason, null);

  const interruptedCreated = await store.createTask({
    bunny_item_id: "item-interrupted",
    bunny_task_id: "task-interrupted",
    agent_profile_id: profileId,
    cwd: workspace,
    idempotency_key: "interrupted-create",
    request_fingerprint: requestFingerprint,
    prompt_sha256: promptSha,
    prompt_bytes: 4,
    prompt_summary: "test"
  });
  await store.transitionTask({ task_id: interruptedCreated.task.task_id, to: "starting" });
  await store.bindSession({ task_id: interruptedCreated.task.task_id, external_session_id: "sess-interrupted" });
  await store.transitionTurn({ task_id: interruptedCreated.task.task_id, turn_id: interruptedCreated.turn.turn_id, to: "dispatching" });
  await store.transitionTurn({ task_id: interruptedCreated.task.task_id, turn_id: interruptedCreated.turn.turn_id, to: "dispatched" });
  simulateRestart(dataDir, interruptedCreated.task.task_id);
  await store.recoverOnStartup();
  const interruptedStatus = await runtime.handlers.acp_get_status({ task_id: interruptedCreated.task.task_id });
  assert.equal(interruptedStatus.status, "interrupted");
  assert.equal(interruptedStatus.prompt_delivered, "unknown");
  assert.equal(interruptedStatus.external_session_id, "sess-interrupted");
  assert.equal(interruptedStatus.current_turn.phase, "interrupted");
  assert.equal(interruptedStatus.current_turn.reason, "conductor_restarted_while_running");
  assert.equal(interruptedStatus.blocking_reason, "conductor_restarted_while_running");
});

test("transport sync result hooks run in line order before following notifications", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const order = [];
  const transport = new JsonRpcTransport({
    input,
    output,
    onNotification: (method, params) => {
      order.push(["notification", method, params?.sessionId ?? null]);
    }
  });
  const line = (message) => JSON.stringify(message) + "\n";
  const updateLine = (sessionId) => line({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId, update: { sessionUpdate: "notice" } }
  });

  const first = transport.request("session/new", {}, {
    onSyncResult: (outcome) => order.push(["hook", outcome.ok, outcome.result?.sessionId ?? null])
  });
  input.write(line({ jsonrpc: "2.0", id: 1, result: { sessionId: "s-1" } }) + updateLine("s-1"));
  await first;
  assert.deepEqual(order, [
    ["hook", true, "s-1"],
    ["notification", "session/update", "s-1"]
  ]);

  order.length = 0;
  const second = transport.request("session/prompt", {}, {
    onSyncResult: (outcome) => order.push(["hook", outcome.ok, outcome.error?.code ?? null])
  });
  const secondError = second.catch((error) => error);
  input.write(updateLine("s-1") + line({ jsonrpc: "2.0", id: 2, result: { stopReason: "end_turn" } }));
  await second;
  assert.deepEqual(order, [
    ["notification", "session/update", "s-1"],
    ["hook", true, null]
  ]);

  order.length = 0;
  const third = transport.request("session/prompt", {}, {
    onSyncResult: (outcome) => order.push(["hook", outcome.ok, outcome.error?.code ?? null])
  });
  input.write(
    line({ jsonrpc: "2.0", id: 3, error: { code: -32602, message: "Invalid params" } }) +
    updateLine("s-1")
  );
  const thirdResult = await third.catch((error) => error);
  assert.equal(thirdResult.code, "agent_error");
  assert.deepEqual(order, [
    ["hook", false, -32602],
    ["notification", "session/update", "s-1"]
  ]);
  void secondError;
  transport.close();
});

test("single-write combined response/update lines follow wire order and session/new same-write updates are captured", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });
  let counter = 0;
  const createFor = async (scenario, extraArgs = {}) => {
    counter += 1;
    writeConfig(dataDir, [makeFakeProfile(workspace, {
      profileId: "fake-acp",
      scenario,
      uniqueSessions: true,
      allowedCwdRoots: [workspace]
    })]);
    const args = createArgs(workspace, {
      bunny_task_id: `task-${scenario}`,
      idempotency_key: `create-${scenario}-${counter}`,
      ...extraArgs
    });
    return runtime.handlers.acp_create_task(args);
  };

  const updateThenResponse = await createFor("combined-update-then-response");
  assert.equal(updateThenResponse.ok, true, JSON.stringify(updateThenResponse));
  await waitTurnPhase(runtime.store, updateThenResponse.turn_id, "completed");
  const firstEvents = await runtime.handlers.acp_list_events({ task_id: updateThenResponse.task_id, after_cursor: 0, limit: 50 });
  assert.equal(firstEvents.events.length, 1);
  assert.equal(firstEvents.events[0].payload.content.text, "before response same write");
  assert.equal(firstEvents.events[0].late, false);
  assert.equal(firstEvents.events[0].turn_id, updateThenResponse.turn_id);

  const responseThenUpdate = await createFor("combined-response-then-update");
  assert.equal(responseThenUpdate.ok, true, JSON.stringify(responseThenUpdate));
  await waitTurnPhase(runtime.store, responseThenUpdate.turn_id, "completed");
  await waitFor(async () => {
    const page = await runtime.handlers.acp_list_events({ task_id: responseThenUpdate.task_id, after_cursor: 0, limit: 50 });
    return page.events.some((event) => event.payload?.content?.text === "after response same write");
  }, { timeoutMs: 3000, description: "same-write late update persisted" });
  const secondEvents = await runtime.handlers.acp_list_events({ task_id: responseThenUpdate.task_id, after_cursor: 0, limit: 50 });
  assert.equal(secondEvents.events.length, 1);
  assert.equal(secondEvents.events[0].payload.content.text, "after response same write");
  assert.equal(secondEvents.events[0].late, true);
  assert.equal(secondEvents.events[0].turn_id, null);
  const secondStatus = await runtime.handlers.acp_get_status({ task_id: responseThenUpdate.task_id });
  assert.equal(secondStatus.status, "completed");
  assert.equal(secondStatus.current_turn.stop_reason, "end_turn");

  const errorThenUpdate = await createFor("combined-error-response-then-update");
  assert.equal(errorThenUpdate.ok, true, JSON.stringify(errorThenUpdate));
  await waitTurnPhase(runtime.store, errorThenUpdate.turn_id, "failed");
  await waitFor(async () => {
    const page = await runtime.handlers.acp_list_events({ task_id: errorThenUpdate.task_id, after_cursor: 0, limit: 50 });
    return page.events.some((event) => event.payload?.content?.text === "after error same write");
  }, { timeoutMs: 3000, description: "same-write error-following update persisted" });
  const thirdEvents = await runtime.handlers.acp_list_events({ task_id: errorThenUpdate.task_id, after_cursor: 0, limit: 50 });
  assert.equal(thirdEvents.events.length, 1);
  assert.equal(thirdEvents.events[0].payload.content.text, "after error same write");
  assert.equal(thirdEvents.events[0].late, true);
  assert.equal(thirdEvents.events[0].turn_id, null);
  const thirdStatus = await runtime.handlers.acp_get_status({ task_id: errorThenUpdate.task_id });
  assert.equal(thirdStatus.status, "failed");
  assert.equal(thirdStatus.prompt_delivered, true);
  assert.equal(thirdStatus.current_turn.phase, "failed");

  const sessionNewUpdate = await createFor("combined-session-new-update");
  assert.equal(sessionNewUpdate.ok, true, JSON.stringify(sessionNewUpdate));
  await waitTurnPhase(runtime.store, sessionNewUpdate.turn_id, "completed");
  const fourthEvents = await runtime.handlers.acp_list_events({ task_id: sessionNewUpdate.task_id, after_cursor: 0, limit: 50 });
  const commands = fourthEvents.events.find((event) => event.type === "available_commands_update");
  assert.ok(commands, "expected same-write session/new update to be captured");
  assert.deepEqual(commands.payload.availableCommands, [{ name: "help" }]);
  assert.equal(commands.turn_id, sessionNewUpdate.turn_id);
  assert.equal(commands.late, false);
  assert.equal(fourthEvents.events[0].seq, commands.seq);
  assert.ok(fourthEvents.events.some((event) => event.payload?.content?.text === "hello from fake agent"));
});

test("config retention bounds are validated before create and zero max_events_per_task empties the window", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });

  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "events-rich",
    uniqueSessions: true,
    allowedCwdRoots: [workspace]
  })], { max_event_bytes: 20000000, max_events_per_task: 3 });
  const invalid = await runtime.handlers.acp_create_task(createArgs(workspace, {
    bunny_task_id: "task-invalid-settings",
    idempotency_key: "invalid-settings"
  }));
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error.code, "invalid_params");
  assert.equal(invalid.error.details.reason, "config_invalid");
  assert.equal(invalid.error.details.errors.some((error) => error.path === "$.settings.max_event_bytes"), true);

  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "events-rich",
    uniqueSessions: true,
    allowedCwdRoots: [workspace]
  })], { max_event_bytes: 512, max_events_per_task: 0 });
  const created = await runtime.handlers.acp_create_task(createArgs(workspace, {
    bunny_task_id: "task-zero-window",
    idempotency_key: "zero-window"
  }));
  assert.equal(created.ok, true, JSON.stringify(created));
  await waitTurnPhase(runtime.store, created.turn_id, "completed");
  const status = await runtime.handlers.acp_get_status({ task_id: created.task_id });
  assert.equal(status.last_event_seq, 10);
  assert.equal(status.earliest_cursor, 11);
  const page = await runtime.handlers.acp_list_events({ task_id: created.task_id, after_cursor: 0, limit: 10 });
  assert.equal(page.gap, true);
  assert.equal(page.trimmed_before, true);
  assert.equal(page.earliest_cursor, 11);
  assert.deepEqual(page.events, []);
});

test("permission audits and normalized session updates share one ordered event stream with per-task tool caches", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "permission-prompt",
    uniqueSessions: true,
    allowedCwdRoots: [workspace],
    permission: {
      default: "deny",
      allow: [{ id: "read-workspace", tool_kinds: ["read", "search"], path_prefixes: [workspace] }]
    }
  })]);
  const runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });

  const createdTasks = [];
  for (const suffix of ["1", "2"]) {
    const created = await runtime.handlers.acp_create_task(createArgs(workspace, {
      bunny_item_id: `item-${suffix}`,
      bunny_task_id: `task-${suffix}`,
      idempotency_key: `permission-events-${suffix}`
    }));
    assert.equal(created.ok, true, JSON.stringify(created));
    await waitTurnPhase(runtime.store, created.turn_id, "completed");
    createdTasks.push(created);
  }

  for (const created of createdTasks) {
    const status = await runtime.handlers.acp_get_status({ task_id: created.task_id });
    assert.equal(status.ok, true);
    assert.equal(status.status, "completed");
    const { events } = await collectAllEvents(runtime, created.task_id, 2);
    assert.deepEqual(events.map((event) => event.seq), events.map((_, index) => index + 1));
    assert.equal(status.last_event_seq, events.length);
    assert.equal(events.filter((event) => event.type === "tool_call").length, 2);
    assert.equal(events.filter((event) => event.type === "agent_message_chunk").length, 1);
    const permissions = events.filter((event) => event.type === "permission_decision");
    assert.equal(permissions.length, 2);
    assert.ok(permissions[0].seq > 1 && permissions[1].seq > permissions[0].seq);
    for (const event of permissions) {
      assert.equal(event.turn_id, created.turn_id);
      assert.equal(event.late, false);
      assert.equal(event.replay, false);
      assert.equal(event.payload.task_id, created.task_id);
      assert.equal(event.payload.turn_id, created.turn_id);
    }
    assert.equal(permissions[0].payload.decision, "allowed");
    assert.equal(permissions[0].payload.matched_rule, "read-workspace");
    assert.equal(permissions[1].payload.decision, "denied");
    assert.equal(permissions[1].payload.reason, "default_deny");
    const message = events.find((event) => event.type === "agent_message_chunk");
    assert.match(message.payload.content.text, /permissions handled/);
  }
  assert.notEqual(createdTasks[0].task_id, createdTasks[1].task_id);
});
