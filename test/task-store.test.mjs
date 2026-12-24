import { departedOwner, simulateRestart } from "./fixtures/departed-owner.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { ERROR_CODES } from "../src/errors.mjs";
import { getDataPaths } from "../src/paths.mjs";
import { openStore } from "../src/store.mjs";
import { TaskStore, TASK_SCHEMA_VERSION, writeJsonAtomic } from "../src/task-store.mjs";
import { getProcessStartTimeAsync, isProcessAlive } from "../src/store/process-info.mjs";
import { createConductorRuntime } from "../src/conductor/runtime.mjs";
import { createLogger } from "../src/log.mjs";
import { makeFakeProfile } from "./fixtures/acp-test-helpers.mjs";

function tempDir(t, prefix = "bac-task-store-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => removeDir(dir));
  return dir;
}

function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best effort cleanup.
  }
}

async function waitFor(predicate, { timeoutMs = 4000, intervalMs = 20, description = "condition" } = {}) {
  const started = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - started >= timeoutMs) {
      throw new Error("Timed out waiting for " + description);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

function sha(seed) {
  return (seed.repeat(64)).slice(0, 64);
}

function makeStoredTaskDocument(taskId, { updatedAt, state = "completed", cwd = "/workspace/a" } = {}) {
  const timestamp = updatedAt ?? "2026-12-19T00:00:00.000Z";
  return {
    schema_version: TASK_SCHEMA_VERSION,
    task_id: taskId,
    agent_id: "opencode",
    profile_id: "opencode",
    driver: "acp",
    launch: { command: "opencode", args: ["acp"] },
    cwd,
    external_session_id: "sess-" + taskId,
    lifecycle_state: state,
    permission_mode: "workspace-write",
    model: null,
    mode: null,
    forced_cancel: false,
    metadata: { bunny_item_id: null, bunny_task_id: null },
    active_child: null,
    active_turn_id: null,
    latest_turn_id: "turn-" + taskId,
    last_error: null,
    created_at: timestamp,
    updated_at: timestamp,
    turns: [
      {
        turn_id: "turn-" + taskId,
        turn_index: 1,
        prompt: [{ type: "text", text: "hello" }],
        state,
        stop_reason: state === "completed" ? "end_turn" : null,
        output_text: "answer for " + taskId,
        tool_calls_summary: [],
        usage: null,
        error: null,
        diagnostics: { phase: null, error_class: null, prompt_delivered: true },
        forced_cancel: false,
        started_at: timestamp,
        completed_at: timestamp
      }
    ]
  };
}

test("replay and late frames advance the cursor without refreshing live activity", async (t) => {
  let now = "2026-12-19T00:00:01.000Z";
  const store = new TaskStore({ dataDir: tempDir(t), now: () => now });
  await store.open();
  t.after(() => store.close());
  const taskId = "task_00000000-0000-4000-8000-000000000001";
  const task = makeStoredTaskDocument(taskId, { state: "running" });
  store.putRecord(task);
  const frame = { task_id: taskId, turn_id: task.latest_turn_id, type: "agent_message_chunk" };
  const live = store.appendEvent(frame);
  assert.equal(store.getRecord(taskId).last_event_at, now);
  now = "2026-12-19T00:01:00.000Z";
  store.appendEvent({ ...frame, replay: true });
  store.appendEvent({ ...frame, late: true });
  const record = store.getRecord(taskId);
  assert.equal(record.last_event_seq, live.seq + 2);
  assert.equal(record.last_event_at, live.ts);
  assert.equal(record.updated_at, live.ts);
});

test("task-store persists one compact JSON file per task and never rewrites it for streaming chunks", async (t) => {
  const dataDir = tempDir(t);
  const store = await openStore({ dataDir });
  try {
    const promptSha = sha("a");
    const created = await store.createTask({
      agent_profile_id: "example-agent",
      cwd: dataDir,
      prompt_sha256: promptSha,
      prompt_bytes: 5,
      prompt_summary: "hello"
    });
    const taskId = created.task.task_id;
    const turnId = created.turn.turn_id;
    assert.equal(created.task.bunny_item_id, null);
    assert.equal(created.task.bunny_task_id, null);

    await store.transitionTask({ task_id: taskId, to: "starting" });
    await store.bindSession({ task_id: taskId, external_session_id: "sess-stream-1" });
    await store.writeTurnRequest({
      task_id: taskId,
      turn_id: turnId,
      request: {
        task_id: taskId,
        turn_id: turnId,
        seq: 1,
        external_session_id: "sess-stream-1",
        agent_profile_id: "example-agent",
        cwd: dataDir,
        idempotency_key: null,
        prompt_sha256: promptSha,
        prompt_bytes: 5,
        prompt_summary: "hello",
        prompt: [{ type: "text", text: "hello" }],
        truncated: false,
        created_at: created.turn.started_at
      }
    });
    await store.registerActiveChild(taskId, {
      pid: process.pid,
      started_at: new Date().toISOString(),
      command: "fake-agent"
    });
    await store.transitionTurn({ task_id: taskId, turn_id: turnId, to: "dispatching" });
    await store.transitionTurn({ task_id: taskId, turn_id: turnId, to: "dispatched" });

    const filePath = store.paths.taskFile(taskId);
    assert.equal(fs.existsSync(filePath), true);
    const beforeStreaming = fs.readFileSync(filePath, "utf8");
    const beforeDisk = JSON.parse(beforeStreaming);
    assert.notEqual(beforeDisk.active_child, null);
    assert.equal(beforeDisk.active_turn_id, turnId);

    const chunks = [];
    let renameWrites = 0;
    const originalRename = fs.renameSync;
    fs.renameSync = (...args) => {
      renameWrites += 1;
      return originalRename(...args);
    };
    try {
      for (let index = 0; index < 50; index += 1) {
        const text = "chunk-" + index + "|";
        chunks.push(text);
        const event = await store.appendEvent({
          task_id: taskId,
          turn_id: turnId,
          type: "agent_message_chunk",
          payload: { content: { type: "text", text } }
        });
        assert.equal(event.seq, index + 1);
      }
    } finally {
      fs.renameSync = originalRename;
    }
    assert.equal(renameWrites, 0, "streaming chunks must stay in memory");
    assert.equal(fs.readFileSync(filePath, "utf8"), beforeStreaming);

    const outputText = chunks.join("");
    const result = {
      task_id: taskId,
      turn_id: turnId,
      status: "completed",
      outcome: "completed",
      stop_reason: "end_turn",
      prompt_delivered: true,
      forced_cancel: null,
      reason: null,
      output_text: outputText,
      output_chars: Array.from(outputText).length,
      output_truncated: false,
      tool_calls: [{ tool_call_id: "call-1", name: "read", kind: "read", status: "completed", title: "Read", locations: null, output_summary: "ok" }],
      tool_calls_truncated: false,
      usage: { input_tokens: 3, output_tokens: 4 },
      duration_ms: 5,
      started_at: created.turn.started_at,
      finished_at: "2026-12-19T00:00:05.000Z",
      finalized_at: "2026-12-19T00:00:05.000Z",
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
    await store.transitionTurn({ task_id: taskId, turn_id: turnId, to: "completed", patch: { stop_reason: "end_turn" } }, { result });

    const disk = JSON.parse(fs.readFileSync(filePath, "utf8"));
    assert.deepEqual(Object.keys(disk), [
      "schema_version",
      "task_id",
      "revision",
      "owner",
      "agent_id",
      "profile_id",
      "driver",
      "launch",
      "cwd",
      "external_session_id",
      "lifecycle_state",
      "permission_mode",
      "model",
      "mode",
      "forced_cancel",
      "metadata",
      "active_child",
      "active_turn_id",
      "latest_turn_id",
      "last_error",
      "created_at",
      "updated_at",
      "turns"
    ]);
    assert.equal(disk.schema_version, 2);
    assert.equal(disk.task_id, taskId);
    assert.equal(disk.external_session_id, "sess-stream-1");
    assert.equal(disk.lifecycle_state, "completed");
    assert.deepEqual(disk.metadata, { bunny_item_id: null, bunny_task_id: null });
    assert.equal(disk.active_child, null);
    assert.equal(disk.active_turn_id, null);
    assert.equal(disk.latest_turn_id, turnId);
    assert.equal(disk.turns.length, 1);
    assert.deepEqual(Object.keys(disk.turns[0]), [
      "turn_id",
      "turn_index",
      "prompt",
      "state",
      "stop_reason",
      "output_text",
      "tool_calls_summary",
      "usage",
      "error",
      "diagnostics",
      "forced_cancel",
      "started_at",
      "completed_at"
    ]);
    assert.equal(disk.turns[0].state, "completed");
    assert.equal(disk.turns[0].output_text, outputText);
    assert.match(disk.turns[0].output_text, /chunk-49\|$/);
    assert.deepEqual(disk.turns[0].prompt, [{ type: "text", text: "hello" }]);
    assert.equal(disk.turns[0].tool_calls_summary.length, 1);
    assert.equal(disk.turns[0].usage.output_tokens, 4);
    assert.equal(fs.existsSync(path.join(dataDir, "store", "state.json")), false);
    assert.equal(fs.existsSync(path.join(dataDir, "store", "events")), false);
    assert.equal(fs.existsSync(path.join(dataDir, "store", "results")), false);
    assert.equal(fs.existsSync(path.join(dataDir, ".owner.lock")), false);
  } finally {
    await store.close();
  }

  const reopened = await openStore({ dataDir });
  try {
    const summaries = reopened.listTasks();
    assert.equal(summaries.length, 1);
    const taskId = summaries[0].task_id;
    assert.equal(reopened.getTask(taskId).status, "completed");
    const turnId = reopened.listTurns(taskId)[0].turn_id;
    const historical = reopened.readTurnResult(turnId);
    assert.equal(historical.status, "completed");
    assert.match(historical.output_text, /chunk-49\|$/);
    assert.equal(historical.usage.output_tokens, 4);
    const events = reopened.listEvents(taskId, { after_cursor: 0, limit: 100 });
    assert.deepEqual(events.events, []);
    assert.equal(events.next_cursor, 0);
    assert.equal(events.has_more, false);
  } finally {
    await reopened.close();
  }
});

test("updateTask persists last_error updates across reopen", async (t) => {
  const dataDir = tempDir(t);
  let store = await openStore({ dataDir });
  let taskId = null;
  try {
    const created = await store.createTask({
      agent_profile_id: "example-agent",
      cwd: dataDir,
      prompt_sha256: sha("a"),
      prompt_bytes: 5,
      prompt_summary: "hello"
    });
    taskId = created.task.task_id;
    await store.updateTask(taskId, {
      last_error: { code: "internal_error", message: "persisted error", retryable: false, details: {} }
    });
  } finally {
    await store.close();
  }
  store = await openStore({ dataDir });
  try {
    const task = store.getTask(taskId);
    assert.equal(task.last_error?.code, "internal_error");
    assert.equal(task.last_error?.message, "persisted error");
  } finally {
    await store.close();
  }
});

test("transitionTurn preserves active_child only with the explicit preserveActiveChild option", async (t) => {
  const dataDir = tempDir(t);
  const store = await openStore({ dataDir });
  try {
    async function completeTask(key, options) {
      const created = await store.createTask({
        agent_profile_id: "example-agent",
        cwd: dataDir,
        prompt_sha256: sha("a"),
        prompt_bytes: 5,
        prompt_summary: "hello",
        bunny_item_id: "item-" + key,
        bunny_task_id: "task-" + key,
        idempotency_key: "create-" + key
      });
      const taskId = created.task.task_id;
      const turnId = created.turn.turn_id;
      await store.transitionTask({ task_id: taskId, to: "starting" });
      await store.bindSession({ task_id: taskId, external_session_id: "sess-" + key });
      await store.transitionTurn({ task_id: taskId, turn_id: turnId, to: "dispatching" });
      await store.transitionTurn({ task_id: taskId, turn_id: turnId, to: "dispatched" });
      await store.registerActiveChild(taskId, {
        pid: process.pid,
        started_at: new Date().toISOString(),
        command: process.execPath
      });
      await store.transitionTurn(
        { task_id: taskId, turn_id: turnId, to: "completed", patch: { stop_reason: "end_turn" } },
        options
      );
      const task = store.getTask(taskId);
      const disk = JSON.parse(fs.readFileSync(path.join(dataDir, "tasks", taskId + ".json"), "utf8"));
      return { task, disk };
    }

    const preserved = await completeTask("preserve", { preserveActiveChild: true });
    assert.equal(preserved.task.status, "completed");
    assert.equal(preserved.task.active_child?.pid, process.pid);
    assert.equal(preserved.disk.active_child?.pid, process.pid);

    const cleared = await completeTask("clear");
    assert.equal(cleared.task.active_child, null);
    assert.equal(cleared.disk.active_child, null);

    await assert.rejects(
      () => completeTask("invalid", { preserveActiveChild: "yes" }),
      /Turn transition options are invalid/
    );
  } finally {
    await store.close();
  }
});

test("startup recovery validates active_child identity, kills the orphan and marks unfinished tasks interrupted", async (t) => {
  const dataDir = tempDir(t);
  const tasksDir = path.join(dataDir, "tasks");
  fs.mkdirSync(tasksDir, { recursive: true });
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
    windowsHide: true
  });
  t.after(() => {
    if (Number.isInteger(child.pid) && isProcessAlive(child.pid)) {
      try {
        process.kill(child.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  });
  const pid = await waitFor(() => (Number.isInteger(child.pid) && isProcessAlive(child.pid) ? child.pid : null), {
    description: "sleeper child pid"
  });
  const startedAt = await waitFor(() => getProcessStartTimeAsync(pid), {
    timeoutMs: 6000,
    description: "sleeper start time"
  });
  assert.equal(typeof startedAt, "string");

  const taskId = "task_crash_orphan";
  const turnId = "turn_crash_orphan";
  const timestamp = "2026-12-19T01:00:00.000Z";
  const document = {
    schema_version: 2,
    owner: departedOwner,
    task_id: taskId,
    agent_id: "opencode",
    profile_id: "opencode",
    driver: "acp",
    launch: { command: "opencode", args: ["acp"] },
    cwd: dataDir,
    external_session_id: "sess-keep-me",
    lifecycle_state: "running",
    permission_mode: "workspace-write",
    model: null,
    mode: null,
    forced_cancel: false,
    metadata: { bunny_item_id: null, bunny_task_id: null },
    active_child: { pid, started_at: startedAt, process_started_at: startedAt, command: process.execPath },
    active_turn_id: turnId,
    latest_turn_id: turnId,
    last_error: null,
    created_at: timestamp,
    updated_at: timestamp,
    turns: [
      {
        turn_id: turnId,
        turn_index: 1,
        prompt: [{ type: "text", text: "do work" }],
        state: "running",
        stop_reason: null,
        output_text: "partial output before crash",
        tool_calls_summary: [],
        usage: null,
        error: null,
        diagnostics: null,
        forced_cancel: false,
        started_at: timestamp,
        completed_at: null
      }
    ]
  };
  writeJsonAtomic(path.join(tasksDir, taskId + ".json"), document);

  const store = await openStore({ dataDir });
  try {
    await waitFor(() => !isProcessAlive(pid), { timeoutMs: 6000, description: "orphan child killed" });
    const task = store.getTask(taskId);
    assert.equal(task.status, "interrupted");
    assert.equal(task.external_session_id, "sess-keep-me");
    assert.equal(task.active_child, null);
    const turn = store.getTurn(turnId);
    assert.equal(turn.phase, "interrupted");
    assert.equal(turn.output_text, "partial output before crash");
    assert.equal(turn.diagnostics.interrupted_reason, "host_restarted");
    const disk = JSON.parse(fs.readFileSync(path.join(tasksDir, taskId + ".json"), "utf8"));
    assert.equal(disk.lifecycle_state, "interrupted");
    assert.equal(disk.external_session_id, "sess-keep-me");
    assert.equal(disk.active_child, null);
    assert.equal(disk.turns[0].state, "interrupted");
    assert.equal(disk.turns[0].output_text, "partial output before crash");
    assert.equal(disk.turns[0].diagnostics.interrupted_reason, "host_restarted");
  } finally {
    await store.close();
  }
});

test("startup recovery clears a stale active_child when process identity does not match", async (t) => {
  const dataDir = tempDir(t);
  const tasksDir = path.join(dataDir, "tasks");
  fs.mkdirSync(tasksDir, { recursive: true });
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
    windowsHide: true
  });
  t.after(() => {
    if (Number.isInteger(child.pid) && isProcessAlive(child.pid)) {
      try {
        process.kill(child.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  });
  const pid = await waitFor(() => (Number.isInteger(child.pid) && isProcessAlive(child.pid) ? child.pid : null), {
    description: "unrelated sleeper pid"
  });
  const startedAt = await waitFor(() => getProcessStartTimeAsync(pid), {
    timeoutMs: 6000,
    description: "unrelated sleeper start time"
  });
  const taskId = "task_identity_mismatch";
  const turnId = "turn_identity_mismatch";
  const timestamp = "2026-12-19T01:00:00.000Z";
  writeJsonAtomic(path.join(tasksDir, taskId + ".json"), {
    schema_version: 2,
    owner: departedOwner,
    task_id: taskId,
    agent_id: "opencode",
    profile_id: "opencode",
    driver: "acp",
    launch: { command: "opencode", args: ["acp"] },
    cwd: dataDir,
    external_session_id: "sess-mismatch",
    lifecycle_state: "running",
    permission_mode: "workspace-write",
    model: null,
    mode: null,
    forced_cancel: false,
    metadata: { bunny_item_id: null, bunny_task_id: null },
    active_child: {
      pid,
      started_at: startedAt,
      process_started_at: new Date(Date.parse(startedAt) - 60000).toISOString(),
      command: process.execPath
    },
    active_turn_id: turnId,
    latest_turn_id: turnId,
    last_error: null,
    created_at: timestamp,
    updated_at: timestamp,
    turns: [
      {
        turn_id: turnId,
        turn_index: 1,
        prompt: [{ type: "text", text: "do work" }],
        state: "running",
        stop_reason: null,
        output_text: "partial output before mismatch",
        tool_calls_summary: [],
        usage: null,
        error: null,
        diagnostics: null,
        forced_cancel: false,
        started_at: timestamp,
        completed_at: null
      }
    ]
  });

  const logLines = [];
  const logger = createLogger({ stream: { write(chunk) { logLines.push(String(chunk)); return true; } } });
  const store = await openStore({ dataDir, logger });
  try {
    assert.equal(isProcessAlive(pid), true, "unrelated process must survive recovery");
    const task = store.getTask(taskId);
    assert.equal(task.status, "interrupted");
    assert.equal(task.external_session_id, "sess-mismatch");
    assert.equal(task.active_child, null);
    const disk = JSON.parse(fs.readFileSync(path.join(tasksDir, taskId + ".json"), "utf8"));
    assert.equal(disk.active_child, null);
    assert.equal(disk.turns[0].state, "interrupted");
    assert.equal(disk.turns[0].output_text, "partial output before mismatch");
    assert.ok(logLines.join("").includes("orphan_process_identity_mismatch"), logLines.join(""));
  } finally {
    await store.close();
  }
});

test("startup recovery cleans active_child left on a terminal task without rewriting its terminal state", async (t) => {
  const dataDir = tempDir(t);
  const tasksDir = path.join(dataDir, "tasks");
  fs.mkdirSync(tasksDir, { recursive: true });
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
    windowsHide: true
  });
  t.after(() => {
    if (Number.isInteger(child.pid) && isProcessAlive(child.pid)) {
      try {
        process.kill(child.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  });
  const pid = await waitFor(() => (Number.isInteger(child.pid) && isProcessAlive(child.pid) ? child.pid : null), {
    description: "terminal orphan pid"
  });
  const startedAt = await waitFor(() => getProcessStartTimeAsync(pid), {
    timeoutMs: 6000,
    description: "terminal orphan start time"
  });
  const taskId = "task_terminal_orphan";
  const turnId = "turn_terminal_orphan";
  const timestamp = "2026-12-19T01:00:00.000Z";
  writeJsonAtomic(path.join(tasksDir, taskId + ".json"), {
    schema_version: 2,
    owner: departedOwner,
    task_id: taskId,
    agent_id: "opencode",
    profile_id: "opencode",
    driver: "acp",
    launch: { command: "opencode", args: ["acp"] },
    cwd: dataDir,
    external_session_id: "sess-terminal",
    lifecycle_state: "unknown",
    permission_mode: "workspace-write",
    model: null,
    mode: null,
    forced_cancel: false,
    metadata: { bunny_item_id: null, bunny_task_id: null },
    active_child: { pid, started_at: startedAt, process_started_at: startedAt, command: process.execPath },
    active_turn_id: null,
    latest_turn_id: turnId,
    last_error: null,
    created_at: timestamp,
    updated_at: timestamp,
    turns: [
      {
        turn_id: turnId,
        turn_index: 1,
        prompt: [{ type: "text", text: "do work" }],
        state: "unknown",
        stop_reason: null,
        output_text: "terminal output preserved",
        tool_calls_summary: [],
        usage: null,
        error: null,
        diagnostics: null,
        forced_cancel: null,
        started_at: timestamp,
        completed_at: timestamp
      }
    ]
  });

  const store = new TaskStore({ dataDir });
  const report = await store.open();
  try {
    await waitFor(() => !isProcessAlive(pid), { timeoutMs: 6000, description: "terminal orphan killed" });
    const record = store.getRecord(taskId);
    assert.equal(record.status, "unknown");
    assert.equal(record.external_session_id, "sess-terminal");
    assert.equal(record.active_child, null);
    const turn = record.turns.find((entry) => entry.turn_id === turnId);
    assert.equal(turn.phase, "unknown");
    assert.equal(turn.output_text, "terminal output preserved");
    const disk = JSON.parse(fs.readFileSync(path.join(tasksDir, taskId + ".json"), "utf8"));
    assert.equal(disk.lifecycle_state, "unknown");
    assert.equal(disk.external_session_id, "sess-terminal");
    assert.equal(disk.active_child, null);
    assert.equal(disk.turns[0].state, "unknown");
    assert.equal(disk.turns[0].output_text, "terminal output preserved");
    assert.ok(report.recovered.some((entry) => entry.task_id === taskId && entry.action === "cleared_orphan_child"), JSON.stringify(report));
  } finally {
    await store.close();
  }
});

test("task-store listTasks sorts by updated_at, filters and skips corrupt files with a stderr warning", async (t) => {
  const dataDir = tempDir(t);
  const tasksDir = path.join(dataDir, "tasks");
  fs.mkdirSync(tasksDir, { recursive: true });
  writeJsonAtomic(path.join(tasksDir, "task_old.json"), makeStoredTaskDocument("task_old", {
    updatedAt: "2026-12-19T00:00:00.000Z",
    cwd: "/workspace/a"
  }));
  writeJsonAtomic(path.join(tasksDir, "task_new.json"), makeStoredTaskDocument("task_new", {
    updatedAt: "2026-12-19T00:00:10.000Z",
    state: "failed",
    cwd: "/workspace/b"
  }));
  writeJsonAtomic(path.join(tasksDir, "task_mid.json"), makeStoredTaskDocument("task_mid", {
    updatedAt: "2026-12-19T00:00:05.000Z",
    cwd: "/workspace/a"
  }));
  fs.writeFileSync(path.join(tasksDir, "task_corrupt.json"), "{ not valid json", "utf8");
  fs.writeFileSync(path.join(tasksDir, "task_bad_schema.json"), JSON.stringify({ schema_version: 1, task_id: "task_bad_schema" }), "utf8");
  fs.writeFileSync(path.join(tasksDir, "notes.txt"), "ignore me", "utf8");

  const warnings = [];
  const stderr = { write(chunk) { warnings.push(String(chunk)); return true; } };
  const taskStore = new TaskStore({ dataDir, stderr, recoverOnOpen: false });
  await taskStore.open();
  try {
    const all = taskStore.listTasks();
    assert.deepEqual(all.map((task) => task.task_id), ["task_new", "task_mid", "task_old"]);
    assert.equal(all[0].state, "failed");
    assert.equal("output_text" in all[0].turns[0], false);
    assert.equal("prompt" in all[0].turns[0], false);

    const limited = taskStore.listTasks({ limit: 2 });
    assert.deepEqual(limited.map((task) => task.task_id), ["task_new", "task_mid"]);

    const completed = taskStore.listTasks({ state: "completed" });
    assert.deepEqual(completed.map((task) => task.task_id), ["task_mid", "task_old"]);

    const inWorkspaceA = taskStore.listTasks({ cwd: "/workspace/a" });
    assert.deepEqual(inWorkspaceA.map((task) => task.task_id), ["task_mid", "task_old"]);

    const warningsText = warnings.join("");
    assert.equal(warningsText.includes("task_corrupt.json"), true);
    assert.equal(warningsText.includes("task_bad_schema.json"), true);
  } finally {
    await taskStore.close();
  }

  const paths = getDataPaths(dataDir);
  assert.throws(() => paths.taskFile("../evil"), TypeError);
  assert.throws(() => paths.taskFile("a.b"), TypeError);
  assert.throws(() => paths.taskFile(""), TypeError);
  assert.throws(() => paths.taskFile("a/b"), TypeError);
  const safe = new TaskStore({ dataDir, recoverOnOpen: false });
  await safe.open();
  try {
    assert.equal(safe.getRecord("../evil"), null);
    assert.equal(safe.getRecord("task.with.dot"), null);
    assert.equal(safe.getRecord("task_missing"), null);
  } finally {
    await safe.close();
  }
});

test("optional metadata, in-memory idempotency and reopenTaskForForceResume follow the v2 lifecycle", async (t) => {
  const dataDir = tempDir(t);
  let store = await openStore({ dataDir });
  const promptSha = sha("b");
  const promptSummary = "work";
  try {
    const first = await store.createTask({
      agent_profile_id: "opencode",
      cwd: dataDir,
      prompt_sha256: promptSha,
      prompt_bytes: 4,
      prompt_summary: promptSummary
    });
    const second = await store.createTask({
      agent_profile_id: "opencode",
      cwd: dataDir,
      prompt_sha256: promptSha,
      prompt_bytes: 4,
      prompt_summary: promptSummary
    });
    assert.notEqual(first.task.task_id, second.task.task_id);
    assert.deepEqual(JSON.parse(fs.readFileSync(store.paths.taskFile(first.task.task_id), "utf8")).metadata, {
      bunny_item_id: null,
      bunny_task_id: null
    });

    const keyed = await store.createTask({
      agent_profile_id: "opencode",
      cwd: dataDir,
      prompt_sha256: promptSha,
      prompt_bytes: 4,
      prompt_summary: promptSummary,
      idempotency_key: "idem-key-1"
    });
    const keyedReplay = await store.createTask({
      agent_profile_id: "opencode",
      cwd: dataDir,
      prompt_sha256: promptSha,
      prompt_bytes: 4,
      prompt_summary: promptSummary,
      idempotency_key: "idem-key-1"
    });
    assert.equal(keyedReplay.reused, true);
    assert.equal(keyedReplay.task.task_id, keyed.task.task_id);
    assert.equal("idempotency_key" in JSON.parse(fs.readFileSync(store.paths.taskFile(keyed.task.task_id), "utf8")), false);

    // Force-resume lifecycle: interrupted task with a session can be reopened and followed up.
    const resumable = await store.createTask({
      agent_profile_id: "opencode",
      cwd: dataDir,
      prompt_sha256: sha("c"),
      prompt_bytes: 4,
      prompt_summary: "first"
    });
    const taskId = resumable.task.task_id;
    const turnId = resumable.turn.turn_id;
    await store.transitionTask({ task_id: taskId, to: "starting" });
    await store.bindSession({ task_id: taskId, external_session_id: "sess-force-resume" });
    await store.transitionTurn({ task_id: taskId, turn_id: turnId, to: "dispatching" });
    await store.transitionTurn({ task_id: taskId, turn_id: turnId, to: "dispatched" });
    simulateRestart(dataDir, taskId);
    await store.recoverOnStartup();
    assert.equal(store.getTask(taskId).status, "interrupted");
    assert.equal(store.getTask(taskId).external_session_id, "sess-force-resume");
    await assert.rejects(
      () => store.followUp({
        task_id: taskId,
        prompt_sha256: sha("d"),
        prompt_bytes: 4,
        prompt_summary: "next"
      }),
      (error) => error.code === ERROR_CODES.TASK_NOT_FOLLOWABLE
    );
    const reopened = await store.reopenTaskForForceResume(taskId);
    assert.equal(reopened.task_id, taskId);
    assert.equal(reopened.external_session_id, "sess-force-resume");
    assert.equal(reopened.forced_cancel, false);
    const followed = await store.followUp({
      task_id: taskId,
      prompt_sha256: sha("d"),
      prompt_bytes: 4,
      prompt_summary: "next"
    });
    assert.equal(followed.reused, false);
    assert.equal(followed.task.status, "starting");
    assert.equal(followed.turn.seq, 2);
    const persisted = JSON.parse(fs.readFileSync(store.paths.taskFile(taskId), "utf8"));
    assert.equal(persisted.lifecycle_state, "starting");
    assert.equal(persisted.external_session_id, "sess-force-resume");
    assert.equal(persisted.turns.length, 2);

    const missingSession = await store.createTask({
      agent_profile_id: "opencode",
      cwd: dataDir,
      prompt_sha256: sha("e"),
      prompt_bytes: 4,
      prompt_summary: "no session"
    });
    await store.transitionTask({ task_id: missingSession.task.task_id, to: "starting" });
    await store.transitionTurn({ task_id: missingSession.task.task_id, turn_id: missingSession.turn.turn_id, to: "dispatching" });
    await store.transitionTurn({ task_id: missingSession.task.task_id, turn_id: missingSession.turn.turn_id, to: "dispatched" });
    simulateRestart(dataDir, missingSession.task.task_id);
    await store.recoverOnStartup();
    await assert.rejects(
      () => store.reopenTaskForForceResume(missingSession.task.task_id),
      (error) => error.code === "external_session_id_missing"
    );
  } finally {
    await store.close();
  }

  store = await openStore({ dataDir, recoverOnOpen: false });
  try {
    // In-memory idempotency is process-scoped only.
    const afterRestart = await store.createTask({
      agent_profile_id: "opencode",
      cwd: dataDir,
      prompt_sha256: promptSha,
      prompt_bytes: 4,
      prompt_summary: promptSummary,
      idempotency_key: "idem-key-1"
    });
    assert.equal(afterRestart.reused, false);
    assert.equal(fs.existsSync(path.join(dataDir, "store", "state.json")), false);
    assert.equal(fs.existsSync(path.join(dataDir, ".owner.lock")), false);
  } finally {
    await store.close();
  }
});

test("runtime startup backfill preserves interrupted output, tool calls and usage stored in the task file", async (t) => {
  const dataDir = tempDir(t);
  const workspace = path.join(dataDir, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  const silentLogger = createLogger({ stream: { write() { return true; } } });
  fs.writeFileSync(
    path.join(dataDir, "config.json"),
    JSON.stringify({
      schemaVersion: 1,
      profiles: [makeFakeProfile(workspace, {
        profileId: "fake-acp",
        scenario: "normal",
        allowedCwdRoots: [workspace]
      })]
    }, null, 2),
    "utf8"
  );
  const taskId = "task_recover";
  const turnId = "turn_recover";
  const seedTime = "2026-12-19T08:00:00.000Z";
  const seedToolCalls = [{
    tool_call_id: "call-seed",
    name: "read",
    kind: "read",
    status: "completed",
    title: "Read persisted file",
    locations: null,
    output_summary: "kept"
  }];
  const seedUsage = { input_tokens: 7, output_tokens: 9 };
  const seedDocument = {
    schema_version: 2,
    owner: departedOwner,
    task_id: taskId,
    agent_id: "fake-acp",
    profile_id: "fake-acp",
    driver: "acp",
    launch: { command: "fake-acp", args: [] },
    cwd: workspace,
    external_session_id: "sess-recovered",
    lifecycle_state: "interrupted",
    permission_mode: "workspace-write",
    model: null,
    mode: null,
    forced_cancel: false,
    metadata: { bunny_item_id: null, bunny_task_id: null },
    active_child: null,
    active_turn_id: null,
    latest_turn_id: turnId,
    last_error: null,
    created_at: seedTime,
    updated_at: seedTime,
    turns: [{
      turn_id: turnId,
      turn_index: 1,
      prompt: [{ type: "text", text: "recover me" }],
      state: "interrupted",
      stop_reason: null,
      output_text: "partial-answer",
      tool_calls_summary: seedToolCalls,
      usage: seedUsage,
      error: null,
      diagnostics: { interrupted_reason: "host_restarted" },
      forced_cancel: false,
      started_at: seedTime,
      completed_at: seedTime
    }]
  };
  writeJsonAtomic(path.join(dataDir, "tasks", taskId + ".json"), seedDocument);

  const runtime = createConductorRuntime({ dataDir, logger: silentLogger });
  try {
    await runtime.open();
    const result = await runtime.handlers.acp_get_result({ task_id: taskId });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.final, true);
    assert.equal(result.status, "interrupted");
    assert.equal(result.output_text, "partial-answer");
    assert.deepEqual(result.tool_calls, seedToolCalls);
    assert.deepEqual(result.usage, seedUsage);
    assert.equal(result.prompt_delivered, "unknown");
    assert.equal(result.reason, "conductor_restarted_while_running");
    assert.equal(result.diagnostics.phase, "restart_recovery");
    assert.equal(result.diagnostics.error_class, "conductor_restarted_while_running");
    assert.equal(result.diagnostics.uncertain, true);
    assert.equal(result.diagnostics.prompt_delivered, "unknown");
    assert.equal(result.diagnostics.interrupted_reason, "host_restarted");
    const repeated = await runtime.handlers.acp_get_result({ task_id: taskId });
    assert.deepEqual(repeated, result);
    const diskDocument = JSON.parse(fs.readFileSync(path.join(dataDir, "tasks", taskId + ".json"), "utf8"));
    assert.deepEqual(diskDocument.turns[0].output_text, "partial-answer");
    assert.deepEqual(diskDocument.turns[0].tool_calls_summary, seedToolCalls);
    assert.deepEqual(diskDocument.turns[0].usage, seedUsage);
    assert.deepEqual(diskDocument.turns[0].diagnostics, { interrupted_reason: "host_restarted" });
    assert.equal(diskDocument.lifecycle_state, "interrupted");
    assert.equal(diskDocument.external_session_id, "sess-recovered");
  } finally {
    await runtime.close();
  }
});

// Adapted from Fei-Craft/Agent-Bridge tests/test_registry.py @ 50f154f2.
// Bunny keeps one file per task and exposes foreign tasks read-only.
test("sibling instances do not clobber state or accept stale writes", async (t) => {
  const dataDir = tempDir(t);
  const a = new TaskStore({ dataDir });
  const b = new TaskStore({ dataDir });
  await a.open();
  const first = makeStoredTaskDocument("first", { state: "running" });
  a.persistRecord(first);
  assert.equal(first.revision, 1);
  assert.equal(first.owner.pid, process.pid);
  assert.ok(first.owner.process_started_at);
  const stale = structuredClone(first);
  await b.open();
  const foreign = b.requireRecord("first");
  assert.throws(() => b.persistRecord(foreign), { code: "task_owner_conflict" });
  const other = makeStoredTaskDocument("second", { state: "running" });
  b.persistRecord(other);
  assert.notEqual(first.owner.instance_id, other.owner.instance_id);
  first.lifecycle_state = "completed";
  first.turns[0].state = "completed";
  a.persistRecord(first);
  assert.throws(() => a.persistRecord(stale), { code: "task_owner_conflict", details: { reason: "stale_revision" } });
  const reader = new TaskStore({ dataDir });
  assert.equal(reader.requireRecord("first").revision, 2);
  assert.equal(reader.requireRecord("first").lifecycle_state, "completed");
  assert.equal(reader.requireRecord("second").owner.instance_id, other.owner.instance_id);
});

test("concurrent recovery commits one interruption after owner PID reuse", async (t) => {
  const dataDir = tempDir(t);
  const doc = makeStoredTaskDocument("race", { state: "running" });
  const file = getDataPaths(dataDir).taskFile("race");
  writeJsonAtomic(file, { ...doc, owner: departedOwner, revision: 7 });
  const reports = await Promise.all([new TaskStore({ dataDir }).open(), new TaskStore({ dataDir }).open()]);
  assert.equal(reports.flatMap(r => r.recovered).length, 1);
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(saved.revision, 8);
  assert.equal(saved.lifecycle_state, "interrupted");
  assert.equal(saved.owner, null);
});

test("legacy, EPERM, timeout and incomplete child identity leave tracking intact", async (t) => {
  for (const reason of ["legacy", "denied", "timeout", "missing child time"]) {
    const dataDir = tempDir(t);
    const file = getDataPaths(dataDir).taskFile("unknown");
    const doc = makeStoredTaskDocument("unknown", { state: "running" });
    if (reason !== "legacy") doc.owner = departedOwner;
    doc.active_child = { pid: 123, started_at: doc.created_at, command: "agent" };
    writeJsonAtomic(file, doc);
    const processProbe = {
      timeoutMs: 15,
      isAlive(pid) {
        assert.ok(pid === process.pid || (reason === "missing child time" && pid === 123));
        return true;
      },
      getStartTime() {
        if (reason === "denied") throw Object.assign(new Error(), { code: "EPERM" });
        if (reason === "timeout") return new Promise(() => {});
        return doc.created_at;
      }
    };
    const store = new TaskStore({ dataDir, processProbe });
    assert.equal((await store.open()).changed, false);
    assert.throws(() => store.clearActiveChild("unknown"), { code: "task_owner_unknown" });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), doc);
  }
});

test("owner replacement during child probe fences the old signal and commit", async (t) => {
  const dataDir = tempDir(t);
  const file = getDataPaths(dataDir).taskFile("swap");
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  t.after(() => child.kill());
  const doc = makeStoredTaskDocument("swap", { state: "running" });
  doc.owner = departedOwner;
  doc.revision = 1;
  doc.active_child = { pid: child.pid, started_at: doc.created_at, process_started_at: doc.created_at, command: "agent" };
  writeJsonAtomic(file, doc);
  const replacement = { ...doc, revision: 3, owner: { ...departedOwner, instance_id: "replacement" } };
  let checks = 0;
  const store = new TaskStore({ dataDir, processProbe: {
    isAlive: pid => pid === child.pid,
    async getStartTime() {
      if (++checks === 2) writeJsonAtomic(file, replacement);
      return doc.created_at;
    }
  } });
  assert.equal((await store.open()).changed, false);
  assert.equal(checks, 2);
  assert.equal(isProcessAlive(child.pid), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), replacement);
});

test("an inconclusive second child probe releases the recovery claim and permits a retry", async (t) => {
  const dataDir = tempDir(t);
  const doc = makeStoredTaskDocument("retry", { state: "running" });
  const file = getDataPaths(dataDir).taskFile("retry");
  doc.owner = departedOwner;
  doc.active_child = { pid: 2123456789, started_at: doc.created_at, process_started_at: doc.created_at, command: "agent" };
  writeJsonAtomic(file, doc);
  let checks = 0;
  const store = new TaskStore({ dataDir, processProbe: {
    isAlive: pid => pid === doc.active_child.pid && checks < 2,
    getStartTime: () => ++checks === 1 ? doc.created_at : null
  } });
  assert.equal((await store.open()).changed, false);
  const pending = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(pending.recovery_owner, undefined);
  assert.deepEqual(pending.owner, doc.owner);
  assert.deepEqual(pending.active_child, doc.active_child);
  assert.equal((await store.recoverInterruptedTasks()).changed, true);
  assert.equal(store.requireRecord("retry").active_child, null);
});

test("an exited local child releases terminal ownership without losing event cursors", async (t) => {
  const dataDir = tempDir(t);
  let alive = true;
  const store = new TaskStore({ dataDir, processProbe: { isAlive: () => alive, getStartTime: () => null } });
  await store.open();
  const doc = makeStoredTaskDocument("local");
  doc.active_child = { pid: 2123456789, started_at: doc.created_at, process_started_at: doc.created_at, command: "agent" };
  store.persistRecord(doc);
  store.putRecord(structuredClone(doc));
  store.appendEvent({ task_id: "local", type: "update", payload: {} });
  store.putRecord(structuredClone(doc));
  store.appendEvent({ task_id: "local", type: "update", payload: {} });
  assert.deepEqual(store.listEvents("local", { after_cursor: 1 }).events.map(e => e.seq), [2]);
  await assert.rejects(store.releaseExitedChild(doc), { code: "task_owner_unknown" });
  alive = false;
  const released = await store.releaseExitedChild(doc);
  assert.equal(released.active_child, null);
  assert.equal(released.owner, null);
});

test("unknown tasks become writable once another instance recovers them to a released terminal state", async (t) => {
  const dataDir = tempDir(t);
  const file = getDataPaths(dataDir).taskFile("reconcile_unknown");
  const doc = makeStoredTaskDocument("reconcile_unknown", { state: "running" });
  doc.owner = departedOwner;
  doc.active_child = { pid: 2123456789, started_at: doc.created_at, process_started_at: doc.created_at, command: "agent" };
  writeJsonAtomic(file, doc);

  const b = new TaskStore({
    dataDir,
    processProbe: {
      timeoutMs: 15,
      isAlive: () => true,
      getStartTime: (pid) => pid === departedOwner.pid ? doc.created_at : new Promise(() => {})
    }
  });
  assert.equal((await b.open()).changed, false);
  // Cached record on B is blocked with task_owner_unknown while disk still has the unrecovered task.
  assert.throws(() => b.clearActiveChild("reconcile_unknown"), { code: "task_owner_unknown" });

  // A failed concurrent recovery attempt that only bumps revision must keep B reporting task_owner_unknown.
  const bumped = JSON.parse(fs.readFileSync(file, "utf8"));
  writeJsonAtomic(file, { ...bumped, revision: (bumped.revision ?? 0) + 2 });
  assert.throws(() => b.clearActiveChild("reconcile_unknown"), { code: "task_owner_unknown" });

  // Instance C observes the child gone and recovers the task to released terminal state.
  const c = new TaskStore({
    dataDir,
    processProbe: {
      isAlive: (pid) => pid === departedOwner.pid,
      getStartTime: () => doc.created_at
    }
  });
  assert.equal((await c.open()).changed, true);
  assert.equal(c.requireRecord("reconcile_unknown").lifecycle_state, "interrupted");
  assert.equal(c.requireRecord("reconcile_unknown").owner, null);

  // B now reconciles against disk without needing a restart.
  const refreshed = b.requireRecord("reconcile_unknown");
  assert.equal(refreshed.lifecycle_state, "interrupted");
  assert.equal(refreshed.owner, null);
  const reopened = b.reopenTaskForForceResume("reconcile_unknown");
  assert.equal(reopened.task_id, "reconcile_unknown");
  await b.close();
  await c.close();
});

test("closing and reopening a store in the same process recovers the closed instance's active tasks", async (t) => {
  const dataDir = tempDir(t);
  const a = await openStore({ dataDir });
  const created = await a.createTask({
    agent_profile_id: "opencode",
    cwd: dataDir,
    prompt_sha256: sha("f"),
    prompt_bytes: 4,
    prompt_summary: "work"
  });
  await a.transitionTask({ task_id: created.task.task_id, to: "starting" });
  await a.close();

  const b = await openStore({ dataDir });
  try {
    assert.equal(b.getTask(created.task.task_id).status, "interrupted");
    const updated = await b.updateTask(created.task.task_id, { last_error: null });
    assert.equal(updated.task_id, created.task.task_id);
  } finally {
    await b.close();
  }
});

test("self-PID reuse clears stale active_child without signaling self", async (t) => {
  for (const childStart of ["2000-01-01T00:00:00.000Z", null]) {
    const dataDir = tempDir(t);
    const file = getDataPaths(dataDir).taskFile("self_pid_reuse");
    const doc = makeStoredTaskDocument("self_pid_reuse", { state: "running" });
    doc.owner = departedOwner;
    doc.active_child = {
      pid: process.pid,
      started_at: "2000-01-01T00:00:00.000Z",
      process_started_at: childStart,
      command: "old-agent"
    };
    writeJsonAtomic(file, doc);

    const store = new TaskStore({ dataDir });
    const report = await store.open();
    try {
      assert.equal(report.changed, true);
      assert.equal(store.requireRecord("self_pid_reuse").lifecycle_state, "interrupted");
      assert.equal(store.requireRecord("self_pid_reuse").active_child, null);
    } finally {
      await store.close();
    }
  }
});

test("TaskStore retries missing own start time, refuses unverifiable owner stamps and recovers dead null-time recovery_owner", async (t) => {
  const dataDir = tempDir(t);
  const realStart = "2026-12-20T00:00:00.000Z";
  let ownCalls = 0;
  const retryStore = new TaskStore({
    dataDir,
    processProbe: {
      isAlive: () => true,
      getStartTime: () => realStart,
      ownStartTime: () => (++ownCalls === 1 ? null : realStart)
    }
  });
  await retryStore.open();
  const doc = makeStoredTaskDocument("retry_own", { state: "running" });
  retryStore.persistRecord(doc);
  assert.equal(doc.owner.process_started_at, realStart);
  await retryStore.close();

  const brokenStore = new TaskStore({
    dataDir,
    processProbe: {
      isAlive: () => true,
      getStartTime: () => null,
      ownStartTime: () => null
    }
  });
  await brokenStore.open({ recover: false });
  assert.throws(
    () => brokenStore.persistRecord(makeStoredTaskDocument("no_own_time", { state: "running" })),
    { code: "task_owner_unknown" }
  );
  await brokenStore.close();

  // A historical recovery_owner missing process_started_at is still recoverable once its PID is gone (ESRCH).
  const file = getDataPaths(dataDir).taskFile("dead_null_claim");
  const stuck = makeStoredTaskDocument("dead_null_claim", { state: "running" });
  stuck.owner = departedOwner;
  stuck.recovery_owner = { instance_id: "crashed-null-claimer", pid: 2123456789, process_started_at: null };
  writeJsonAtomic(file, stuck);
  const cleaner = new TaskStore({
    dataDir,
    processProbe: {
      isAlive: (pid) => pid === departedOwner.pid,
      getStartTime: () => realStart,
      ownStartTime: () => realStart
    }
  });
  const report = await cleaner.open();
  assert.equal(report.changed, true);
  assert.equal(cleaner.requireRecord("dead_null_claim").lifecycle_state, "interrupted");
  assert.equal(cleaner.requireRecord("dead_null_claim").recovery_owner, null);
  await cleaner.close();
});

test("finishRecovery lock contention releases or self-heals leaked recovery_owner in the same process", async (t) => {
  const dataDir = tempDir(t);
  const file = getDataPaths(dataDir).taskFile("finish_conflict");
  const lockFile = file + ".lock";
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
  t.after(() => {
    if (Number.isInteger(child.pid) && isProcessAlive(child.pid)) {
      try { process.kill(child.pid, "SIGKILL"); } catch { /* ignore */ }
    }
  });
  const pid = await waitFor(() => (Number.isInteger(child.pid) && isProcessAlive(child.pid) ? child.pid : null), {
    description: "child pid"
  });
  const childStart = await waitFor(() => getProcessStartTimeAsync(pid), {
    timeoutMs: 6000,
    description: "child start time"
  });
  const doc = makeStoredTaskDocument("finish_conflict", { state: "running" });
  doc.owner = departedOwner;
  doc.active_child = { pid, started_at: childStart, process_started_at: childStart, command: process.execPath };
  writeJsonAtomic(file, doc);

  const logs = [];
  const logger = createLogger({ stream: { write(chunk) { logs.push(String(chunk)); return true; } } });
  let childChecks = 0;
  const store = new TaskStore({
    dataDir,
    logger,
    processProbe: {
      isAlive: (targetPid) => {
        const aliveNow = isProcessAlive(targetPid);
        // Once termination is confirmed, inject an unreadable lock file to force finishRecovery to hit lock_busy.
        if (targetPid === pid && !aliveNow && childChecks++ === 0) {
          fs.writeFileSync(lockFile, "{");
        }
        return aliveNow;
      },
      getStartTime: async (targetPid) => {
        if (targetPid === departedOwner.pid) return "2026-12-20T00:00:00.000Z";
        return getProcessStartTimeAsync(targetPid);
      }
    }
  });
  // First recovery kills child, then hits lock_busy on #finishRecovery (and on rollback while the corrupt lock exists).
  assert.equal((await store.open()).changed, false);
  assert.ok(logs.join("").includes("task_recovery_conflict"), logs.join(""));
  // Even with our own recovery_owner left on disk, clearing the bad lock lets the same instance self-heal without restart.
  fs.unlinkSync(lockFile);
  const retry = await store.recoverInterruptedTasks();
  assert.equal(retry.changed, true);
  assert.equal(store.requireRecord("finish_conflict").lifecycle_state, "interrupted");
  assert.equal(store.requireRecord("finish_conflict").recovery_owner, null);
  assert.equal(store.requireRecord("finish_conflict").owner, null);
  await store.close();
});

// Adapted from Fei-Craft/Agent-Bridge tests/test_registry.py @ 50f154f21fb7df37aaf65dfa0883a8b771e91911.
test("sibling TaskStore refreshes external records from disk without caching foreign ownership", async (t) => {
  const dataDir = tempDir(t);
  const a = new TaskStore({ dataDir });
  const b = new TaskStore({ dataDir });
  await b.open();
  assert.deepEqual(b.listTasks(), []);
  await a.open();

  const doc = makeStoredTaskDocument("sibling_refresh", { state: "running" });
  a.persistRecord(doc);
  a.putRecord(structuredClone(doc));

  // B reads the active task while A owns it; B must NOT cache it as locally controllable.
  const bRunning = b.requireRecord("sibling_refresh");
  assert.equal(bRunning.lifecycle_state, "running");
  assert.equal(bRunning.revision, 1);
  assert.equal(b.isOwnedBySelf(bRunning), false);
  assert.equal(b.listTasks()[0].state, "running");

  // A emits events on turn 1 before completing; after B takes over turn 2, A's disk snapshot must NOT leak turn 1 events.
  a.appendEvent({ task_id: "sibling_refresh", turn_id: doc.turns[0].turn_id, type: "agent_message_chunk", payload: { text: "from turn 1" } });

  // A completes and releases ownership. B immediately reads revision 2 in both getRecord and listTasks.
  doc.lifecycle_state = "completed";
  doc.turns[0].state = "completed";
  doc.turns[0].output_text = "final answer";
  a.persistRecord(doc);
  a.putRecord(structuredClone(doc));
  a.retainTerminalEvents("sibling_refresh");

  // Same-instance completed task still serves its own retained events.
  const aOwnEvents = a.listEventsForRecord(a.requireRecord("sibling_refresh"), { after_cursor: 0, limit: 20 });
  assert.equal(aOwnEvents.events.length, 1);

  const bDone = b.requireRecord("sibling_refresh");
  assert.equal(bDone.lifecycle_state, "completed");
  assert.equal(bDone.revision, 2);
  assert.equal(bDone.turns[0].output_text, "final answer");
  assert.equal(b.listTasks()[0].state, "completed");

  // B takes over for turn 2; A (which had cached its own completed copy with owner=null) sees B's new turn from disk.
  const nextDraft = structuredClone(bDone);
  nextDraft.lifecycle_state = "running";
  nextDraft.turns.push({ ...nextDraft.turns[0], turn_id: "turn-2", turn_index: 2, state: "running", output_text: "" });
  nextDraft.latest_turn_id = "turn-2";
  nextDraft.active_turn_id = "turn-2";
  b.persistRecord(nextDraft);
  b.putRecord(structuredClone(nextDraft));

  const aRefreshed = a.requireRecord("sibling_refresh");
  assert.equal(aRefreshed.revision, 3);
  assert.equal(aRefreshed.lifecycle_state, "running");
  assert.equal(aRefreshed.latest_turn_id, "turn-2");
  assert.equal(a.listTasks()[0].state, "running");
  assert.deepEqual(a.listEventsForRecord(aRefreshed, { after_cursor: 0, limit: 20 }).events, []);
  assert.equal(a.listEventsForRecord(aRefreshed, { after_cursor: 7, limit: 20 }).next_cursor, 7);
  assert.throws(() => a.persistRecord(aRefreshed), { code: "task_owner_conflict", retryable: true, details: { reason: "foreign_owner" } });

  // Active recovery_owner claim reports retryable lock_busy rather than foreign_owner.
  const withClaim = { ...aRefreshed, recovery_owner: { instance_id: "claimer-c", pid: 999999, process_started_at: doc.created_at } };
  assert.throws(() => a.assertOwnership(withClaim), { code: "task_owner_conflict", retryable: true, details: { reason: "lock_busy" } });

  // Local metadata (reopened_for_force_resume + turn prompt_sha256) survives sibling revision updates.
  const reopenDoc = makeStoredTaskDocument("sibling_reopen_meta", { state: "interrupted" });
  reopenDoc.external_session_id = "sess-reopen";
  reopenDoc.turns[0].prompt_sha256 = sha("keep-me");
  a.persistRecord(reopenDoc);
  a.putRecord(structuredClone(reopenDoc));
  a.reopenTaskForForceResume("sibling_reopen_meta");
  const bCopy = b.requireRecord("sibling_reopen_meta");
  bCopy.last_error = null;
  b.persistRecord(bCopy);
  const aAfterSiblingBump = a.requireRecord("sibling_reopen_meta");
  assert.equal(aAfterSiblingBump.revision, bCopy.revision);
  assert.equal(aAfterSiblingBump.reopened_for_force_resume, true);
  assert.equal(aAfterSiblingBump.turns[0].prompt_sha256, sha("keep-me"));

  await a.close();
  await b.close();
});
