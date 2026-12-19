import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { STORE_ERROR_CODES, computeRequestFingerprint, openStore } from "../src/store.mjs";

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bac-store-result-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function promptSha(seed) {
  return seed.repeat(64).slice(0, 64);
}

function makeInput() {
  const prompt_sha256 = promptSha("b");
  return {
    bunny_item_id: "item-result",
    bunny_task_id: "task-result",
    agent_profile_id: "example-agent",
    cwd: "/workspace/project",
    idempotency_key: "idem-result",
    request_fingerprint: computeRequestFingerprint({
      agent_profile_id: "example-agent",
      cwd: "/workspace/project",
      prompt_sha256
    }),
    prompt_sha256,
    prompt_bytes: 12,
    prompt_summary: "prompt"
  };
}

async function dispatchedTurn(store) {
  const created = await store.createTask(makeInput());
  await store.transitionTask({ task_id: created.task.task_id, to: "starting" });
  await store.bindSession({ task_id: created.task.task_id, external_session_id: "sess-result" });
  await store.transitionTurn({ task_id: created.task.task_id, turn_id: created.turn.turn_id, to: "dispatching" });
  await store.transitionTurn({ task_id: created.task.task_id, turn_id: created.turn.turn_id, to: "dispatched" });
  return created;
}

test("transitionTurn with result writes the finalized result before state and validates compatibility", async (t) => {
  const dir = tempDir(t);
  const store = await openStore({ dataDir: dir });
  const created = await dispatchedTurn(store);
  const resultFile = store.paths.resultFile(created.turn.turn_id);

  await assert.rejects(
    store.transitionTurn({
      task_id: created.task.task_id,
      turn_id: created.turn.turn_id,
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
  assert.equal(store.getTurn(created.turn.turn_id).phase, "dispatched");
  assert.equal(store.getTask(created.task.task_id).status, "running");
  assert.equal(fs.existsSync(resultFile), false);

  const transitioned = await store.transitionTurn({
    task_id: created.task.task_id,
    turn_id: created.turn.turn_id,
    to: "completed",
    patch: { stop_reason: "end_turn" }
  }, {
    result: {
      status: "completed",
      outcome: "completed",
      stop_reason: "end_turn",
      prompt_delivered: true,
      forced_cancel: null,
      output_text: "final output",
      tool_calls: [],
      duration_ms: 12,
      diagnostics: { phase: null, error_class: null, retry_safe: false }
    }
  });
  assert.equal(transitioned.task.status, "completed");
  assert.equal(transitioned.turn.phase, "completed");
  assert.equal(transitioned.result.status, "completed");
  assert.equal(transitioned.result.output_text, "final output");
  assert.equal(fs.existsSync(resultFile), true);
  assert.deepEqual(store.readTurnResult(created.turn.turn_id), transitioned.result);

  await assert.rejects(
    store.writeTurnResult({
      task_id: created.task.task_id,
      turn_id: created.turn.turn_id,
      result: { status: "completed", stop_reason: "end_turn", output_text: "rewrite" }
    }),
    (error) => error.code === STORE_ERROR_CODES.RESULT_IMMUTABLE
  );
  const ensured = await store.ensureTurnResult({
    task_id: created.task.task_id,
    turn_id: created.turn.turn_id,
    result: { status: "completed", stop_reason: "end_turn", output_text: "rewrite" }
  });
  assert.deepEqual(ensured, transitioned.result);
  assert.equal(fs.existsSync(resultFile), true);
  await store.close();
});

test("ensureTurnResult fills a missing result for an already terminal turn and is idempotent", async (t) => {
  const dir = tempDir(t);
  const store = await openStore({ dataDir: dir });
  const created = await dispatchedTurn(store);
  await store.transitionTurn({
    task_id: created.task.task_id,
    turn_id: created.turn.turn_id,
    to: "failed",
    patch: {
      error: { code: "agent_error", message: "boom", retryable: false, details: { jsonrpc_code: -32603 } },
      prompt_delivered: true,
      reason: "turn_running"
    }
  });
  const resultFile = store.paths.resultFile(created.turn.turn_id);
  assert.equal(fs.existsSync(resultFile), false);

  const first = await store.ensureTurnResult({
    task_id: created.task.task_id,
    turn_id: created.turn.turn_id,
    result: {
      status: "failed",
      stop_reason: null,
      prompt_delivered: true,
      output_text: "",
      diagnostics: { phase: "turn_running", error_class: "agent_error", retry_safe: false }
    }
  });
  assert.equal(first.status, "failed");
  assert.equal(first.task_id, created.task.task_id);
  assert.equal(first.turn_id, created.turn.turn_id);
  assert.equal(fs.existsSync(resultFile), true);
  const second = await store.ensureTurnResult({
    task_id: created.task.task_id,
    turn_id: created.turn.turn_id,
    result: { status: "failed", stop_reason: null, prompt_delivered: true, output_text: "different" }
  });
  assert.deepEqual(second, first);
  assert.equal(JSON.parse(fs.readFileSync(resultFile, "utf8")).output_text, "");
  await store.close();
});

test("prepared cancellation unconfirmed results are accepted and recovered as unknown", async (t) => {
  const dir = tempDir(t);
  const store = await openStore({ dataDir: dir, recoverOnOpen: false });
  const input = makeInput();
  const cancelling = await store.createTask(input);
  await store.transitionTask({ task_id: cancelling.task.task_id, to: "starting" });
  await store.transitionTask({ task_id: cancelling.task.task_id, to: "cancelling" });
  const error = {
    code: "process_exited",
    message: "Failed to confirm termination",
    retryable: false,
    details: { phase: "cancel", reason: "cancel_termination_unconfirmed", retry_safe: false }
  };
  const converged = await store.transitionTurn({
    task_id: cancelling.task.task_id,
    turn_id: cancelling.turn.turn_id,
    to: "unknown",
    patch: { error, prompt_delivered: "unknown", reason: "cancel_termination_unconfirmed" }
  }, {
    result: {
      status: "unknown",
      outcome: "unknown",
      stop_reason: null,
      prompt_delivered: "unknown",
      forced_cancel: null,
      reason: "cancel_termination_unconfirmed",
      output_text: "",
      error,
      diagnostics: { phase: "cancel", error_class: "process_exited", retry_safe: false, uncertain: true }
    }
  });
  assert.equal(converged.turn.phase, "unknown");
  assert.equal(converged.task.status, "unknown");
  assert.equal(converged.result.status, "unknown");
  assert.equal(converged.result.prompt_delivered, "unknown");
  assert.equal(fs.existsSync(store.paths.resultFile(cancelling.turn.turn_id)), true);

  // Hand-write a prepared unknown result file while state is still prepared, then verify
  // startup recovery applies it instead of falling back to cancelled/prompt_delivered=false.
  const recovering = await store.createTask({ ...input, bunny_task_id: "task-recover-prepared-unknown", idempotency_key: "idem-recover-prepared-unknown" });
  await store.transitionTask({ task_id: recovering.task.task_id, to: "starting" });
  await store.transitionTask({ task_id: recovering.task.task_id, to: "cancelling" });
  await store.ensureTurnResult({
    task_id: recovering.task.task_id,
    turn_id: recovering.turn.turn_id,
    result: {
      status: "unknown",
      outcome: "unknown",
      stop_reason: null,
      prompt_delivered: "unknown",
      forced_cancel: null,
      reason: "cancel_termination_unconfirmed",
      output_text: "",
      error,
      diagnostics: { phase: "cancel", error_class: "process_exited", retry_safe: false, uncertain: true }
    }
  });
  assert.equal(store.getTurn(recovering.turn.turn_id).phase, "prepared");
  await store.close();

  const reopened = await openStore({ dataDir: dir, recoverOnOpen: false });
  t.after(() => reopened.close());
  const report = await reopened.recoverOnStartup();
  const recoveredAction = report.recovered.find((entry) => entry.turn_id === recovering.turn.turn_id);
  assert.ok(recoveredAction, JSON.stringify(report.recovered));
  assert.equal(recoveredAction.action, "recovered_from_result");
  assert.equal(reopened.getTurn(recovering.turn.turn_id).phase, "unknown");
  assert.equal(reopened.getTurn(recovering.turn.turn_id).prompt_delivered, "unknown");
  assert.equal(reopened.getTurn(recovering.turn.turn_id).forced_cancel, null);
  assert.equal(reopened.getTask(recovering.task.task_id).status, "unknown");
  assert.equal(reopened.getTask(recovering.task.task_id).prompt_delivered, "unknown");
});
