import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createConductorRuntime } from "../src/conductor/runtime.mjs";
import { createLogger } from "../src/log.mjs";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const FAKE_AGENT = path.join(ROOT, "test", "fixtures", "fake-acp-agent.mjs");
const silentLogger = createLogger({ stream: { write() { return true; } } });
const TERMINAL = new Set(["completed", "cancelled", "failed", "interrupted", "unknown"]);

function setup(t, prefix) {
  const root = fs.mkdtempSync(path.join(process.env.TEMP || process.env.TMP || "/tmp", prefix));
  const workspace = path.join(root, "workspace");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(workspace, { recursive: true });
  t.after(() => {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // Temporary test directory cleanup is best effort.
    }
  });
  return { root, workspace, dataDir };
}

function waitFor(predicate, { timeoutMs = 5000, intervalMs = 25, description = "condition" } = {}) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      let value;
      try {
        value = predicate();
      } catch (error) {
        reject(error);
        return;
      }
      if (value) {
        resolve(value);
        return;
      }
      if (Date.now() - started >= timeoutMs) {
        reject(new Error("Timed out waiting for " + description));
        return;
      }
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === "EPERM");
  }
}

test("v2 end-to-end lifecycle: dispatch, inspect, follow-up resume, idempotency, result pagination and terminal cancel", async (t) => {
  const { workspace, dataDir } = setup(t, "bac-uwvy-v2-");
  const runtime = createConductorRuntime({ dataDir, logger: silentLogger });
  t.after(async () => {
    await runtime.close();
  });

  const first = await runtime.handlers.acp_dispatch({
    command: process.execPath,
    args: [FAKE_AGENT, "--scenario", "normal"],
    cwd: workspace,
    prompt: "hello v2",
    metadata: { bunny_item_id: "item-uwvy", bunny_task_id: "task-uwvy", idempotency_key: "dispatch-once" },
    wait_ms: 8000
  });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.state, "completed");
  assert.equal(first.stop_reason, "end_turn");
  assert.ok(first.output_text.startsWith("hello from fake agent"), first.output_text);

  const replay = await runtime.handlers.acp_dispatch({
    command: process.execPath,
    args: [FAKE_AGENT, "--scenario", "normal"],
    cwd: workspace,
    prompt: "hello v2",
    metadata: { bunny_item_id: "item-uwvy", bunny_task_id: "task-uwvy", idempotency_key: "dispatch-once" },
    wait_ms: 100
  });
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.task_id, first.task_id);
  assert.equal(replay.state, "completed");

  const followed = await runtime.handlers.acp_dispatch({
    task_id: first.task_id,
    prompt: "follow up v2",
    metadata: { bunny_item_id: "item-uwvy-2" },
    wait_ms: 8000
  });
  assert.equal(followed.ok, true, JSON.stringify(followed));
  assert.equal(followed.state, "completed");
  assert.equal(followed.external_session_id, first.external_session_id);
  assert.notEqual(followed.turn_id, first.turn_id);

  const fullResult = await runtime.handlers.acp_inspect({
    task_id: first.task_id,
    include_result: true,
    max_chars: 60000
  });
  assert.equal(fullResult.ok, true, JSON.stringify(fullResult));
  const fullOutput = fullResult.result.output_text;
  assert.ok(fullOutput.includes("hello from fake agent"), fullOutput);

  const inspected = await runtime.handlers.acp_inspect({
    task_id: first.task_id,
    include_events: true,
    after_cursor: 0,
    limit: 100,
    include_result: true,
    max_chars: 5
  });
  assert.equal(inspected.ok, true, JSON.stringify(inspected));
  assert.equal(inspected.task.task_id, first.task_id);
  assert.equal(inspected.task.metadata.bunny_item_id, "item-uwvy-2");
  assert.equal(inspected.task.metadata.bunny_task_id, "task-uwvy");
  assert.equal(inspected.task.turns.length, 2);
  assert.equal(inspected.task.turns[0].turn_index, 1);
  assert.equal(inspected.task.turns[1].turn_index, 2);
  assert.equal(inspected.result.final, true);
  assert.equal(inspected.result.output_text, fullOutput.slice(0, 5));
  assert.equal(inspected.result.has_more, true);
  assert.equal(inspected.result.next_result_cursor, "5");

  const continued = await runtime.handlers.acp_inspect({
    task_id: first.task_id,
    result_cursor: inspected.result.next_result_cursor,
    max_chars: 100
  });
  assert.equal(continued.ok, true, JSON.stringify(continued));
  assert.equal(continued.result.output_text, fullOutput.slice(5));
  assert.equal(continued.result.has_more, false);

  const badCursor = await runtime.handlers.acp_inspect({ task_id: first.task_id, result_cursor: "not-a-number" });
  assert.equal(badCursor.ok, false);
  assert.equal(badCursor.error.code, "invalid_params");

  const events = inspected.events.events;
  assert.ok(events.length >= 2);
  assert.ok(events.every((event) => typeof event.kind === "string" && Number.isInteger(event.cursor)));
  assert.ok(events.some((event) => event.kind === "agent_message_chunk"));

  const cancelTerminal = await runtime.handlers.acp_cancel({ task_id: first.task_id, reason: "no-op" });
  assert.equal(cancelTerminal.ok, true);
  assert.equal(cancelTerminal.accepted, false);
  assert.equal(cancelTerminal.already_terminal, true);

  const taskDocument = JSON.parse(fs.readFileSync(path.join(dataDir, "tasks", first.task_id + ".json"), "utf8"));
  assert.equal(taskDocument.schema_version, 2);
  assert.equal(taskDocument.lifecycle_state, "completed");
  assert.equal(taskDocument.active_child, null);
  assert.equal(taskDocument.active_turn_id, null);
  assert.equal(taskDocument.turns.length, 2);
  assert.equal(taskDocument.metadata.idempotency_key, undefined);
});

test("runtime.close during an active turn stops the child process and leaves terminal state on disk", async (t) => {
  const { workspace, dataDir } = setup(t, "bac-uwvy-close-");
  const runtime = createConductorRuntime({ dataDir, logger: silentLogger });

  const started = await runtime.handlers.acp_dispatch({
    command: process.execPath,
    args: [FAKE_AGENT, "--scenario", "slow-prompt", "--delay-ms", "60000"],
    cwd: workspace,
    prompt: "stay running",
    wait_ms: 150
  });
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.equal(started.state, "running");
  const active = await runtime.handlers.acp_inspect({ task_id: started.task_id });
  assert.ok(active.task.active_child);
  const pid = active.task.active_child.pid;
  assert.equal(isProcessAlive(pid), true);

  const closeStarted = Date.now();
  await runtime.close();
  const elapsed = Date.now() - closeStarted;
  assert.ok(elapsed < 4000, "runtime.close took " + elapsed + " ms");
  await waitFor(() => !isProcessAlive(pid), { timeoutMs: 4000, description: "active child exit after close" });

  const document = JSON.parse(fs.readFileSync(path.join(dataDir, "tasks", started.task_id + ".json"), "utf8"));
  assert.equal(TERMINAL.has(document.lifecycle_state), true, "unexpected close state " + document.lifecycle_state);
  assert.equal(document.active_child, null);
  assert.equal(document.active_turn_id, null);
});
