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

test("appendEvent accepts the object signature, returns the event, and listEvents pages across restarts", async (t) => {
  const dir = tempDir(t);
  const store = await openStore({ dataDir: dir, now: makeClock() });
  const created = await store.createTask(makeInput());
  const taskId = created.task.task_id;
  const turnId = created.turn.turn_id;

  for (let index = 1; index <= 5; index += 1) {
    const appended = await store.appendEvent({
      task_id: taskId,
      turn_id: turnId,
      type: "agent_message_chunk",
      payload: { content: { type: "text", text: `chunk-${index}` } }
    });
    assert.equal(appended.seq, index);
    assert.equal(appended.turn_id, turnId);
    assert.equal(appended.replay, false);
    assert.equal(appended.late, false);
    assert.equal(appended.truncated, false);
    assert.equal(appended.unknown, false);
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

test("appendEvent caps the final JSONL line by max_event_bytes and keeps unknown/replay markers", async (t) => {
  const dir = tempDir(t);
  const store = await openStore({ dataDir: dir, now: makeClock() });
  t.after(() => store.close());
  const created = await store.createTask(makeInput());
  const taskId = created.task.task_id;
  const turnId = created.turn.turn_id;
  await store.setRetentionPolicy({ max_event_bytes: 512 });

  const large = await store.appendEvent({
    task_id: taskId,
    turn_id: turnId,
    type: "agent_message_chunk",
    payload: { content: { type: "text", text: "\"\\\n".repeat(200) } }
  });
  assert.equal(large.seq, 1);
  assert.equal(large.truncated, true);
  assert.deepEqual(large.payload, { truncated: true });
  const rawLines = fs.readFileSync(store.paths.eventsFile(taskId), "utf8").split(/\r?\n/).filter((line) => line !== "");
  assert.equal(rawLines.length, 1);
  assert.ok(Buffer.byteLength(rawLines[0] + "\n", "utf8") <= 512);
  assert.deepEqual(JSON.parse(rawLines[0]).payload, { truncated: true });

  const unknown = await store.appendEvent({
    task_id: taskId,
    turn_id: turnId,
    type: "unknown_update",
    payload: { sessionUpdate: "future_update", value: 1 },
    unknown: true
  });
  assert.equal(unknown.unknown, true);
  assert.equal(unknown.type, "unknown_update");
  assert.deepEqual(unknown.payload, { sessionUpdate: "future_update", value: 1 });

  const replay = await store.appendEvent({
    task_id: taskId,
    turn_id: turnId,
    type: "agent_message_chunk",
    payload: { content: { type: "text", text: "replayed" } },
    replay: true
  });
  assert.equal(replay.replay, true);
  assert.equal(replay.seq, 3);

  const page = await store.listEvents(taskId, { after_cursor: 0, limit: 10 });
  assert.deepEqual(page.events.map((event) => event.seq), [1, 2, 3]);
  assert.equal(page.events[0].truncated, true);
  assert.equal(page.events[1].unknown, true);
  assert.equal(page.events[2].replay, true);
  const allLines = fs.readFileSync(store.paths.eventsFile(taskId), "utf8").split(/\r?\n/).filter((line) => line !== "");
  for (const line of allLines) {
    assert.ok(Buffer.byteLength(line + "\n", "utf8") <= 512);
  }
});

test("explicit turn_id null stays null, late:true forces turn_id null, and foreign turns are rejected", async (t) => {
  const dir = tempDir(t);
  const store = await openStore({ dataDir: dir, now: makeClock() });
  t.after(() => store.close());
  const created = await store.createTask(makeInput());
  const taskId = created.task.task_id;
  const turnId = created.turn.turn_id;

  const nullTurnEvent = await store.appendEvent({
    task_id: taskId,
    turn_id: null,
    type: "permission_decision",
    payload: { decision: "denied" }
  });
  assert.equal(nullTurnEvent.turn_id, null);
  assert.equal(nullTurnEvent.late, false);

  const lateWithTurn = await store.appendEvent({
    task_id: taskId,
    turn_id: turnId,
    late: true,
    type: "permission_decision",
    payload: { decision: "denied" }
  });
  assert.equal(lateWithTurn.late, true);
  assert.equal(lateWithTurn.turn_id, null);

  const normal = await store.appendEvent({
    task_id: taskId,
    turn_id: turnId,
    type: "agent_message_chunk",
    payload: { content: { type: "text", text: "live" } }
  });
  assert.equal(normal.turn_id, turnId);
  assert.equal(normal.late, false);

  const other = await store.createTask(makeInput({ bunny_task_id: "task-other", idempotency_key: "idem-other" }));
  await expectCode(
    store.appendEvent({ task_id: taskId, turn_id: other.turn.turn_id, type: "notice", payload: {} }),
    STORE_ERROR_CODES.VALIDATION_FAILED
  );
  await expectCode(
    store.appendEvent({ task_id: taskId, turn_id: "trn_missing", type: "notice", payload: {} }),
    STORE_ERROR_CODES.VALIDATION_FAILED
  );

  await store.transitionTask({ task_id: taskId, to: "starting" });
  await store.bindSession({ task_id: taskId, external_session_id: "sess-late" });
  await store.transitionTurn({ turn_id: turnId, to: "dispatching" });
  await store.transitionTurn({ turn_id: turnId, to: "dispatched" });
  await store.transitionTurn({ turn_id: turnId, to: "completed", patch: { stop_reason: "end_turn" } });
  const late = await store.appendEvent({
    task_id: taskId,
    turn_id: turnId,
    type: "agent_message_chunk",
    payload: { content: { type: "text", text: "too late" } }
  });
  assert.equal(late.late, true);
  assert.equal(late.turn_id, null);
  assert.equal(late.seq, 4);
});

test("event retention trims the oldest contiguous prefix and reports cursor gaps deterministically", async (t) => {
  const dir = tempDir(t);
  const store = await openStore({ dataDir: dir, now: makeClock() });
  t.after(() => store.close());
  const created = await store.createTask(makeInput());
  const taskId = created.task.task_id;
  const turnId = created.turn.turn_id;
  await store.setRetentionPolicy({ max_events_per_task: 3 });

  for (let index = 1; index <= 5; index += 1) {
    await store.appendEvent({ task_id: taskId, turn_id: turnId, type: "notice", payload: { index } });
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

test("lowering max_events_per_task immediately trims existing event logs and reports gaps", async (t) => {
  const dir = tempDir(t);
  const store = await openStore({ dataDir: dir, now: makeClock() });
  t.after(() => store.close());
  const created = await store.createTask(makeInput());
  const taskId = created.task.task_id;
  const turnId = created.turn.turn_id;
  for (let index = 1; index <= 6; index += 1) {
    await store.appendEvent({ task_id: taskId, turn_id: turnId, type: "notice", payload: { index } });
  }
  const before = await store.listEvents(taskId, { after_cursor: 0, limit: 10 });
  assert.equal(before.events.length, 6);
  assert.equal(before.gap, false);

  await store.setRetentionPolicy({ max_events_per_task: 2 });
  const task = store.getTask(taskId);
  assert.equal(task.last_event_seq, 6);
  assert.equal(task.earliest_available_seq, 5);
  const lines = fs.readFileSync(store.paths.eventsFile(taskId), "utf8").trim().split(/\r?\n/);
  assert.deepEqual(lines.map((line) => JSON.parse(line).seq), [5, 6]);

  const gap = await store.listEvents(taskId, { after_cursor: 0, limit: 10 });
  assert.equal(gap.gap, true);
  assert.equal(gap.trimmed_before, true);
  assert.equal(gap.earliest_cursor, 5);
  assert.deepEqual(gap.events.map((event) => event.seq), [5, 6]);
  assert.equal(gap.next_cursor, 6);
  assert.equal(gap.has_more, false);

  const edge = await store.listEvents(taskId, { after_cursor: 4, limit: 10 });
  assert.equal(edge.gap, false);
  assert.equal(edge.trimmed_before, false);
  assert.deepEqual(edge.events.map((event) => event.seq), [5, 6]);

  await store.setRetentionPolicy({ max_events_per_task: 0 });
  const emptied = store.getTask(taskId);
  assert.equal(emptied.last_event_seq, 6);
  assert.equal(emptied.earliest_available_seq, 7);
  assert.equal(fs.readFileSync(store.paths.eventsFile(taskId), "utf8"), "");
  const zeroPage = await store.listEvents(taskId, { after_cursor: 0, limit: 10 });
  assert.equal(zeroPage.gap, true);
  assert.equal(zeroPage.trimmed_before, true);
  assert.equal(zeroPage.earliest_cursor, 7);
  assert.deepEqual(zeroPage.events, []);
  assert.equal(zeroPage.next_cursor, 0);
});

test("appendEvent validates inputs and listEvents rejects unknown tasks or invalid cursors", async (t) => {
  const dir = tempDir(t);
  const store = await openStore({ dataDir: dir, now: makeClock() });
  t.after(() => store.close());
  const created = await store.createTask(makeInput());
  const taskId = created.task.task_id;

  await expectCode(() => store.appendEvent({ task_id: "ct_missing", type: "notice", payload: {} }), ERROR_CODES.TASK_NOT_FOUND);
  await expectCode(() => store.appendEvent({ task_id: taskId, type: "", payload: {} }), STORE_ERROR_CODES.VALIDATION_FAILED);
  await expectCode(() => store.appendEvent({ task_id: taskId, type: "notice", payload: "not-object" }), STORE_ERROR_CODES.VALIDATION_FAILED);
  await expectCode(() => store.appendEvent({ task_id: taskId, type: "notice", payload: {}, replay: "yes" }), STORE_ERROR_CODES.VALIDATION_FAILED);
  await expectCode(() => store.appendEvent("task-id", { type: "notice", payload: {} }), STORE_ERROR_CODES.VALIDATION_FAILED);
  await expectCode(() => store.listEvents("ct_missing"), ERROR_CODES.TASK_NOT_FOUND);
  await expectCode(() => store.listEvents(taskId, { after_cursor: -1 }), STORE_ERROR_CODES.VALIDATION_FAILED);
  await expectCode(() => store.listEvents(taskId, { limit: 0 }), STORE_ERROR_CODES.VALIDATION_FAILED);
  await expectCode(() => store.listEvents(taskId, { limit: 501 }), STORE_ERROR_CODES.VALIDATION_FAILED);
  await expectCode(() => store.setRetentionPolicy({ max_event_bytes: 511 }), STORE_ERROR_CODES.VALIDATION_FAILED);
  await expectCode(() => store.setRetentionPolicy({ max_events_per_task: 1000001 }), STORE_ERROR_CODES.VALIDATION_FAILED);
  assert.equal(store.getTask(taskId).last_event_seq, 0);
});

test("startup recovery reconciles lagging sequence and re-applies max_events_per_task", async (t) => {
  const dir = tempDir(t);
  const store = await openStore({ dataDir: dir, now: makeClock() });
  const created = await store.createTask(makeInput({ bunny_task_id: "task-crash-events", idempotency_key: "idem-crash-events" }));
  const taskId = created.task.task_id;
  await store.setRetentionPolicy({ max_events_per_task: 2 });
  await store.appendEvent({ task_id: taskId, turn_id: null, type: "notice", payload: { index: 1 } });
  await store.appendEvent({ task_id: taskId, turn_id: null, type: "notice", payload: { index: 2 } });
  await store.close();

  const file = path.join(dir, "store", "events", taskId + ".jsonl");
  fs.appendFileSync(
    file,
    JSON.stringify({ seq: 3, ts: "2026-12-19T03:01:00.000Z", turn_id: null, type: "notice", payload: { index: 3 }, replay: false, late: false, truncated: false, unknown: false }) + "\n"
  );
  const reopened = await openStore({ dataDir: dir, now: makeClock(20) });
  t.after(() => reopened.close());
  const task = reopened.getTask(taskId);
  assert.equal(task.last_event_seq, 3);
  assert.equal(task.earliest_available_seq, 2);
  const lines = fs.readFileSync(file, "utf8").trim().split(/\r?\n/);
  assert.deepEqual(lines.map((line) => JSON.parse(line).seq), [2, 3]);
  const page = await reopened.listEvents(taskId, { after_cursor: 0, limit: 10 });
  assert.equal(page.gap, true);
  assert.equal(page.trimmed_before, true);
  assert.equal(page.earliest_cursor, 2);
  assert.deepEqual(page.events.map((event) => event.seq), [2, 3]);
  const next = await reopened.appendEvent({ task_id: taskId, turn_id: null, type: "notice", payload: { index: 4 } });
  assert.equal(next.seq, 4);
  const after = await reopened.listEvents(taskId, { after_cursor: 0, limit: 10 });
  assert.equal(after.earliest_cursor, 3);
  assert.deepEqual(after.events.map((event) => event.seq), [3, 4]);
});

test("appendEvent reconciles a lagging state sequence with the event file tail without recovery", async (t) => {
  const dir = tempDir(t);
  const first = await openStore({ dataDir: dir, now: makeClock() });
  const created = await first.createTask(makeInput({ bunny_task_id: "task-lag-append", idempotency_key: "idem-lag-append" }));
  const taskId = created.task.task_id;
  await first.setRetentionPolicy({ max_events_per_task: 2 });
  await first.appendEvent({ task_id: taskId, turn_id: null, type: "notice", payload: { index: 1 } });
  await first.appendEvent({ task_id: taskId, turn_id: null, type: "notice", payload: { index: 2 } });
  await first.close();

  const file = path.join(dir, "store", "events", taskId + ".jsonl");
  fs.appendFileSync(
    file,
    JSON.stringify({ seq: 3, ts: "2026-12-19T03:05:00.000Z", turn_id: null, type: "notice", payload: { index: 3 }, replay: false, late: false, truncated: false, unknown: false }) + "\n"
  );
  const reopened = await openStore({ dataDir: dir, now: makeClock(30), recoverOnOpen: false });
  t.after(() => reopened.close());
  assert.equal(reopened.getTask(taskId).last_event_seq, 2);
  const next = await reopened.appendEvent({ task_id: taskId, turn_id: null, type: "notice", payload: { index: 4 } });
  assert.equal(next.seq, 4);
  assert.equal(reopened.getTask(taskId).last_event_seq, 4);
  assert.equal(reopened.getTask(taskId).earliest_available_seq, 3);
  const lines = fs.readFileSync(file, "utf8").trim().split(/\r?\n/);
  assert.deepEqual(lines.map((line) => JSON.parse(line).seq), [3, 4]);
  const page = await reopened.listEvents(taskId, { after_cursor: 0, limit: 10 });
  assert.equal(page.gap, true);
  assert.equal(page.earliest_cursor, 3);
  assert.deepEqual(page.events.map((event) => event.seq), [3, 4]);
});

test("startup recovery discards an incomplete trailing event line before reconciling", async (t) => {
  const dir = tempDir(t);
  const store = await openStore({ dataDir: dir, now: makeClock() });
  const created = await store.createTask(makeInput({ bunny_task_id: "task-partial-events", idempotency_key: "idem-partial-events" }));
  const taskId = created.task.task_id;
  await store.appendEvent({ task_id: taskId, turn_id: null, type: "notice", payload: { index: 1 } });
  await store.appendEvent({ task_id: taskId, turn_id: null, type: "notice", payload: { index: 2 } });
  await store.close();
  const file = path.join(dir, "store", "events", taskId + ".jsonl");
  fs.appendFileSync(file, '{"seq":3,"type":"partial');
  const reopened = await openStore({ dataDir: dir, now: makeClock(20) });
  t.after(() => reopened.close());
  assert.deepEqual((await reopened.listEvents(taskId, { after_cursor: 0, limit: 10 })).events.map((event) => event.seq), [1, 2]);
  const appended = await reopened.appendEvent({ task_id: taskId, turn_id: null, type: "notice", payload: { index: 3 } });
  assert.equal(appended.seq, 3);
});
