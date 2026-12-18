import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { computeRequestFingerprint, openStore } from "../src/store.mjs";
import { STORE_ERROR_CODES } from "../src/store/errors.mjs";
import { ERROR_CODES } from "../src/errors.mjs";

function tempDir(t, prefix = "bac-store-events-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeClock(startSecond = 0) {
  let tick = 0;
  return () => new Date(Date.UTC(2026, 11, 19, 3, 0, startSecond + tick++)).toISOString();
}

function sha(seed) {
  return crypto.createHash("sha256").update(seed).digest("hex");
}

function makeInput(overrides = {}) {
  const promptSha = overrides.prompt_sha256 ?? sha("prompt-events");
  const agentProfileId = overrides.agent_profile_id ?? "example-agent";
  const cwd = overrides.cwd ?? "/workspace/project";
  return {
    bunny_item_id: "item-1",
    bunny_task_id: "task-1",
    agent_profile_id: agentProfileId,
    cwd,
    idempotency_key: "idem-1",
    request_fingerprint: computeRequestFingerprint({ agent_profile_id: agentProfileId, cwd, prompt_sha256: promptSha }),
    prompt_sha256: promptSha,
    prompt_bytes: 12,
    prompt_summary: "do the thing",
    ...overrides
  };
}

async function expectCode(promiseOrFn, code) {
  let error = null;
  try {
    await (typeof promiseOrFn === "function" ? promiseOrFn() : promiseOrFn);
  } catch (caught) {
    error = caught;
  }
  assert.ok(error, `expected error code ${code}`);
  assert.equal(error.code, code, `expected ${code}, got ${error.code}: ${error.message}`);
  return error;
}

test("appendEvent assigns monotonic cursors and listEvents pages without gaps or duplicates across restarts", async (t) => {
  const dir = tempDir(t);
  const store = await openStore({ dataDir: dir, now: makeClock() });
  const created = await store.createTask(makeInput());
  const taskId = created.task.task_id;
  const turnId = created.turn.turn_id;

  for (let index = 1; index <= 5; index += 1) {
    const appended = await store.appendEvent(taskId, {
      type: "agent_message_chunk",
      payload: { content: { type: "text", text: `chunk-${index}` } }
    });
    assert.equal(appended.event.seq, index);
    assert.equal(appended.event.turn_id, turnId);
    assert.equal(appended.event.replay, false);
    assert.equal(appended.event.late, false);
    assert.equal(appended.event.truncated, false);
    assert.equal(appended.event.unknown, false);
  }

  const task = store.getTask(taskId);
  assert.equal(task.last_event_seq, 5);
  assert.equal(task.earliest_available_seq, 1);
  assert.equal(typeof task.last_event_at, "string");

  const first = await store.listEvents(taskId, { after_cursor: 0, limit: 2 });
  assert.deepEqual(first.events.map((event) => event.seq), [1, 2]);
  assert.equal(first.next_cursor, 2);
  assert.equal(first.has_more, true);
  assert.equal(first.earliest_cursor, 1);
  assert.equal(first.gap, false);
  assert.equal(first.trimmed_before, false);

  const second = await store.listEvents(taskId, { after_cursor: first.next_cursor, limit: 2 });
  assert.deepEqual(second.events.map((event) => event.seq), [3, 4]);
  assert.equal(second.next_cursor, 4);
  assert.equal(second.has_more, true);

  const third = await store.listEvents(taskId, { after_cursor: second.next_cursor, limit: 2 });
  assert.deepEqual(third.events.map((event) => event.seq), [5]);
  assert.equal(third.next_cursor, 5);
  assert.equal(third.has_more, false);

  const empty = await store.listEvents(taskId, { after_cursor: 5 });
  assert.deepEqual(empty.events, []);
  assert.equal(empty.next_cursor, 5);
  assert.equal(empty.has_more, false);

  await store.close();
  const reopened = await openStore({ dataDir: dir, now: makeClock(10) });
  t.after(() => reopened.close());
  const afterRestart = await reopened.listEvents(taskId, { after_cursor: 0, limit: 10 });
  assert.deepEqual(afterRestart.events.map((event) => event.seq), [1, 2, 3, 4, 5]);
  assert.equal(afterRestart.events[0].payload.content.text, "chunk-1");
  assert.equal(afterRestart.events[4].payload.content.text, "chunk-5");
  assert.equal(reopened.getTask(taskId).last_event_seq, 5);
});

test("appendEvent truncates oversized payloads, marks unknown updates and preserves replay flags", async (t) => {
  const dir = tempDir(t);
  const store = await openStore({ dataDir: dir, now: makeClock() });
  t.after(() => store.close());
  const created = await store.createTask(makeInput());
  const taskId = created.task.task_id;
  await store.setRetentionPolicy({ max_event_bytes: 64 });

  const large = await store.appendEvent(taskId, {
    type: "agent_message_chunk",
    payload: { content: { type: "text", text: "abcdefghijklmnopqrstuvwxyz".repeat(10) } }
  });
  assert.equal(large.event.seq, 1);
  assert.equal(large.event.truncated, true);
  assert.equal(typeof large.event.payload, "string");
  assert.ok(Buffer.byteLength(large.event.payload, "utf8") <= 64);

  const unknown = await store.appendEvent(taskId, {
    type: "unknown_update",
    payload: { sessionUpdate: "future_update", value: 1 },
    unknown: true
  });
  assert.equal(unknown.event.unknown, true);
  assert.equal(unknown.event.type, "unknown_update");
  assert.deepEqual(unknown.event.payload, { sessionUpdate: "future_update", value: 1 });

  const replay = await store.appendEvent(taskId, {
    type: "agent_message_chunk",
    payload: { content: { type: "text", text: "replayed" } },
    replay: true
  });
  assert.equal(replay.event.replay, true);
  assert.equal(replay.event.seq, 3);

  const page = await store.listEvents(taskId, { after_cursor: 0, limit: 10 });
  assert.deepEqual(page.events.map((event) => event.seq), [1, 2, 3]);
  assert.equal(page.events[0].truncated, true);
  assert.equal(page.events[1].unknown, true);
  assert.equal(page.events[2].replay, true);
});

test("event retention trims the oldest contiguous prefix and reports cursor gaps deterministically", async (t) => {
  const dir = tempDir(t);
  const store = await openStore({ dataDir: dir, now: makeClock() });
  t.after(() => store.close());
  const created = await store.createTask(makeInput());
  const taskId = created.task.task_id;
  await store.setRetentionPolicy({ max_events_per_task: 3 });

  for (let index = 1; index <= 5; index += 1) {
    await store.appendEvent(taskId, {
      type: "notice",
      payload: { index }
    });
  }

  const task = store.getTask(taskId);
  assert.equal(task.last_event_seq, 5);
  assert.equal(task.earliest_available_seq, 3);
  const rawLines = fs.readFileSync(store.paths.eventsFile(taskId), "utf8").trim().split(/\r?\n/);
  assert.deepEqual(rawLines.map((line) => JSON.parse(line).seq), [3, 4, 5]);

  const gapPage = await store.listEvents(taskId, { after_cursor: 0, limit: 10 });
  assert.equal(gapPage.gap, true);
  assert.equal(gapPage.trimmed_before, true);
  assert.equal(gapPage.earliest_cursor, 3);
  assert.deepEqual(gapPage.events.map((event) => event.seq), [3, 4, 5]);
  assert.equal(gapPage.next_cursor, 5);
  assert.equal(gapPage.has_more, false);

  const edge = await store.listEvents(taskId, { after_cursor: 2, limit: 10 });
  assert.equal(edge.gap, false);
  assert.equal(edge.trimmed_before, false);
  assert.deepEqual(edge.events.map((event) => event.seq), [3, 4, 5]);

  const firstPage = await store.listEvents(taskId, { after_cursor: 0, limit: 1 });
  assert.equal(firstPage.gap, true);
  assert.deepEqual(firstPage.events.map((event) => event.seq), [3]);
  assert.equal(firstPage.next_cursor, 3);
  assert.equal(firstPage.has_more, true);
  const secondPage = await store.listEvents(taskId, { after_cursor: firstPage.next_cursor, limit: 10 });
  assert.equal(secondPage.gap, false);
  assert.deepEqual(secondPage.events.map((event) => event.seq), [4, 5]);

  const atTail = await store.listEvents(taskId, { after_cursor: 5, limit: 10 });
  assert.deepEqual(atTail.events, []);
  assert.equal(atTail.next_cursor, 5);
  assert.equal(atTail.earliest_cursor, 3);
  assert.equal(atTail.gap, false);
});

test("events recorded after a terminal turn become task-level late events without a turn id", async (t) => {
  const dir = tempDir(t);
  const store = await openStore({ dataDir: dir, now: makeClock() });
  t.after(() => store.close());
  const created = await store.createTask(makeInput());
  const taskId = created.task.task_id;
  const turnId = created.turn.turn_id;

  const active = await store.appendEvent(taskId, { type: "agent_message_chunk", payload: { content: { type: "text", text: "live" } } });
  assert.equal(active.event.turn_id, turnId);
  assert.equal(active.event.late, false);

  await store.transitionTask({ task_id: taskId, to: "starting" });
  await store.bindSession({ task_id: taskId, external_session_id: "sess-late" });
  await store.transitionTurn({ turn_id: turnId, to: "dispatching" });
  await store.transitionTurn({ turn_id: turnId, to: "dispatched" });
  await store.transitionTurn({ turn_id: turnId, to: "completed", patch: { stop_reason: "end_turn" } });

  const late = await store.appendEvent(taskId, {
    type: "agent_message_chunk",
    payload: { content: { type: "text", text: "too late" } }
  });
  assert.equal(late.event.late, true);
  assert.equal(late.event.turn_id, null);
  assert.equal(late.event.seq, 2);

  const explicitLate = await store.appendEvent(taskId, {
    type: "notice",
    payload: { value: "forced" },
    late: true
  });
  assert.equal(explicitLate.event.late, true);
  assert.equal(explicitLate.event.turn_id, null);
});

test("appendEvent validates inputs and listEvents rejects unknown tasks or invalid cursors", async (t) => {
  const dir = tempDir(t);
  const store = await openStore({ dataDir: dir, now: makeClock() });
  t.after(() => store.close());
  const created = await store.createTask(makeInput());
  const taskId = created.task.task_id;

  await expectCode(() => store.appendEvent("ct_missing", { type: "notice", payload: {} }), ERROR_CODES.TASK_NOT_FOUND);
  await expectCode(() => store.appendEvent(taskId, { type: "", payload: {} }), STORE_ERROR_CODES.VALIDATION_FAILED);
  await expectCode(() => store.appendEvent(taskId, { type: "notice", payload: {}, replay: "yes" }), STORE_ERROR_CODES.VALIDATION_FAILED);
  await expectCode(() => store.listEvents("ct_missing"), ERROR_CODES.TASK_NOT_FOUND);
  await expectCode(() => store.listEvents(taskId, { after_cursor: -1 }), STORE_ERROR_CODES.VALIDATION_FAILED);
  await expectCode(() => store.listEvents(taskId, { limit: 0 }), STORE_ERROR_CODES.VALIDATION_FAILED);
  await expectCode(() => store.listEvents(taskId, { limit: 501 }), STORE_ERROR_CODES.VALIDATION_FAILED);
  assert.equal(store.getTask(taskId).last_event_seq, 0);
});

test("startup recovery repairs an incomplete trailing event line and reconciles a valid line written before a crash", async (t) => {
  const dir = tempDir(t);
  const store = await openStore({ dataDir: dir, now: makeClock() });
  const created = await store.createTask(makeInput({ bunny_task_id: "task-crash-events", idempotency_key: "idem-crash-events" }));
  const taskId = created.task.task_id;
  await store.appendEvent(taskId, { type: "notice", payload: { index: 1 } });
  await store.appendEvent(taskId, { type: "notice", payload: { index: 2 } });
  await store.close();

  const file = path.join(dir, "store", "events", taskId + ".jsonl");
  fs.appendFileSync(file, '{"seq":3,"type":"partial');
  const reopened = await openStore({ dataDir: dir, now: makeClock(20) });
  t.after(() => reopened.close());
  const report = await reopened.recoverOnStartup();
  assert.ok(report.discarded_incomplete_event_lines >= 0);
  assert.deepEqual((await reopened.listEvents(taskId, { after_cursor: 0, limit: 10 })).events.map((event) => event.seq), [1, 2]);
  const appended = await reopened.appendEvent(taskId, { type: "notice", payload: { index: 3 } });
  assert.equal(appended.event.seq, 3);
  await reopened.close();

  // Simulate a crash after a complete event line was appended but before state.json was updated.
  const staleState = JSON.parse(fs.readFileSync(path.join(dir, "store", "state.json"), "utf8"));
  staleState.tasks[taskId].last_event_seq = 2;
  fs.writeFileSync(path.join(dir, "store", "state.json"), JSON.stringify(staleState, null, 2));
  const finalStore = await openStore({ dataDir: dir, now: makeClock(40) });
  t.after(() => finalStore.close());
  assert.equal(finalStore.getTask(taskId).last_event_seq, 3);
  const next = await finalStore.appendEvent(taskId, { type: "notice", payload: { index: 4 } });
  assert.equal(next.event.seq, 4);
});
