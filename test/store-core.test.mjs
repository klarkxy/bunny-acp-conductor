import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  STORE_ERROR_CODES,
  classifyCreateRetry,
  computeRequestFingerprint,
  openStore
} from "../src/store.mjs";
import { ERROR_CODES } from "../src/errors.mjs";

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bac-store-core-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeClock() {
  let tick = 0;
  return () => new Date(Date.UTC(2026, 11, 19, 0, 0, tick++)).toISOString();
}

function sha(seed) {
  return crypto.createHash("sha256").update(seed).digest("hex");
}

function makeInput(overrides = {}) {
  const promptSha = overrides.prompt_sha256 ?? sha("prompt-1");
  const agentProfileId = overrides.agent_profile_id ?? "example-agent";
  const cwd = overrides.cwd ?? "/workspace/project";
  return {
    bunny_item_id: "item-1",
    bunny_task_id: "task-1",
    agent_profile_id: agentProfileId,
    cwd,
    idempotency_key: "idem-1",
    request_fingerprint: computeRequestFingerprint({
      agent_profile_id: agentProfileId,
      cwd,
      prompt_sha256: promptSha
    }),
    prompt_sha256: promptSha,
    prompt_bytes: 12,
    prompt_summary: "do the thing",
    ...overrides
  };
}

function followInput(taskId, overrides = {}) {
  return {
    task_id: taskId,
    idempotency_key: "follow-1",
    prompt_sha256: sha("follow-prompt-1"),
    prompt_bytes: 20,
    prompt_summary: "follow up",
    ...overrides
  };
}

function sampleError(overrides = {}) {
  return {
    code: "spawn_failed",
    message: "Agent process could not be started.",
    retryable: false,
    details: {},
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

async function openTemp(t, options = {}) {
  return openStore({ dataDir: tempDir(t), now: makeClock(), ...options });
}

function readStateFile(store) {
  return JSON.parse(fs.readFileSync(store.paths.state, "utf8"));
}

async function createCompletedBoundTask(store, inputOverrides = {}, sessionId = "sess-1") {
  const created = await store.createTask(makeInput(inputOverrides));
  await store.transitionTask({ task_id: created.task.task_id, to: "starting" });
  if (!store.getBinding(created.task.task_id)) {
    await store.bindSession({ task_id: created.task.task_id, external_session_id: sessionId });
  }
  await store.transitionTurn({ turn_id: created.turn.turn_id, to: "dispatching" });
  await store.transitionTurn({ turn_id: created.turn.turn_id, to: "dispatched" });
  await store.transitionTurn({
    turn_id: created.turn.turn_id,
    to: "completed",
    patch: { stop_reason: "end_turn", outcome: "success" }
  });
  return created;
}

test("createTask persists task, first turn and create index atomically; reads and listings work", async (t) => {
  const store = await openTemp(t);
  t.after(() => store.close());

  const initialState = readStateFile(store);
  assert.equal(initialState.schemaVersion, 1);
  assert.deepEqual(initialState.tasks, {});
  assert.deepEqual(initialState.turns, {});
  assert.deepEqual(initialState.createIdempotency, {});

  const input = makeInput();
  const created = await store.createTask(input);
  assert.equal(created.reused, false);
  assert.equal(created.reattempt, false);
  assert.equal(created.previous_task_id, null);
  assert.match(created.task.task_id, /^ct_/);
  assert.match(created.turn.turn_id, /^trn_/);
  assert.equal(created.task.status, "created");
  assert.equal(created.task.current_turn_id, created.turn.turn_id);
  assert.equal(created.task.prompt_delivered, false);
  assert.equal(created.task.last_event_seq, 0);
  assert.equal(created.task.earliest_available_seq, 1);
  assert.equal(created.task.superseded_by_task_id, null);
  assert.equal(created.turn.seq, 1);
  assert.equal(created.turn.phase, "prepared");
  assert.equal(created.turn.prompt_delivered, false);
  assert.equal(created.turn.external_session_id, null);
  assert.equal(created.turn.prompt_sha256, input.prompt_sha256);
  assert.equal(created.turn.prompt_summary, "do the thing");

  assert.deepEqual(store.getTask(created.task.task_id), created.task);
  assert.deepEqual(store.getTurn(created.turn.turn_id), created.turn);
  assert.deepEqual(store.getCurrentTurn(created.task.task_id), created.turn);
  assert.equal(store.getTask("ct_missing"), null);
  assert.equal(store.getTurn("trn_missing"), null);
  assert.equal(store.getTurnByIdempotencyKey(created.task.task_id, input.idempotency_key).turn_id, created.turn.turn_id);
  assert.equal(store.getTurnByIdempotencyKey(created.task.task_id, "missing-key"), null);
  assert.equal(store.listTurns(created.task.task_id).length, 1);

  const indexEntry = store.lookupCreateIdempotency({
    bunny_item_id: input.bunny_item_id,
    bunny_task_id: input.bunny_task_id,
    idempotency_key: input.idempotency_key
  });
  assert.equal(indexEntry.task_id, created.task.task_id);
  assert.equal(indexEntry.request_fingerprint, input.request_fingerprint);
  assert.equal(store.lookupCreateIdempotency({ bunny_item_id: "x", bunny_task_id: "y", idempotency_key: "z" }), null);

  const persisted = readStateFile(store);
  assert.equal(persisted.tasks[created.task.task_id].status, "created");
  assert.equal(persisted.turns[created.turn.turn_id].phase, "prepared");
  assert.equal(Object.keys(persisted.createIdempotency).length, 1);

  const second = await store.createTask(makeInput({
    agent_profile_id: "other-agent",
    cwd: "/workspace/other",
    idempotency_key: "idem-2"
  }));
  assert.notEqual(second.task.task_id, created.task.task_id);
  const byBunny = store.listTasksByBunny("item-1", "task-1");
  assert.deepEqual(byBunny.map((task) => task.task_id), [created.task.task_id, second.task.task_id]);
  assert.deepEqual(store.listTasksByBunny("item-1", "missing"), []);
});

test("createTask rejects invalid mapping fields without creating state", async (t) => {
  const store = await openTemp(t);
  t.after(() => store.close());
  const before = readStateFile(store);

  await expectCode(store.createTask(makeInput({ bunny_item_id: "" })), STORE_ERROR_CODES.VALIDATION_FAILED);
  await expectCode(store.createTask(makeInput({ bunny_task_id: "a\nb" })), STORE_ERROR_CODES.VALIDATION_FAILED);
  await expectCode(store.createTask(makeInput({ agent_profile_id: "Bad" })), STORE_ERROR_CODES.VALIDATION_FAILED);
  await expectCode(store.createTask(makeInput({ idempotency_key: "" })), STORE_ERROR_CODES.VALIDATION_FAILED);
  await expectCode(store.createTask(makeInput({ request_fingerprint: "short" })), STORE_ERROR_CODES.VALIDATION_FAILED);
  await expectCode(store.createTask(makeInput({ prompt_bytes: 300 * 1024 })), STORE_ERROR_CODES.VALIDATION_FAILED);
  await expectCode(store.createTask(null), STORE_ERROR_CODES.VALIDATION_FAILED);
  assert.deepEqual(readStateFile(store), before);
});

test("bindSession enforces one session per task and unique external sessions, backfills turns", async (t) => {
  const store = await openTemp(t);
  t.after(() => store.close());

  const first = await store.createTask(makeInput());
  const binding = await store.bindSession({
    task_id: first.task.task_id,
    external_session_id: "sess-1",
    agent_info: { name: "fake-agent", version: "1.0.0" },
    capabilities_snapshot: { load_session: true, prompt_capabilities: { image: true } }
  });
  assert.equal(binding.task_id, first.task.task_id);
  assert.equal(binding.external_session_id, "sess-1");
  assert.equal(binding.protocol_version, 1);
  assert.equal(binding.last_turn_seq, 1);
  assert.equal(binding.capabilities_snapshot.load_session, true);
  assert.equal(binding.capabilities_snapshot.session_resume, false);
  assert.deepEqual(binding.capabilities_snapshot.prompt_capabilities, { image: true });
  assert.deepEqual(binding.agent_info, { name: "fake-agent", version: "1.0.0" });
  assert.equal(store.getTurn(first.turn.turn_id).external_session_id, "sess-1");
  assert.deepEqual(store.getBinding(first.task.task_id), binding);
  assert.deepEqual(store.getBindingBySessionId("sess-1"), binding);
  assert.equal(store.getBinding("ct_missing"), null);
  assert.equal(store.getBindingBySessionId("missing"), null);

  const conflict = await expectCode(
    store.bindSession({ task_id: first.task.task_id, external_session_id: "sess-2" }),
    STORE_ERROR_CODES.BINDING_CONFLICT
  );
  assert.equal(conflict.details.task_id, first.task.task_id);

  const second = await store.createTask(makeInput({ idempotency_key: "idem-2" }));
  const sessionConflict = await expectCode(
    store.bindSession({ task_id: second.task.task_id, external_session_id: "sess-1" }),
    STORE_ERROR_CODES.EXTERNAL_SESSION_CONFLICT
  );
  assert.equal(sessionConflict.details.existing_task_id, first.task.task_id);
  assert.equal(store.getBinding(second.task.task_id), null);

  const third = await store.createTask(makeInput({ idempotency_key: "idem-3" }));
  await expectCode(
    store.bindSession({ task_id: third.task.task_id, external_session_id: "sess-3", protocol_version: 2 }),
    STORE_ERROR_CODES.VALIDATION_FAILED
  );
  await expectCode(
    store.bindSession({
      task_id: third.task.task_id,
      external_session_id: "sess-3",
      capabilities_snapshot: { load_session: "yes" }
    }),
    STORE_ERROR_CODES.VALIDATION_FAILED
  );
  await expectCode(
    store.bindSession({ task_id: "ct_missing", external_session_id: "sess-x" }),
    ERROR_CODES.TASK_NOT_FOUND
  );
});

test("task and turn transitions enforce the state machine and synchronize prompt_delivered", async (t) => {
  const logs = [];
  const store = await openTemp(t, {
    logger: {
      info() {},
      warn(event, fields) {
        logs.push({ event, fields });
      },
      error() {}
    }
  });
  t.after(() => store.close());

  const a = await store.createTask(makeInput());
  const taskIdA = a.task.task_id;
  const turnIdA = a.turn.turn_id;

  await expectCode(store.transitionTask({ task_id: taskIdA, to: "running" }), STORE_ERROR_CODES.INVALID_STATE_TRANSITION);
  assert.ok(logs.some((entry) => entry.event === "invalid_state_transition" && entry.fields.task_id === taskIdA));
  assert.equal(store.getTask(taskIdA).status, "created");

  await expectCode(store.transitionTurn({ turn_id: turnIdA, to: "dispatching" }), STORE_ERROR_CODES.INVALID_STATE_TRANSITION);
  await expectCode(
    store.transitionTurn({ turn_id: turnIdA, to: "completed", patch: { stop_reason: "end_turn" } }),
    STORE_ERROR_CODES.INVALID_STATE_TRANSITION
  );

  await store.transitionTask({ task_id: taskIdA, to: "starting" });
  const dispatchedTurn = await store.transitionTurn({ turn_id: turnIdA, to: "dispatching", patch: { jsonrpc_request_id: "req_1" } });
  assert.equal(dispatchedTurn.turn.phase, "dispatching");
  assert.ok(dispatchedTurn.turn.dispatching_at);
  assert.equal(dispatchedTurn.turn.jsonrpc_request_id, "req_1");
  assert.equal(dispatchedTurn.turn.prompt_delivered, "unknown");
  assert.equal(dispatchedTurn.task.status, "starting");
  assert.equal(dispatchedTurn.task.prompt_delivered, "unknown");

  const running = await store.transitionTurn({ turn_id: turnIdA, to: "dispatched" });
  assert.equal(running.turn.phase, "dispatched");
  assert.ok(running.turn.dispatched_at);
  assert.equal(running.turn.prompt_delivered, "unknown");
  assert.equal(running.task.status, "running");
  assert.equal(running.task.prompt_delivered, "unknown");

  await expectCode(
    store.transitionTurn({ turn_id: turnIdA, to: "completed" }),
    STORE_ERROR_CODES.VALIDATION_FAILED
  );
  await expectCode(
    store.transitionTurn({ turn_id: turnIdA, to: "completed", patch: { stop_reason: "nope" } }),
    STORE_ERROR_CODES.VALIDATION_FAILED
  );
  await expectCode(
    store.transitionTurn({ turn_id: turnIdA, to: "completed", patch: { stop_reason: "end_turn", forced_cancel: true } }),
    STORE_ERROR_CODES.VALIDATION_FAILED
  );

  const completed = await store.transitionTurn({
    turn_id: turnIdA,
    to: "completed",
    patch: { stop_reason: "end_turn", outcome: "success" }
  });
  assert.equal(completed.turn.phase, "completed");
  assert.equal(completed.turn.stop_reason, "end_turn");
  assert.equal(completed.turn.outcome, "success");
  assert.equal(completed.turn.prompt_delivered, true);
  assert.ok(completed.turn.finished_at);
  assert.equal(completed.task.status, "completed");
  assert.equal(completed.task.prompt_delivered, true);

  await expectCode(
    store.transitionTurn({ turn_id: turnIdA, to: "failed", patch: { error: sampleError() } }),
    STORE_ERROR_CODES.INVALID_STATE_TRANSITION
  );
  await expectCode(
    store.transitionTask({ task_id: taskIdA, to: "cancelling" }),
    STORE_ERROR_CODES.INVALID_STATE_TRANSITION
  );
  await expectCode(
    store.transitionTurn({ turn_id: turnIdA, task_id: "ct_other", to: "failed" }),
    ERROR_CODES.TASK_MAPPING_MISMATCH
  );

  // pre-dispatch failure
  const b = await store.createTask(makeInput({ bunny_task_id: "task-b", idempotency_key: "idem-b" }));
  await store.transitionTask({ task_id: b.task.task_id, to: "starting" });
  const failed = await store.transitionTurn({
    turn_id: b.turn.turn_id,
    to: "failed",
    patch: { error: sampleError(), reason: "spawn_error" }
  });
  assert.equal(failed.turn.phase, "failed");
  assert.equal(failed.turn.prompt_delivered, false);
  assert.equal(failed.turn.error.code, "spawn_failed");
  assert.equal(failed.turn.reason, "spawn_error");
  assert.equal(failed.task.status, "failed");
  assert.equal(failed.task.prompt_delivered, false);
  assert.equal(failed.task.last_error.code, "spawn_failed");
  await expectCode(
    store.transitionTurn({ turn_id: b.turn.turn_id, to: "failed", patch: { error: sampleError() } }),
    STORE_ERROR_CODES.INVALID_STATE_TRANSITION
  );

  // dispatching -> unknown
  const c = await store.createTask(makeInput({ bunny_task_id: "task-c", idempotency_key: "idem-c" }));
  await store.transitionTask({ task_id: c.task.task_id, to: "starting" });
  await store.bindSession({ task_id: c.task.task_id, external_session_id: "sess-c" });
  await store.transitionTurn({ turn_id: c.turn.turn_id, to: "dispatching" });
  const unknown = await store.transitionTurn({
    turn_id: c.turn.turn_id,
    to: "unknown",
    patch: { reason: "dispatch_write_failed" }
  });
  assert.equal(unknown.turn.phase, "unknown");
  assert.equal(unknown.turn.prompt_delivered, "unknown");
  assert.equal(unknown.turn.stop_reason, null);
  assert.equal(unknown.turn.forced_cancel, null);
  assert.equal(unknown.task.status, "unknown");
  assert.equal(unknown.task.prompt_delivered, "unknown");

  // pre-dispatch cancel
  const d = await store.createTask(makeInput({ bunny_task_id: "task-d", idempotency_key: "idem-d" }));
  await store.transitionTask({ task_id: d.task.task_id, to: "starting" });
  const cancelling = await store.transitionTask({ task_id: d.task.task_id, to: "cancelling" });
  assert.ok(cancelling.task.cancel_requested_at);
  const cancelledPre = await store.transitionTurn({
    turn_id: d.turn.turn_id,
    to: "cancelled",
    patch: { forced_cancel: true, reason: "cancelled_before_dispatch" }
  });
  assert.equal(cancelledPre.turn.phase, "cancelled");
  assert.equal(cancelledPre.turn.forced_cancel, true);
  assert.equal(cancelledPre.turn.prompt_delivered, false);
  assert.equal(cancelledPre.turn.stop_reason, null);
  assert.equal(cancelledPre.task.status, "cancelled");
  assert.equal(cancelledPre.task.prompt_delivered, false);

  // dispatched cancel confirmed by agent
  const e = await store.createTask(makeInput({ bunny_task_id: "task-e", idempotency_key: "idem-e" }));
  await store.transitionTask({ task_id: e.task.task_id, to: "starting" });
  await store.bindSession({ task_id: e.task.task_id, external_session_id: "sess-e" });
  await store.transitionTurn({ turn_id: e.turn.turn_id, to: "dispatching" });
  await store.transitionTurn({ turn_id: e.turn.turn_id, to: "dispatched" });
  await store.transitionTask({ task_id: e.task.task_id, to: "cancelling" });
  const cancelledConfirmed = await store.transitionTurn({
    turn_id: e.turn.turn_id,
    to: "cancelled",
    patch: { forced_cancel: false, stop_reason: "cancelled" }
  });
  assert.equal(cancelledConfirmed.turn.prompt_delivered, true);
  assert.equal(cancelledConfirmed.turn.forced_cancel, false);
  assert.equal(cancelledConfirmed.task.status, "cancelled");
  assert.equal(cancelledConfirmed.task.prompt_delivered, true);

  // dispatched cancel forced after grace
  const f = await store.createTask(makeInput({ bunny_task_id: "task-f", idempotency_key: "idem-f" }));
  await store.transitionTask({ task_id: f.task.task_id, to: "starting" });
  await store.bindSession({ task_id: f.task.task_id, external_session_id: "sess-f" });
  await store.transitionTurn({ turn_id: f.turn.turn_id, to: "dispatching" });
  await store.transitionTurn({ turn_id: f.turn.turn_id, to: "dispatched" });
  await store.transitionTask({ task_id: f.task.task_id, to: "cancelling" });
  const cancelledForced = await store.transitionTurn({
    turn_id: f.turn.turn_id,
    to: "cancelled",
    patch: { forced_cancel: true }
  });
  assert.equal(cancelledForced.turn.prompt_delivered, "unknown");
  assert.equal(cancelledForced.turn.forced_cancel, true);
  assert.equal(cancelledForced.turn.stop_reason, null);
  assert.equal(cancelledForced.task.status, "cancelled");
  assert.equal(cancelledForced.task.prompt_delivered, "unknown");

  // dispatched failure
  const g = await store.createTask(makeInput({ bunny_task_id: "task-g", idempotency_key: "idem-g" }));
  await store.transitionTask({ task_id: g.task.task_id, to: "starting" });
  await store.bindSession({ task_id: g.task.task_id, external_session_id: "sess-g" });
  await store.transitionTurn({ turn_id: g.turn.turn_id, to: "dispatching" });
  await store.transitionTurn({ turn_id: g.turn.turn_id, to: "dispatched" });
  const failedDispatched = await store.transitionTurn({
    turn_id: g.turn.turn_id,
    to: "failed",
    patch: { error: sampleError({ code: "agent_error", message: "Agent rejected the prompt." }) }
  });
  assert.equal(failedDispatched.turn.prompt_delivered, true);
  assert.equal(failedDispatched.task.status, "failed");
  assert.equal(failedDispatched.task.prompt_delivered, true);
  assert.equal(failedDispatched.task.last_error.code, "agent_error");

  // interrupted is reserved for restart recovery; runtime transitionTurn rejects it
  const h = await store.createTask(makeInput({ bunny_task_id: "task-h", idempotency_key: "idem-h" }));
  await store.transitionTask({ task_id: h.task.task_id, to: "starting" });
  await store.bindSession({ task_id: h.task.task_id, external_session_id: "sess-h" });
  await store.transitionTurn({ turn_id: h.turn.turn_id, to: "dispatching" });
  await expectCode(
    store.transitionTurn({
      turn_id: h.turn.turn_id,
      to: "interrupted",
      patch: { reason: "conductor_restarted_during_dispatch" }
    }),
    STORE_ERROR_CODES.INVALID_STATE_TRANSITION
  );
  assert.equal(store.getTurn(h.turn.turn_id).phase, "dispatching");
  assert.equal(store.getTask(h.task.task_id).status, "starting");
});

test("createTask is idempotent for identical requests and serializes concurrent duplicates", async (t) => {
  const store = await openTemp(t);
  t.after(() => store.close());
  const input = makeInput();

  const first = await store.createTask(input);
  const duplicate = await store.createTask(input);
  assert.equal(duplicate.reused, true);
  assert.equal(duplicate.reattempt, false);
  assert.equal(duplicate.task.task_id, first.task.task_id);
  assert.equal(duplicate.turn.turn_id, first.turn.turn_id);
  let persisted = readStateFile(store);
  assert.equal(Object.keys(persisted.tasks).length, 1);
  assert.equal(Object.keys(persisted.turns).length, 1);
  assert.equal(Object.keys(persisted.createIdempotency).length, 1);

  const conflict = await expectCode(
    store.createTask(makeInput({ prompt_sha256: sha("different-request") })),
    ERROR_CODES.IDEMPOTENCY_CONFLICT
  );
  assert.equal(conflict.details.existing_task_id, first.task.task_id);
  const mismatch = await expectCode(
    store.createTask(makeInput({ request_fingerprint: sha("unrelated-request-fingerprint") })),
    ERROR_CODES.IDEMPOTENCY_CONFLICT
  );
  assert.equal(mismatch.details.reason, "request_fingerprint_mismatch");

  const concurrentDir = tempDir(t);
  const concurrent = await openStore({ dataDir: concurrentDir, now: makeClock() });
  t.after(() => concurrent.close());
  const results = await Promise.all(Array.from({ length: 10 }, () => concurrent.createTask(input)));
  assert.equal(results.filter((result) => result.reused === false).length, 1);
  assert.equal(results.filter((result) => result.reused === true).length, 9);
  assert.equal(new Set(results.map((result) => result.task.task_id)).size, 1);
  assert.equal(new Set(results.map((result) => result.turn.turn_id)).size, 1);
  persisted = readStateFile(concurrent);
  assert.equal(Object.keys(persisted.tasks).length, 1);
  assert.equal(Object.keys(persisted.turns).length, 1);
  assert.equal(Object.keys(persisted.createIdempotency).length, 1);

  const distinct = await Promise.all(
    Array.from({ length: 5 }, (_, index) => concurrent.createTask(makeInput({
      idempotency_key: `parallel-${index}`,
      bunny_task_id: "task-parallel"
    })))
  );
  assert.equal(new Set(distinct.map((result) => result.task.task_id)).size, 5);
  assert.equal(concurrent.listTasksByBunny("item-1", "task-parallel").length, 5);
});

test("createTask safe retry supersedes deterministic pre-dispatch failures and reuses bound tasks", async (t) => {
  const store = await openTemp(t);
  t.after(() => store.close());
  const input = makeInput();

  const first = await store.createTask(input);
  await store.transitionTask({ task_id: first.task.task_id, to: "starting" });
  await store.transitionTurn({
    turn_id: first.turn.turn_id,
    to: "failed",
    patch: { error: sampleError() }
  });

  const retry = await store.createTask(input);
  assert.equal(retry.reused, false);
  assert.equal(retry.reattempt, true);
  assert.equal(retry.previous_task_id, first.task.task_id);
  assert.notEqual(retry.task.task_id, first.task.task_id);
  assert.equal(store.getTask(first.task.task_id).superseded_by_task_id, retry.task.task_id);
  assert.equal(store.getTask(first.task.task_id).status, "failed");
  assert.equal(store.getTask(first.task.task_id).idempotency_key, input.idempotency_key);
  assert.equal(store.lookupCreateIdempotency({
    bunny_item_id: input.bunny_item_id,
    bunny_task_id: input.bunny_task_id,
    idempotency_key: input.idempotency_key
  }).task_id, retry.task.task_id);
  const listed = store.listTasksByBunny(input.bunny_item_id, input.bunny_task_id);
  assert.deepEqual(listed.map((task) => task.task_id), [first.task.task_id, retry.task.task_id]);
  assert.equal(listed[0].superseded_by_task_id, retry.task.task_id);
  assert.equal(store.getTurnByIdempotencyKey(first.task.task_id, input.idempotency_key).phase, "failed");

  const replay = await store.createTask(input);
  assert.equal(replay.reused, true);
  assert.equal(replay.task.task_id, retry.task.task_id);

  await expectCode(
    store.followUp(followInput(first.task.task_id)),
    ERROR_CODES.TASK_NOT_FOLLOWABLE
  );

  // pre-dispatch cancellation without a binding is also safely retryable
  const cancelInput = makeInput({ bunny_task_id: "task-cancel", idempotency_key: "idem-cancel" });
  const cancelFirst = await store.createTask(cancelInput);
  await store.transitionTask({ task_id: cancelFirst.task.task_id, to: "starting" });
  await store.transitionTask({ task_id: cancelFirst.task.task_id, to: "cancelling" });
  await store.transitionTurn({ turn_id: cancelFirst.turn.turn_id, to: "cancelled", patch: { forced_cancel: true } });
  const cancelRetry = await store.createTask(cancelInput);
  assert.equal(cancelRetry.reattempt, true);
  assert.equal(cancelRetry.previous_task_id, cancelFirst.task.task_id);
  assert.equal(store.getTask(cancelFirst.task.task_id).superseded_by_task_id, cancelRetry.task.task_id);

  // once a binding exists, create retries strictly reuse the existing task
  const boundInput = makeInput({ bunny_task_id: "task-bound", idempotency_key: "idem-bound" });
  const bound = await store.createTask(boundInput);
  await store.transitionTask({ task_id: bound.task.task_id, to: "starting" });
  await store.bindSession({ task_id: bound.task.task_id, external_session_id: "sess-bound" });
  await store.transitionTurn({ turn_id: bound.turn.turn_id, to: "dispatching" });
  const boundReplay = await store.createTask(boundInput);
  assert.equal(boundReplay.reused, true);
  assert.equal(boundReplay.reattempt, false);
  assert.equal(boundReplay.task.task_id, bound.task.task_id);
  assert.equal(store.listTurns(bound.task.task_id).length, 1);

  // binding plus pre-dispatch failure still reuses because the external session may exist
  const boundFailInput = makeInput({ bunny_task_id: "task-bound-fail", idempotency_key: "idem-bound-fail" });
  const boundFail = await store.createTask(boundFailInput);
  await store.transitionTask({ task_id: boundFail.task.task_id, to: "starting" });
  await store.bindSession({ task_id: boundFail.task.task_id, external_session_id: "sess-bound-fail" });
  await store.transitionTurn({ turn_id: boundFail.turn.turn_id, to: "failed", patch: { error: sampleError() } });
  const boundFailReplay = await store.createTask(boundFailInput);
  assert.equal(boundFailReplay.reused, true);
  assert.equal(boundFailReplay.task.task_id, boundFail.task.task_id);

  // create_retry_not_allowed for a terminal state that is not safely retryable
  const weirdInput = makeInput({ bunny_task_id: "task-weird", idempotency_key: "idem-weird" });
  const weird = await store.createTask(weirdInput);
  await store.close();
  const statePath = path.join(store.dataDir, "store", "state.json");
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  state.tasks[weird.task.task_id].status = "completed";
  state.tasks[weird.task.task_id].prompt_delivered = null;
  delete state.turns[weird.turn.turn_id];
  state.tasks[weird.task.task_id].current_turn_id = null;
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n");
  const reopened = await openStore({ dataDir: store.dataDir, now: makeClock() });
  t.after(() => reopened.close());
  const notAllowed = await expectCode(reopened.createTask(weirdInput), ERROR_CODES.CREATE_RETRY_NOT_ALLOWED);
  assert.equal(notAllowed.details.existing_task_id, weird.task.task_id);
  assert.equal(notAllowed.details.status, "completed");
  assert.equal(notAllowed.details.has_binding, false);
  assert.equal(notAllowed.details.prompt_delivered, null);

  assert.equal(classifyCreateRetry({
    task: { status: "starting", prompt_delivered: false, superseded_by_task_id: null },
    hasBinding: false,
    turns: []
  }), "reuse");
  assert.equal(classifyCreateRetry({
    task: { status: "failed", prompt_delivered: false, superseded_by_task_id: null },
    hasBinding: false,
    turns: [{ phase: "failed", dispatching_at: null, dispatched_at: null }]
  }), "safe_retry");
  assert.equal(classifyCreateRetry({
    task: { status: "failed", prompt_delivered: false, superseded_by_task_id: null },
    hasBinding: false,
    turns: [{ phase: "failed", dispatching_at: "2026-12-19T00:00:00.000Z", dispatched_at: null }]
  }), "reuse");
  assert.equal(classifyCreateRetry({
    task: { status: "failed", prompt_delivered: false, superseded_by_task_id: null },
    hasBinding: true,
    turns: []
  }), "reuse");
  assert.equal(classifyCreateRetry({
    task: { status: "failed", prompt_delivered: true, superseded_by_task_id: null },
    hasBinding: false,
    turns: []
  }), "not_allowed");
});

test("followUp enforces idempotency, single in-flight turn per session, and followable states", async (t) => {
  const store = await openTemp(t);
  t.after(() => store.close());

  const created = await createCompletedBoundTask(store, {
    bunny_task_id: "task-follow",
    idempotency_key: "idem-follow-base"
  }, "sess-follow");
  const taskId = created.task.task_id;

  const follow = await store.followUp(followInput(taskId));
  assert.equal(follow.reused, false);
  assert.equal(follow.turn.seq, 2);
  assert.equal(follow.turn.phase, "prepared");
  assert.equal(follow.turn.prompt_delivered, false);
  assert.equal(follow.turn.external_session_id, "sess-follow");
  assert.equal(follow.task.status, "starting");
  assert.equal(follow.task.current_turn_id, follow.turn.turn_id);
  assert.equal(follow.task.prompt_delivered, false);
  assert.equal(store.getBinding(taskId).last_turn_seq, 2);
  assert.equal(store.getTurnByIdempotencyKey(taskId, "follow-2"), null);

  assert.equal(store.hasInFlightTurn(taskId), true);
  assert.equal(store.findInFlightTurnBySession("sess-follow").turn_id, follow.turn.turn_id);

  const replayInProgress = await store.followUp(followInput(taskId));
  assert.equal(replayInProgress.reused, true);
  assert.equal(replayInProgress.turn.turn_id, follow.turn.turn_id);
  assert.equal(replayInProgress.task.status, "starting");

  const conflict = await expectCode(
    store.followUp(followInput(taskId, { prompt_sha256: sha("other-prompt") })),
    ERROR_CODES.IDEMPOTENCY_CONFLICT
  );
  assert.equal(conflict.details.existing_turn_id, follow.turn.turn_id);

  const inProgress = await expectCode(
    store.followUp(followInput(taskId, { idempotency_key: "follow-2" })),
    ERROR_CODES.TURN_IN_PROGRESS
  );
  assert.equal(inProgress.retryable, true);
  assert.equal(inProgress.details.status, "starting");
  assert.equal(inProgress.details.current_turn_id, follow.turn.turn_id);

  await expectCode(
    store.followUp(followInput(taskId, { idempotency_key: "follow-3", bunny_item_id: "wrong" })),
    ERROR_CODES.TASK_MAPPING_MISMATCH
  );
  await expectCode(
    store.followUp(followInput("ct_missing", { idempotency_key: "follow-3" })),
    ERROR_CODES.TASK_NOT_FOUND
  );

  await store.transitionTurn({ turn_id: follow.turn.turn_id, to: "dispatching" });
  await store.transitionTurn({ turn_id: follow.turn.turn_id, to: "dispatched" });
  await store.transitionTurn({
    turn_id: follow.turn.turn_id,
    to: "completed",
    patch: { stop_reason: "end_turn" }
  });
  assert.equal(store.hasInFlightTurn(taskId), false);
  assert.equal(store.findInFlightTurnBySession("sess-follow"), null);

  // concurrent identical follow-ups create one turn
  const concurrentSame = await Promise.all(
    Array.from({ length: 6 }, () => store.followUp(followInput(taskId, {
      idempotency_key: "follow-concurrent-same",
      prompt_sha256: sha("concurrent-same-prompt")
    })))
  );
  assert.equal(concurrentSame.filter((result) => result.reused === false).length, 1);
  assert.equal(concurrentSame.filter((result) => result.reused === true).length, 5);
  assert.equal(new Set(concurrentSame.map((result) => result.turn.turn_id)).size, 1);
  assert.equal(store.listTurns(taskId).length, 3);
  const concurrentTurn = concurrentSame[0].turn;
  assert.equal(concurrentTurn.seq, 3);

  await store.transitionTurn({ turn_id: concurrentTurn.turn_id, to: "dispatching" });
  await store.transitionTurn({ turn_id: concurrentTurn.turn_id, to: "dispatched" });
  await store.transitionTurn({
    turn_id: concurrentTurn.turn_id,
    to: "completed",
    patch: { stop_reason: "end_turn" }
  });

  // concurrent different follow-ups: exactly one wins, the others see turn_in_progress
  const concurrentDifferent = await Promise.allSettled(
    Array.from({ length: 4 }, (_, index) => store.followUp(followInput(taskId, {
      idempotency_key: `follow-race-${index}`,
      prompt_sha256: sha(`race-${index}`)
    })))
  );
  const fulfilled = concurrentDifferent.filter((result) => result.status === "fulfilled");
  const rejected = concurrentDifferent.filter((result) => result.status === "rejected");
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 3);
  for (const item of rejected) {
    assert.equal(item.reason.code, ERROR_CODES.TURN_IN_PROGRESS);
  }
  assert.equal(store.listTurns(taskId).length, 4);

  // cancelled states: only confirmed cancellation or pre-dispatch cancellation with a binding are followable
  const forcedCancel = await createCompletedBoundTask(store, {
    bunny_task_id: "task-forced-cancel",
    idempotency_key: "idem-forced-cancel"
  }, "sess-forced-cancel");
  await store.followUp(followInput(forcedCancel.task.task_id, { idempotency_key: "forced-follow" }));
  const forcedTurn = store.getCurrentTurn(forcedCancel.task.task_id);
  await store.transitionTurn({ turn_id: forcedTurn.turn_id, to: "dispatching" });
  await store.transitionTurn({ turn_id: forcedTurn.turn_id, to: "dispatched" });
  await store.transitionTask({ task_id: forcedCancel.task.task_id, to: "cancelling" });
  await store.transitionTurn({ turn_id: forcedTurn.turn_id, to: "cancelled", patch: { forced_cancel: true } });
  const forcedFollow = await expectCode(
    store.followUp(followInput(forcedCancel.task.task_id, { idempotency_key: "after-forced" })),
    ERROR_CODES.TASK_NOT_FOLLOWABLE
  );
  assert.equal(forcedFollow.details.status, "cancelled");

  const confirmedCancel = await createCompletedBoundTask(store, {
    bunny_task_id: "task-confirmed-cancel",
    idempotency_key: "idem-confirmed-cancel"
  }, "sess-confirmed-cancel");
  await store.followUp(followInput(confirmedCancel.task.task_id, { idempotency_key: "confirmed-follow" }));
  const confirmedTurn = store.getCurrentTurn(confirmedCancel.task.task_id);
  await store.transitionTurn({ turn_id: confirmedTurn.turn_id, to: "dispatching" });
  await store.transitionTurn({ turn_id: confirmedTurn.turn_id, to: "dispatched" });
  await store.transitionTask({ task_id: confirmedCancel.task.task_id, to: "cancelling" });
  await store.transitionTurn({
    turn_id: confirmedTurn.turn_id,
    to: "cancelled",
    patch: { forced_cancel: false, stop_reason: "cancelled" }
  });
  const confirmedFollow = await store.followUp(followInput(confirmedCancel.task.task_id, {
    idempotency_key: "after-confirmed",
    prompt_sha256: sha("after-confirmed")
  }));
  assert.equal(confirmedFollow.reused, false);
  assert.equal(confirmedFollow.turn.seq, 3);

  const preDispatchCancel = await store.createTask(makeInput({
    bunny_task_id: "task-pre-cancel-bound",
    idempotency_key: "idem-pre-cancel-bound"
  }));
  await store.transitionTask({ task_id: preDispatchCancel.task.task_id, to: "starting" });
  await store.bindSession({ task_id: preDispatchCancel.task.task_id, external_session_id: "sess-pre-cancel" });
  await store.transitionTask({ task_id: preDispatchCancel.task.task_id, to: "cancelling" });
  await store.transitionTurn({ turn_id: preDispatchCancel.turn.turn_id, to: "cancelled", patch: { forced_cancel: true } });
  const preDispatchFollow = await store.followUp(followInput(preDispatchCancel.task.task_id, {
    idempotency_key: "after-pre-cancel",
    prompt_sha256: sha("after-pre-cancel")
  }));
  assert.equal(preDispatchFollow.reused, false);
  assert.equal(preDispatchFollow.turn.seq, 2);

  const failedTask = await store.createTask(makeInput({
    bunny_task_id: "task-failed-follow",
    idempotency_key: "idem-failed-follow"
  }));
  await store.transitionTask({ task_id: failedTask.task.task_id, to: "starting" });
  await store.bindSession({ task_id: failedTask.task.task_id, external_session_id: "sess-failed-follow" });
  await store.transitionTurn({ turn_id: failedTask.turn.turn_id, to: "failed", patch: { error: sampleError() } });
  await expectCode(
    store.followUp(followInput(failedTask.task.task_id, { idempotency_key: "after-failed" })),
    ERROR_CODES.TASK_NOT_FOLLOWABLE
  );

  const unknownTask = await store.createTask(makeInput({
    bunny_task_id: "task-unknown-follow",
    idempotency_key: "idem-unknown-follow"
  }));
  await store.transitionTask({ task_id: unknownTask.task.task_id, to: "starting" });
  await store.bindSession({ task_id: unknownTask.task.task_id, external_session_id: "sess-unknown-follow" });
  await store.transitionTurn({ turn_id: unknownTask.turn.turn_id, to: "dispatching" });
  await store.transitionTurn({ turn_id: unknownTask.turn.turn_id, to: "unknown", patch: { reason: "dispatch_write_failed" } });
  await expectCode(
    store.followUp(followInput(unknownTask.task.task_id, { idempotency_key: "after-unknown" })),
    ERROR_CODES.TASK_NOT_FOLLOWABLE
  );

  const createdOnly = await store.createTask(makeInput({
    bunny_task_id: "task-created-follow",
    idempotency_key: "idem-created-follow"
  }));
  await expectCode(
    store.followUp(followInput(createdOnly.task.task_id, { idempotency_key: "after-created" })),
    ERROR_CODES.TASK_NOT_FOLLOWABLE
  );
});
