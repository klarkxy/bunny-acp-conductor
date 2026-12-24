import test from "node:test";
import assert from "node:assert/strict";
import { CodexDriver } from "../src/drivers/index.mjs";
import { CodexTurnState } from "../src/drivers/codex-turn.mjs";
import { resolveCommandLaunch } from "../src/exec-resolve.mjs";
import { normalizePromptBlocks } from "../src/conductor/prompt.mjs";
import { assembleTurnResult } from "../src/conductor/results.mjs";

test("CodexDriver reports a drain timeout only after exit when close is missing", async (t) => {
  const launchPlan = resolveCommandLaunch({
    command: process.execPath,
    args: ["-e", 'setTimeout(() => console.log(JSON.stringify({type:"turn.started"})), 150)', "--"]
  });
  const driver = new CodexDriver({ launchPlan, requestTimeoutMs: 50 });
  t.after(() => driver.close());
  // Simulate a pipe held open by a descendant on platforms that close inherited handles.
  let caught;
  await assert.rejects(driver.runTurn({
    cwd: process.cwd(), promptBlocks: normalizePromptBlocks("test"), permissionMode: "readonly",
    onChildSpawned() { driver._child.removeAllListeners("close"); }
  }), (error) => {
    caught = error;
    assert.equal(error.code, "request_timeout");
    assert.deepEqual(error.details, {
      phase: "turn_running",
      reason: "drain_timeout",
      drain_timeout: true,
      exit_code: 0,
      signal: null,
      stderr_summary: "",
      timeout_ms: 50,
      warnings: []
    });
    return true;
  });
  const assembled = assembleTurnResult({
    task: { task_id: "task-drain" },
    turn: {
      turn_id: "turn-drain",
      phase: "failed",
      prompt_delivered: true,
      reason: caught.details.phase,
      error: { code: caught.code, message: caught.message, retryable: false, details: caught.details }
    },
    finalText: "",
    finalizedAt: "2026-12-24T00:00:00.000Z"
  });
  assert.equal(assembled.diagnostics.phase, "turn_running");
  assert.equal(assembled.diagnostics.error_code, "request_timeout");
  assert.equal(assembled.diagnostics.exit_code, 0);
});

for (const [name, message, missingClose] of [
  ["auth after a long prefix", "x".repeat(1100) + " 401 Unauthorized", false],
  ["unterminated auth failure before drain timeout", "401 Unauthorized", true]
]) {
  test("CodexDriver retains " + name, async (t) => {
    const event = JSON.stringify({ type: "turn.failed", error: { message } });
    const launchPlan = resolveCommandLaunch({
      command: process.execPath,
      args: ["-e", "process.stdout.write(process.argv[1])", "--", event]
    });
    const driver = new CodexDriver({ launchPlan, requestTimeoutMs: 100 });
    t.after(() => driver.close());
    await assert.rejects(driver.runTurn({
      cwd: process.cwd(), promptBlocks: normalizePromptBlocks("test"), permissionMode: "readonly",
      onChildSpawned() { if (missingClose) driver._child.removeAllListeners("close"); }
    }), { code: "auth_required" });
  });
}

for (const mode of [
  "completed",
  "completed-read-error",
  "completed-oversized-trailing",
  "completed-unterminated-missing-close",
  "failure-read-error",
  "late-failure"
]) {
  test("CodexDriver keeps the protocol outcome during drain: " + mode, async (t) => {
    const completed = { type: "turn.completed" };
    const failed = { type: "turn.failed", error: { message: "401 Unauthorized" } };
    const isCompleted = mode.startsWith("completed");
    const events = isCompleted ? [
      { type: "item.completed", item: { type: "agent_message", id: "a", text: "answer" } }, completed
    ] : mode === "late-failure" ? [completed, failed] : [failed];
    const script = mode === "completed-unterminated-missing-close"
      ? "process.stdout.write(process.argv[1])"
      : "console.log(process.argv[1])";
    const launchPlan = resolveCommandLaunch({
      command: process.execPath,
      args: ["-e", script, "--", events.map(e => JSON.stringify(e)).join("\n")]
    });
    const driver = new CodexDriver({ launchPlan, requestTimeoutMs: 250 });
    t.after(() => driver.close());
    const turn = driver.runTurn({
      cwd: process.cwd(), promptBlocks: normalizePromptBlocks("test"), permissionMode: "readonly",
      onChildSpawned() {
        const child = driver._child;
        if (mode === "completed") child.removeAllListeners("close");
        if (mode === "completed-unterminated-missing-close") {
          child.stdout.removeAllListeners("end");
          child.removeAllListeners("close");
        }
        if (mode === "completed-read-error" || mode === "failure-read-error") {
          child.stdout.once("end", () => child.stderr.emit("error", new Error("pipe")));
        }
        if (mode === "completed-oversized-trailing") {
          child.stdout.once("end", () => {
            child.stdout.emit("data", Buffer.alloc(32 * 1024 * 1024 + 16, 0x61));
          });
        }
      }
    });
    if (isCompleted) {
      const result = await turn;
      assert.equal(result.finalText, "answer");
      if (mode === "completed" || mode === "completed-unterminated-missing-close") {
        assert.equal(result.diagnostics.drain_timeout, true);
      }
      if (mode === "completed-read-error") assert.equal(result.diagnostics.stream_error, "stderr_error");
      if (mode === "completed-oversized-trailing") assert.equal(result.diagnostics.stream_error, "message_too_large");
    } else {
      await assert.rejects(turn, error => {
        assert.equal(error.code, "auth_required");
        assert.match(error.message, /401 Unauthorized/);
        if (mode === "failure-read-error") assert.equal(error.details.stream_error, "stderr_error");
        return true;
      });
    }
  });
}

test("CodexTurnState deduplicates repeated anonymous item.completed snapshots", () => {
  const emitted = [];
  const turn = new CodexTurnState(null, (event) => emitted.push(event), () => {});
  turn.apply({ type: "item.updated", item: { type: "agent_message", text: "answer" } });
  turn.apply({ type: "item.completed", item: { type: "agent_message", text: "answer" } });
  turn.apply({ type: "item.completed", item: { type: "agent_message", text: "answer" } });
  turn.apply({ type: "item.completed", item: { type: "agent_message", text: "final" } });
  assert.deepEqual(
    emitted.map((e) => e.payload.content.text),
    ["answer", "final"]
  );
  assert.equal(turn.finalText, "final");
});
