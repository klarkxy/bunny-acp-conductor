import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { STORE_ERROR_CODES, computeRequestFingerprint, openStore } from "../src/store.mjs";
import { ERROR_CODES } from "../src/errors.mjs";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

function tempDir(t, prefix = "bac-store-recovery-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeClock() {
  let tick = 0;
  return () => new Date(Date.UTC(2026, 11, 19, 1, 0, tick++)).toISOString();
}

function promptSha(seed) {
  return seed.repeat(64).slice(0, 64);
}

function makeInput(bunnyTaskId, idempotencyKey) {
  return {
    bunny_item_id: "item-1",
    bunny_task_id: bunnyTaskId,
    agent_profile_id: "example-agent",
    cwd: "/workspace/project",
    idempotency_key: idempotencyKey,
    request_fingerprint: computeRequestFingerprint({
      agent_profile_id: "example-agent",
      cwd: "/workspace/project",
      prompt_sha256: promptSha("a")
    }),
    prompt_sha256: promptSha("a"),
    prompt_bytes: 42,
    prompt_summary: "prompt summary"
  };
}

function followInput(taskId, key) {
  return {
    task_id: taskId,
    idempotency_key: key,
    prompt_sha256: promptSha("c"),
    prompt_bytes: 10,
    prompt_summary: "follow up"
  };
}

async function expectCode(promise, code) {
  let error = null;
  try {
    await promise;
  } catch (caught) {
    error = caught;
  }
  assert.ok(error, `expected error code ${code}`);
  assert.equal(error.code, code, `expected ${code}, got ${error.code}: ${error.message}`);
  return error;
}

test("startup recovery resolves leftover in-flight turns without replaying prompts", async (t) => {
  const dir = tempDir(t);
  const store = await openStore({ dataDir: dir, now: makeClock() });

  const dispatching = await store.createTask(makeInput("task-dispatching", "idem-dispatching"));
  await store.transitionTask({ task_id: dispatching.task.task_id, to: "starting" });
  await store.bindSession({ task_id: dispatching.task.task_id, external_session_id: "sess-dispatching" });
  await store.transitionTurn({ turn_id: dispatching.turn.turn_id, to: "dispatching" });

  const running = await store.createTask(makeInput("task-running", "idem-running"));
  await store.transitionTask({ task_id: running.task.task_id, to: "starting" });
  await store.bindSession({ task_id: running.task.task_id, external_session_id: "sess-running" });
  await store.transitionTurn({ turn_id: running.turn.turn_id, to: "dispatching" });
  await store.transitionTurn({ turn_id: running.turn.turn_id, to: "dispatched" });

  const preparing = await store.createTask(makeInput("task-preparing", "idem-preparing"));
  await store.transitionTask({ task_id: preparing.task.task_id, to: "starting" });

  const cancelling = await store.createTask(makeInput("task-cancelling", "idem-cancelling"));
  await store.transitionTask({ task_id: cancelling.task.task_id, to: "starting" });
  await store.bindSession({ task_id: cancelling.task.task_id, external_session_id: "sess-cancelling" });
  await store.transitionTask({ task_id: cancelling.task.task_id, to: "cancelling" });

  const created = await store.createTask(makeInput("task-created", "idem-created"));

  const before = {
    dispatching: store.getTurn(dispatching.turn.turn_id),
    running: store.getTurn(running.turn.turn_id),
    preparing: store.getTurn(preparing.turn.turn_id),
    cancelling: store.getTurn(cancelling.turn.turn_id),
    created: store.getTurn(created.turn.turn_id)
  };
  await store.close();

  const reopened = await openStore({ dataDir: dir, now: makeClock(), recoverOnOpen: false });
  t.after(() => reopened.close());

  assert.equal(reopened.getTurn(dispatching.turn.turn_id).phase, "dispatching");
  const report = await reopened.recoverOnStartup();
  assert.equal(report.changed, true);
  const byTask = new Map(report.recovered.map((entry) => [entry.task_id, entry]));
  assert.equal(byTask.get(dispatching.task.task_id).status, "interrupted");
  assert.equal(byTask.get(dispatching.task.task_id).reason, "conductor_restarted_during_dispatch");
  assert.equal(byTask.get(running.task.task_id).reason, "conductor_restarted_while_running");
  assert.equal(byTask.get(preparing.task.task_id).status, "failed");
  assert.equal(byTask.get(preparing.task.task_id).reason, "conductor_restarted_before_dispatch");
  assert.equal(byTask.get(cancelling.task.task_id).status, "cancelled");
  assert.equal(byTask.get(cancelling.task.task_id).reason, "conductor_restarted_during_cancel");
  assert.equal(byTask.get(created.task.task_id).status, "failed");

  for (const item of [dispatching, running]) {
    const turn = reopened.getTurn(item.turn.turn_id);
    const task = reopened.getTask(item.task.task_id);
    assert.equal(turn.phase, "interrupted");
    assert.equal(turn.prompt_delivered, "unknown");
    assert.equal(turn.stop_reason, null);
    assert.equal(turn.forced_cancel, null);
    assert.ok(turn.finished_at);
    assert.equal(task.status, "interrupted");
    assert.equal(task.prompt_delivered, "unknown");
    assert.equal(task.superseded_by_task_id, null);
    assert.equal(turn.prompt_sha256, before[item === dispatching ? "dispatching" : "running"].prompt_sha256);
    assert.equal(turn.prompt_bytes, 42);
    assert.equal(turn.prompt_summary, "prompt summary");
    assert.equal(reopened.listTurns(item.task.task_id).length, 1);
    await expectCode(reopened.followUp(followInput(item.task.task_id, "after-interrupted")), ERROR_CODES.TASK_NOT_FOLLOWABLE);
  }

  for (const item of [preparing, created]) {
    const turn = reopened.getTurn(item.turn.turn_id);
    const task = reopened.getTask(item.task.task_id);
    assert.equal(turn.phase, "failed");
    assert.equal(turn.prompt_delivered, false);
    assert.equal(turn.reason, "conductor_restarted_before_dispatch");
    assert.equal(turn.error, null);
    assert.equal(task.status, "failed");
    assert.equal(task.prompt_delivered, false);
    assert.equal(reopened.getBinding(item.task.task_id), null);
    assert.equal(reopened.listTurns(item.task.task_id).length, 1);
    await expectCode(reopened.followUp(followInput(item.task.task_id, "after-failed")), ERROR_CODES.TASK_NOT_FOLLOWABLE);
  }

  const cancelledTurn = reopened.getTurn(cancelling.turn.turn_id);
  const cancelledTask = reopened.getTask(cancelling.task.task_id);
  assert.equal(cancelledTurn.phase, "cancelled");
  assert.equal(cancelledTurn.forced_cancel, true);
  assert.equal(cancelledTurn.prompt_delivered, false);
  assert.equal(cancelledTurn.stop_reason, null);
  assert.equal(cancelledTurn.reason, "conductor_restarted_during_cancel");
  assert.equal(cancelledTask.status, "cancelled");
  assert.equal(cancelledTask.prompt_delivered, false);
  assert.ok(reopened.getBinding(cancelling.task.task_id));

  const secondReport = await reopened.recoverOnStartup();
  assert.equal(secondReport.changed, false);
  assert.deepEqual(secondReport.recovered, []);
  assert.equal(reopened.listTurns(dispatching.task.task_id).length, 1);
  assert.equal(reopened.getTurn(dispatching.turn.turn_id).phase, "interrupted");

  const follow = await reopened.followUp(followInput(cancelling.task.task_id, "after-restart-cancel"));
  assert.equal(follow.reused, false);
  assert.equal(follow.turn.seq, 2);
  assert.equal(follow.turn.external_session_id, "sess-cancelling");
  assert.equal(follow.task.status, "starting");

  const persisted = JSON.parse(fs.readFileSync(reopened.paths.state, "utf8"));
  assert.equal(persisted.tasks[running.task.task_id].status, "interrupted");
  assert.equal(persisted.turns[running.turn.turn_id].prompt_delivered, "unknown");
});

test("a real child process restart takes over a stale owner lock and recovers persisted state", (t) => {
  const dir = tempDir(t, "bac-store-child-");
  const storeUrl = pathToFileURL(path.join(ROOT, "src", "store.mjs")).href;
  const childScript = `
import { computeRequestFingerprint, openStore } from ${JSON.stringify(storeUrl)};
const store = await openStore({ now: () => "2026-12-19T05:00:00.000Z" });
const base = {
  bunny_item_id: "item-child",
  agent_profile_id: "example-agent",
  cwd: "/workspace/project",
  prompt_sha256: "a".repeat(64),
  request_fingerprint: computeRequestFingerprint({ agent_profile_id: "example-agent", cwd: "/workspace/project", prompt_sha256: "a".repeat(64) }),
  prompt_bytes: 7,
  prompt_summary: "child prompt"
};
const a = await store.createTask({ ...base, bunny_task_id: "task-a", idempotency_key: "idem-a" });
await store.transitionTask({ task_id: a.task.task_id, to: "starting" });
await store.bindSession({ task_id: a.task.task_id, external_session_id: "sess-child-a" });
await store.transitionTurn({ turn_id: a.turn.turn_id, to: "dispatching" });
const b = await store.createTask({ ...base, bunny_task_id: "task-b", idempotency_key: "idem-b" });
await store.transitionTask({ task_id: b.task.task_id, to: "starting" });
await store.bindSession({ task_id: b.task.task_id, external_session_id: "sess-child-b" });
await store.transitionTurn({ turn_id: b.turn.turn_id, to: "dispatching" });
await store.transitionTurn({ turn_id: b.turn.turn_id, to: "dispatched" });
const c = await store.createTask({ ...base, bunny_task_id: "task-c", idempotency_key: "idem-c" });
await store.transitionTask({ task_id: c.task.task_id, to: "starting" });
process.stdout.write(JSON.stringify({
  pid: process.pid,
  a: { task_id: a.task.task_id, turn_id: a.turn.turn_id },
  b: { task_id: b.task.task_id, turn_id: b.turn.turn_id },
  c: { task_id: c.task.task_id, turn_id: c.turn.turn_id }
}) + "\\n");
process.exit(0);
`;
  const stdout = execFileSync(process.execPath, ["--input-type=module", "-e", childScript], {
    cwd: ROOT,
    env: { ...process.env, BUNNY_ACP_DATA_DIR: dir },
    encoding: "utf8"
  });
  const child = JSON.parse(stdout.trim().split(/\r?\n/).pop());
  const lockPath = path.join(dir, ".owner.lock");
  const staleLock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  assert.equal(staleLock.pid, child.pid);
  assert.notEqual(staleLock.pid, process.pid);

  return (async () => {
    const store = await openStore({
      env: { ...process.env, BUNNY_ACP_DATA_DIR: dir },
      now: makeClock()
    });
    t.after(() => store.close());
    assert.equal(store.dataDir, dir);
    const newLock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    assert.equal(newLock.pid, process.pid);
    assert.notEqual(newLock.instance_id, staleLock.instance_id);

    const a = store.getTurn(child.a.turn_id);
    assert.equal(a.phase, "interrupted");
    assert.equal(a.prompt_delivered, "unknown");
    assert.equal(a.reason, "conductor_restarted_during_dispatch");
    assert.equal(store.getTask(child.a.task_id).status, "interrupted");
    const b = store.getTurn(child.b.turn_id);
    assert.equal(b.phase, "interrupted");
    assert.equal(b.prompt_delivered, "unknown");
    assert.equal(b.reason, "conductor_restarted_while_running");
    assert.equal(store.getTask(child.b.task_id).status, "interrupted");
    const c = store.getTurn(child.c.turn_id);
    assert.equal(c.phase, "failed");
    assert.equal(c.prompt_delivered, false);
    assert.equal(c.reason, "conductor_restarted_before_dispatch");
    assert.equal(store.getTask(child.c.task_id).status, "failed");
    assert.equal(store.listTurns(child.a.task_id).length, 1);
    assert.equal(store.getStats().in_flight_turns, 0);
  })();
});

test("terminal result files take precedence over crash recovery and are immutable", async (t) => {
  const dir = tempDir(t);
  const store = await openStore({ dataDir: dir, now: makeClock() });

  const task = await store.createTask(makeInput("task-result", "idem-result"));
  await store.transitionTask({ task_id: task.task.task_id, to: "starting" });
  await store.bindSession({ task_id: task.task.task_id, external_session_id: "sess-result" });
  await store.transitionTurn({ turn_id: task.turn.turn_id, to: "dispatching" });
  await store.transitionTurn({ turn_id: task.turn.turn_id, to: "dispatched" });

  const failedTask = await store.createTask(makeInput("task-result-failed", "idem-result-failed"));
  await store.transitionTask({ task_id: failedTask.task.task_id, to: "starting" });
  await store.bindSession({ task_id: failedTask.task.task_id, external_session_id: "sess-result-failed" });
  await store.transitionTurn({ turn_id: failedTask.turn.turn_id, to: "dispatching" });
  await store.transitionTurn({ turn_id: failedTask.turn.turn_id, to: "dispatched" });

  await expectCode(
    store.writeTurnResult({
      task_id: task.task.task_id,
      turn_id: task.turn.turn_id,
      result: { status: "prepared" }
    }),
    STORE_ERROR_CODES.VALIDATION_FAILED
  );
  await expectCode(
    store.writeTurnResult({
      task_id: "ct_other",
      turn_id: task.turn.turn_id,
      result: { status: "completed", stop_reason: "end_turn" }
    }),
    ERROR_CODES.TASK_MAPPING_MISMATCH
  );

  const result = await store.writeTurnResult({
    task_id: task.task.task_id,
    turn_id: task.turn.turn_id,
    result: {
      status: "completed",
      outcome: "success",
      stop_reason: "end_turn",
      prompt_delivered: true,
      output_text: "done",
      tool_calls: [],
      usage: { input_tokens: 1 },
      duration_ms: 42,
      diagnostics: { phase: "turn_running", retry_safe: false },
      finalized_at: "2026-12-19T01:10:00.000Z"
    }
  });
  assert.equal(result.schemaVersion, 1);
  assert.equal(result.task_id, task.task.task_id);
  assert.equal(result.turn_id, task.turn.turn_id);
  assert.equal(result.status, "completed");
  assert.equal(result.finalized_at, "2026-12-19T01:10:00.000Z");
  assert.equal(result.output_text, "done");
  assert.deepEqual(store.readTurnResult(task.turn.turn_id), result);
  await expectCode(
    store.writeTurnResult({
      task_id: task.task.task_id,
      turn_id: task.turn.turn_id,
      result: { status: "completed", stop_reason: "end_turn" }
    }),
    STORE_ERROR_CODES.RESULT_IMMUTABLE
  );

  const failedResult = await store.writeTurnResult({
    task_id: failedTask.task.task_id,
    turn_id: failedTask.turn.turn_id,
    result: {
      status: "failed",
      error: { code: "agent_error", message: "Agent rejected the prompt.", retryable: false, details: {} },
      diagnostics: { phase: "turn_running", retry_safe: false }
    }
  });
  assert.equal(failedResult.prompt_delivered, true);

  await store.close();
  const reopened = await openStore({ dataDir: dir, now: makeClock(), recoverOnOpen: false });
  t.after(() => reopened.close());
  assert.equal(reopened.getTurn(task.turn.turn_id).phase, "dispatched");
  const report = await reopened.recoverOnStartup();
  assert.equal(report.changed, true);
  const actions = new Map(report.recovered.map((entry) => [entry.task_id, entry]));
  assert.equal(actions.get(task.task.task_id).action, "recovered_from_result");
  assert.equal(actions.get(task.task.task_id).status, "completed");
  assert.equal(actions.get(failedTask.task.task_id).action, "recovered_from_result");
  assert.equal(actions.get(failedTask.task.task_id).status, "failed");

  const recoveredTurn = reopened.getTurn(task.turn.turn_id);
  const recoveredTask = reopened.getTask(task.task.task_id);
  assert.equal(recoveredTurn.phase, "completed");
  assert.equal(recoveredTurn.prompt_delivered, true);
  assert.equal(recoveredTurn.stop_reason, "end_turn");
  assert.equal(recoveredTurn.outcome, "success");
  assert.equal(recoveredTurn.finished_at, "2026-12-19T01:10:00.000Z");
  assert.equal(recoveredTask.status, "completed");
  assert.equal(recoveredTask.prompt_delivered, true);
  assert.deepEqual(reopened.readTurnResult(task.turn.turn_id), result);

  const recoveredFailedTurn = reopened.getTurn(failedTask.turn.turn_id);
  const recoveredFailedTask = reopened.getTask(failedTask.task.task_id);
  assert.equal(recoveredFailedTurn.phase, "failed");
  assert.equal(recoveredFailedTurn.prompt_delivered, true);
  assert.equal(recoveredFailedTurn.error.code, "agent_error");
  assert.equal(recoveredFailedTask.status, "failed");
  assert.equal(recoveredFailedTask.prompt_delivered, true);
  assert.equal(recoveredFailedTask.last_error.code, "agent_error");
});

test("recovery fails a residual task without a turn and keeps create safe-retry available", async (t) => {
  const dir = tempDir(t);
  const input = makeInput("task-residual", "idem-residual");
  const store = await openStore({ dataDir: dir, now: makeClock() });
  const created = await store.createTask(input);
  await store.transitionTask({ task_id: created.task.task_id, to: "starting" });
  await store.close();

  const statePath = path.join(dir, "store", "state.json");
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  delete state.turns[created.turn.turn_id];
  state.tasks[created.task.task_id].current_turn_id = "trn_missing";
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n");

  const reopened = await openStore({ dataDir: dir, now: makeClock(), recoverOnOpen: false });
  t.after(() => reopened.close());
  const report = await reopened.recoverOnStartup();
  const action = report.recovered.find((entry) => entry.task_id === created.task.task_id);
  assert.equal(action.action, "failed_state_incomplete");
  assert.equal(action.reason, "conductor_restarted_without_turn");

  const task = reopened.getTask(created.task.task_id);
  assert.equal(task.status, "failed");
  assert.equal(task.prompt_delivered, false);
  assert.equal(task.current_turn_id, null);
  assert.equal(task.last_error.code, ERROR_CODES.CONDUCTOR_STATE_INCOMPLETE);
  assert.equal(task.last_error.details.retry_safe, true);
  assert.equal(reopened.listTurns(created.task.task_id).length, 0);

  const retry = await reopened.createTask(input);
  assert.equal(retry.reused, false);
  assert.equal(retry.reattempt, true);
  assert.equal(retry.previous_task_id, created.task.task_id);
  assert.equal(reopened.getTask(created.task.task_id).superseded_by_task_id, retry.task.task_id);
});

test("startup recovery discards only an incomplete trailing event line", async (t) => {
  const dir = tempDir(t);
  const store = await openStore({ dataDir: dir, now: makeClock() });
  t.after(() => store.close());
  const first = await store.createTask(makeInput("task-events-1", "idem-events-1"));
  const second = await store.createTask(makeInput("task-events-2", "idem-events-2"));

  const firstFile = store.paths.eventsFile(first.task.task_id);
  const secondFile = store.paths.eventsFile(second.task.task_id);
  fs.writeFileSync(firstFile, [
    JSON.stringify({ seq: 1, type: "task_created" }),
    JSON.stringify({ seq: 2, type: "agent_message_chunk", payload: { text: "hi" } }),
    '{"seq":3,"type":"partial'
  ].join("\n"));
  fs.writeFileSync(secondFile, '{"seq":1,"type":"partial');

  const report = await store.recoverOnStartup();
  assert.equal(report.discarded_incomplete_event_lines, 2);
  const firstLines = fs.readFileSync(firstFile, "utf8").trim().split(/\r?\n/);
  assert.equal(firstLines.length, 2);
  assert.equal(JSON.parse(firstLines[0]).seq, 1);
  assert.equal(JSON.parse(firstLines[1]).type, "agent_message_chunk");
  assert.equal(fs.readFileSync(secondFile, "utf8"), "");
  const repeat = await store.recoverOnStartup();
  assert.equal(repeat.discarded_incomplete_event_lines, 0);
});
