import { simulateRestart } from "./fixtures/departed-owner.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ERROR_CODES } from "../src/errors.mjs";
import { STORE_ERROR_CODES, computeRequestFingerprint, openStore } from "../src/store.mjs";

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bac-store-result-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function promptSha(seed) {
  return seed.repeat(64).slice(0, 64);
}

function makeInput({ taskSuffix = "1", cwd = "/workspace/project" } = {}) {
  const prompt_sha256 = promptSha("b");
  return {
    bunny_item_id: "item-result-" + taskSuffix,
    bunny_task_id: "task-result-" + taskSuffix,
    agent_profile_id: "example-agent",
    cwd,
    idempotency_key: "idem-result-" + taskSuffix,
    request_fingerprint: computeRequestFingerprint({
      agent_profile_id: "example-agent",
      cwd,
      prompt_sha256
    }),
    prompt_sha256,
    prompt_bytes: 12,
    prompt_summary: "prompt"
  };
}

function makeCompletedResult(created, outputText = "final output") {
  return {
    task_id: created.task.task_id,
    turn_id: created.turn.turn_id,
    status: "completed",
    outcome: "completed",
    stop_reason: "end_turn",
    prompt_delivered: true,
    forced_cancel: null,
    reason: null,
    output_text: outputText,
    output_chars: Array.from(outputText).length,
    output_truncated: false,
    tool_calls: [],
    tool_calls_truncated: false,
    usage: null,
    duration_ms: 12,
    started_at: created.turn.started_at,
    finished_at: "2026-12-19T00:00:12.000Z",
    finalized_at: "2026-12-19T00:00:12.000Z",
    diagnostics: {
      phase: null,
      error_class: null,
      error_code: null,
      error_message: null,
      retry_safe: false,
      prompt_delivered: true,
      uncertain: false,
      reason: null,
      forced_cancel: null,
      exit_code: null,
      signal: null,
      stderr_summary: null,
      cancel_diagnostics: null,
      acp_error: null
    },
    error: null
  };
}

function readDiskTask(store, taskId) {
  return JSON.parse(fs.readFileSync(store.paths.taskFile(taskId), "utf8"));
}

async function dispatchedTurn(store, input = makeInput()) {
  const created = await store.createTask(input);
  await store.transitionTask({ task_id: created.task.task_id, to: "starting" });
  await store.bindSession({ task_id: created.task.task_id, external_session_id: "sess-result-" + created.task.task_id });
  await store.transitionTurn({ task_id: created.task.task_id, turn_id: created.turn.turn_id, to: "dispatching" });
  await store.transitionTurn({ task_id: created.task.task_id, turn_id: created.turn.turn_id, to: "dispatched" });
  return created;
}

async function completedTask(store, input = makeInput()) {
  const created = await dispatchedTurn(store, input);
  await store.transitionTurn(
    { task_id: created.task.task_id, turn_id: created.turn.turn_id, to: "completed", patch: { stop_reason: "end_turn" } },
    { result: makeCompletedResult(created) }
  );
  return created;
}

async function expectIoFailure(action) {
  const originalRename = fs.renameSync;
  let triggered = false;
  fs.renameSync = (...args) => {
    if (!triggered) {
      triggered = true;
      const error = new Error("injected EPERM");
      error.code = "EPERM";
      throw error;
    }
    return originalRename(...args);
  };
  let caught = null;
  try {
    await action();
  } catch (error) {
    caught = error;
  } finally {
    fs.renameSync = originalRename;
  }
  assert.ok(caught, "expected store_io_error");
  assert.equal(caught.code, STORE_ERROR_CODES.IO);
  assert.equal(triggered, true, "failure was not injected into renameSync");
}

test("transitionTurn with result validates compatibility before committing and final results are immutable", async (t) => {
  const dir = tempDir(t);
  const store = await openStore({ dataDir: dir });
  try {
    const created = await dispatchedTurn(store);
    const taskId = created.task.task_id;
    const turnId = created.turn.turn_id;
    const beforeDisk = readDiskTask(store, taskId);

    await assert.rejects(
      store.transitionTurn({
        task_id: taskId,
        turn_id: turnId,
        to: "completed",
        patch: { stop_reason: "end_turn" }
      }, {
        result: {
          status: "completed",
          stop_reason: "end_turn",
          prompt_delivered: false,
          output_text: "must not be written"
        }
      }),
      (error) => error.code === STORE_ERROR_CODES.VALIDATION_FAILED
    );
    assert.equal(store.getTurn(turnId).phase, "dispatched");
    assert.equal(store.getTask(taskId).status, "running");
    assert.equal(store.readTurnResult(turnId), null);
    assert.deepEqual(readDiskTask(store, taskId), beforeDisk);

    const transitioned = await store.transitionTurn({
      task_id: taskId,
      turn_id: turnId,
      to: "completed",
      patch: { stop_reason: "end_turn" }
    }, { result: makeCompletedResult(created, "final output") });
    assert.equal(transitioned.task.status, "completed");
    assert.equal(transitioned.turn.phase, "completed");
    assert.equal(transitioned.result.status, "completed");
    assert.equal(transitioned.result.output_text, "final output");
    assert.deepEqual(store.readTurnResult(turnId), transitioned.result);
    const persisted = readDiskTask(store, taskId);
    assert.equal(persisted.lifecycle_state, "completed");
    assert.equal(persisted.turns[0].state, "completed");
    assert.equal(persisted.turns[0].output_text, "final output");

    await assert.rejects(
      store.writeTurnResult({
        task_id: taskId,
        turn_id: turnId,
        result: { status: "completed", stop_reason: "end_turn", output_text: "rewrite" }
      }),
      (error) => error.code === STORE_ERROR_CODES.RESULT_IMMUTABLE
    );
    const ensured = await store.ensureTurnResult({
      task_id: taskId,
      turn_id: turnId,
      result: { status: "completed", stop_reason: "end_turn", output_text: "rewrite" }
    });
    assert.deepEqual(ensured, transitioned.result);
    assert.equal(readDiskTask(store, taskId).turns[0].output_text, "final output");
  } finally {
    await store.close();
  }
});

test("ensureTurnResult fills a missing result for an already terminal turn and is idempotent", async (t) => {
  const dir = tempDir(t);
  const store = await openStore({ dataDir: dir });
  try {
    const created = await dispatchedTurn(store);
    const taskId = created.task.task_id;
    const turnId = created.turn.turn_id;
    await store.transitionTurn({
      task_id: taskId,
      turn_id: turnId,
      to: "failed",
      patch: {
        error: { code: "agent_error", message: "boom", retryable: false, details: { jsonrpc_code: -32603 } },
        prompt_delivered: true,
        reason: "turn_running"
      }
    });
    assert.equal(store.readTurnResult(turnId), null);
    const first = await store.ensureTurnResult({
      task_id: taskId,
      turn_id: turnId,
      result: {
        status: "failed",
        stop_reason: null,
        prompt_delivered: true,
        output_text: "",
        diagnostics: { phase: "turn_running", error_class: "agent_error", retry_safe: false }
      }
    });
    assert.equal(first.status, "failed");
    assert.equal(first.task_id, taskId);
    assert.equal(first.turn_id, turnId);
    assert.equal(readDiskTask(store, taskId).turns[0].diagnostics.error_class, "agent_error");
    const second = await store.ensureTurnResult({
      task_id: taskId,
      turn_id: turnId,
      result: { status: "failed", stop_reason: null, prompt_delivered: true, output_text: "different" }
    });
    assert.deepEqual(second, first);
    assert.equal(readDiskTask(store, taskId).turns[0].output_text, "");
  } finally {
    await store.close();
  }
});

test("failed atomic create leaves no memory or disk task behind and can be retried", async (t) => {
  const dir = tempDir(t);
  const store = await openStore({ dataDir: dir });
  try {
    await expectIoFailure(() => store.createTask(makeInput({ taskSuffix: "create-fail" })));
    assert.deepEqual(store.listTasksByBunny("item-result-create-fail", "task-result-create-fail"), []);
    assert.equal(store.lookupCreateIdempotency({
      bunny_item_id: "item-result-create-fail",
      bunny_task_id: "task-result-create-fail",
      idempotency_key: "idem-result-create-fail"
    }), null);
    assert.deepEqual(fs.readdirSync(store.paths.tasksDir), []);

    const created = await store.createTask(makeInput({ taskSuffix: "create-fail" }));
    assert.equal(created.reused, false);
    assert.equal(readDiskTask(store, created.task.task_id).task_id, created.task.task_id);
  } finally {
    await store.close();
  }
});

test("failed atomic bind leaves task and binding unchanged and can be retried", async (t) => {
  const dir = tempDir(t);
  const store = await openStore({ dataDir: dir });
  try {
    const created = await store.createTask(makeInput({ taskSuffix: "bind-fail" }));
    const taskId = created.task.task_id;
    await store.transitionTask({ task_id: taskId, to: "starting" });
    const beforeDisk = readDiskTask(store, taskId);
    await expectIoFailure(() => store.bindSession({ task_id: taskId, external_session_id: "sess-bind-retry" }));
    assert.equal(store.getTask(taskId).external_session_id, null);
    assert.equal(store.getBinding(taskId), null);
    assert.deepEqual(readDiskTask(store, taskId), beforeDisk);
    assert.equal(store.getTurn(created.turn.turn_id).external_session_id, null);

    const binding = await store.bindSession({ task_id: taskId, external_session_id: "sess-bind-retry" });
    assert.equal(binding.external_session_id, "sess-bind-retry");
    assert.equal(store.getTask(taskId).external_session_id, "sess-bind-retry");
    assert.equal(readDiskTask(store, taskId).external_session_id, "sess-bind-retry");
  } finally {
    await store.close();
  }
});

test("failed atomic terminal transition keeps running state readable and retry succeeds", async (t) => {
  const dir = tempDir(t);
  const store = await openStore({ dataDir: dir });
  try {
    const created = await dispatchedTurn(store, makeInput({ taskSuffix: "terminal-fail" }));
    const taskId = created.task.task_id;
    const turnId = created.turn.turn_id;
    const beforeDisk = readDiskTask(store, taskId);
    await expectIoFailure(() => store.transitionTurn({
      task_id: taskId,
      turn_id: turnId,
      to: "completed",
      patch: { stop_reason: "end_turn" }
    }, { result: makeCompletedResult(created, "cannot commit yet") }));

    assert.equal(store.getTask(taskId).status, "running");
    assert.equal(store.getTurn(turnId).phase, "dispatched");
    assert.equal(store.readTurnResult(turnId), null);
    assert.deepEqual(readDiskTask(store, taskId), beforeDisk);

    const retried = await store.transitionTurn({
      task_id: taskId,
      turn_id: turnId,
      to: "completed",
      patch: { stop_reason: "end_turn" }
    }, { result: makeCompletedResult(created, "committed on retry") });
    assert.equal(retried.task.status, "completed");
    assert.equal(store.readTurnResult(turnId).output_text, "committed on retry");
    const persisted = readDiskTask(store, taskId);
    assert.equal(persisted.lifecycle_state, "completed");
    assert.equal(persisted.turns[0].state, "completed");
    assert.equal(persisted.turns[0].output_text, "committed on retry");
  } finally {
    await store.close();
  }
});

test("failed atomic follow-up leaves task history unchanged and can be retried", async (t) => {
  const dir = tempDir(t);
  const store = await openStore({ dataDir: dir });
  try {
    const created = await completedTask(store, makeInput({ taskSuffix: "follow-fail" }));
    const taskId = created.task.task_id;
    const beforeDisk = readDiskTask(store, taskId);
    await expectIoFailure(() => store.followUp({
      task_id: taskId,
      prompt_sha256: promptSha("f"),
      prompt_bytes: 4,
      prompt_summary: "next",
      idempotency_key: "follow-fail-key"
    }));
    assert.equal(store.getTask(taskId).status, "completed");
    assert.equal(store.listTurns(taskId).length, 1);
    assert.deepEqual(readDiskTask(store, taskId), beforeDisk);

    const followed = await store.followUp({
      task_id: taskId,
      prompt_sha256: promptSha("f"),
      prompt_bytes: 4,
      prompt_summary: "next",
      idempotency_key: "follow-fail-key"
    });
    assert.equal(followed.reused, false);
    assert.equal(followed.turn.seq, 2);
    assert.equal(readDiskTask(store, taskId).turns.length, 2);
  } finally {
    await store.close();
  }
});

test("failed atomic active_child updates keep the previous child record and can be retried", async (t) => {
  const dir = tempDir(t);
  const store = await openStore({ dataDir: dir });
  try {
    const created = await dispatchedTurn(store, makeInput({ taskSuffix: "child-fail" }));
    const taskId = created.task.task_id;
    const child = {
      pid: process.pid,
      started_at: "2026-12-19T00:00:00.000Z",
      command: "fake-agent"
    };
    await expectIoFailure(() => store.registerActiveChild(taskId, child));
    assert.equal(store.getTask(taskId).active_child, null);
    assert.equal(readDiskTask(store, taskId).active_child, null);

    const registered = await store.registerActiveChild(taskId, child);
    assert.equal(registered.pid, child.pid);
    assert.equal(store.getTask(taskId).active_child.pid, child.pid);
    assert.equal(readDiskTask(store, taskId).active_child.pid, child.pid);

    await expectIoFailure(() => store.clearActiveChild(taskId));
    assert.equal(store.getTask(taskId).active_child.pid, child.pid);
    assert.equal(readDiskTask(store, taskId).active_child.pid, child.pid);

    await store.clearActiveChild(taskId);
    assert.equal(store.getTask(taskId).active_child, null);
    assert.equal(readDiskTask(store, taskId).active_child, null);
  } finally {
    await store.close();
  }
});

test("failed atomic force-resume reopen leaves interrupted state intact and can be retried", async (t) => {
  const dir = tempDir(t);
  const store = await openStore({ dataDir: dir });
  try {
    const created = await store.createTask(makeInput({ taskSuffix: "reopen-fail" }));
    const taskId = created.task.task_id;
    const turnId = created.turn.turn_id;
    await store.transitionTask({ task_id: taskId, to: "starting" });
    await store.bindSession({ task_id: taskId, external_session_id: "sess-reopen-fail" });
    await store.transitionTurn({ task_id: taskId, turn_id: turnId, to: "dispatching" });
    await store.transitionTurn({ task_id: taskId, turn_id: turnId, to: "dispatched" });
    simulateRestart(dir, taskId);
    await store.recoverOnStartup();
    const beforeDisk = readDiskTask(store, taskId);
    assert.equal(beforeDisk.lifecycle_state, "interrupted");

    await expectIoFailure(() => store.reopenTaskForForceResume(taskId));
    assert.equal(store.getTask(taskId).status, "interrupted");
    assert.deepEqual(readDiskTask(store, taskId), beforeDisk);
    await assert.rejects(
      () => store.followUp({
        task_id: taskId,
        prompt_sha256: promptSha("c"),
        prompt_bytes: 4,
        prompt_summary: "resume"
      }),
      (error) => error.code === ERROR_CODES.TASK_NOT_FOLLOWABLE
    );

    const reopened = await store.reopenTaskForForceResume(taskId);
    assert.equal(reopened.task_id, taskId);
    const followed = await store.followUp({
      task_id: taskId,
      prompt_sha256: promptSha("c"),
      prompt_bytes: 4,
      prompt_summary: "resume"
    });
    assert.equal(followed.turn.seq, 2);
  } finally {
    await store.close();
  }
});
