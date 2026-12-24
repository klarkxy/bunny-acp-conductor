// Adapted from openclaw/acpx test/runtime-manager.test.ts:1374-1391
// @ efc2088abc49b0cb4fb867b4df9707b5ce90f72e.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ConductorRuntime, createConductorRuntime } from "../src/conductor/runtime.mjs";
import { TaskStore } from "../src/task-store.mjs";
import { createLogger } from "../src/log.mjs";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const SERVER_PATH = path.join(ROOT, "server.mjs");
const FAKE_AGENT = path.join(ROOT, "test", "fixtures", "fake-acp-agent.mjs");
const silentLogger = createLogger({ stream: { write() { return true; } } });

const V2_TOOL_NAMES = [
  "acp_cancel",
  "acp_discover_agents",
  "acp_dispatch",
  "acp_inspect",
  "acp_respond_permission"
];

const REMOVED_LEGACY_TOOLS = [
  "acp_create_task",
  "acp_follow_up",
  "acp_get_status",
  "acp_wait",
  "acp_list_events",
  "acp_get_result",
  "acp_get_transcript",
  "acp_cancel_task"
];

function setupTempDir(t, prefix = "bac-unified-") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const workspace = path.join(root, "workspace");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(workspace, { recursive: true });
  t.after(() => {
    try {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    } catch {
      // Best effort cleanup.
    }
  });
  return { root, workspace, dataDir };
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createStdioMcpClient(t, dataDir) {
  const child = spawn(process.execPath, [SERVER_PATH], {
    cwd: ROOT,
    env: { ...process.env, BUNNY_ACP_DATA_DIR: dataDir },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true
  });
  let buffer = "";
  let nextId = 1;
  const pending = new Map();
  const stderr = [];
  child.stderr.on("data", (chunk) => stderr.push(String(chunk)));
  child.stdout.on("data", (chunk) => {
    buffer += String(chunk);
    for (;;) {
      const nl = buffer.indexOf("\n");
      if (nl === -1) break;
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        entry.resolve(msg);
      }
    }
  });
  child.on("exit", () => {
    for (const entry of pending.values()) {
      entry.reject(new Error("server exited early: " + stderr.join("")));
    }
    pending.clear();
  });
  t.after(async () => {
    if (child.exitCode === null) {
      child.stdin.end();
      await Promise.race([
        new Promise((resolve) => child.once("exit", resolve)),
        new Promise((resolve) => setTimeout(resolve, 2500))
      ]);
      if (child.exitCode === null) child.kill();
    }
  });
  return {
    request(method, params = {}) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    },
    notify(method, params = {}) {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
    }
  };
}

test("unified runtime creates, opens, recovers and closes exactly one TaskStore across open, tool calls and repeated close", async (t) => {
  const { workspace, dataDir } = setupTempDir(t, "bac-unified-single-");
  const stats = {
    constructed: 0,
    openCalls: 0,
    recoverCalls: 0,
    closeCalls: 0,
    instances: []
  };

  const runtime = createConductorRuntime({
    dataDir,
    logger: silentLogger,
    createTaskStore(opts) {
      stats.constructed += 1;
      const store = new TaskStore(opts);
      const origOpen = store.open.bind(store);
      const origRecover = store.recoverInterruptedTasks.bind(store);
      const origClose = store.close.bind(store);
      store.open = async (...args) => {
        stats.openCalls += 1;
        return origOpen(...args);
      };
      store.recoverInterruptedTasks = async (...args) => {
        stats.recoverCalls += 1;
        return origRecover(...args);
      };
      store.close = async (...args) => {
        stats.closeCalls += 1;
        return origClose(...args);
      };
      stats.instances.push(store);
      return store;
    }
  });

  assert.equal(runtime.store, null);
  assert.deepEqual(Object.keys(runtime.handlers).sort(), V2_TOOL_NAMES);
  for (const legacyTool of REMOVED_LEGACY_TOOLS) {
    assert.equal(legacyTool in runtime.handlers, false, "legacy handler must be removed: " + legacyTool);
  }

  // Concurrent open() + tool calls must all share the single TaskStore instance.
  const [opened1, opened2, history] = await Promise.all([
    runtime.open(),
    runtime.open(),
    runtime.handlers.acp_inspect({ list_history: true })
  ]);
  assert.equal(opened1, opened2);
  assert.equal(runtime.store, opened1);
  assert.equal(history.ok, true);
  assert.equal(stats.constructed, 1);
  assert.equal(stats.openCalls, 1);
  assert.equal(stats.recoverCalls, 1);

  const dispatched = await runtime.handlers.acp_dispatch({
    command: process.execPath,
    args: [FAKE_AGENT, "--scenario", "normal"],
    cwd: workspace,
    prompt: "single store check",
    wait_ms: 8000
  });
  assert.equal(dispatched.ok, true, JSON.stringify(dispatched));
  assert.equal(dispatched.state, "completed");
  assert.equal(stats.constructed, 1);
  assert.equal(stats.openCalls, 1);
  assert.equal(stats.recoverCalls, 1);

  // Repeated concurrent and sequential close() calls must share one shutdown path and close the store once.
  const closeA = runtime.close();
  const closeB = runtime.close();
  assert.equal(closeA, closeB, "concurrent close() calls must share the cached shutdown promise");
  await Promise.all([closeA, closeB]);
  const closeC = runtime.close();
  assert.equal(closeC, closeA, "sequential close() calls must reuse the cached shutdown promise");
  await closeC;

  assert.equal(stats.closeCalls, 1);
  assert.equal(runtime.store, null);

  await assert.rejects(
    () => runtime.open(),
    (error) => error?.details?.reason === "runtime_closing"
  );
  const afterClose = await runtime.handlers.acp_inspect({ list_history: true });
  assert.equal(afterClose.ok, false);
  assert.equal(afterClose.error.details.reason, "runtime_closing");
  assert.equal(stats.constructed, 1);
  assert.equal(stats.closeCalls, 1);
});

test("runtime.close during an in-flight open() waits for the barrier, closes the store once and rejects new work", async (t) => {
  const { dataDir } = setupTempDir(t, "bac-unified-barrier-");
  const openStarted = createDeferred();
  const allowOpenFinish = createDeferred();
  const stats = { constructed: 0, openCalls: 0, closeCalls: 0 };

  const runtime = new ConductorRuntime({
    dataDir,
    logger: silentLogger,
    createTaskStore(opts) {
      stats.constructed += 1;
      const store = new TaskStore(opts);
      const origOpen = store.open.bind(store);
      const origClose = store.close.bind(store);
      store.open = async (...args) => {
        stats.openCalls += 1;
        const result = await origOpen(...args);
        openStarted.resolve();
        await allowOpenFinish.promise;
        return result;
      };
      store.close = async (...args) => {
        stats.closeCalls += 1;
        return origClose(...args);
      };
      return store;
    }
  });

  const openPromise = runtime.open();
  const inspectPromise = runtime.handlers.acp_inspect({ list_history: true });
  await openStarted.promise;

  let closeResolved = false;
  const closePromise = runtime.close().then(() => {
    closeResolved = true;
  });

  // Give the event loop a tick; close() must wait for the in-flight open() barrier.
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(closeResolved, false, "close() must not resolve while open() is still pending");

  allowOpenFinish.resolve();

  await assert.rejects(
    () => openPromise,
    (error) => error?.details?.reason === "runtime_closing"
  );
  const inspectResult = await inspectPromise;
  assert.equal(inspectResult.ok, false);
  assert.equal(inspectResult.error.details.reason, "runtime_closing");

  await closePromise;
  assert.equal(closeResolved, true);
  assert.equal(stats.constructed, 1);
  assert.equal(stats.openCalls, 1);
  assert.equal(stats.closeCalls, 1);
  assert.equal(runtime.store, null);

  // Idempotent second close does not call store.close() again.
  await runtime.close();
  assert.equal(stats.closeCalls, 1);
});

test("partial store.open() failure closes the store and does not instantiate a second TaskStore on retry", async (t) => {
  const { dataDir } = setupTempDir(t, "bac-unified-open-fail-");
  const stats = { constructed: 0, recoverCalls: 0, closeCalls: 0, store: null };

  const runtime = createConductorRuntime({
    dataDir,
    logger: silentLogger,
    createTaskStore(opts) {
      stats.constructed += 1;
      const store = new TaskStore(opts);
      const origClose = store.close.bind(store);
      store.recoverInterruptedTasks = async () => {
        stats.recoverCalls += 1;
        throw new Error("simulated recovery disk failure");
      };
      store.close = async (...args) => {
        stats.closeCalls += 1;
        return origClose(...args);
      };
      stats.store = store;
      return store;
    }
  });
  t.after(async () => {
    await runtime.close();
  });

  const first = await runtime.handlers.acp_inspect({ list_history: true });
  assert.equal(first.ok, false);
  assert.match(first.error.message, /simulated recovery disk failure/);
  assert.equal(stats.constructed, 1);
  assert.equal(stats.recoverCalls, 1);
  assert.equal(stats.closeCalls, 1);
  assert.equal(stats.store.isOpen, false);
  assert.equal(runtime.store, null);

  // Subsequent tool call or open() must reuse the rejected open attempt without constructing a second store.
  const second = await runtime.handlers.acp_inspect({ list_history: true });
  assert.equal(second.ok, false);
  assert.match(second.error.message, /simulated recovery disk failure/);
  await assert.rejects(() => runtime.open(), /simulated recovery disk failure/);
  assert.equal(stats.constructed, 1);
  assert.equal(stats.recoverCalls, 1);
  assert.equal(stats.closeCalls, 1);
});

test("runtime.close() stays bounded even when deadline is already exhausted and open() never settles", async (t) => {
  const { dataDir } = setupTempDir(t, "bac-unified-close-bounded-");
  const runtime = new ConductorRuntime({
    dataDir,
    logger: silentLogger,
    closeTimeoutMs: 20,
    createTaskStore() {
      return {
        isOpen: false,
        open() {
          queueMicrotask(() => {
            const until = Date.now() + 35;
            while (Date.now() < until) {
              // Simulate busy microtask exhausting closeTimeoutMs before close continuation runs.
            }
          });
          return new Promise(() => {});
        },
        close() {
          return Promise.resolve();
        }
      };
    }
  });

  const openPromise = runtime.open();
  openPromise.catch(() => {});
  const started = Date.now();
  await runtime.close();
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1500, "close() hung instead of staying bounded: " + elapsed + "ms");
  assert.equal(runtime.store, null);
});

test("server.mjs exposes strictly the 5 v2 tools over stdio and rejects removed legacy tool names", async (t) => {
  const { dataDir } = setupTempDir(t, "bac-unified-stdio-");
  const client = createStdioMcpClient(t, dataDir);

  const init = await client.request("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "unified-test", version: "1.0.0" }
  });
  assert.ok(init.result?.serverInfo?.name);
  client.notify("notifications/initialized", {});

  const listed = await client.request("tools/list", {});
  const names = (listed.result?.tools ?? []).map((tool) => tool.name).sort();
  assert.deepEqual(names, V2_TOOL_NAMES);

  for (const legacyTool of REMOVED_LEGACY_TOOLS) {
    const res = await client.request("tools/call", { name: legacyTool, arguments: {} });
    assert.equal(res.result?.isError, true, "expected error for legacy tool " + legacyTool);
    const payload = res.result?.structuredContent ?? JSON.parse(res.result?.content?.[0]?.text ?? "{}");
    assert.equal(payload.ok, false);
    assert.equal(payload.error?.code, "invalid_params");
    assert.equal(payload.error?.details?.tool, legacyTool);
  }
});

test("ADR 0003 §7 upgrade and rollback drill: reads legacy/extended v2 records without bulk rewrites, enforces force_resume on interrupted legacy task, isolates corrupt/unsupported files and preserves rollback", async (t) => {
  const { root, workspace, dataDir } = setupTempDir(t, "bac-unified-upgrade-");
  const tasksDir = path.join(dataDir, "tasks");
  fs.mkdirSync(tasksDir, { recursive: true });

  // Adapted from ADR 0003 §7 legacy schema v2 interrupted terminal record (missing revision, owner, launch.source),
  // wired to fake-acp so the follow-up + force_resume upgrade step executes end-to-end.
  const legacyRecord = {
    schema_version: 2,
    task_id: "task_c",
    agent_id: "fake-acp",
    profile_id: "fake-acp",
    driver: "acp",
    launch: { command: process.execPath, args: [FAKE_AGENT, "--scenario", "resume-session-supported"] },
    cwd: workspace,
    external_session_id: "sess_c",
    lifecycle_state: "interrupted",
    permission_mode: "workspace-write",
    model: null,
    mode: null,
    forced_cancel: false,
    metadata: { bunny_item_id: "item-legacy", bunny_task_id: "task-legacy" },
    active_child: null,
    active_turn_id: null,
    latest_turn_id: "turn_c1",
    last_error: null,
    created_at: "2026-12-20T00:00:00Z",
    updated_at: "2026-12-20T00:00:10Z",
    turns: [
      {
        turn_id: "turn_c1",
        turn_index: 1,
        prompt: "检查构建",
        state: "interrupted",
        stop_reason: null,
        output_text: "legacy v2 partial build",
        tool_calls_summary: [],
        usage: { input_tokens: 5, output_tokens: 8 },
        error: null,
        diagnostics: null,
        forced_cancel: false,
        started_at: "2026-12-20T00:00:00Z",
        completed_at: "2026-12-20T00:00:10Z"
      }
    ]
  };

  // Extended schema v2 terminal record (with revision, owner: null, launch.source).
  const extendedRecord = {
    schema_version: 2,
    task_id: "task_ext",
    revision: 4,
    owner: null,
    agent_id: "fake-acp",
    profile_id: "fake-acp",
    driver: "acp",
    launch: { command: process.execPath, args: [FAKE_AGENT, "--scenario", "normal"], source: "custom" },
    cwd: workspace,
    external_session_id: "sess_ext",
    lifecycle_state: "completed",
    permission_mode: "on-request",
    model: null,
    mode: null,
    forced_cancel: false,
    metadata: { bunny_item_id: null, bunny_task_id: null },
    active_child: null,
    active_turn_id: null,
    latest_turn_id: "turn_ext1",
    last_error: null,
    created_at: "2026-12-20T00:00:00Z",
    updated_at: "2026-12-20T00:00:12Z",
    turns: [
      {
        turn_id: "turn_ext1",
        turn_index: 1,
        prompt: "检查扩展记录",
        state: "completed",
        stop_reason: "end_turn",
        output_text: "extended v2 ok",
        tool_calls_summary: [],
        usage: null,
        error: null,
        diagnostics: { phase: null, prompt_delivered: true, elapsed_ms: 2000, last_activity_at: null, silent_for_ms: null },
        forced_cancel: false,
        started_at: "2026-12-20T00:00:00Z",
        completed_at: "2026-12-20T00:00:12Z"
      }
    ]
  };

  const legacyPath = path.join(tasksDir, "task_c.json");
  const extendedPath = path.join(tasksDir, "task_ext.json");
  const unsupportedPath = path.join(tasksDir, "task_future_v99.json");
  const corruptPath = path.join(tasksDir, "task_corrupt.json");

  const legacyRaw = JSON.stringify(legacyRecord);
  const extendedRaw = JSON.stringify(extendedRecord);
  const unsupportedRaw = JSON.stringify({ schema_version: 99, task_id: "task_future_v99", future_field: true });
  const corruptRaw = "{ corrupt json payload";

  fs.writeFileSync(legacyPath, legacyRaw, "utf8");
  fs.writeFileSync(extendedPath, extendedRaw, "utf8");
  fs.writeFileSync(unsupportedPath, unsupportedRaw, "utf8");
  fs.writeFileSync(corruptPath, corruptRaw, "utf8");

  // Step 1: Pre-upgrade backup snapshot (ADR 0003 §7 step 1).
  const backupDataDir = path.join(root, "backup-data");
  fs.cpSync(dataDir, backupDataDir, { recursive: true });

  // Step 2: Start unified v2.1 runtime, inspect history & details without bulk rewrites.
  const warnings = [];
  const stderr = { write(chunk) { warnings.push(String(chunk)); return true; } };
  const runtime = createConductorRuntime({ dataDir, logger: silentLogger, stderr });
  try {
    const history = await runtime.handlers.acp_inspect({ list_history: true });
    assert.equal(history.ok, true, JSON.stringify(history));
    assert.deepEqual(history.tasks.map((item) => item.task_id), ["task_ext", "task_c"]);

    // Verify stderr isolated warnings for unsupported schema_version and corrupt JSON.
    const warningText = warnings.join("");
    assert.equal(warningText.includes("task_future_v99.json"), true, warningText);
    assert.equal(warningText.includes("task_corrupt.json"), true, warningText);

    // Inspect legacy record on demand and verify zero bulk rewrites on disk.
    const legacyDetail = await runtime.handlers.acp_inspect({ task_id: "task_c" });
    assert.equal(legacyDetail.ok, true, JSON.stringify(legacyDetail));
    assert.equal(legacyDetail.task.state, "interrupted");
    assert.equal(legacyDetail.task.external_session_id, "sess_c");
    assert.deepEqual(legacyDetail.task.metadata, { bunny_item_id: "item-legacy", bunny_task_id: "task-legacy" });
    assert.equal(legacyDetail.result.final, true);
    assert.equal(legacyDetail.result.output_text, "legacy v2 partial build");
    assert.deepEqual(legacyDetail.result.usage, { input_tokens: 5, output_tokens: 8 });

    assert.equal(fs.readFileSync(legacyPath, "utf8"), legacyRaw, "read-only inspect must not rewrite legacy file");
    assert.equal(fs.readFileSync(extendedPath, "utf8"), extendedRaw, "read-only inspect must not rewrite extended file");
    assert.equal(fs.readFileSync(unsupportedPath, "utf8"), unsupportedRaw, "unsupported schema file must never be overwritten");
    assert.equal(fs.readFileSync(corruptPath, "utf8"), corruptRaw, "corrupt JSON file must never be overwritten");

    // Interrupted legacy record must enforce force_resume gate before reusing its external session.
    const blocked = await runtime.handlers.acp_dispatch({
      task_id: "task_c",
      prompt: "继续检查",
      wait_ms: 8000
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.error.code, "task_resume_confirmation_required");
    assert.equal(fs.readFileSync(legacyPath, "utf8"), legacyRaw, "rejected dispatch must not rewrite legacy file");

    // First valid write with force_resume: true enriches revision while preserving history & session.
    const followed = await runtime.handlers.acp_dispatch({
      task_id: "task_c",
      force_resume: true,
      prompt: "仅汇报现有改动",
      wait_ms: 8000
    });
    assert.equal(followed.ok, true, JSON.stringify(followed));
    assert.equal(followed.state, "completed");
    assert.equal(followed.external_session_id, "sess_c");

    const upgradedDisk = JSON.parse(fs.readFileSync(legacyPath, "utf8"));
    assert.equal(upgradedDisk.schema_version, 2);
    assert.equal(upgradedDisk.turns.length, 2);
    assert.equal(upgradedDisk.turns[0].output_text, "legacy v2 partial build");
    assert.equal(upgradedDisk.turns[1].state, "completed");
    assert.ok(Number.isInteger(upgradedDisk.revision) && upgradedDisk.revision >= 1);

    // Unsupported and corrupt files must STILL be byte-for-byte untouched.
    assert.equal(fs.readFileSync(unsupportedPath, "utf8"), unsupportedRaw);
    assert.equal(fs.readFileSync(corruptPath, "utf8"), corruptRaw);
  } finally {
    await runtime.close();
  }

  // Step 3: Rollback drill — restore pre-upgrade backup snapshot into a clean directory and verify history.
  const rollbackDataDir = path.join(root, "rollback-data");
  fs.cpSync(backupDataDir, rollbackDataDir, { recursive: true });
  const rollbackRuntime = createConductorRuntime({ dataDir: rollbackDataDir, logger: silentLogger, stderr: { write() { return true; } } });
  try {
    const rolledBack = await rollbackRuntime.handlers.acp_inspect({ task_id: "task_c" });
    assert.equal(rolledBack.ok, true, JSON.stringify(rolledBack));
    assert.equal(rolledBack.task.state, "interrupted");
    assert.equal(rolledBack.task.turns.length, 1);
    assert.equal(rolledBack.task.external_session_id, "sess_c");
    assert.equal(rolledBack.result.output_text, "legacy v2 partial build");
    assert.equal(fs.readFileSync(path.join(rollbackDataDir, "tasks", "task_c.json"), "utf8"), legacyRaw);
  } finally {
    await rollbackRuntime.close();
  }
});
