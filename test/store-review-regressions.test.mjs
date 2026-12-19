import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  STORE_ERROR_CODES,
  assertSafeDataDir,
  computeRequestFingerprint,
  createIndexKey,
  openStore
} from "../src/store.mjs";
import { renameWithRetry } from "../src/store/fs-utils.mjs";
import { acquireOwnerLock } from "../src/store/owner-lock.mjs";
import { ERROR_CODES } from "../src/errors.mjs";

function tempDir(t, prefix = "bac-review-regression-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeClock() {
  let tick = 0;
  return () => new Date(Date.UTC(2026, 11, 19, 6, 0, tick++)).toISOString();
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
    request_fingerprint: computeRequestFingerprint({ agent_profile_id: agentProfileId, cwd, prompt_sha256: promptSha }),
    prompt_sha256: promptSha,
    prompt_bytes: 12,
    prompt_summary: "do the thing",
    ...overrides
  };
}

function sampleError(overrides = {}) {
  return {
    code: "agent_error",
    message: "Agent rejected the prompt.",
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

test("pre-dispatch cancellation cannot transition to dispatching or dispatched", async (t) => {
  const store = await openStore({ dataDir: tempDir(t), now: makeClock() });
  t.after(() => store.close());

  const starting = await store.createTask(makeInput({ bunny_task_id: "task-starting", idempotency_key: "idem-starting" }));
  await store.transitionTask({ task_id: starting.task.task_id, to: "starting" });
  await store.transitionTask({ task_id: starting.task.task_id, to: "cancelling" });
  const rejected = await expectCode(
    store.transitionTurn({ turn_id: starting.turn.turn_id, to: "dispatching" }),
    STORE_ERROR_CODES.INVALID_STATE_TRANSITION
  );
  assert.equal(rejected.details.reason, "pre_dispatch_cancelled_task_cannot_dispatch");
  assert.equal(store.getTurn(starting.turn.turn_id).phase, "prepared");
  assert.equal(store.getTurn(starting.turn.turn_id).dispatching_at, null);
  assert.equal(store.getTask(starting.task.task_id).status, "cancelling");
  assert.equal(store.getTask(starting.task.task_id).prompt_delivered, false);
  await expectCode(
    store.transitionTurn({ turn_id: starting.turn.turn_id, to: "dispatched" }),
    STORE_ERROR_CODES.INVALID_STATE_TRANSITION
  );
  const cancelled = await store.transitionTurn({
    turn_id: starting.turn.turn_id,
    to: "cancelled",
    patch: { forced_cancel: true, reason: "cancelled_before_dispatch" }
  });
  assert.equal(cancelled.task.status, "cancelled");
  assert.equal(cancelled.turn.prompt_delivered, false);

  const created = await store.createTask(makeInput({ bunny_task_id: "task-created-cancel", idempotency_key: "idem-created-cancel" }));
  await store.transitionTask({ task_id: created.task.task_id, to: "cancelling" });
  const createdRejected = await expectCode(
    store.transitionTurn({ turn_id: created.turn.turn_id, to: "dispatching" }),
    STORE_ERROR_CODES.INVALID_STATE_TRANSITION
  );
  assert.equal(createdRejected.details.reason, "pre_dispatch_cancelled_task_cannot_dispatch");
  assert.equal(store.getTurn(created.turn.turn_id).phase, "prepared");

  // Cancellation accepted while the turn is already dispatching may finish the dispatch and then cancel.
  const inFlight = await store.createTask(makeInput({ bunny_task_id: "task-in-flight", idempotency_key: "idem-in-flight" }));
  await store.transitionTask({ task_id: inFlight.task.task_id, to: "starting" });
  await store.bindSession({ task_id: inFlight.task.task_id, external_session_id: "sess-in-flight" });
  await store.transitionTurn({ turn_id: inFlight.turn.turn_id, to: "dispatching" });
  await store.transitionTask({ task_id: inFlight.task.task_id, to: "cancelling" });
  const dispatched = await store.transitionTurn({ turn_id: inFlight.turn.turn_id, to: "dispatched" });
  assert.equal(dispatched.task.status, "cancelling");
  assert.equal(dispatched.turn.phase, "dispatched");
  assert.equal(dispatched.turn.prompt_delivered, "unknown");
  const forced = await store.transitionTurn({
    turn_id: inFlight.turn.turn_id,
    to: "cancelled",
    patch: { forced_cancel: true }
  });
  assert.equal(forced.task.status, "cancelled");
  assert.equal(forced.turn.prompt_delivered, "unknown");
  assert.equal(forced.turn.forced_cancel, true);
});

test("state matrix rejects ADR-external transitions and keeps legal paths working", async (t) => {
  const store = await openStore({ dataDir: tempDir(t), now: makeClock() });
  t.after(() => store.close());
  const input = makeInput({ bunny_task_id: "task-matrix", idempotency_key: "idem-matrix" });
  const created = await store.createTask(input);
  await store.transitionTask({ task_id: created.task.task_id, to: "starting" });

  // 6a: starting -> running requires a dispatched turn
  const runningRejected = await expectCode(
    store.transitionTask({ task_id: created.task.task_id, to: "running" }),
    STORE_ERROR_CODES.INVALID_STATE_TRANSITION
  );
  assert.equal(runningRejected.details.reason, "running_requires_dispatched_turn");
  assert.equal(store.getTask(created.task.task_id).status, "starting");
  assert.equal(store.getTurn(created.turn.turn_id).phase, "prepared");

  // 6b: prepared -> unknown / interrupted are not runtime transitions
  const unknownRejected = await expectCode(
    store.transitionTurn({ turn_id: created.turn.turn_id, to: "unknown" }),
    STORE_ERROR_CODES.INVALID_STATE_TRANSITION
  );
  assert.equal(unknownRejected.details.from, "prepared");
  await expectCode(
    store.transitionTurn({ turn_id: created.turn.turn_id, to: "interrupted" }),
    STORE_ERROR_CODES.INVALID_STATE_TRANSITION
  );
  const stillThere = await store.createTask(input);
  assert.equal(stillThere.reused, true);
  assert.equal(stillThere.task.task_id, created.task.task_id);
  const failed = await store.transitionTurn({
    turn_id: created.turn.turn_id,
    to: "failed",
    patch: { error: sampleError({ code: "spawn_failed" }) }
  });
  assert.equal(failed.task.status, "failed");
  assert.equal(failed.task.prompt_delivered, false);
  const retry = await store.createTask(input);
  assert.equal(retry.reattempt, true);

  // Legal starting -> dispatching -> dispatched -> running path
  const legal = await store.createTask(makeInput({ bunny_task_id: "task-legal", idempotency_key: "idem-legal" }));
  await store.transitionTask({ task_id: legal.task.task_id, to: "starting" });
  await store.bindSession({ task_id: legal.task.task_id, external_session_id: "sess-legal" });
  await store.transitionTurn({ turn_id: legal.turn.turn_id, to: "dispatching" });
  const dispatched = await store.transitionTurn({ turn_id: legal.turn.turn_id, to: "dispatched" });
  assert.equal(dispatched.task.status, "running");

  // 6c: forced cancel requires task status cancelling
  const forcedRejected = await expectCode(
    store.transitionTurn({ turn_id: legal.turn.turn_id, to: "cancelled", patch: { forced_cancel: true } }),
    STORE_ERROR_CODES.INVALID_STATE_TRANSITION
  );
  assert.equal(forcedRejected.details.reason, "forced_cancel_requires_cancelling_task");
  assert.equal(store.getTask(legal.task.task_id).status, "running");
  assert.equal(store.getTurn(legal.turn.turn_id).phase, "dispatched");
  await store.transitionTask({ task_id: legal.task.task_id, to: "cancelling" });
  const forced = await store.transitionTurn({ turn_id: legal.turn.turn_id, to: "cancelled", patch: { forced_cancel: true } });
  assert.equal(forced.task.status, "cancelled");
  assert.equal(forced.turn.prompt_delivered, "unknown");

  // Agent-confirmed cancellation while running (forced_cancel=false) remains legal
  const confirmed = await store.createTask(makeInput({ bunny_task_id: "task-confirmed-running", idempotency_key: "idem-confirmed-running" }));
  await store.transitionTask({ task_id: confirmed.task.task_id, to: "starting" });
  await store.bindSession({ task_id: confirmed.task.task_id, external_session_id: "sess-confirmed-running" });
  await store.transitionTurn({ turn_id: confirmed.turn.turn_id, to: "dispatching" });
  await store.transitionTurn({ turn_id: confirmed.turn.turn_id, to: "dispatched" });
  const confirmedCancel = await store.transitionTurn({
    turn_id: confirmed.turn.turn_id,
    to: "cancelled",
    patch: { forced_cancel: false, stop_reason: "cancelled" }
  });
  assert.equal(confirmedCancel.task.status, "cancelled");
  assert.equal(confirmedCancel.turn.prompt_delivered, true);
  assert.equal(confirmedCancel.turn.forced_cancel, false);
});

test("writeTurnResult rejects results conflicting with the turn phase and dispatch commit point", async (t) => {
  const store = await openStore({ dataDir: tempDir(t), now: makeClock() });
  t.after(() => store.close());

  const prepared = await store.createTask(makeInput({ bunny_task_id: "task-prepared-result", idempotency_key: "idem-prepared-result" }));
  await store.transitionTask({ task_id: prepared.task.task_id, to: "starting" });
  const preparedCompleted = await expectCode(
    store.writeTurnResult({
      task_id: prepared.task.task_id,
      turn_id: prepared.turn.turn_id,
      result: { status: "completed", stop_reason: "end_turn", prompt_delivered: true }
    }),
    STORE_ERROR_CODES.VALIDATION_FAILED
  );
  assert.match(preparedCompleted.details.errors[0].message, /result_status_incompatible_with_prepared_turn/);
  await expectCode(
    store.writeTurnResult({
      task_id: prepared.task.task_id,
      turn_id: prepared.turn.turn_id,
      result: { status: "cancelled", forced_cancel: false, stop_reason: "cancelled", prompt_delivered: true }
    }),
    STORE_ERROR_CODES.VALIDATION_FAILED
  );
  await expectCode(
    store.writeTurnResult({
      task_id: prepared.task.task_id,
      turn_id: prepared.turn.turn_id,
      result: { status: "unknown", prompt_delivered: "unknown" }
    }),
    STORE_ERROR_CODES.VALIDATION_FAILED
  );
  assert.equal(fs.existsSync(store.paths.resultFile(prepared.turn.turn_id)), false);
  assert.equal(store.getTurn(prepared.turn.turn_id).phase, "prepared");

  await store.bindSession({ task_id: prepared.task.task_id, external_session_id: "sess-prepared-result" });
  await store.transitionTurn({ turn_id: prepared.turn.turn_id, to: "dispatching" });
  const dispatchingFailed = await expectCode(
    store.writeTurnResult({
      task_id: prepared.task.task_id,
      turn_id: prepared.turn.turn_id,
      result: { status: "failed", prompt_delivered: false, error: sampleError() }
    }),
    STORE_ERROR_CODES.VALIDATION_FAILED
  );
  assert.match(dispatchingFailed.details.errors[0].message, /result_status_incompatible_with_dispatching_turn/);
  await expectCode(
    store.writeTurnResult({
      task_id: prepared.task.task_id,
      turn_id: prepared.turn.turn_id,
      result: { status: "completed", stop_reason: "end_turn", prompt_delivered: true }
    }),
    STORE_ERROR_CODES.VALIDATION_FAILED
  );
  assert.equal(fs.existsSync(store.paths.resultFile(prepared.turn.turn_id)), false);
  assert.equal(store.getTurn(prepared.turn.turn_id).phase, "dispatching");

  await store.transitionTurn({ turn_id: prepared.turn.turn_id, to: "dispatched" });
  const dispatchedFailedFalse = await expectCode(
    store.writeTurnResult({
      task_id: prepared.task.task_id,
      turn_id: prepared.turn.turn_id,
      result: { status: "failed", prompt_delivered: false, error: sampleError() }
    }),
    STORE_ERROR_CODES.VALIDATION_FAILED
  );
  assert.match(dispatchedFailedFalse.details.errors[0].message, /dispatched_failure_requires_prompt_delivered_true/);
  await expectCode(
    store.writeTurnResult({
      task_id: prepared.task.task_id,
      turn_id: prepared.turn.turn_id,
      result: { status: "cancelled", forced_cancel: true, stop_reason: "cancelled", prompt_delivered: true }
    }),
    STORE_ERROR_CODES.VALIDATION_FAILED
  );
  assert.equal(fs.existsSync(store.paths.resultFile(prepared.turn.turn_id)), false);

  const okFailed = await store.writeTurnResult({
    task_id: prepared.task.task_id,
    turn_id: prepared.turn.turn_id,
    result: { status: "failed", error: sampleError() }
  });
  assert.equal(okFailed.prompt_delivered, true);
  assert.equal(okFailed.forced_cancel, null);
});

test("recovery ignores result files that conflict with the dispatch commit point", async (t) => {
  async function runCase(setupTurn, conflictingResult, expected) {
    const dir = tempDir(t);
    const store = await openStore({ dataDir: dir, now: makeClock() });
    const ids = await setupTurn(store);
    const resultFile = store.paths.resultFile(ids.turn_id);
    fs.writeFileSync(resultFile, JSON.stringify({
      schemaVersion: 1,
      task_id: ids.task_id,
      turn_id: ids.turn_id,
      finalized_at: "2026-12-19T06:10:00.000Z",
      ...conflictingResult
    }, null, 2) + "\n");
    await store.close();

    const reopened = await openStore({ dataDir: dir, now: makeClock(), recoverOnOpen: false });
    t.after(() => reopened.close());
    const report = await reopened.recoverOnStartup();
    assert.equal(report.changed, true);
    assert.equal(report.ignored_results.length, 1);
    assert.equal(report.ignored_results[0].turn_id, ids.turn_id);
    assert.equal(report.ignored_results[0].reason, expected.ignoreReason);
    const turn = reopened.getTurn(ids.turn_id);
    const task = reopened.getTask(ids.task_id);
    assert.equal(turn.phase, expected.phase);
    assert.equal(turn.prompt_delivered, expected.promptDelivered);
    assert.equal(turn.reason, expected.reason);
    assert.equal(turn.forced_cancel, null);
    assert.equal(task.status, expected.status);
    assert.equal(task.prompt_delivered, expected.promptDelivered);
    assert.equal(task.superseded_by_task_id, null);
    assert.deepEqual(reopened.listTurns(ids.task_id).length, 1);
    // The conflicting file is preserved as evidence and never applied.
    assert.equal(fs.existsSync(resultFile), true);
    assert.equal(JSON.parse(fs.readFileSync(resultFile, "utf8")).status, conflictingResult.status);
  }

  await runCase(
    async (store) => {
      const created = await store.createTask(makeInput({ bunny_task_id: "task-dispatching-result", idempotency_key: "idem-dispatching-result" }));
      await store.transitionTask({ task_id: created.task.task_id, to: "starting" });
      await store.bindSession({ task_id: created.task.task_id, external_session_id: "sess-dispatching-result" });
      await store.transitionTurn({ turn_id: created.turn.turn_id, to: "dispatching" });
      return { task_id: created.task.task_id, turn_id: created.turn.turn_id };
    },
    { status: "failed", prompt_delivered: false, error: sampleError() },
    {
      ignoreReason: "result_status_incompatible_with_dispatching_turn",
      phase: "interrupted",
      promptDelivered: "unknown",
      reason: "conductor_restarted_during_dispatch",
      status: "interrupted"
    }
  );

  await runCase(
    async (store) => {
      const created = await store.createTask(makeInput({ bunny_task_id: "task-dispatched-result", idempotency_key: "idem-dispatched-result" }));
      await store.transitionTask({ task_id: created.task.task_id, to: "starting" });
      await store.bindSession({ task_id: created.task.task_id, external_session_id: "sess-dispatched-result" });
      await store.transitionTurn({ turn_id: created.turn.turn_id, to: "dispatching" });
      await store.transitionTurn({ turn_id: created.turn.turn_id, to: "dispatched" });
      return { task_id: created.task.task_id, turn_id: created.turn.turn_id };
    },
    { status: "failed", prompt_delivered: false, error: sampleError() },
    {
      ignoreReason: "dispatched_failure_requires_prompt_delivered_true",
      phase: "interrupted",
      promptDelivered: "unknown",
      reason: "conductor_restarted_while_running",
      status: "interrupted"
    }
  );

  await runCase(
    async (store) => {
      const created = await store.createTask(makeInput({ bunny_task_id: "task-prepared-result-file", idempotency_key: "idem-prepared-result-file" }));
      await store.transitionTask({ task_id: created.task.task_id, to: "starting" });
      return { task_id: created.task.task_id, turn_id: created.turn.turn_id };
    },
    { status: "completed", stop_reason: "end_turn", prompt_delivered: true },
    {
      ignoreReason: "result_status_incompatible_with_prepared_turn",
      phase: "failed",
      promptDelivered: false,
      reason: "conductor_restarted_before_dispatch",
      status: "failed"
    }
  );

  // The same committed result from a dispatched turn still recovers normally.
  const dir = tempDir(t);
  const store = await openStore({ dataDir: dir, now: makeClock() });
  const created = await store.createTask(makeInput({ bunny_task_id: "task-valid-result-file", idempotency_key: "idem-valid-result-file" }));
  await store.transitionTask({ task_id: created.task.task_id, to: "starting" });
  await store.bindSession({ task_id: created.task.task_id, external_session_id: "sess-valid-result-file" });
  await store.transitionTurn({ turn_id: created.turn.turn_id, to: "dispatching" });
  await store.transitionTurn({ turn_id: created.turn.turn_id, to: "dispatched" });
  await store.writeTurnResult({
    task_id: created.task.task_id,
    turn_id: created.turn.turn_id,
    result: { status: "completed", stop_reason: "end_turn", prompt_delivered: true, outcome: "success" }
  });
  await store.close();
  const reopened = await openStore({ dataDir: dir, now: makeClock(), recoverOnOpen: false });
  t.after(() => reopened.close());
  const report = await reopened.recoverOnStartup();
  assert.deepEqual(report.ignored_results, []);
  assert.equal(reopened.getTurn(created.turn.turn_id).phase, "completed");
  assert.equal(reopened.getTask(created.task.task_id).status, "completed");
});

test("createTask requires request_fingerprint derived from profile, cwd and prompt hash", async (t) => {
  const store = await openStore({ dataDir: tempDir(t), now: makeClock() });
  t.after(() => store.close());
  const input = makeInput({ bunny_task_id: "task-fingerprint", idempotency_key: "idem-fingerprint" });
  const first = await store.createTask(input);
  const fingerprint = computeRequestFingerprint({
    agent_profile_id: input.agent_profile_id,
    cwd: input.cwd,
    prompt_sha256: input.prompt_sha256
  });
  assert.equal(input.request_fingerprint, fingerprint);
  assert.notEqual(
    computeRequestFingerprint({ agent_profile_id: "other-agent", cwd: input.cwd, prompt_sha256: input.prompt_sha256 }),
    fingerprint
  );
  assert.notEqual(
    computeRequestFingerprint({ agent_profile_id: input.agent_profile_id, cwd: "/other/cwd", prompt_sha256: input.prompt_sha256 }),
    fingerprint
  );
  assert.notEqual(
    computeRequestFingerprint({ agent_profile_id: input.agent_profile_id, cwd: input.cwd, prompt_sha256: sha("other") }),
    fingerprint
  );

  for (const changed of [
    { prompt_sha256: sha("changed-prompt") },
    { agent_profile_id: "other-agent" },
    { cwd: "/workspace/other" }
  ]) {
    const error = await expectCode(
      store.createTask({ ...input, ...changed }),
      ERROR_CODES.IDEMPOTENCY_CONFLICT
    );
    assert.equal(error.details.reason, "request_fingerprint_mismatch");
    assert.equal(store.getTask(first.task.task_id).task_id, first.task.task_id);
  }

  const freshUnrelated = await expectCode(
    store.createTask(makeInput({
      bunny_task_id: "task-unrelated-fp",
      idempotency_key: "idem-unrelated-fp",
      request_fingerprint: sha("arbitrary-sha256-value")
    })),
    ERROR_CODES.IDEMPOTENCY_CONFLICT
  );
  assert.equal(freshUnrelated.details.reason, "request_fingerprint_mismatch");
  assert.equal(store.listTasksByBunny("item-1", "task-unrelated-fp").length, 0);

  const sameKeyDifferentPrompt = await expectCode(
    store.createTask(makeInput({
      bunny_task_id: "task-fingerprint",
      idempotency_key: "idem-fingerprint",
      prompt_sha256: sha("changed-prompt")
    })),
    ERROR_CODES.IDEMPOTENCY_CONFLICT
  );
  assert.equal(sameKeyDifferentPrompt.details.existing_task_id, first.task.task_id);

  const replay = await store.createTask(input);
  assert.equal(replay.reused, true);
  assert.equal(replay.task.task_id, first.task.task_id);
  assert.equal(store.getStats().tasks, 1);
});

test("data directory guard resolves symlinks and junctions while allowing safe linked directories", async (t) => {
  const home = tempDir(t, "bac-guard-home-");
  const minimaxDir = path.join(home, ".minimax");
  const internalV2 = path.join(minimaxDir, "v2");
  fs.mkdirSync(internalV2, { recursive: true });
  fs.writeFileSync(path.join(internalV2, "sentinel.txt"), "keep");
  const linkRoot = tempDir(t, "bac-guard-links-");
  const linkType = process.platform === "win32" ? "junction" : "dir";

  const linkToMinimax = path.join(linkRoot, "link-to-minimax");
  fs.symlinkSync(internalV2, linkToMinimax, linkType);
  assert.throws(
    () => assertSafeDataDir(linkToMinimax, { homedir: home, env: {} }),
    (error) => error.code === STORE_ERROR_CODES.INVALID_DATA_DIR
  );
  assert.throws(
    () => assertSafeDataDir(path.join(linkToMinimax, "nested", "store"), { homedir: home, env: {} }),
    (error) => error.code === STORE_ERROR_CODES.INVALID_DATA_DIR
  );
  await expectCode(
    openStore({ dataDir: linkToMinimax, homedir: home, env: {} }),
    STORE_ERROR_CODES.INVALID_DATA_DIR
  );
  await expectCode(
    openStore({ dataDir: path.join(linkToMinimax, "nested-store"), homedir: home, env: {} }),
    STORE_ERROR_CODES.INVALID_DATA_DIR
  );
  assert.equal(fs.existsSync(path.join(internalV2, "store")), false);
  assert.equal(fs.existsSync(path.join(internalV2, "nested-store")), false);
  assert.equal(fs.readFileSync(path.join(internalV2, "sentinel.txt"), "utf8"), "keep");

  const customInternal = tempDir(t, "bac-guard-custom-minimax-");
  fs.mkdirSync(path.join(customInternal, "state"), { recursive: true });
  const linkToCustom = path.join(linkRoot, "link-to-custom-minimax");
  fs.symlinkSync(path.join(customInternal, "state"), linkToCustom, linkType);
  assert.throws(
    () => assertSafeDataDir(linkToCustom, { homedir: home, env: { MINIMAX_DATA_DIR: customInternal } }),
    (error) => error.code === STORE_ERROR_CODES.INVALID_DATA_DIR
  );
  await expectCode(
    openStore({
      dataDir: linkToCustom,
      homedir: home,
      env: { MINIMAX_DATA_DIR: customInternal }
    }),
    STORE_ERROR_CODES.INVALID_DATA_DIR
  );
  assert.equal(fs.existsSync(path.join(customInternal, "state", "store")), false);

  // A symlink/junction pointing to a safe, plugin-owned target remains configurable.
  const safeTarget = tempDir(t, "bac-guard-safe-target-");
  const safeLink = path.join(linkRoot, "link-to-safe");
  fs.symlinkSync(safeTarget, safeLink, linkType);
  const store = await openStore({ dataDir: safeLink, homedir: home, env: {}, now: makeClock() });
  assert.equal(store.dataDir, path.resolve(safeLink));
  const created = await store.createTask(makeInput());
  assert.equal(store.getTask(created.task.task_id).task_id, created.task.task_id);
  await store.close();
  assert.equal(fs.existsSync(path.join(safeTarget, "store", "state.json")), true);
  assert.equal(fs.existsSync(path.join(internalV2, "store", "state.json")), false);
});

test("Windows rename retries transient EPERM/EACCES/EBUSY errors with bounded backoff", async () => {
  let calls = 0;
  const result = await renameWithRetry(async () => {
    calls += 1;
    if (calls < 3) {
      const error = new Error("transient");
      error.code = calls === 1 ? "EPERM" : "EACCES";
      throw error;
    }
    return "renamed";
  }, { platform: "win32", retryDelaysMs: [0, 0, 0] });
  assert.equal(result, "renamed");
  assert.equal(calls, 3);

  let busyCalls = 0;
  await assert.rejects(
    renameWithRetry(async () => {
      busyCalls += 1;
      const error = new Error("busy");
      error.code = "EBUSY";
      throw error;
    }, { platform: "win32", retryDelaysMs: [0, 0] }),
    (error) => error.code === "EBUSY"
  );
  assert.equal(busyCalls, 3);

  let nonTransientCalls = 0;
  await assert.rejects(
    renameWithRetry(async () => {
      nonTransientCalls += 1;
      const error = new Error("missing");
      error.code = "ENOENT";
      throw error;
    }, { platform: "win32", retryDelaysMs: [0, 0] }),
    (error) => error.code === "ENOENT"
  );
  assert.equal(nonTransientCalls, 1);

  let nonWindowsCalls = 0;
  await assert.rejects(
    renameWithRetry(async () => {
      nonWindowsCalls += 1;
      const error = new Error("perm");
      error.code = "EPERM";
      throw error;
    }, { platform: "linux", retryDelaysMs: [0, 0] }),
    (error) => error.code === "EPERM"
  );
  assert.equal(nonWindowsCalls, 1);
});

test("a fresh malformed owner lock is reclaimed without waiting for a freshness window", async (t) => {
  const dir = tempDir(t);
  const lockPath = path.join(dir, ".owner.lock");
  fs.writeFileSync(lockPath, "{");
  const started = Date.now();
  const lock = await acquireOwnerLock(lockPath, { timeoutMs: 400, pollMs: 10 });
  assert.ok(Date.now() - started < 350);
  assert.equal(lock.owner.pid, process.pid);
  assert.equal(JSON.parse(fs.readFileSync(lockPath, "utf8")).pid, process.pid);
  await lock.release();
  assert.equal(fs.existsSync(lockPath), false);

  fs.writeFileSync(lockPath, "");
  const store = await openStore({ dataDir: dir, lockTimeoutMs: 400 });
  assert.equal(store.getStats().schemaVersion, 1);
  await store.close();
});

test("trailing event repair drops at most one invalid line and reports deeper corruption", async (t) => {
  const dir = tempDir(t);
  const store = await openStore({ dataDir: dir, now: makeClock() });
  t.after(() => store.close());
  const created = await store.createTask(makeInput({ bunny_task_id: "task-corrupt-events", idempotency_key: "idem-corrupt-events" }));
  const file = store.paths.eventsFile(created.task.task_id);

  const corrupt = [
    JSON.stringify({ seq: 1, type: "valid" }),
    "first-bad-line",
    "second-bad-line"
  ].join("\n") + "\n";
  fs.writeFileSync(file, corrupt);
  const before = store.getTask(created.task.task_id);
  await expectCode(store.recoverOnStartup(), STORE_ERROR_CODES.CORRUPT);
  assert.equal(fs.readFileSync(file, "utf8"), corrupt);
  assert.deepEqual(store.getTask(created.task.task_id), before);

  const oneTail = [
    JSON.stringify({ seq: 1, type: "valid" }),
    JSON.stringify({ seq: 2, type: "valid" }),
    "partial-tail"
  ].join("\n");
  fs.writeFileSync(file, oneTail);
  const report = await store.recoverOnStartup();
  assert.equal(report.discarded_incomplete_event_lines, 1);
  const lines = fs.readFileSync(file, "utf8").trim().split(/\r?\n/);
  assert.equal(lines.length, 2);
  assert.deepEqual(lines.map((line) => JSON.parse(line).seq), [1, 2]);
});

test("event retention rewrite stays ordered with superseded task cleanup", async (t) => {
  const dir = tempDir(t);
  const store = await openStore({ dataDir: dir, now: makeClock() });
  t.after(() => store.close());
  const input = makeInput({ bunny_task_id: "task-retention-order", idempotency_key: "idem-retention-order" });
  const oldTask = await store.createTask(input);
  await store.transitionTask({ task_id: oldTask.task.task_id, to: "starting" });
  await store.transitionTurn({ turn_id: oldTask.turn.turn_id, to: "failed", patch: { error: sampleError({ code: "spawn_failed" }) } });
  const current = await store.createTask(input);
  assert.equal(current.reattempt, true);
  const eventFile = store.paths.eventsFile(oldTask.task.task_id);
  fs.writeFileSync(eventFile, Array.from({ length: 6 }, (_, index) =>
    JSON.stringify({ seq: index + 1, type: "test_event", payload: { index: index + 1 } })
  ).join("\n") + "\n");
  await store.setRetentionPolicy({ max_events_per_task: 2, superseded_task_retention_ms: 0 });

  const [retentionResult, purgeResult] = await Promise.all([
    store.applyEventRetention(oldTask.task.task_id),
    store.purgeSupersededTasks({ now: "2026-12-19T07:00:00.000Z" })
  ]);
  assert.equal(retentionResult.trimmed, 0);
  assert.equal(retentionResult.kept, 2);
  assert.deepEqual(purgeResult.removed_task_ids, [oldTask.task.task_id]);
  assert.equal(store.getTask(oldTask.task.task_id), null);
  assert.equal(fs.existsSync(eventFile), false);
  assert.ok(store.getTask(current.task.task_id));
  const indexKey = createIndexKey(input.bunny_item_id, input.bunny_task_id, input.idempotency_key);
  assert.equal(store.lookupCreateIdempotency({
    bunny_item_id: input.bunny_item_id,
    bunny_task_id: input.bunny_task_id,
    idempotency_key: input.idempotency_key
  }).task_id, current.task.task_id);
  assert.ok(indexKey.length > 0);
});

test("API-written results with compact error objects recover across repeated restarts without store_corrupt", async (t) => {
  const compactError = { code: "agent_error", message: "boom" };
  const normalizedError = { code: "agent_error", message: "boom", retryable: false, details: {} };
  const spawnError = { code: "spawn_failed", message: "no spawn" };
  const normalizedSpawnError = { code: "spawn_failed", message: "no spawn", retryable: false, details: {} };

  // dispatched + failed crash window
  const dirDispatched = tempDir(t);
  const storeA = await openStore({ dataDir: dirDispatched, now: makeClock() });
  const dispatched = await storeA.createTask(makeInput({ bunny_task_id: "task-compact-dispatched", idempotency_key: "idem-compact-dispatched" }));
  await storeA.transitionTask({ task_id: dispatched.task.task_id, to: "starting" });
  await storeA.bindSession({ task_id: dispatched.task.task_id, external_session_id: "sess-compact-dispatched" });
  await storeA.transitionTurn({ turn_id: dispatched.turn.turn_id, to: "dispatching" });
  await storeA.transitionTurn({ turn_id: dispatched.turn.turn_id, to: "dispatched" });
  const writtenA = await storeA.writeTurnResult({
    task_id: dispatched.task.task_id,
    turn_id: dispatched.turn.turn_id,
    result: { status: "failed", error: compactError }
  });
  assert.deepEqual(writtenA.error, normalizedError);
  assert.equal(writtenA.prompt_delivered, true);
  const storedA = JSON.parse(fs.readFileSync(storeA.paths.resultFile(dispatched.turn.turn_id), "utf8"));
  assert.deepEqual(storedA.error, normalizedError);
  await storeA.close();

  const inspectA = await openStore({ dataDir: dirDispatched, now: makeClock(), recoverOnOpen: false });
  const reportA = await inspectA.recoverOnStartup();
  assert.deepEqual(reportA.ignored_results, []);
  assert.equal(reportA.recovered.find((entry) => entry.turn_id === dispatched.turn.turn_id).action, "recovered_from_result");
  assert.equal(inspectA.getTurn(dispatched.turn.turn_id).phase, "failed");
  assert.equal(inspectA.getTurn(dispatched.turn.turn_id).prompt_delivered, true);
  assert.deepEqual(inspectA.getTurn(dispatched.turn.turn_id).error, normalizedError);
  assert.equal(inspectA.getTask(dispatched.task.task_id).status, "failed");
  assert.deepEqual(inspectA.getTask(dispatched.task.task_id).last_error, normalizedError);
  assert.deepEqual(inspectA.readTurnResult(dispatched.turn.turn_id).error, normalizedError);
  await inspectA.close();
  for (let restart = 0; restart < 2; restart += 1) {
    const reopened = await openStore({ dataDir: dirDispatched, now: makeClock() });
    assert.equal(reopened.getTurn(dispatched.turn.turn_id).phase, "failed");
    assert.equal(reopened.getTask(dispatched.task.task_id).status, "failed");
    await reopened.close();
  }

  // prepared + failed crash window
  const dirPrepared = tempDir(t);
  const storeB = await openStore({ dataDir: dirPrepared, now: makeClock() });
  const prepared = await storeB.createTask(makeInput({ bunny_task_id: "task-compact-prepared", idempotency_key: "idem-compact-prepared" }));
  await storeB.transitionTask({ task_id: prepared.task.task_id, to: "starting" });
  const writtenB = await storeB.writeTurnResult({
    task_id: prepared.task.task_id,
    turn_id: prepared.turn.turn_id,
    result: { status: "failed", error: spawnError }
  });
  assert.deepEqual(writtenB.error, normalizedSpawnError);
  assert.equal(writtenB.prompt_delivered, false);
  assert.equal(writtenB.forced_cancel, null);
  const storedB = JSON.parse(fs.readFileSync(storeB.paths.resultFile(prepared.turn.turn_id), "utf8"));
  assert.deepEqual(storedB.error, normalizedSpawnError);
  await storeB.close();

  const inspectB = await openStore({ dataDir: dirPrepared, now: makeClock(), recoverOnOpen: false });
  const reportB = await inspectB.recoverOnStartup();
  assert.deepEqual(reportB.ignored_results, []);
  assert.equal(reportB.recovered.find((entry) => entry.turn_id === prepared.turn.turn_id).action, "recovered_from_result");
  assert.equal(inspectB.getTurn(prepared.turn.turn_id).phase, "failed");
  assert.equal(inspectB.getTurn(prepared.turn.turn_id).prompt_delivered, false);
  assert.deepEqual(inspectB.getTurn(prepared.turn.turn_id).error, normalizedSpawnError);
  assert.equal(inspectB.getTask(prepared.task.task_id).status, "failed");
  assert.equal(inspectB.getTask(prepared.task.task_id).prompt_delivered, false);
  assert.deepEqual(inspectB.getTask(prepared.task.task_id).last_error, normalizedSpawnError);
  await inspectB.close();
  for (let restart = 0; restart < 2; restart += 1) {
    const reopened = await openStore({ dataDir: dirPrepared, now: makeClock() });
    assert.equal(reopened.getTurn(prepared.turn.turn_id).phase, "failed");
    assert.equal(reopened.getTask(prepared.task.task_id).status, "failed");
    await reopened.close();
  }

  // hand-planted result file with a compact error object is normalized during recovery as well
  const dirHandPlanted = tempDir(t);
  const storeC = await openStore({ dataDir: dirHandPlanted, now: makeClock() });
  const handPlanted = await storeC.createTask(makeInput({ bunny_task_id: "task-compact-hand", idempotency_key: "idem-compact-hand" }));
  await storeC.transitionTask({ task_id: handPlanted.task.task_id, to: "starting" });
  await storeC.bindSession({ task_id: handPlanted.task.task_id, external_session_id: "sess-compact-hand" });
  await storeC.transitionTurn({ turn_id: handPlanted.turn.turn_id, to: "dispatching" });
  await storeC.transitionTurn({ turn_id: handPlanted.turn.turn_id, to: "dispatched" });
  fs.writeFileSync(storeC.paths.resultFile(handPlanted.turn.turn_id), JSON.stringify({
    schemaVersion: 1,
    task_id: handPlanted.task.task_id,
    turn_id: handPlanted.turn.turn_id,
    status: "failed",
    error: compactError,
    finalized_at: "2026-12-19T06:10:00.000Z"
  }, null, 2) + "\n");
  await storeC.close();
  const reopenedC = await openStore({ dataDir: dirHandPlanted, now: makeClock(), recoverOnOpen: false });
  const reportC = await reopenedC.recoverOnStartup();
  assert.deepEqual(reportC.ignored_results, []);
  assert.equal(reopenedC.getTurn(handPlanted.turn.turn_id).phase, "failed");
  assert.deepEqual(reopenedC.getTurn(handPlanted.turn.turn_id).error, normalizedError);
  assert.deepEqual(reopenedC.getTask(handPlanted.task.task_id).last_error, normalizedError);
  await reopenedC.close();
  const restartedC = await openStore({ dataDir: dirHandPlanted, now: makeClock() });
  assert.equal(restartedC.getTask(handPlanted.task.task_id).status, "failed");
  await restartedC.close();
});

test("result compatibility enforces task status for prepared and dispatched turns", async (t) => {
  const store = await openStore({ dataDir: tempDir(t), now: makeClock() });
  t.after(() => store.close());

  // API write rejection: cancelling + prepared cannot accept a failed result
  const cancelling = await store.createTask(makeInput({ bunny_task_id: "task-api-cancelling-prepared", idempotency_key: "idem-api-cancelling-prepared" }));
  await store.transitionTask({ task_id: cancelling.task.task_id, to: "starting" });
  await store.bindSession({ task_id: cancelling.task.task_id, external_session_id: "sess-api-cancelling-prepared" });
  await store.transitionTask({ task_id: cancelling.task.task_id, to: "cancelling" });
  const cancellingFailed = await expectCode(
    store.writeTurnResult({
      task_id: cancelling.task.task_id,
      turn_id: cancelling.turn.turn_id,
      result: { status: "failed", error: sampleError({ code: "spawn_failed", message: "late failure" }) }
    }),
    STORE_ERROR_CODES.VALIDATION_FAILED
  );
  assert.match(cancellingFailed.details.errors[0].message, /prepared_failed_incompatible_with_task_status/);
  assert.equal(fs.existsSync(store.paths.resultFile(cancelling.turn.turn_id)), false);
  assert.equal(store.getTurn(cancelling.turn.turn_id).phase, "prepared");
  assert.equal(store.getTask(cancelling.task.task_id).status, "cancelling");

  // API write rejection: starting/created + prepared cannot accept a pre-dispatch cancelled result
  const starting = await store.createTask(makeInput({ bunny_task_id: "task-api-starting-prepared", idempotency_key: "idem-api-starting-prepared" }));
  await store.transitionTask({ task_id: starting.task.task_id, to: "starting" });
  const startingCancelled = await expectCode(
    store.writeTurnResult({
      task_id: starting.task.task_id,
      turn_id: starting.turn.turn_id,
      result: { status: "cancelled", forced_cancel: true, prompt_delivered: false, stop_reason: null }
    }),
    STORE_ERROR_CODES.VALIDATION_FAILED
  );
  assert.match(startingCancelled.details.errors[0].message, /prepared_cancelled_requires_cancelling_task/);
  assert.equal(fs.existsSync(store.paths.resultFile(starting.turn.turn_id)), false);

  // API write rejection: running + dispatched cannot accept forced_cancel=true
  const running = await store.createTask(makeInput({ bunny_task_id: "task-api-running-dispatched", idempotency_key: "idem-api-running-dispatched" }));
  await store.transitionTask({ task_id: running.task.task_id, to: "starting" });
  await store.bindSession({ task_id: running.task.task_id, external_session_id: "sess-api-running-dispatched" });
  await store.transitionTurn({ turn_id: running.turn.turn_id, to: "dispatching" });
  await store.transitionTurn({ turn_id: running.turn.turn_id, to: "dispatched" });
  const forcedCancelRejected = await expectCode(
    store.writeTurnResult({
      task_id: running.task.task_id,
      turn_id: running.turn.turn_id,
      result: { status: "cancelled", forced_cancel: true, prompt_delivered: "unknown", stop_reason: null }
    }),
    STORE_ERROR_CODES.VALIDATION_FAILED
  );
  assert.match(forcedCancelRejected.details.errors[0].message, /dispatched_forced_cancel_requires_cancelling_task/);
  assert.equal(fs.existsSync(store.paths.resultFile(running.turn.turn_id)), false);
  assert.equal(store.getTask(running.task.task_id).status, "running");
  assert.equal(store.getTurn(running.turn.turn_id).phase, "dispatched");

  // Legal agent-confirmed cancellation while running stays accepted
  const confirmed = await store.createTask(makeInput({ bunny_task_id: "task-api-confirmed-running", idempotency_key: "idem-api-confirmed-running" }));
  await store.transitionTask({ task_id: confirmed.task.task_id, to: "starting" });
  await store.bindSession({ task_id: confirmed.task.task_id, external_session_id: "sess-api-confirmed-running" });
  await store.transitionTurn({ turn_id: confirmed.turn.turn_id, to: "dispatching" });
  await store.transitionTurn({ turn_id: confirmed.turn.turn_id, to: "dispatched" });
  const confirmedResult = await store.writeTurnResult({
    task_id: confirmed.task.task_id,
    turn_id: confirmed.turn.turn_id,
    result: { status: "cancelled", forced_cancel: false, prompt_delivered: true, stop_reason: "cancelled" }
  });
  assert.equal(confirmedResult.forced_cancel, false);
  assert.equal(confirmedResult.prompt_delivered, true);

  // Hand-planted cancelling + prepared failed result is ignored and normal recovery restores pre-dispatch cancellation.
  const dirCancel = tempDir(t);
  const cancelStore = await openStore({ dataDir: dirCancel, now: makeClock() });
  const cancellingTask = await cancelStore.createTask(makeInput({ bunny_task_id: "task-hand-cancelling-prepared", idempotency_key: "idem-hand-cancelling-prepared" }));
  await cancelStore.transitionTask({ task_id: cancellingTask.task.task_id, to: "starting" });
  await cancelStore.bindSession({ task_id: cancellingTask.task.task_id, external_session_id: "sess-hand-cancelling-prepared" });
  await cancelStore.transitionTask({ task_id: cancellingTask.task.task_id, to: "cancelling" });
  fs.writeFileSync(cancelStore.paths.resultFile(cancellingTask.turn.turn_id), JSON.stringify({
    schemaVersion: 1,
    task_id: cancellingTask.task.task_id,
    turn_id: cancellingTask.turn.turn_id,
    status: "failed",
    error: sampleError({ code: "spawn_failed", message: "late failure" }),
    finalized_at: "2026-12-19T06:10:00.000Z"
  }, null, 2) + "\n");
  await cancelStore.close();
  const cancelReopened = await openStore({ dataDir: dirCancel, now: makeClock(), recoverOnOpen: false });
  t.after(() => cancelReopened.close());
  const cancelReport = await cancelReopened.recoverOnStartup();
  assert.equal(cancelReport.ignored_results.length, 1);
  assert.equal(cancelReport.ignored_results[0].reason, "prepared_failed_incompatible_with_task_status");
  const cancelAction = cancelReport.recovered.find((entry) => entry.turn_id === cancellingTask.turn.turn_id);
  assert.equal(cancelAction.action, "recovered_pre_dispatch_cancel");
  assert.equal(cancelAction.status, "cancelled");
  assert.equal(cancelAction.reason, "conductor_restarted_during_cancel");
  const cancelledTurn = cancelReopened.getTurn(cancellingTask.turn.turn_id);
  const cancelledTask = cancelReopened.getTask(cancellingTask.task.task_id);
  assert.equal(cancelledTurn.phase, "cancelled");
  assert.equal(cancelledTurn.forced_cancel, true);
  assert.equal(cancelledTurn.prompt_delivered, false);
  assert.equal(cancelledTurn.stop_reason, null);
  assert.equal(cancelledTurn.error, null);
  assert.equal(cancelledTask.status, "cancelled");
  assert.equal(cancelledTask.prompt_delivered, false);
  assert.ok(cancelReopened.getBinding(cancellingTask.task.task_id));
  const follow = await cancelReopened.followUp({
    task_id: cancellingTask.task.task_id,
    idempotency_key: "follow-after-cancelled-recovery",
    prompt_sha256: sha("follow-after-cancelled-recovery"),
    prompt_bytes: 5,
    prompt_summary: "next"
  });
  assert.equal(follow.reused, false);
  assert.equal(follow.turn.seq, 2);

  // Hand-planted starting + prepared cancelled result is ignored; normal recovery fails the task before dispatch.
  const dirStarting = tempDir(t);
  const startingStore = await openStore({ dataDir: dirStarting, now: makeClock() });
  const startingTask = await startingStore.createTask(makeInput({ bunny_task_id: "task-hand-starting-prepared", idempotency_key: "idem-hand-starting-prepared" }));
  await startingStore.transitionTask({ task_id: startingTask.task.task_id, to: "starting" });
  fs.writeFileSync(startingStore.paths.resultFile(startingTask.turn.turn_id), JSON.stringify({
    schemaVersion: 1,
    task_id: startingTask.task.task_id,
    turn_id: startingTask.turn.turn_id,
    status: "cancelled",
    forced_cancel: true,
    prompt_delivered: false,
    stop_reason: null,
    finalized_at: "2026-12-19T06:10:00.000Z"
  }, null, 2) + "\n");
  await startingStore.close();
  const startingReopened = await openStore({ dataDir: dirStarting, now: makeClock(), recoverOnOpen: false });
  t.after(() => startingReopened.close());
  const startingReport = await startingReopened.recoverOnStartup();
  assert.equal(startingReport.ignored_results.length, 1);
  assert.equal(startingReport.ignored_results[0].reason, "prepared_cancelled_requires_cancelling_task");
  assert.equal(startingReopened.getTurn(startingTask.turn.turn_id).phase, "failed");
  assert.equal(startingReopened.getTurn(startingTask.turn.turn_id).prompt_delivered, false);
  assert.equal(startingReopened.getTurn(startingTask.turn.turn_id).forced_cancel, null);
  assert.equal(startingReopened.getTurn(startingTask.turn.turn_id).reason, "conductor_restarted_before_dispatch");
  assert.equal(startingReopened.getTask(startingTask.task.task_id).status, "failed");

  // Hand-planted running + dispatched forced-cancel result is ignored; normal recovery converges to interrupted.
  const dirRunning = tempDir(t);
  const runningStore = await openStore({ dataDir: dirRunning, now: makeClock() });
  const runningTask = await runningStore.createTask(makeInput({ bunny_task_id: "task-hand-running-dispatched", idempotency_key: "idem-hand-running-dispatched" }));
  await runningStore.transitionTask({ task_id: runningTask.task.task_id, to: "starting" });
  await runningStore.bindSession({ task_id: runningTask.task.task_id, external_session_id: "sess-hand-running-dispatched" });
  await runningStore.transitionTurn({ turn_id: runningTask.turn.turn_id, to: "dispatching" });
  await runningStore.transitionTurn({ turn_id: runningTask.turn.turn_id, to: "dispatched" });
  fs.writeFileSync(runningStore.paths.resultFile(runningTask.turn.turn_id), JSON.stringify({
    schemaVersion: 1,
    task_id: runningTask.task.task_id,
    turn_id: runningTask.turn.turn_id,
    status: "cancelled",
    forced_cancel: true,
    prompt_delivered: "unknown",
    stop_reason: null,
    finalized_at: "2026-12-19T06:10:00.000Z"
  }, null, 2) + "\n");
  await runningStore.close();
  const runningReopened = await openStore({ dataDir: dirRunning, now: makeClock(), recoverOnOpen: false });
  t.after(() => runningReopened.close());
  const runningReport = await runningReopened.recoverOnStartup();
  assert.equal(runningReport.ignored_results.length, 1);
  assert.equal(runningReport.ignored_results[0].reason, "dispatched_forced_cancel_requires_cancelling_task");
  assert.equal(runningReopened.getTurn(runningTask.turn.turn_id).phase, "interrupted");
  assert.equal(runningReopened.getTurn(runningTask.turn.turn_id).prompt_delivered, "unknown");
  assert.equal(runningReopened.getTurn(runningTask.turn.turn_id).reason, "conductor_restarted_while_running");
  assert.equal(runningReopened.getTask(runningTask.task.task_id).status, "interrupted");

  // Legal cancelling + dispatched forced-cancel result written through the API is still recovered.
  const dirForced = tempDir(t);
  const forcedStore = await openStore({ dataDir: dirForced, now: makeClock() });
  const forcedTask = await forcedStore.createTask(makeInput({ bunny_task_id: "task-legal-cancelling-dispatched", idempotency_key: "idem-legal-cancelling-dispatched" }));
  await forcedStore.transitionTask({ task_id: forcedTask.task.task_id, to: "starting" });
  await forcedStore.bindSession({ task_id: forcedTask.task.task_id, external_session_id: "sess-legal-cancelling-dispatched" });
  await forcedStore.transitionTurn({ turn_id: forcedTask.turn.turn_id, to: "dispatching" });
  await forcedStore.transitionTurn({ turn_id: forcedTask.turn.turn_id, to: "dispatched" });
  await forcedStore.transitionTask({ task_id: forcedTask.task.task_id, to: "cancelling" });
  const forcedWritten = await forcedStore.writeTurnResult({
    task_id: forcedTask.task.task_id,
    turn_id: forcedTask.turn.turn_id,
    result: { status: "cancelled", forced_cancel: true, prompt_delivered: "unknown", stop_reason: null }
  });
  assert.equal(forcedWritten.forced_cancel, true);
  assert.equal(forcedWritten.prompt_delivered, "unknown");
  await forcedStore.close();
  const forcedReopened = await openStore({ dataDir: dirForced, now: makeClock(), recoverOnOpen: false });
  t.after(() => forcedReopened.close());
  const forcedReport = await forcedReopened.recoverOnStartup();
  assert.deepEqual(forcedReport.ignored_results, []);
  assert.equal(forcedReopened.getTurn(forcedTask.turn.turn_id).phase, "cancelled");
  assert.equal(forcedReopened.getTurn(forcedTask.turn.turn_id).forced_cancel, true);
  assert.equal(forcedReopened.getTurn(forcedTask.turn.turn_id).prompt_delivered, "unknown");
  assert.equal(forcedReopened.getTask(forcedTask.task.task_id).status, "cancelled");
});

test("result outcome and reason types and lengths share the schema boundary", async (t) => {
  const store = await openStore({ dataDir: tempDir(t), now: makeClock() });
  t.after(() => store.close());
  const created = await store.createTask(makeInput({ bunny_task_id: "task-result-schema", idempotency_key: "idem-result-schema" }));
  await store.transitionTask({ task_id: created.task.task_id, to: "starting" });
  await store.bindSession({ task_id: created.task.task_id, external_session_id: "sess-result-schema" });
  await store.transitionTurn({ turn_id: created.turn.turn_id, to: "dispatching" });
  await store.transitionTurn({ turn_id: created.turn.turn_id, to: "dispatched" });

  for (const [field, badValue] of [
    ["outcome", "x".repeat(257)],
    ["outcome", "line\nbreak"],
    ["outcome", 7],
    ["reason", "x".repeat(513)],
    ["reason", "tab\there"],
    ["reason", false]
  ]) {
    const error = await expectCode(
      store.writeTurnResult({
        task_id: created.task.task_id,
        turn_id: created.turn.turn_id,
        result: { status: "completed", stop_reason: "end_turn", prompt_delivered: true, [field]: badValue }
      }),
      STORE_ERROR_CODES.VALIDATION_FAILED
    );
    assert.equal(error.details.errors[0].path, `$.result.${field}`);
  }
  assert.equal(fs.existsSync(store.paths.resultFile(created.turn.turn_id)), false);

  const transitionError = await expectCode(
    store.transitionTurn({
      turn_id: created.turn.turn_id,
      to: "completed",
      patch: { stop_reason: "end_turn", outcome: "x".repeat(257) }
    }),
    STORE_ERROR_CODES.VALIDATION_FAILED
  );
  assert.equal(transitionError.details.errors[0].path, "$.patch.outcome");
  assert.equal(store.getTurn(created.turn.turn_id).phase, "dispatched");

  const maxLengthsAccepted = await store.writeTurnResult({
    task_id: created.task.task_id,
    turn_id: created.turn.turn_id,
    result: {
      status: "completed",
      stop_reason: "end_turn",
      prompt_delivered: true,
      outcome: "o".repeat(256),
      reason: "r".repeat(512)
    }
  });
  assert.equal(maxLengthsAccepted.outcome.length, 256);
  assert.equal(maxLengthsAccepted.reason.length, 512);

  // Hand-planted result files with invalid outcome/reason are ignored during recovery, then normal recovery applies.
  const dir = tempDir(t);
  const handStore = await openStore({ dataDir: dir, now: makeClock() });
  const hand = await handStore.createTask(makeInput({ bunny_task_id: "task-hand-result-schema", idempotency_key: "idem-hand-result-schema" }));
  await handStore.transitionTask({ task_id: hand.task.task_id, to: "starting" });
  await handStore.bindSession({ task_id: hand.task.task_id, external_session_id: "sess-hand-result-schema" });
  await handStore.transitionTurn({ turn_id: hand.turn.turn_id, to: "dispatching" });
  await handStore.transitionTurn({ turn_id: hand.turn.turn_id, to: "dispatched" });
  fs.writeFileSync(handStore.paths.resultFile(hand.turn.turn_id), JSON.stringify({
    schemaVersion: 1,
    task_id: hand.task.task_id,
    turn_id: hand.turn.turn_id,
    status: "completed",
    stop_reason: "end_turn",
    prompt_delivered: true,
    outcome: "x".repeat(300),
    reason: "bad\nreason",
    finalized_at: "2026-12-19T06:10:00.000Z"
  }, null, 2) + "\n");
  await handStore.close();
  const handReopened = await openStore({ dataDir: dir, now: makeClock(), recoverOnOpen: false });
  t.after(() => handReopened.close());
  const report = await handReopened.recoverOnStartup();
  assert.equal(report.ignored_results.length, 1);
  assert.equal(report.ignored_results[0].reason, "invalid_result_outcome");
  assert.equal(handReopened.getTurn(hand.turn.turn_id).phase, "interrupted");
  assert.equal(handReopened.getTurn(hand.turn.turn_id).prompt_delivered, "unknown");
  assert.equal(handReopened.getTask(hand.task.task_id).status, "interrupted");
});
