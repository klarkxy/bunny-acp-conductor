// Dual execution-silence and total-turn timeout tests (Issue #48).
// Includes test cases ported from:
// - Fei-Craft/Agent-Bridge@50f154f21fb7df37aaf65dfa0883a8b771e91911
//   tests/test_registry.py:2035-2120 (stall watchdog fails silent turn, resets on output, disabled when 0)
//   and tests/test_registry.py:2339-2383 (turn_timeout caps chatty turn, silent turn stalls).
//   MIT License (see ./Agent-Bridge.LICENSE and ../THIRD_PARTY_NOTICES.md).

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { AcpConnection } from "../src/acp/connection.mjs";
import { createConductorRuntime } from "../src/conductor/runtime.mjs";
import {
  DEFAULT_STALL_TIMEOUT_MS,
  DEFAULT_TURN_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  TurnWatchdog
} from "../src/conductor/turn-watchdog.mjs";
import { DEFAULT_SETTINGS, validateConfig } from "../src/profiles.mjs";

const FAKE_CODEX_CLI = fileURLToPath(new URL("./fixtures/fake-codex-cli.mjs", import.meta.url));

function makeTempDir(t, prefix = "bunny-timeout-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort cleanup on Windows.
    }
  });
  return dir;
}

function writeInlineScript(dir, name, source) {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, source, "utf8");
  return filePath;
}

function writeConfig(dataDir, settings) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, "config.json"),
    JSON.stringify({ schemaVersion: 1, settings, profiles: [] }, null, 2),
    "utf8"
  );
}

function readTaskRecord(dataDir, taskId) {
  const filePath = path.join(dataDir, "tasks", `${taskId}.json`);
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

async function pollUntil(check, { timeoutMs = 10000, intervalMs = 25, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

function createVirtualClock(initialMs = 1000) {
  let nowMs = initialMs;
  let nextId = 1;
  const timers = new Map();
  return {
    clock: {
      now: () => nowMs,
      setTimeout: (fn, delayMs) => {
        const id = nextId++;
        timers.set(id, { id, due: nowMs + Math.max(0, delayMs), fn });
        return id;
      },
      clearTimeout: (id) => {
        timers.delete(id);
      }
    },
    get activeTimers() {
      return timers.size;
    },
    advance(deltaMs) {
      const target = nowMs + deltaMs;
      for (;;) {
        let earliest = null;
        for (const entry of timers.values()) {
          if (entry.due <= target && (!earliest || entry.due < earliest.due || (entry.due === earliest.due && entry.id < earliest.id))) {
            earliest = entry;
          }
        }
        if (!earliest) break;
        timers.delete(earliest.id);
        nowMs = earliest.due;
        earliest.fn();
      }
      nowMs = target;
    }
  };
}

// ---------------------------------------------------------------------------
// 1. Virtual-clock TurnWatchdog unit tests (concurrent approvals, dual cap, same-tick race)
// ---------------------------------------------------------------------------

test("TurnWatchdog pauses silence across two concurrent approvals and resumes with exact remaining budget", () => {
  const vc = createVirtualClock(1000);
  const fired = [];
  const wd = new TurnWatchdog({
    stallTimeoutMs: 1000,
    turnTimeoutMs: 0,
    clock: vc.clock,
    onTimeout: (info) => fired.push(info)
  });

  wd.start();
  // Before enterExecution, silence is not ticking and no timer is scheduled when turnTimeoutMs === 0.
  assert.equal(vc.activeTimers, 0);
  assert.equal(wd.getSnapshot().silentForMs, null);
  vc.advance(5000);
  assert.equal(fired.length, 0);

  // Enter execution: silence starts at 0.
  wd.enterExecution();
  assert.equal(vc.activeTimers, 1);
  vc.advance(400);
  assert.equal(wd.getSnapshot().silentForMs, 400);

  // 1st concurrent approval freezes silence at 400ms (remaining budget: 600ms).
  wd.beginApproval();
  assert.equal(wd.paused, true);
  assert.equal(wd.pendingApprovals, 1);
  assert.equal(vc.activeTimers, 0);

  vc.advance(300);
  // 2nd concurrent approval arrives while 1st is still pending.
  wd.beginApproval();
  assert.equal(wd.pendingApprovals, 2);
  assert.equal(wd.getSnapshot().silentForMs, 400);

  // Stay in approval far longer than stallTimeoutMs (5000ms > 1000ms) -> must NOT stall.
  vc.advance(5000);
  assert.equal(fired.length, 0);
  assert.equal(wd.getSnapshot().silentForMs, 400);

  // Settling 1st approval leaves 2nd pending -> silence stays frozen!
  wd.endApproval();
  assert.equal(wd.pendingApprovals, 1);
  assert.equal(wd.paused, true);
  vc.advance(5000);
  assert.equal(fired.length, 0);
  assert.equal(wd.getSnapshot().silentForMs, 400);

  // Settling 2nd (last) approval resumes with exact remaining 600ms budget.
  wd.endApproval();
  assert.equal(wd.pendingApprovals, 0);
  assert.equal(wd.paused, false);
  assert.equal(wd.getSnapshot().silentForMs, 400);
  assert.equal(vc.activeTimers, 1);

  vc.advance(599);
  assert.equal(fired.length, 0);
  assert.equal(wd.getSnapshot().silentForMs, 999);

  vc.advance(1);
  assert.equal(fired.length, 1);
  assert.equal(fired[0].code, "stalled");
  assert.equal(fired[0].silentForMs, 1000);
  assert.equal(vc.activeTimers, 0);
});

test("TurnWatchdog turn_timeout_ms keeps counting during setup and approvals and caps chatty activity", () => {
  const vc = createVirtualClock(0);
  const fired = [];
  const wd = new TurnWatchdog({
    stallTimeoutMs: 500,
    turnTimeoutMs: 1200,
    clock: vc.clock,
    onTimeout: (info) => fired.push(info)
  });

  wd.start();
  // 300ms setup before execute.
  vc.advance(300);
  wd.enterExecution();

  // Continuous activity resets silence every 200ms, plus a 300ms approval pause.
  vc.advance(200);
  wd.recordActivity();
  vc.advance(200);
  wd.recordActivity();
  wd.beginApproval();
  vc.advance(300);
  wd.endApproval();
  assert.equal(fired.length, 0);
  assert.equal(wd.getSnapshot().elapsedMs, 1000);

  // At t=1200ms total elapsed, turn_timeout_ms fires even though silence < 500ms.
  vc.advance(200);
  assert.equal(fired.length, 1);
  assert.equal(fired[0].code, "timed_out");
  assert.equal(fired[0].elapsedMs, 1200);
  assert.equal(vc.activeTimers, 0);
});

test("TurnWatchdog disabled thresholds schedule zero timers and same-tick dispose beats timeout cleanly", () => {
  const vc = createVirtualClock(0);
  const fired = [];
  const disabled = new TurnWatchdog({
    stallTimeoutMs: 0,
    turnTimeoutMs: 0,
    clock: vc.clock,
    onTimeout: (info) => fired.push(info)
  });
  disabled.start();
  disabled.enterExecution();
  assert.equal(vc.activeTimers, 0);
  vc.advance(100000);
  assert.equal(fired.length, 0);
  disabled.dispose();

  // Same-tick race: dispose on the exact tick a timeout is due cancels the timer cleanly.
  const racing = new TurnWatchdog({
    stallTimeoutMs: 500,
    turnTimeoutMs: 0,
    clock: vc.clock,
    onTimeout: (info) => fired.push(info)
  });
  racing.start();
  racing.enterExecution();
  vc.advance(499);
  assert.equal(vc.activeTimers, 1);
  racing.dispose();
  assert.equal(vc.activeTimers, 0);
  vc.advance(10);
  assert.equal(fired.length, 0);

  // Pre-execution approval anchored cleanly when enterExecution() arrives while approval is pending.
  const preExec = new TurnWatchdog({
    stallTimeoutMs: 500,
    turnTimeoutMs: 0,
    clock: vc.clock,
    onTimeout: (info) => fired.push(info)
  });
  preExec.start();
  preExec.syncPendingApprovals(1);
  vc.advance(300);
  preExec.enterExecution();
  vc.advance(700);
  preExec.syncPendingApprovals(0);
  assert.equal(preExec.getSnapshot().silentForMs, 0);
  vc.advance(499);
  assert.equal(fired.length, 0);
  vc.advance(1);
  assert.equal(fired.length, 1);
  assert.equal(fired[0].code, "stalled");
  assert.equal(fired[0].silentForMs, 500);
});

// ---------------------------------------------------------------------------
// 2. Settings validation & direct command config loading
// ---------------------------------------------------------------------------

test("settings.stall_timeout_ms and turn_timeout_ms defaults, bounds, and direct command config_invalid rejection", async (t) => {
  assert.equal(DEFAULT_SETTINGS.stall_timeout_ms, DEFAULT_STALL_TIMEOUT_MS);
  assert.equal(DEFAULT_SETTINGS.stall_timeout_ms, 1800000);
  assert.equal(DEFAULT_SETTINGS.turn_timeout_ms, DEFAULT_TURN_TIMEOUT_MS);
  assert.equal(DEFAULT_SETTINGS.turn_timeout_ms, 0);

  const okZero = validateConfig({
    schemaVersion: 1,
    settings: { stall_timeout_ms: 0, turn_timeout_ms: 0 },
    profiles: []
  });
  assert.equal(okZero.ok, true);
  assert.equal(okZero.config.settings.stall_timeout_ms, 0);
  assert.equal(okZero.config.settings.turn_timeout_ms, 0);

  const okMax = validateConfig({
    schemaVersion: 1,
    settings: { stall_timeout_ms: MAX_TIMEOUT_MS, turn_timeout_ms: MAX_TIMEOUT_MS },
    profiles: []
  });
  assert.equal(okMax.ok, true);

  for (const bad of [-1, 1.5, "100", MAX_TIMEOUT_MS + 1, null]) {
    const res1 = validateConfig({ schemaVersion: 1, settings: { stall_timeout_ms: bad }, profiles: [] });
    assert.equal(res1.ok, false, `stall_timeout_ms=${String(bad)} must fail`);
    const res2 = validateConfig({ schemaVersion: 1, settings: { turn_timeout_ms: bad }, profiles: [] });
    assert.equal(res2.ok, false, `turn_timeout_ms=${String(bad)} must fail`);
  }

  // Invalid config.json must fail direct command dispatch with config_invalid before spawning.
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  writeConfig(dataDir, { stall_timeout_ms: -5 });
  const runtime = createConductorRuntime({ dataDir });
  t.after(() => runtime.close());
  const badDispatch = await runtime.handlers.acp_dispatch({
    command: process.execPath,
    args: ["-e", "process.exit(0)"],
    cwd: dir,
    prompt: "should fail config validation",
    wait_ms: 0
  });
  assert.equal(badDispatch.ok, false);
  assert.equal(badDispatch.error.code, "config_invalid");
});

// ---------------------------------------------------------------------------
// 3. ACP runtime: silent stall, continuous inspect, noise immunity, output refresh,
//    turn_timeout cap, approval pause/resume, disabled thresholds, unconfirmed exit
// ---------------------------------------------------------------------------

test("ACP silent turn stalls via config.json settings despite repeated acp_inspect, preserving partial output", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  writeConfig(dataDir, { stall_timeout_ms: 350, turn_timeout_ms: 0 });

  const silentAgent = writeInlineScript(dir, "acp-silent-partial.mjs", `
import { createInterface } from "node:readline";
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
let promptId = null;
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-stall-1" } });
    return;
  }
  if (msg.method === "session/prompt") {
    promptId = msg.id;
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-stall-1",
        update: { sessionUpdate: "tool_call", toolCallId: "tc-1", kind: "read", status: "completed", title: "Read file" }
      }
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-stall-1",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial before stall" } }
      }
    });
    return;
  }
  if (msg.method === "session/cancel" && promptId !== null) {
    const id = promptId;
    promptId = null;
    send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
  }
});
`);

  const runtime = createConductorRuntime({ dataDir });
  t.after(() => runtime.close());

  // Direct command dispatch with short tool wait_ms must return running while task keeps running.
  const dispatched = await runtime.handlers.acp_dispatch({
    command: process.execPath,
    args: [silentAgent],
    cwd: dir,
    prompt: "go silent after partial",
    wait_ms: 80
  });
  assert.equal(dispatched.ok, true);
  assert.equal(dispatched.state, "running");

  // Repeated acp_inspect calls (including tool-wait timed_out: true) must NOT reset silence.
  let sawToolWaitTimeout = false;
  let finalInspect = null;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const inspected = await runtime.handlers.acp_inspect({
      task_id: dispatched.task_id,
      wait_ms: 80,
      include_events: true
    });
    if (inspected.timed_out === true && inspected.task.state === "running") {
      sawToolWaitTimeout = true;
    }
    if (inspected.result?.final) {
      finalInspect = inspected;
      break;
    }
  }
  assert.equal(sawToolWaitTimeout, true, "tool wait_ms timeout should occur independently before stall");
  assert.ok(finalInspect, "task must settle as stalled");
  assert.equal(finalInspect.task.state, "failed");
  assert.equal(finalInspect.result.state, "failed");
  assert.equal(finalInspect.result.stop_reason, "stalled");
  assert.equal(finalInspect.result.error.code, "stalled");
  assert.equal(finalInspect.result.diagnostics.timeout_reason, "stalled");
  assert.equal(finalInspect.result.diagnostics.stall_timeout_ms, 350);
  assert.ok(finalInspect.result.diagnostics.elapsed_ms >= 300);
  assert.match(finalInspect.result.output_text, /partial before stall/);
  assert.ok(finalInspect.result.tool_calls_summary.some((tc) => tc.tool_call_id === "tc-1"));

  const record = readTaskRecord(dataDir, dispatched.task_id);
  assert.equal(record.lifecycle_state, "failed");
  assert.equal(record.active_child, null);
});

test("ACP continuous noise (unknown updates and stderr) does not reset stall silence", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const noisyAgent = writeInlineScript(dir, "acp-noisy.mjs", `
import { createInterface } from "node:readline";
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
let promptId = null;
let noiseTimer = null;
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-noise" } });
    return;
  }
  if (msg.method === "session/prompt") {
    promptId = msg.id;
    noiseTimer = setInterval(() => {
      process.stderr.write("heartbeat log\\n");
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "sess-noise", update: { sessionUpdate: "custom_heartbeat_ping", ts: Date.now() } }
      });
    }, 35);
    return;
  }
  if (msg.method === "session/cancel" && promptId !== null) {
    if (noiseTimer) clearInterval(noiseTimer);
    const id = promptId;
    promptId = null;
    send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
  }
});
`);

  const runtime = createConductorRuntime({ dataDir, stallTimeoutMs: 250, turnTimeoutMs: 0 });
  t.after(() => runtime.close());

  const dispatched = await runtime.handlers.acp_dispatch({
    command: process.execPath,
    args: [noisyAgent],
    cwd: dir,
    prompt: "spam noise only",
    wait_ms: 5000
  });
  assert.equal(dispatched.ok, true);
  assert.equal(dispatched.state, "failed");
  assert.equal(dispatched.stop_reason, "stalled");
  assert.equal(dispatched.error.code, "stalled");
  assert.equal(readTaskRecord(dataDir, dispatched.task_id).active_child, null);
});

test("ACP continuous valid output resets stall timeout beyond single wait_ms and completes (ported Agent-Bridge)", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const tickingAgent = writeInlineScript(dir, "acp-ticking.mjs", `
import { createInterface } from "node:readline";
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-tick" } });
    return;
  }
  if (msg.method === "session/prompt") {
    let count = 0;
    const timer = setInterval(() => {
      count += 1;
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-tick",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "t" + count } }
        }
      });
      if (count >= 6) {
        clearInterval(timer);
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      }
    }, 70);
  }
});
`);

  // 6 * 70ms = ~420ms > stallTimeoutMs (260ms) AND > initial wait_ms (100ms).
  const runtime = createConductorRuntime({ dataDir, stallTimeoutMs: 260, turnTimeoutMs: 0 });
  t.after(() => runtime.close());

  const dispatched = await runtime.handlers.acp_dispatch({
    command: process.execPath,
    args: [tickingAgent],
    cwd: dir,
    prompt: "keep ticking",
    wait_ms: 100
  });
  assert.equal(dispatched.ok, true);
  assert.equal(dispatched.state, "running");

  const final = await pollUntil(async () => {
    const res = await runtime.handlers.acp_inspect({ task_id: dispatched.task_id, wait_ms: 200 });
    return res.result?.final ? res : null;
  }, { label: "ticking turn completed" });

  assert.equal(final.task.state, "completed");
  assert.equal(final.result.output_text, "t1t2t3t4t5t6");
  assert.equal(readTaskRecord(dataDir, dispatched.task_id).active_child, null);
});

test("ACP chatty turn with continuous valid output is still stopped by turn_timeout_ms (ported Agent-Bridge)", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const chattyAgent = writeInlineScript(dir, "acp-chatty.mjs", `
import { createInterface } from "node:readline";
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
let promptId = null;
let timer = null;
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-chatty" } });
    return;
  }
  if (msg.method === "session/prompt") {
    promptId = msg.id;
    let i = 0;
    timer = setInterval(() => {
      i += 1;
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-chatty",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "c" + i + " " } }
        }
      });
    }, 50);
    return;
  }
  if (msg.method === "session/cancel" && promptId !== null) {
    if (timer) clearInterval(timer);
    const id = promptId;
    promptId = null;
    send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
  }
});
`);

  const runtime = createConductorRuntime({ dataDir, stallTimeoutMs: 500, turnTimeoutMs: 320 });
  t.after(() => runtime.close());

  const dispatched = await runtime.handlers.acp_dispatch({
    command: process.execPath,
    args: [chattyAgent],
    cwd: dir,
    prompt: "chat forever",
    wait_ms: 5000
  });
  assert.equal(dispatched.ok, true);
  assert.equal(dispatched.state, "failed");
  assert.equal(dispatched.stop_reason, "timed_out");
  assert.equal(dispatched.error.code, "timed_out");
  assert.equal(dispatched.diagnostics.timeout_reason, "timed_out");
  assert.equal(dispatched.diagnostics.turn_timeout_ms, 320);
  assert.match(dispatched.output_text, /c1 /);
  assert.equal(readTaskRecord(dataDir, dispatched.task_id).active_child, null);
});

test("ACP approval suspends stall silence and resumes afterward, while turn_timeout_ms still caps pending approval", async (t) => {
  const dir = makeTempDir(t);
  const permAgent = writeInlineScript(dir, "acp-perm-pause.mjs", `
import { createInterface } from "node:readline";
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
let promptId = null;
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-perm-pause" } });
    return;
  }
  if (msg.method === "session/prompt") {
    promptId = msg.id;
    send({
      jsonrpc: "2.0",
      id: 701,
      method: "session/request_permission",
      params: {
        sessionId: "sess-perm-pause",
        toolCall: { toolCallId: "tc-p1", kind: "execute", title: "Step 1" },
        options: [{ optionId: "allow-1", name: "Allow once", kind: "allow_once" }]
      }
    });
    return;
  }
  if (msg.id === 701 && promptId !== null) {
    if (msg.result?.outcome?.outcome === "selected") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-perm-pause",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "approved ok" } }
        }
      });
      const id = promptId;
      promptId = null;
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    }
    return;
  }
  if (msg.method === "session/cancel" && promptId !== null) {
    const id = promptId;
    promptId = null;
    send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
  }
});
`);

  // Part A: stallTimeoutMs=250ms, wait in approval 400ms (> 250ms), then approve -> completes!
  const dataDirA = path.join(dir, "data-a");
  const runtimeA = createConductorRuntime({ dataDir: dataDirA, stallTimeoutMs: 250, turnTimeoutMs: 0 });
  t.after(() => runtimeA.close());

  const waiting = await runtimeA.handlers.acp_dispatch({
    command: process.execPath,
    args: [permAgent],
    cwd: dir,
    prompt: "need approval",
    permission_mode: "on-request",
    wait_ms: 5000
  });
  assert.equal(waiting.ok, true);
  assert.equal(waiting.state, "waiting_permission");
  const reqId = waiting.pending_permissions[0].request_id;

  await new Promise((resolve) => setTimeout(resolve, 400));
  const stillWaiting = await runtimeA.handlers.acp_inspect({ task_id: waiting.task_id, wait_ms: 0 });
  assert.equal(stillWaiting.task.state, "waiting_permission");

  const resumed = await runtimeA.handlers.acp_respond_permission({
    task_id: waiting.task_id,
    request_id: reqId,
    decision: "allow_once",
    wait_ms: 5000
  });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.state, "completed");
  assert.equal(resumed.output_text, "approved ok");

  // Part B: turnTimeoutMs=250ms caps an unapproved waiting_permission turn and settles pending permissions.
  const dataDirB = path.join(dir, "data-b");
  const runtimeB = createConductorRuntime({ dataDir: dataDirB, stallTimeoutMs: 0, turnTimeoutMs: 250 });
  t.after(() => runtimeB.close());

  const waitingB = await runtimeB.handlers.acp_dispatch({
    command: process.execPath,
    args: [permAgent],
    cwd: dir,
    prompt: "never approved",
    permission_mode: "on-request",
    wait_ms: 5000
  });
  assert.equal(waitingB.ok, true);
  assert.equal(waitingB.state, "waiting_permission");
  const reqIdB = waitingB.pending_permissions[0].request_id;

  const finalB = await pollUntil(async () => {
    const res = await runtimeB.handlers.acp_inspect({ task_id: waitingB.task_id, wait_ms: 100 });
    return res.result?.final ? res : null;
  }, { label: "waiting_permission hit turn_timeout_ms" });

  assert.equal(finalB.task.state, "failed");
  assert.equal(finalB.result.stop_reason, "timed_out");
  assert.equal(finalB.result.error.code, "timed_out");
  assert.deepEqual(finalB.pending_permissions, []);

  const lateRespond = await runtimeB.handlers.acp_respond_permission({
    task_id: waitingB.task_id,
    request_id: reqIdB,
    decision: "allow_once",
    wait_ms: 0
  });
  assert.equal(lateRespond.ok, false);
  assert.equal(lateRespond.error.code, "permission_request_not_found");
});

test("disabled thresholds (stall_timeout_ms=0, turn_timeout_ms=0) allow quiet turns to complete (ported Agent-Bridge)", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const quietAgent = writeInlineScript(dir, "acp-quiet-finish.mjs", `
import { createInterface } from "node:readline";
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-disabled" } });
    return;
  }
  if (msg.method === "session/prompt") {
    setTimeout(() => {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-disabled",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "quiet done" } }
        }
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }, 250);
  }
});
`);

  const runtime = createConductorRuntime({ dataDir, stallTimeoutMs: 0, turnTimeoutMs: 0 });
  t.after(() => runtime.close());

  const dispatched = await runtime.handlers.acp_dispatch({
    command: process.execPath,
    args: [quietAgent],
    cwd: dir,
    prompt: "quiet work",
    wait_ms: 5000
  });
  assert.equal(dispatched.ok, true);
  assert.equal(dispatched.state, "completed");
  assert.equal(dispatched.output_text, "quiet done");
});

// ---------------------------------------------------------------------------
// 4. Codex driver: silent stall and chatty turn_timeout_ms
// ---------------------------------------------------------------------------

test("Codex silent turn stalls cleanly and reaps child process", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const runtime = createConductorRuntime({
    dataDir,
    env: { ...process.env, FAKE_CODEX_SCENARIO: "slow" },
    stallTimeoutMs: 300,
    turnTimeoutMs: 0
  });
  t.after(() => runtime.close());

  const dispatched = await runtime.handlers.acp_dispatch({
    command: process.execPath,
    driver: "codex",
    args: [FAKE_CODEX_CLI],
    cwd: dir,
    prompt: "slow codex",
    wait_ms: 6000
  });
  assert.equal(dispatched.ok, true);
  assert.equal(dispatched.state, "failed");
  assert.equal(dispatched.stop_reason, "stalled");
  assert.equal(dispatched.error.code, "stalled");
  assert.equal(dispatched.diagnostics.timeout_reason, "stalled");

  const record = readTaskRecord(dataDir, dispatched.task_id);
  assert.equal(record.lifecycle_state, "failed");
  assert.equal(record.active_child, null);
});

test("Codex chatty turn emitting continuous valid JSONL events still hits turn_timeout_ms", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const chattyCodex = writeInlineScript(dir, "codex-chatty.mjs", `
process.stdin.resume();
process.stdin.on("end", () => {
  process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "thr-chatty" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "turn.started" }) + "\\n");
  let i = 0;
  setInterval(() => {
    i += 1;
    process.stdout.write(JSON.stringify({
      type: "item.updated",
      item: { id: "msg-1", type: "agent_message", text: "tick " + i }
    }) + "\\n");
  }, 50);
});
`);

  const runtime = createConductorRuntime({ dataDir, stallTimeoutMs: 500, turnTimeoutMs: 300 });
  t.after(() => runtime.close());

  const dispatched = await runtime.handlers.acp_dispatch({
    command: process.execPath,
    driver: "codex",
    args: [chattyCodex],
    cwd: dir,
    prompt: "chatty codex",
    wait_ms: 6000
  });
  assert.equal(dispatched.ok, true);
  assert.equal(dispatched.state, "failed");
  assert.equal(dispatched.stop_reason, "timed_out");
  assert.equal(dispatched.error.code, "timed_out");
  assert.equal(readTaskRecord(dataDir, dispatched.task_id).active_child, null);
});

// ---------------------------------------------------------------------------
// 5. Timeout with unconfirmed exit -> unknown, forced_cancel=false, active_child retained, preserves error.code
// ---------------------------------------------------------------------------

test("stall timeout with unconfirmed process exit writes unknown, retains active_child, and preserves stalled error", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  let spawnedPid = null;
  let simulateAlive = true;

  const stubbornAgent = writeInlineScript(dir, "acp-stubborn-stall.mjs", `
import { createInterface } from "node:readline";
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
setInterval(() => {}, 1000);
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-stubborn-stall" } });
  }
  // Ignore session/prompt and session/cancel completely.
});
`);

  const originalTerminate = AcpConnection.prototype.terminate;
  AcpConnection.prototype.terminate = async function patchedTerminate(options) {
    const real = await originalTerminate.call(this, options);
    return { ...real, confirmed: false, process_alive: true, method: "unconfirmed" };
  };
  t.after(() => {
    AcpConnection.prototype.terminate = originalTerminate;
  });

  const fixedStart = "2026-12-25T00:00:00.000Z";
  const runtime = createConductorRuntime({
    dataDir,
    stallTimeoutMs: 200,
    turnTimeoutMs: 0,
    processProbe: {
      isAlive: (pid) => (simulateAlive && pid === spawnedPid) ? true : isPidAlive(pid),
      getStartTime: () => fixedStart
    },
    processStartTimeAsync: async () => fixedStart
  });
  t.after(async () => {
    simulateAlive = false;
    await runtime.close();
  });

  const dispatched = await runtime.handlers.acp_dispatch({
    command: process.execPath,
    args: [stubbornAgent],
    cwd: dir,
    prompt: "stubborn silent",
    wait_ms: 0
  });
  assert.equal(dispatched.ok, true);

  spawnedPid = await pollUntil(() => readTaskRecord(dataDir, dispatched.task_id)?.active_child?.pid ?? null, {
    label: "active_child recorded"
  });

  const record = await pollUntil(() => {
    const rec = readTaskRecord(dataDir, dispatched.task_id);
    return rec && rec.lifecycle_state === "unknown" ? rec : null;
  }, { timeoutMs: 12000, label: "unknown on unconfirmed stall exit" });

  assert.equal(record.lifecycle_state, "unknown");
  assert.equal(record.forced_cancel, false);
  assert.equal(record.turns.at(-1).error?.code, "stalled");
  assert.equal(record.turns.at(-1).stop_reason, "stalled");
  assert.ok(record.active_child, "active_child must be retained when exit is unconfirmed");
  assert.equal(record.active_child.pid, spawnedPid);
});

// ---------------------------------------------------------------------------
// 6. Explicit cancel & close during active watchdog settle cleanly with zero dangling timers
// ---------------------------------------------------------------------------

test("explicit acp_cancel and runtime.close() cleanly dispose watchdog timers and settle once", async (t) => {
  const dir = makeTempDir(t);
  const quietHang = writeInlineScript(dir, "acp-hang-cancel.mjs", `
import { createInterface } from "node:readline";
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
let promptId = null;
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-hang-c" } });
    return;
  }
  if (msg.method === "session/prompt") {
    promptId = msg.id;
    return;
  }
  if (msg.method === "session/cancel" && promptId !== null) {
    const id = promptId;
    promptId = null;
    send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
  }
});
`);

  let activeTimers = 0;
  const trackedClock = {
    now: () => performance.now(),
    setTimeout: (fn, ms) => {
      activeTimers += 1;
      let fired = false;
      const handle = globalThis.setTimeout(() => {
        if (!fired) {
          fired = true;
          activeTimers -= 1;
        }
        fn();
      }, ms);
      return { handle, markCleared: () => { if (!fired) { fired = true; activeTimers -= 1; } } };
    },
    clearTimeout: (wrapped) => {
      if (!wrapped) return;
      wrapped.markCleared();
      globalThis.clearTimeout(wrapped.handle);
    }
  };

  // Case A: explicit cancel wins before stall timeout -> cancelled, error=null, 0 timers left.
  const dataDirA = path.join(dir, "data-cancel");
  const runtimeA = createConductorRuntime({
    dataDir: dataDirA,
    clock: trackedClock,
    stallTimeoutMs: 5000,
    turnTimeoutMs: 10000
  });
  t.after(() => runtimeA.close());

  const d1 = await runtimeA.handlers.acp_dispatch({
    command: process.execPath,
    args: [quietHang],
    cwd: dir,
    prompt: "cancel before timeout",
    wait_ms: 80
  });
  assert.equal(d1.state, "running");
  assert.ok(activeTimers >= 1);

  const c1 = await runtimeA.handlers.acp_cancel({ task_id: d1.task_id });
  assert.equal(c1.ok, true);

  await pollUntil(() => {
    const rec = readTaskRecord(dataDirA, d1.task_id);
    return rec && rec.lifecycle_state === "cancelled" ? rec : null;
  }, { label: "explicit cancel settled" });
  assert.equal(activeTimers, 0, "all watchdog timers must be cleared after explicit cancel");

  // Case B: runtime.close() during execution cleanly clears timers and settles child.
  const dataDirB = path.join(dir, "data-close");
  const runtimeB = createConductorRuntime({
    dataDir: dataDirB,
    clock: trackedClock,
    stallTimeoutMs: 5000,
    turnTimeoutMs: 10000
  });
  const d2 = await runtimeB.handlers.acp_dispatch({
    command: process.execPath,
    args: [quietHang],
    cwd: dir,
    prompt: "close while running",
    wait_ms: 80
  });
  assert.equal(d2.state, "running");
  assert.ok(activeTimers >= 1);

  await runtimeB.close();
  assert.equal(activeTimers, 0, "all watchdog timers must be cleared after runtime.close()");
  assert.equal(readTaskRecord(dataDirB, d2.task_id).active_child, null);
});
