import { EventEmitter } from "node:events";
import test from "node:test";
import { watchProcess } from "../src/drivers/process-diagnostics.mjs";
import { AcpConnection } from "../src/acp/connection.mjs";
import { ByteTailBuffer } from "../src/acp/text.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { requests } from "./fixtures/dispatch-auth.mjs";
import { caseTest } from "./fixtures/stdio.mjs";

const onePrompt = ["initialize", "session/new", "session/prompt"];

function checkPhase(snapshot, phase) {
  assert.equal(snapshot.phase, phase);
  assert.ok(Number.isSafeInteger(snapshot.elapsed_ms) && snapshot.elapsed_ms >= 0);
  if (phase === "initialize" || phase === "session_new") {
    assert.equal(snapshot.silent_for_ms, null);
  } else {
    assert.ok(Number.isSafeInteger(snapshot.silent_for_ms) && snapshot.silent_for_ms >= 0);
  }
}

function checkExit(result, phase, method, exitCode, delivered) {
  assert.equal(result.ok, true);
  assert.equal(result.state, delivered === false ? "failed" : "unknown");
  assert.equal(result.error.code, "agent_process_exited");
  checkPhase(result, phase);
  const d = result.diagnostics;
  assert.equal(d.phase, phase);
  assert.equal(d.method, method);
  assert.equal(d.exit_code, exitCode);
  assert.equal(d.signal, null);
  assert.equal(d.prompt_delivered, delivered);
}

async function waitFinal(server, task_id, budget) {
  const deadline = Date.now() + budget;
  while (Date.now() < deadline) {
    const detail = await server.send("inspect", { task_id, wait_ms: Math.min(8000, deadline - Date.now()) });
    if (detail.result?.final) return detail;
    await delay(25);
  }
  assert.fail("No final result for " + task_id);
}

async function checkHistory(server, start, result) {
  for (const reader of [server, await start()]) {
    const detail = await reader.inspect(result.task_id);
    assert.equal(detail.task.state, result.state);
    assert.equal(detail.task.phase, result.phase);
    assert.deepEqual(detail.result.diagnostics, result.diagnostics);
    assert.deepEqual(detail.task.turns.at(-1).diagnostics, result.diagnostics);
    assert.doesNotMatch(JSON.stringify(detail), /setupSecretValue/);
    if (result.state === "completed") assert.equal(detail.result.output_text, result.output_text);
  }
}

caseTest("ACP session/new drains stderr after stdout closes", async ({ start, acp, dir }) => {
  const server = await start();
  const result = await server.dispatch(acp("session-new-exit"));
  assert.deepEqual(requests(dir), ["initialize", "session/new"]);
  checkExit(result, "session_new", "session/new", 19, false);
  assert.match(result.diagnostics.stderr_summary, /setup-marker/);
  assert.doesNotMatch(JSON.stringify(result), /setupSecretValue|discard-prefix/);
  await checkHistory(server, start, result);
});

caseTest("ACP disconnect after prompt write leaves delivery unknown and never replays", async ({ start, acp, dir }) => {
  const server = await start();
  const result = await server.dispatch(acp("prompt-disconnect"));
  assert.deepEqual(requests(dir), onePrompt);
  checkExit(result, "execute", "session/prompt", 23, "unknown");
  await checkHistory(server, start, result);
});

caseTest("ACP prompt success preserves code in live and historical results", async ({ start, acp, dir }) => {
  const server = await start();
  const result = await server.dispatch(acp("code-output"));
  assert.deepEqual(requests(dir), onePrompt);
  assert.equal(result.state, "completed");
  assert.equal(result.diagnostics.prompt_delivered, true);
  assert.equal(result.diagnostics.method, "session/prompt");
  assert.equal(result.output_text, "const token=readToken();");
  await checkHistory(server, start, result);
});

caseTest("ACP permission freezes silence until a successful prompt response", async ({ start, acp, dir }) => {
  const server = await start();
  const waiting = await server.dispatch({ ...acp("permission-prompt"), permission_mode: "on-request" });
  assert.equal(waiting.state, "waiting_permission");
  checkPhase(waiting, "waiting_permission");
  await delay(40);
  const { task, pending_permissions } = await server.inspect(waiting.task_id);
  checkPhase(task, "waiting_permission");
  assert.equal(task.silent_for_ms, waiting.silent_for_ms);
  assert.ok(Number.isFinite(Date.parse(task.last_activity_at)));
  const result = await server.send("respond_permission", {
    task_id: task.task_id, request_id: pending_permissions[0].request_id, decision: "allow_always", wait_ms: 8000
  });
  assert.equal(result.state, "completed");
  assert.equal(result.diagnostics.prompt_delivered, true);
  assert.deepEqual(requests(dir), onePrompt);
});

// Port of Agent-Bridge tests/test_codex_exec.py:355-408. See Agent-Bridge.LICENSE.
for (const [mode, prompt, message] of [
  ["stderr-fail", "fail before jsonl", /codex startup failed: invalid config/],
  // Bunny accepts at most 256 KiB through MCP. The upstream input is 2 MB.
  ["early-exit", "x".repeat(256 * 1024), /unexpected argument/]
]) {
  caseTest("Codex exits before JSONL: " + mode, async ({ start, codex, dir }) => {
    const server = await start();
    const result = await server.dispatch({ ...codex(mode), prompt });
    assert.equal(result.ok, true, JSON.stringify(result.error));
    const expected = mode === "early-exit" ? "exec\n" : "exec\nstdin " + prompt.length + "\n";
    assert.equal(readFileSync(join(dir, "codex.trace"), "utf8"), expected);
    checkExit(result, "execute", "codex exec", 2, "unknown");
    assert.match(result.diagnostics.stderr_summary, message);
  });
}

caseTest("Codex turn.started confirms delivery even if the CLI exits", async ({ start, codex, dir }) => {
  const server = await start();
  const result = await server.dispatch(codex("started-exit"));
  assert.equal(readFileSync(join(dir, "codex.trace"), "utf8"), "exec\nstdin 5\n");
  checkExit(result, "execute", "codex exec", 3, true);
});

caseTest("Codex waits for the agent in execute and saves completed diagnostics", async ({ start, codex, finish, waitReady }) => {
  const server = await start();
  const { task_id } = await server.dispatch(codex("hold"));
  await waitReady("codex");
  const { task } = await server.inspect(task_id);
  checkPhase(task, "execute");
  assert.equal(task.state, "running");
  finish();
  const { result } = await waitFinal(server, task_id, 8000);
  assert.equal(result.state, "completed");
  assert.equal(result.diagnostics.prompt_delivered, true);
  assert.equal(result.output_text, "recovered");
});

caseTest("ACP initialize hangs before writing a prompt", async ({ start, acp, dir }) => {
  const server = await start();
  const task = await server.dispatch({ ...acp("init-hang"), wait_ms: 0 });
  const deadline = Date.now() + 8000;
  let detail;
  do {
    await delay(50);
    detail = await server.inspect(task.task_id);
  } while (detail.task.phase !== "initialize" && Date.now() < deadline);
  checkPhase(detail.task, "initialize");
  detail = await waitFinal(server, task.task_id, 35000);
  assert.deepEqual(requests(dir), ["initialize"]);
  assert.equal(detail.task.state, "failed");
  assert.equal(detail.result.error.code, "request_timeout");
  assert.equal(detail.result.diagnostics.phase, "initialize");
  assert.equal(detail.result.diagnostics.method, "initialize");
  assert.equal(detail.result.diagnostics.prompt_delivered, false);
});

test("truncated stderr discards the incomplete credential line", async () => {
  const child = new EventEmitter();
  child.stderr = new EventEmitter();
  const suffix = "Bearer hiddenValue\nstartup-marker";
  const tail = new ByteTailBuffer(suffix.length);
  const watcher = watchProcess(child, { tail });
  child.stderr.emit("data", "Authorization: " + suffix);
  child.emit("close", 1, null);
  const result = await watcher.collect();
  assert.match(result.stderr_summary, /startup-marker/);
  assert.doesNotMatch(result.stderr_summary, /hiddenValue/);
  const legacy = Object.create(AcpConnection.prototype);
  const partial = new ByteTailBuffer(suffix.length - 2);
  partial.push(suffix);
  legacy._stderrTail = partial;
  legacy._secrets = [];
  assert.doesNotMatch(legacy.stderrSummary.text, /hiddenValue/);
  assert.match(legacy.stderrSummary.text, /startup-marker/);
});

caseTest("Codex classifies authentication before clipping the error", async ({ start, codex }) => {
  const server = await start();
  const result = await server.dispatch(codex("long-auth"));
  assert.equal(result.error.code, "auth_required");
  assert.ok(result.error.message.length < 600);
  assert.doesNotMatch(JSON.stringify(result), /hiddenValue/);
});

caseTest("Codex heartbeat logs do not count as agent activity", async ({ start, codex }) => {
  const server = await start();
  const result = await server.dispatch(codex("heartbeat"));
  assert.equal(result.error.code, "agent_process_exited");
  assert.equal(result.last_activity_at, null);
});
