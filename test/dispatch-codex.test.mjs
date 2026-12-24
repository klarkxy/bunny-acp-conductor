// Adapted from Fei-Craft/Agent-Bridge@50f154f21fb7df37aaf65dfa0883a8b771e91911
// tests/test_codex_exec.py:150-233. MIT, Copyright (c) 2026 Fei2411, see third-party/agent-bridge/LICENSE.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createConductorRuntime } from "../src/conductor/runtime.mjs";
import { caseTest } from "./fixtures/stdio.mjs";

for (const mode of ["batch", "split", "delayed", "completed-alive"]) {
  caseTest("Codex recovers in one exec with one warning: " + mode, async ({ start, codex, dir }) => {
    const server = await start();
    const task = await server.dispatch(codex(mode));
    const page = await server.send("inspect", { task_id: task.task_id, include_events: true });
    for (const result of [task, page.result]) {
      assert.equal(result.state, "completed", JSON.stringify(result.error));
      assert.equal(result.output_text, "recovered");
      assert.deepEqual(result.diagnostics.warnings, ["retryable"]);
      assert.equal(result.warnings, undefined);
    }
    const warnings = page.events.events.filter(event => event.kind === "codex_warning");
    assert.deepEqual(warnings.map(event => event.payload.message), ["retryable"]);
    assert.equal(readFileSync(join(dir, "exec.log"), "utf8"), mode + "\n");
  });
}

caseTest("Codex bounds and redacts warnings in results and events", async ({ start, codex }) => {
  const server = await start();
  const task = await server.dispatch(codex("warnings"));
  const page = await server.send("inspect", { task_id: task.task_id, include_events: true, limit: 50 });
  assert.equal(task.state, "completed");
  assert.doesNotMatch(JSON.stringify([task, page]), /abcdef1234567890|DEMO_MARKER/);
  const warnings = task.diagnostics.warnings;
  assert.ok(warnings.length > 0 && warnings.length <= 8);
  assert.ok(warnings.every(text => text.length <= 1024));
  assert.deepEqual(page.result.diagnostics.warnings, warnings);
  assert.deepEqual(page.events.events.filter(e => e.kind === "codex_warning").map(e => e.payload.message), warnings);
});

caseTest("Codex settles a hard failure while the CLI stays alive", async ({ start, codex, dir }) => {
  const server = await start();
  const task = await server.dispatch(codex("failed-alive"));
  const { result } = await server.inspect(task.task_id);
  assert.equal(result.final, true);
  assert.equal(result.state, "failed");
  assert.equal(result.error.code, "auth_required");
  assert.match(result.error.message, /401 Unauthorized/);
  assert.equal(readFileSync(join(dir, "exec.log"), "utf8"), "failed-alive\n");
});

function messages(page) {
  return page.events.events.filter(e => e.kind === "agent_message_chunk").map(e => e.payload.content.text).join("");
}

for (const [mode, expected] of [["double", "two"], ["explicit", "first draft"]]) {
  caseTest("Codex keeps both messages in events and selects one answer: " + mode, async ({ start, codex }) => {
    const server = await start();
    const task = await server.dispatch(codex(mode));
    const page = await server.send("inspect", { task_id: task.task_id, include_events: true });
    assert.equal(task.state, "completed");
    assert.equal(task.output_text, expected);
    assert.equal(page.result.output_text, expected);
    assert.equal(messages(page), "first drafttwo");
    assert.equal(page.result.usage.input_tokens, 3);
    assert.ok(page.events.events.some(e => e.kind === "tool_call"));
  });
}

for (const [mode, code, message] of [
  ["failed", "agent_error", /quota exceeded/],
  ["error", "agent_error", /boom/],
  ["incomplete", "agent_error", /before completing/],
  ["startup", "agent_process_exited", /invalid config/],
  ["auth", "auth_required", /401 Unauthorized/]
]) {
  caseTest("Codex fails with a terminal result: " + mode, async ({ start, codex }) => {
    const server = await start();
    const task = await server.dispatch(codex(mode));
    const { result } = await server.inspect(task.task_id);
    assert.equal(task.state, mode === "startup" ? "unknown" : "failed");
    assert.equal(task.error.code, code);
    assert.equal(result.final, true);
    assert.equal(result.error.code, code);
    assert.match(result.error.message, message);
    assert.equal(result.output_text, "");
    if (mode === "failed" || mode === "startup") {
      assert.equal(result.error.details.exit_code, mode === "failed" ? 1 : 2);
    }
  });
}

for (const cancel of [false, true]) {
  caseTest("Codex draft stays out of the result cursor until " + (cancel ? "cancel" : "completion"), async ({ start, codex, waitReady, finish }) => {
    const server = await start();
    const task = await server.dispatch({ ...codex("draft"), wait_ms: 0 });
    await waitReady("codex");
    const task_id = task.task_id;
    let page;
    for (let i = 0; i < 5; i++) {
      page = await server.send("inspect", { task_id, include_events: true, wait_ms: 200 });
      if (page.timed_out && messages(page)) break;
    }
    assert.equal(page.timed_out, true);
    assert.equal(page.result.final, false);
    assert.match(messages(page), /first draft/);
    assert.equal(page.result.output_text, "");
    assert.equal(page.result.next_result_cursor, "0");
    if (cancel) await server.send("cancel", { task_id });
    else finish();
    const deadline = Date.now() + 8000;
    let result;
    do {
      ({ result } = await server.send("inspect", {
        task_id, result_cursor: page.result.next_result_cursor, wait_ms: Math.max(0, deadline - Date.now())
      }));
    } while (!result.final && Date.now() < deadline);
    assert.equal(result.final, true);
    assert.equal(result.state, cancel ? "cancelled" : "completed");
    assert.equal(result.output_text, cancel ? "" : "recovered");
  });
}

test("Codex acp_inspect and reopen preserve the selected final answer and diagnostics", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bunny-codex-result-"));
  const dataDir = join(dir, "data");
  const cli = fileURLToPath(new URL("./fixtures/stdio-codex.mjs", import.meta.url));
  const runtime = createConductorRuntime({ dataDir });
  let reopened = null;
  t.after(async () => {
    await runtime.close().catch(() => {});
    if (reopened) await reopened.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  const cases = [
    { mode: "double", status: "completed", output: "two", warnings: [] },
    { mode: "explicit", status: "completed", output: "first draft", warnings: [] },
    { mode: "incomplete", status: "failed", output: "", warnings: [] },
    { mode: "error", status: "failed", output: "", warnings: ["boom"] },
    { mode: "batch", status: "completed", output: "recovered", warnings: ["retryable"] }
  ];
  const taskIds = [];
  for (const item of cases) {
    const dispatched = await runtime.handlers.acp_dispatch({
      driver: "codex",
      command: process.execPath,
      args: [cli, item.mode, dir],
      cwd: dir,
      prompt: "hello",
      wait_ms: 8000
    });
    assert.equal(dispatched.state, item.status, item.mode);
    assert.equal(dispatched.output_text, item.output, item.mode);
    const inspected = await runtime.handlers.acp_inspect({ task_id: dispatched.task_id });
    assert.equal(inspected.ok, true, item.mode);
    assert.equal(inspected.result.final, true, item.mode);
    assert.equal(inspected.result.state, item.status, item.mode);
    assert.equal(inspected.result.output_text, item.output, item.mode);
    if (item.warnings !== null) {
      assert.deepEqual(inspected.result.diagnostics.warnings, item.warnings, item.mode);
    }
    taskIds.push({ ...item, task_id: dispatched.task_id });
  }

  await runtime.close();
  reopened = createConductorRuntime({ dataDir });
  for (const item of taskIds) {
    const inspected = await reopened.handlers.acp_inspect({ task_id: item.task_id });
    assert.equal(inspected.ok, true, "reopened " + item.mode);
    assert.equal(inspected.result.final, true, "reopened " + item.mode);
    assert.equal(inspected.result.state, item.status, "reopened " + item.mode);
    assert.equal(inspected.result.output_text, item.output, "reopened " + item.mode);
    if (item.warnings !== null) {
      assert.deepEqual(inspected.result.diagnostics.warnings, item.warnings, "reopened " + item.mode);
    }
  }
});
