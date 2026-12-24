// Connection reuse, idle unload, and fallback tests adapted from:
// - openclaw/acpx @ efc2088abc49b0cb4fb867b4df9707b5ce90f72e:
//   test/runtime-manager.test.ts (L1289-L1390, L5061-L5167)
// - Fei-Craft/Agent-Bridge @ 50f154f21fb7df37aaf65dfa0883a8b771e91911:
//   src/agent_bridge/registry.py (_cancel_idle / _schedule_idle)

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { DEFAULT_ACP_IDLE_UNLOAD_MS, MAX_TIMEOUT_MS } from "../src/limits.mjs";
import { DEFAULT_SETTINGS, validateConfig } from "../src/profiles.mjs";
import {
  AcpIdleSessionPool,
  computeMcpServersSignature,
  evaluateAcpReuseEligibility
} from "../src/acp/session-pool.mjs";
import { createConductorRuntime } from "../src/conductor/runtime.mjs";
import { TaskStore } from "../src/task-store.mjs";
import { createLogger } from "../src/log.mjs";
import { createTempDir, isProcessAlive, removeTempDir, waitFor } from "./fixtures/acp-test-helpers.mjs";
import { caseTest } from "./fixtures/stdio.mjs";

const fixtureDir = path.dirname(fileURLToPath(import.meta.url));
const serverEntryPath = path.resolve(fixtureDir, "..", "server.mjs");
const reuseAgentPath = path.join(fixtureDir, "fixtures", "fake-acp-reuse-agent.mjs");
const fakeCodexPath = path.join(fixtureDir, "fixtures", "fake-codex-cli.mjs");
const silentLogger = createLogger({ stream: { write() { return true; } } });

function writeConfig(dataDir, settings = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, "config.json"),
    JSON.stringify({ schemaVersion: 1, settings, profiles: [] }, null, 2),
    "utf8"
  );
}

function readTrace(tracePath) {
  if (!fs.existsSync(tracePath)) return [];
  return fs.readFileSync(tracePath, "utf8")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function readTaskFile(dataDir, taskId) {
  return JSON.parse(fs.readFileSync(path.join(dataDir, "tasks", `${taskId}.json`), "utf8"));
}

function createVirtualClock(initialNow = 1000) {
  let nowMs = initialNow;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => nowMs,
    setTimeout(fn, delayMs) {
      const id = nextId++;
      timers.set(id, { at: nowMs + Math.max(0, delayMs), fn });
      return { id, unref() {} };
    },
    clearTimeout(handle) {
      if (handle && typeof handle.id === "number") timers.delete(handle.id);
    },
    get activeTimerCount() {
      return timers.size;
    },
    advance(ms) {
      const target = nowMs + ms;
      for (;;) {
        let nextEntry = null;
        let nextKey = null;
        for (const [id, entry] of timers.entries()) {
          if (entry.at <= target && (nextEntry === null || entry.at < nextEntry.at)) {
            nextEntry = entry;
            nextKey = id;
          }
        }
        if (!nextEntry) break;
        timers.delete(nextKey);
        nowMs = nextEntry.at;
        nextEntry.fn();
      }
      nowMs = target;
    }
  };
}

function makeFakePoolDriver({ pid = 4200, sessionId = "sess-1", healthy = true } = {}) {
  const state = {
    pid,
    healthy,
    closed: false,
    closeCount: 0,
    enterIdleCount: 0,
    leaveIdleCount: 0,
    disconnectCb: null
  };
  return {
    state,
    get pid() { return state.pid; },
    get childInfo() { return { pid: state.pid, command: "fake-acp", startedAt: new Date().toISOString() }; },
    hasReusableSession(expected) {
      return !state.closed && state.healthy && expected === sessionId;
    },
    enterIdle({ onDisconnect } = {}) {
      state.enterIdleCount += 1;
      state.disconnectCb = onDisconnect ?? null;
    },
    leaveIdle() {
      state.leaveIdleCount += 1;
      state.disconnectCb = null;
    },
    triggerDisconnect() {
      state.healthy = false;
      state.disconnectCb?.();
    },
    async close() {
      state.closed = true;
      state.healthy = false;
      state.closeCount += 1;
      return { exitConfirmed: true };
    }
  };
}

test("settings.acp_idle_unload_ms defaults to 0, validates bounds, and rejects invalid config.json on direct command dispatch", async (t) => {
  assert.equal(DEFAULT_SETTINGS.acp_idle_unload_ms, 0);
  assert.equal(DEFAULT_ACP_IDLE_UNLOAD_MS, 0);

  const okZero = validateConfig({ schemaVersion: 1, settings: { acp_idle_unload_ms: 0 }, profiles: [] });
  assert.equal(okZero.ok, true);
  assert.equal(okZero.config.settings.acp_idle_unload_ms, 0);

  const okMax = validateConfig({ schemaVersion: 1, settings: { acp_idle_unload_ms: MAX_TIMEOUT_MS }, profiles: [] });
  assert.equal(okMax.ok, true);
  assert.equal(okMax.config.settings.acp_idle_unload_ms, MAX_TIMEOUT_MS);

  for (const bad of [-1, 1.5, "1000", MAX_TIMEOUT_MS + 1, null, true]) {
    const res = validateConfig({ schemaVersion: 1, settings: { acp_idle_unload_ms: bad }, profiles: [] });
    assert.equal(res.ok, false, `acp_idle_unload_ms=${String(bad)} must be rejected`);
  }

  const dir = createTempDir("bac-reuse-cfg-");
  t.after(() => removeTempDir(dir));
  const dataDir = path.join(dir, "data");
  writeConfig(dataDir, { acp_idle_unload_ms: -5 });
  const runtime = createConductorRuntime({ dataDir, logger: silentLogger });
  t.after(() => runtime.close());
  const badRes = await runtime.handlers.acp_dispatch({
    command: process.execPath,
    args: [reuseAgentPath],
    cwd: dir,
    prompt: "hello",
    wait_ms: 5000
  });
  assert.equal(badRes.ok, false);
  assert.equal(badRes.error.code, "config_invalid");
});

test("AcpIdleSessionPool enforces eligibility, capacity cap, virtual-clock unload, and generation-safe mutex", async () => {
  const clock = createVirtualClock();
  const unloaded = [];
  const pool = new AcpIdleSessionPool({
    maxIdleConnections: 2,
    clock,
    onUnload: (info) => { unloaded.push(info); }
  });

  const baseReq = {
    idleUnloadMs: 5000,
    driverName: "acp",
    ownerInstanceId: "inst-1",
    taskId: "task-1",
    externalSessionId: "sess-1",
    cwd: path.resolve("/repo-a"),
    launchSignature: "sig-1",
    permissionMode: "workspace-write",
    mcpServersSignature: computeMcpServersSignature([])
  };

  const d1 = makeFakePoolDriver({ pid: 101, sessionId: "sess-1" });
  const e1 = pool.retain({ ...baseReq, driver: d1 });
  assert.ok(e1);
  assert.equal(pool.size, 1);
  assert.equal(evaluateAcpReuseEligibility(e1, baseReq).reusable, true);
  assert.equal(evaluateAcpReuseEligibility(e1, { ...baseReq, idleUnloadMs: 0 }).reason, "reuse_disabled");
  assert.equal(evaluateAcpReuseEligibility(e1, { ...baseReq, driverName: "codex" }).reason, "non_acp_driver");
  assert.equal(evaluateAcpReuseEligibility(e1, { ...baseReq, ownerInstanceId: "inst-2" }).reason, "owner_mismatch");
  assert.equal(evaluateAcpReuseEligibility(e1, { ...baseReq, permissionMode: "readonly" }).reason, "permission_mode_changed");
  assert.equal(evaluateAcpReuseEligibility(e1, { ...baseReq, launchSignature: "sig-2" }).reason, "launch_signature_changed");
  assert.equal(evaluateAcpReuseEligibility(e1, { ...baseReq, mcpServersSignature: '[{"name":"x"}]' }).reason, "mcp_servers_changed");

  // Retain 2nd and 3rd entries -> 1st (oldest) is evicted cleanly when capacity=2 is exceeded.
  const d2 = makeFakePoolDriver({ pid: 102, sessionId: "sess-2" });
  const d3 = makeFakePoolDriver({ pid: 103, sessionId: "sess-3" });
  pool.retain({ ...baseReq, taskId: "task-2", externalSessionId: "sess-2", driver: d2 });
  pool.retain({ ...baseReq, taskId: "task-3", externalSessionId: "sess-3", driver: d3 });
  assert.equal(pool.size, 2);
  assert.equal(pool.has("task-1"), false);
  assert.equal(pool.has("task-2"), true);
  assert.equal(pool.has("task-3"), true);
  // Let eviction microtask finish.
  await new Promise((r) => setImmediate(r));
  assert.equal(d1.state.closeCount, 1);
  assert.equal(unloaded.some((u) => u.taskId === "task-1" && u.reason === "pool_capacity_evicted"), true);

  // Acquiring task-2 cancels its idle timer; advancing virtual clock must NOT unload task-2,
  // while task-3 DOES unload at t+5000ms.
  const acquired2 = await pool.acquireForDispatch("task-2", { ...baseReq, taskId: "task-2", externalSessionId: "sess-2" });
  assert.equal(acquired2.status, "reused");
  assert.equal(acquired2.entry.driver, d2);
  assert.equal(d2.state.leaveIdleCount, 1);

  clock.advance(5000);
  await new Promise((r) => setImmediate(r));
  assert.equal(d2.state.closeCount, 0, "acquired driver must not be closed by stale timer");
  assert.equal(d3.state.closeCount, 1, "unacquired idle driver must unload on timeout");
  assert.equal(unloaded.some((u) => u.taskId === "task-3" && u.reason === "idle_timeout"), true);
  assert.equal(pool.size, 0);
  assert.equal(clock.activeTimerCount, 0);

  await pool.closeAll({ timeoutMs: 500 });
});

test("default acp_idle_unload_ms=0 closes ACP child every turn and Codex never enters idle pool", async (t) => {
  const dir = createTempDir("bac-reuse-default-off-");
  t.after(() => removeTempDir(dir));
  const dataDir = path.join(dir, "data");
  const tracePath = path.join(dir, "trace.jsonl");

  const runtime = createConductorRuntime({ dataDir, logger: silentLogger });
  t.after(() => runtime.close());

  const turn1 = await runtime.handlers.acp_dispatch({
    command: process.execPath,
    args: [reuseAgentPath, "--trace", tracePath],
    cwd: dir,
    prompt: "turn-1",
    wait_ms: 8000
  });
  assert.equal(turn1.state, "completed", JSON.stringify(turn1));
  assert.equal(turn1.diagnostics.connection_retained, undefined);
  const out1 = JSON.parse(turn1.output_text);
  assert.equal(isProcessAlive(out1.pid), false, "child must exit when reuse is disabled");
  const disk1 = readTaskFile(dataDir, turn1.task_id);
  assert.equal(disk1.owner, null);
  assert.equal(disk1.active_child, null);

  const turn2 = await runtime.handlers.acp_dispatch({
    task_id: turn1.task_id,
    prompt: "turn-2",
    wait_ms: 8000
  });
  assert.equal(turn2.state, "completed", JSON.stringify(turn2));
  const out2 = JSON.parse(turn2.output_text);
  assert.notEqual(out2.pid, out1.pid, "disabled reuse must spawn a fresh process per turn");
  assert.equal(turn2.diagnostics.connection_reused, undefined);
  assert.equal(isProcessAlive(out2.pid), false);

  // Even when acp_idle_unload_ms > 0, Codex ALWAYS executes per-turn and never enters idle pool.
  writeConfig(dataDir, { acp_idle_unload_ms: 60000 });
  const codexTurn1 = await runtime.handlers.acp_dispatch({
    driver: "codex",
    command: process.execPath,
    args: [fakeCodexPath],
    cwd: dir,
    prompt: "codex-1",
    wait_ms: 8000
  });
  assert.equal(codexTurn1.state, "completed", JSON.stringify(codexTurn1));
  assert.equal(codexTurn1.diagnostics.connection_retained, undefined);
  const codexDisk = readTaskFile(dataDir, codexTurn1.task_id);
  assert.equal(codexDisk.owner, null, "Codex must never retain owner in idle pool");
});

test("enabled acp_idle_unload_ms reuses same PID/session across 3 turns with distinct turn_ids and zero cross-turn leakage (ported acpx)", async (t) => {
  const dir = createTempDir("bac-reuse-3turns-");
  t.after(() => removeTempDir(dir));
  const dataDir = path.join(dir, "data");
  const tracePath = path.join(dir, "trace.jsonl");
  writeConfig(dataDir, { acp_idle_unload_ms: 60000 });

  const runtime = createConductorRuntime({ dataDir, logger: silentLogger });
  t.after(() => runtime.close());

  // Turn 1 (cold start, with 180ms initialize delay to verify warm follow-up speedup).
  const coldStart = performance.now();
  const t1 = await runtime.handlers.acp_dispatch({
    command: process.execPath,
    args: [reuseAgentPath, "--trace", tracePath, "--cold-delay-ms", "180"],
    cwd: dir,
    prompt: "alpha-turn-1",
    permission_mode: "on-request",
    wait_ms: 8000
  });
  const coldMs = performance.now() - coldStart;
  assert.equal(t1.state, "completed", JSON.stringify(t1));
  assert.equal(t1.diagnostics.connection_retained, true);
  assert.equal(t1.diagnostics.acp_idle_unload_ms, 60000);
  const o1 = JSON.parse(t1.output_text);
  assert.equal(isProcessAlive(o1.pid), true, "healthy ACP child must stay alive in idle pool");

  // While idle: terminal state, active_child === null, owner retained.
  const diskAfter1 = readTaskFile(dataDir, t1.task_id);
  assert.equal(diskAfter1.lifecycle_state, "completed");
  assert.equal(diskAfter1.active_child, null);
  assert.ok(diskAfter1.owner?.instance_id, "owner must be retained while idle");

  // Turn 2 (warm reuse + interactive permission request on this turn only).
  const t2Wait = await runtime.handlers.acp_dispatch({
    task_id: t1.task_id,
    prompt: "beta-turn-2 NEED_PERMISSION",
    permission_mode: "on-request",
    wait_ms: 8000
  });
  assert.equal(t2Wait.state, "waiting_permission", JSON.stringify(t2Wait));
  assert.equal(t2Wait.pending_permissions.length, 1);
  const t2 = await runtime.handlers.acp_respond_permission({
    task_id: t1.task_id,
    request_id: t2Wait.pending_permissions[0].request_id,
    decision: "allow_once",
    wait_ms: 8000
  });
  assert.equal(t2.state, "completed", JSON.stringify(t2));
  assert.equal(t2.diagnostics.connection_reused, true);
  assert.equal(t2.diagnostics.reused_pid, o1.pid);
  assert.equal(t2.diagnostics.connection_retained, true);
  const o2 = JSON.parse(t2.output_text);
  assert.equal(o2.pid, o1.pid);
  assert.equal(o2.prompt_seq, 2);
  assert.equal(o2.permission?.outcome?.optionId, "allow-once");

  // Turn 3 (warm reuse, no permission -> must not inherit Turn 1/2 text, tools, or permissions).
  const warmStart = performance.now();
  const t3 = await runtime.handlers.acp_dispatch({
    task_id: t1.task_id,
    prompt: "gamma-turn-3",
    permission_mode: "on-request",
    wait_ms: 8000
  });
  const warmMs = performance.now() - warmStart;
  assert.equal(t3.state, "completed", JSON.stringify(t3));
  assert.equal(t3.diagnostics.connection_reused, true);
  assert.equal(t3.diagnostics.reused_pid, o1.pid);
  assert.equal(t3.diagnostics.connection_retained, true);
  assert.equal(t3.external_session_id, t1.external_session_id);
  assert.equal(new Set([t1.turn_id, t2Wait.turn_id, t3.turn_id]).size, 3, "each turn must have a unique turn_id");
  const o3 = JSON.parse(t3.output_text);
  assert.equal(o3.pid, o1.pid);
  assert.equal(o3.prompt_seq, 3);
  assert.equal(o3.permission, null);
  assert.doesNotMatch(t3.output_text, /alpha-turn-1|beta-turn-2/);
  assert.equal(t3.tool_calls_summary.length, 1);
  assert.equal(t3.tool_calls_summary[0].tool_call_id, o3.tool_call_id);
  assert.ok(warmMs < coldMs, `warm turn (${Math.round(warmMs)}ms) should beat cold start (${Math.round(coldMs)}ms)`);

  // Verify wire protocol: 1 initialize, 1 session/new, 0 resume/load, 3 session/prompt.
  const methods = readTrace(tracePath)
    .filter((e) => e.direction === "received" && typeof e.message?.method === "string")
    .map((e) => e.message.method);
  assert.equal(methods.filter((m) => m === "initialize").length, 1);
  assert.equal(methods.filter((m) => m === "session/new").length, 1);
  assert.equal(methods.filter((m) => m === "session/resume" || m === "session/load").length, 0);
  assert.equal(methods.filter((m) => m === "session/prompt").length, 3);

  await runtime.close();
  await waitFor(() => !isProcessAlive(o1.pid), 3000, 25);
  assert.equal(isProcessAlive(o1.pid), false, "runtime.close() must terminate idle ACP child");
  assert.equal(readTaskFile(dataDir, t1.task_id).owner, null, "runtime.close() must release idle owner");
});

test("idle unload expiry, concurrent expiry-vs-dispatch race, external kill fallback, and mid-prompt crash no-replay (ported acpx + Bridge)", async (t) => {
  const dir = createTempDir("bac-reuse-fallback-");
  t.after(() => removeTempDir(dir));
  const dataDir = path.join(dir, "data");
  const tracePath = path.join(dir, "trace.jsonl");

  // 1. Idle timeout unloads process, releases owner, and later follow-up cold-resumes cleanly.
  writeConfig(dataDir, { acp_idle_unload_ms: 150 });
  const runtime = createConductorRuntime({ dataDir, logger: silentLogger });
  t.after(() => runtime.close());

  const first = await runtime.handlers.acp_dispatch({
    command: process.execPath,
    args: [reuseAgentPath, "--trace", tracePath],
    cwd: dir,
    prompt: "before-idle-expire",
    wait_ms: 8000
  });
  assert.equal(first.state, "completed", JSON.stringify(first));
  const pid1 = JSON.parse(first.output_text).pid;
  await waitFor(() => !isProcessAlive(pid1) && readTaskFile(dataDir, first.task_id).owner === null, 4000, 25);
  assert.equal(isProcessAlive(pid1), false);
  assert.equal(readTaskFile(dataDir, first.task_id).owner, null);

  const afterExpire = await runtime.handlers.acp_dispatch({
    task_id: first.task_id,
    prompt: "after-idle-expire",
    wait_ms: 8000
  });
  assert.equal(afterExpire.state, "completed", JSON.stringify(afterExpire));
  const pid2 = JSON.parse(afterExpire.output_text).pid;
  assert.notEqual(pid2, pid1);
  assert.equal(afterExpire.external_session_id, first.external_session_id);
  assert.equal(afterExpire.diagnostics.session_restore_method, "session/resume");

  // 2. Race: idle expiry fires right alongside follow-up dispatch -> must succeed cleanly without stale_revision or orphan.
  await new Promise((r) => setTimeout(r, 140));
  const raced = await runtime.handlers.acp_dispatch({
    task_id: first.task_id,
    prompt: "boundary-race",
    wait_ms: 8000
  });
  assert.equal(raced.state, "completed", JSON.stringify(raced));
  assert.equal(raced.external_session_id, first.external_session_id);

  // 3. External kill while idle -> safe pre-write cold fallback via session/resume on new PID.
  writeConfig(dataDir, { acp_idle_unload_ms: 60000 });
  const kept = await runtime.handlers.acp_dispatch({
    task_id: first.task_id,
    prompt: "keep-alive-before-kill",
    wait_ms: 8000
  });
  assert.equal(kept.state, "completed", JSON.stringify(kept));
  const livePid = JSON.parse(kept.output_text).pid;
  assert.equal(isProcessAlive(livePid), true);
  process.kill(livePid, "SIGKILL");
  await waitFor(() => !isProcessAlive(livePid), 3000, 20);

  const recovered = await runtime.handlers.acp_dispatch({
    task_id: first.task_id,
    prompt: "after-external-kill",
    wait_ms: 8000
  });
  assert.equal(recovered.state, "completed", JSON.stringify(recovered));
  const recoveredPid = JSON.parse(recovered.output_text).pid;
  assert.notEqual(recoveredPid, livePid);
  assert.equal(recovered.external_session_id, first.external_session_id);
  assert.equal(recovered.diagnostics.session_restore_method, "session/resume");

  // 4. Mid-prompt disconnect on reused connection -> NO automatic replay, reports unknown/agent_process_exited!
  const beforeCrashPrompts = readTrace(tracePath)
    .filter((e) => e.direction === "received" && e.message?.method === "session/prompt")
    .length;
  const crashed = await runtime.handlers.acp_dispatch({
    task_id: first.task_id,
    prompt: "CRASH_MID_PROMPT",
    wait_ms: 8000
  });
  assert.ok(["unknown", "failed"].includes(crashed.state), JSON.stringify(crashed));
  assert.equal(crashed.error?.code, "agent_process_exited");
  assert.equal(crashed.diagnostics.connection_reused, true);
  assert.equal(crashed.diagnostics.connection_retained, undefined);
  const afterCrashPrompts = readTrace(tracePath)
    .filter((e) => e.direction === "received" && e.message?.method === "session/prompt")
    .length;
  assert.equal(afterCrashPrompts, beforeCrashPrompts + 1, "mid-prompt crash MUST NOT replay session/prompt");
});

test("permission boundary change and setting change safely rebuild connection without residual trust", async (t) => {
  const dir = createTempDir("bac-reuse-perm-change-");
  t.after(() => removeTempDir(dir));
  const dataDir = path.join(dir, "data");
  writeConfig(dataDir, { acp_idle_unload_ms: 60000 });

  const runtime = createConductorRuntime({ dataDir, logger: silentLogger });
  t.after(() => runtime.close());

  // Turn 1 with full-auto retains pid1.
  const t1 = await runtime.handlers.acp_dispatch({
    command: process.execPath,
    args: [reuseAgentPath],
    cwd: dir,
    prompt: "turn1 NEED_PERMISSION",
    permission_mode: "full-auto",
    wait_ms: 8000
  });
  assert.equal(t1.state, "completed", JSON.stringify(t1));
  const o1 = JSON.parse(t1.output_text);
  assert.equal(o1.permission?.outcome?.optionId, "allow-once");
  assert.equal(isProcessAlive(o1.pid), true);

  // Turn 2 switches permission_mode to readonly -> MUST tear down pid1, rebuild on pid2, and deny execute.
  const t2 = await runtime.handlers.acp_dispatch({
    task_id: t1.task_id,
    prompt: "turn2 NEED_PERMISSION",
    permission_mode: "readonly",
    wait_ms: 8000
  });
  assert.equal(t2.state, "completed", JSON.stringify(t2));
  const o2 = JSON.parse(t2.output_text);
  assert.notEqual(o2.pid, o1.pid, "permission change must rebuild ACP connection");
  assert.equal(isProcessAlive(o1.pid), false, "old connection must be closed on rebuild");
  assert.equal(t2.diagnostics.connection_reused, false);
  assert.equal(t2.diagnostics.reuse_fallback, "permission_mode_changed");
  assert.equal(o2.permission?.outcome?.optionId, "reject-once", "readonly must deny execute with no residual full-auto approval");

  // Turn 3 disables reuse via config.json (acp_idle_unload_ms: 0) -> rebuilds and closes process after turn.
  writeConfig(dataDir, { acp_idle_unload_ms: 0 });
  const t3 = await runtime.handlers.acp_dispatch({
    task_id: t1.task_id,
    prompt: "turn3-reuse-disabled",
    permission_mode: "readonly",
    wait_ms: 8000
  });
  assert.equal(t3.state, "completed", JSON.stringify(t3));
  const o3 = JSON.parse(t3.output_text);
  assert.notEqual(o3.pid, o2.pid);
  assert.equal(t3.diagnostics.reuse_fallback, "reuse_disabled");
  assert.equal(t3.diagnostics.connection_retained, undefined);
  assert.equal(isProcessAlive(o2.pid), false);
  assert.equal(isProcessAlive(o3.pid), false);
});

test("parallel tasks stay isolated with bounded idle pool capacity, and multi-instance contention protects idle owner", async (t) => {
  const dir = createTempDir("bac-reuse-multi-");
  t.after(() => removeTempDir(dir));
  const dataDir = path.join(dir, "data");
  writeConfig(dataDir, { acp_idle_unload_ms: 60000 });

  const runtimeA = createConductorRuntime({ dataDir, logger: silentLogger, maxIdleAcpConnections: 2 });
  const runtimeB = createConductorRuntime({ dataDir, logger: silentLogger, maxIdleAcpConnections: 2 });
  t.after(() => Promise.allSettled([runtimeA.close(), runtimeB.close()]));

  // 1. Two parallel tasks on runtimeA run concurrently with distinct PIDs and sessions.
  const [task1, task2] = await Promise.all([
    runtimeA.handlers.acp_dispatch({
      command: process.execPath,
      args: [reuseAgentPath],
      cwd: dir,
      prompt: "parallel-task-1",
      wait_ms: 8000
    }),
    runtimeA.handlers.acp_dispatch({
      command: process.execPath,
      args: [reuseAgentPath],
      cwd: dir,
      prompt: "parallel-task-2",
      wait_ms: 8000
    })
  ]);
  assert.equal(task1.state, "completed", JSON.stringify(task1));
  assert.equal(task2.state, "completed", JSON.stringify(task2));
  const pid1 = JSON.parse(task1.output_text).pid;
  const pid2 = JSON.parse(task2.output_text).pid;
  assert.notEqual(pid1, pid2);
  assert.equal(isProcessAlive(pid1), true);
  assert.equal(isProcessAlive(pid2), true);

  // 2. Two instances contending for task2: B can inspect disk snapshot (not running),
  //    but B's follow-up gets task_owner_conflict (foreign_owner) while A holds idle connection.
  const inspectedByB = await runtimeB.handlers.acp_inspect({ task_id: task2.task_id });
  assert.equal(inspectedByB.ok, true);
  assert.equal(inspectedByB.task.state, "completed");
  assert.equal(inspectedByB.task.snapshot_source, "disk");
  assert.equal(isProcessAlive(pid2), true, "inspecting from B must not kill A's idle child");

  const contendedByB = await runtimeB.handlers.acp_dispatch({
    task_id: task2.task_id,
    prompt: "steal-attempt",
    wait_ms: 4000
  });
  assert.equal(contendedByB.ok, false);
  assert.equal(contendedByB.error.code, "task_owner_conflict");
  assert.equal(contendedByB.error.details.reason, "foreign_owner");
  assert.equal(isProcessAlive(pid2), true, "rejected takeover must leave A's idle connection intact");

  // 2b. Warm-reuse task2 so task2 is strictly newer than task1 in LRU order regardless of Promise.all finish timing.
  const task2Warm = await runtimeA.handlers.acp_dispatch({
    task_id: task2.task_id,
    prompt: "refresh-task-2-lru",
    wait_ms: 8000
  });
  assert.equal(task2Warm.state, "completed", JSON.stringify(task2Warm));
  assert.equal(task2Warm.diagnostics.connection_reused, true);
  assert.equal(JSON.parse(task2Warm.output_text).pid, pid2);

  // 3. Retaining a 3rd task on runtimeA (cap=2) evicts oldest idle task1 cleanly and releases task1's owner.
  const task3 = await runtimeA.handlers.acp_dispatch({
    command: process.execPath,
    args: [reuseAgentPath],
    cwd: dir,
    prompt: "parallel-task-3",
    wait_ms: 8000
  });
  assert.equal(task3.state, "completed", JSON.stringify(task3));
  const pid3 = JSON.parse(task3.output_text).pid;
  await waitFor(() => !isProcessAlive(pid1) && readTaskFile(dataDir, task1.task_id).owner === null, 4000, 25);
  assert.equal(isProcessAlive(pid1), false, "oldest idle task must be evicted when pool cap is exceeded");
  assert.equal(isProcessAlive(pid2), true);
  assert.equal(isProcessAlive(pid3), true);

  // 4. Once runtimeA closes cleanly, its remaining idle children terminate and B can resume task2 seamlessly.
  await runtimeA.close();
  await waitFor(() => !isProcessAlive(pid2) && !isProcessAlive(pid3), 4000, 25);
  assert.equal(readTaskFile(dataDir, task2.task_id).owner, null);

  const resumedByB = await runtimeB.handlers.acp_dispatch({
    task_id: task2.task_id,
    prompt: "resumed-by-B-after-A-closed",
    wait_ms: 8000
  });
  assert.equal(resumedByB.state, "completed", JSON.stringify(resumedByB));
  assert.equal(resumedByB.external_session_id, task2.external_session_id);
  assert.equal(resumedByB.diagnostics.session_restore_method, "session/resume");
});

test("TaskStore startup recovery releases dead owner left on completed idle task without rewriting state", async (t) => {
  const dir = createTempDir("bac-reuse-dead-owner-");
  t.after(() => removeTempDir(dir));
  const dataDir = path.join(dir, "data");
  writeConfig(dataDir, { acp_idle_unload_ms: 60000 });

  // Create a completed task record carrying a dead owner (simulating SIGKILL of host while idle).
  const tasksDir = path.join(dataDir, "tasks");
  fs.mkdirSync(tasksDir, { recursive: true });
  const taskId = "task_dead_idle_owner";
  fs.writeFileSync(path.join(tasksDir, `${taskId}.json`), JSON.stringify({
    schema_version: 2,
    task_id: taskId,
    revision: 3,
    owner: { instance_id: "dead-host-uuid", pid: 999999, process_started_at: "2020-01-01T00:00:00.000Z" },
    agent_id: "fake-reuse",
    profile_id: "fake-reuse",
    driver: "acp",
    launch: { command: process.execPath, args: [reuseAgentPath], source: "direct", driver: "acp" },
    cwd: dir,
    external_session_id: "reuse-sess-dead-1",
    lifecycle_state: "completed",
    permission_mode: "workspace-write",
    model: null,
    mode: null,
    forced_cancel: false,
    metadata: { bunny_item_id: null, bunny_task_id: null },
    active_child: null,
    active_turn_id: null,
    latest_turn_id: "turn_1",
    last_error: null,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:01.000Z",
    turns: [{
      turn_id: "turn_1",
      turn_index: 1,
      prompt: "hi",
      state: "completed",
      stop_reason: "end_turn",
      output_text: "ok",
      tool_calls_summary: [],
      usage: null,
      error: null,
      diagnostics: { prompt_delivered: true },
      forced_cancel: false,
      started_at: "2026-01-01T00:00:00.000Z",
      completed_at: "2026-01-01T00:00:01.000Z"
    }]
  }, null, 2), "utf8");

  const store = new TaskStore({
    dataDir,
    logger: silentLogger,
    processProbe: {
      isAlive: () => false,
      getStartTime: () => null
    }
  });
  const recovery = await store.open();
  t.after(() => store.close());
  assert.equal(recovery.recovered.length, 1);
  assert.equal(recovery.recovered[0].action, "released_dead_owner");
  const after = readTaskFile(dataDir, taskId);
  assert.equal(after.lifecycle_state, "completed", "terminal state must not be overwritten");
  assert.equal(after.owner, null, "dead idle owner must be cleared");
});

async function spawnStdioHost(dataDir, cwd) {
  const env = {
    ...process.env,
    BUNNY_ACP_DATA_DIR: dataDir
  };
  const child = spawn(process.execPath, [serverEntryPath], {
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true
  });
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  let nextId = 0;
  const pending = new Map();
  const rl = createInterface({ input: child.stdout });
  rl.on("line", (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg && pending.has(msg.id)) {
      const resolve = pending.get(msg.id);
      pending.delete(msg.id);
      resolve(msg);
    }
  });
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Timed out waiting for ${method}`));
    }, 15000);
    pending.set(id, (msg) => {
      clearTimeout(timer);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "reuse-test", version: "1" } });
  child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  const callTool = async (name, args) => (await rpc("tools/call", { name, arguments: args })).structuredContent;
  return {
    child,
    exited,
    dispatch: (args) => callTool("acp_dispatch", args),
    inspect: (args) => callTool("acp_inspect", args),
    cancel: (args) => callTool("acp_cancel", args),
    async closeEof() {
      child.stdin.end();
      return exited;
    }
  };
}

test("stdio MCP host EOF shutdown terminates idle ACP child with zero orphans and restarted host resumes same session", async (t) => {
  const dir = createTempDir("bac-reuse-eof-restart-");
  t.after(() => removeTempDir(dir));
  const dataDir = path.join(dir, "data");
  writeConfig(dataDir, { acp_idle_unload_ms: 60000 });

  const host1 = await spawnStdioHost(dataDir, dir);
  const host2 = await spawnStdioHost(dataDir, dir);
  t.after(async () => {
    try { host1.child.kill("SIGKILL"); } catch {}
    try { host2.child.kill("SIGKILL"); } catch {}
  });

  // Host 1 runs 2 warm turns on same PID.
  const t1 = await host1.dispatch({
    command: process.execPath,
    args: [reuseAgentPath],
    cwd: dir,
    prompt: "eof-turn-1",
    wait_ms: 8000
  });
  assert.equal(t1.state, "completed", JSON.stringify(t1));
  const pid1 = JSON.parse(t1.output_text).pid;
  assert.equal(isProcessAlive(pid1), true);

  const t2 = await host1.dispatch({
    task_id: t1.task_id,
    prompt: "eof-turn-2",
    wait_ms: 8000
  });
  assert.equal(t2.state, "completed", JSON.stringify(t2));
  assert.equal(t2.diagnostics.connection_reused, true);
  assert.equal(JSON.parse(t2.output_text).pid, pid1);

  // While Host 1 is alive, Host 2 cannot take over the idle task.
  const conflict = await host2.dispatch({
    task_id: t1.task_id,
    prompt: "contend-while-host1-alive",
    wait_ms: 2000
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.error.code, "task_owner_conflict");

  // Host 1 shuts down cleanly via stdin EOF -> idle ACP child must exit (zero orphans) and owner must clear.
  const exit1 = await host1.closeEof();
  assert.equal(exit1.code, 0);
  await waitFor(() => !isProcessAlive(pid1), 3000, 25);
  assert.equal(isProcessAlive(pid1), false, "idle ACP child must exit on host stdin EOF");
  assert.equal(readTaskFile(dataDir, t1.task_id).owner, null, "owner must be released on host stdin EOF");

  // Host 2 (restarted/sibling host) resumes the exact same session cleanly via #53.
  const t3 = await host2.dispatch({
    task_id: t1.task_id,
    prompt: "after-host1-eof-restart",
    wait_ms: 8000
  });
  assert.equal(t3.state, "completed", JSON.stringify(t3));
  assert.equal(t3.external_session_id, t1.external_session_id);
  assert.equal(t3.diagnostics.session_restore_method, "session/resume");
  const pid2 = JSON.parse(t3.output_text).pid;
  assert.notEqual(pid2, pid1);

  const exit2 = await host2.closeEof();
  assert.equal(exit2.code, 0);
  await waitFor(() => !isProcessAlive(pid2), 3000, 25);
  assert.equal(isProcessAlive(pid2), false);
});

caseTest("cancel on a reused ACP connection tears down child and never returns it to idle pool", async ({ start, dir }) => {
  const dataDir = path.join(dir, "data");
  writeConfig(dataDir, { acp_idle_unload_ms: 60000 });
  const server = await start();

  const t1 = await server.dispatch({
    command: process.execPath,
    args: [reuseAgentPath],
    cwd: dir,
    prompt: "warm-before-cancel",
    permission_mode: "on-request",
    wait_ms: 8000
  });
  assert.equal(t1.state, "completed", JSON.stringify(t1));
  const pid1 = JSON.parse(t1.output_text).pid;
  assert.equal(isProcessAlive(pid1), true);

  // Turn 2 reuses pid1 and pauses on permission -> cancel must tear down pid1 and NOT retain it.
  const t2Wait = await server.dispatch({
    task_id: t1.task_id,
    prompt: "cancel-me NEED_PERMISSION",
    permission_mode: "on-request",
    wait_ms: 8000
  });
  assert.equal(t2Wait.state, "waiting_permission", JSON.stringify(t2Wait));
  const cancelAck = await server.send("cancel", { task_id: t1.task_id });
  assert.equal(cancelAck.ok, true);
  await waitFor(async () => {
    const detail = await server.inspect(t1.task_id);
    return detail.task.state === "cancelled";
  }, 6000, 50);
  await waitFor(() => !isProcessAlive(pid1), 4000, 25);
  assert.equal(isProcessAlive(pid1), false, "cancelled reused connection must be terminated, not retained");
  assert.equal(readTaskFile(dataDir, t1.task_id).owner, null);
});

test("Margo P2 regressions: unconfirmed idle close keeps owner, indeterminate idle owner probe stays foreign_owner, and dead host idle_child is recovered", async (t) => {
  // 1. Unconfirmed driver close passes exitConfirmed: false to onUnload.
  const unloadEvents = [];
  const pool = new AcpIdleSessionPool({
    maxIdleConnections: 2,
    onUnload: (info) => unloadEvents.push(info)
  });
  const stubbornDriver = makeFakePoolDriver({ pid: 7777, sessionId: "sess-stubborn" });
  stubbornDriver.close = async () => ({ exitConfirmed: false });
  pool.retain({
    taskId: "task-stubborn",
    driver: stubbornDriver,
    ownerInstanceId: "inst-1",
    externalSessionId: "sess-stubborn",
    cwd: path.resolve("/repo"),
    launchSignature: "sig",
    permissionMode: "workspace-write",
    idleUnloadMs: 60000
  });
  const unloadedOk = await pool.unload("task-stubborn", { reason: "idle_timeout" });
  assert.equal(unloadedOk, false);
  assert.equal(unloadEvents.length, 1);
  assert.equal(unloadEvents[0].exitConfirmed, false);
  await pool.closeAll({ timeoutMs: 200 });

  // 2. Indeterminate owner probe on a terminal idle record must NOT poison #unknown (stays retryable foreign_owner).
  const dir = createTempDir("bac-reuse-p2-reg-");
  t.after(() => removeTempDir(dir));
  const dataDir = path.join(dir, "data");
  const tasksDir = path.join(dataDir, "tasks");
  fs.mkdirSync(tasksDir, { recursive: true });
  const taskId = "task_indeterminate_idle";
  fs.writeFileSync(path.join(tasksDir, `${taskId}.json`), JSON.stringify({
    schema_version: 2,
    task_id: taskId,
    revision: 2,
    owner: { instance_id: "other-live-host", pid: 44444, process_started_at: "2026-01-01T00:00:00.000Z" },
    agent_id: "fake-reuse",
    profile_id: "fake-reuse",
    driver: "acp",
    launch: { command: process.execPath, args: [reuseAgentPath], source: "direct", driver: "acp" },
    cwd: dir,
    external_session_id: "sess-indet-1",
    lifecycle_state: "completed",
    permission_mode: "workspace-write",
    model: null,
    mode: null,
    forced_cancel: false,
    metadata: { bunny_item_id: null, bunny_task_id: null },
    active_child: null,
    idle_child: { pid: 55555, started_at: "2026-01-01T00:00:00.500Z", process_started_at: "2026-01-01T00:00:00.400Z", command: "node" },
    active_turn_id: null,
    latest_turn_id: "turn_1",
    last_error: null,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:01.000Z",
    turns: [{
      turn_id: "turn_1",
      turn_index: 1,
      prompt: "hi",
      state: "completed",
      stop_reason: "end_turn",
      output_text: "ok",
      tool_calls_summary: [],
      usage: null,
      error: null,
      diagnostics: { prompt_delivered: true },
      forced_cancel: false,
      started_at: "2026-01-01T00:00:00.000Z",
      completed_at: "2026-01-01T00:00:01.000Z"
    }]
  }, null, 2), "utf8");

  const indeterminateStore = new TaskStore({
    dataDir,
    logger: silentLogger,
    processProbe: {
      isAlive: () => true,
      getStartTime: () => null
    }
  });
  await indeterminateStore.open();
  t.after(() => indeterminateStore.close());
  const rec = indeterminateStore.getRecord(taskId);
  assert.throws(
    () => indeterminateStore.assertOwnership(rec),
    (error) => error.code === "task_owner_conflict" && error.details.reason === "foreign_owner"
  );

  // 3. Dead host with a stale idle_child whose process already exited clears both owner and idle_child.
  const deadStore = new TaskStore({
    dataDir,
    logger: silentLogger,
    processProbe: {
      isAlive: () => false,
      getStartTime: () => null
    }
  });
  const recovered = await deadStore.open();
  t.after(() => deadStore.close());
  assert.equal(recovered.recovered.length, 1);
  assert.equal(recovered.recovered[0].action, "released_dead_owner");
  const cleaned = readTaskFile(dataDir, taskId);
  assert.equal(cleaned.owner, null);
  assert.equal(cleaned.idle_child, undefined);
  assert.equal(cleaned.lifecycle_state, "completed");
});
