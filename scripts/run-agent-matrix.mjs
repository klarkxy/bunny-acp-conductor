#!/usr/bin/env node
// Zero-config v2 dual-track compatibility matrix runner with per-scenario verdicts,
// per-target workspace/data isolation, and runtime or real stdio MCP server transport.
//
// Usage:
//   node scripts/run-agent-matrix.mjs --out <results.json>
//     [--only id1,id2] [--require id1,id2] [--cwd <workspace-parent>]
//     [--timeout-ms 90000] [--transport runtime|stdio | --stdio]
//     [--strict] [--config <config.json>]
//
// Adapted in part from openclaw/acpx@efc2088abc49b0cb4fb867b4df9707b5ce90f72e
// (conformance/runner/run.ts & test/live.integration.ts, MIT, third-party/acpx/LICENSE).
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createConductorRuntime } from "../src/conductor/runtime.mjs";
import { createLogger } from "../src/log.mjs";
import { getTrackedProcessCount } from "../src/acp/index.mjs";
import { getProcessStartTimeAsync, observeProcessIncarnation } from "../src/store/process-info.mjs";
import {
  TERMINAL_STATES,
  buildMatrixPrompts,
  evaluateAgentRecord,
  evaluateCancelScenario,
  evaluateCleanupScenario,
  evaluateCreateScenario,
  evaluateDiscoveryScenario,
  evaluateFollowUpScenario,
  evaluateIdempotencyScenario,
  evaluateMatrixReport,
  evaluatePermissionScenario,
  evaluateRestoreScenario,
  generateMatrixNonces,
  resolveCapabilities,
  sanitizeMatrixText,
  sanitizeMatrixValue
} from "./agent-matrix-eval.mjs";

const SERVER_ENTRY = fileURLToPath(new URL("../server.mjs", import.meta.url));
const silentLogger = createLogger({ stream: { write() { return true; } } });

function parseArgs(argv) {
  const out = {};
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (!key.startsWith("--")) continue;
    const eq = key.indexOf("=");
    if (eq > 2) {
      out[key.slice(2, eq)] = key.slice(eq + 1);
      continue;
    }
    const name = key.slice(2);
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--")) {
      out[name] = true;
    } else {
      out[name] = next;
      index += 1;
    }
  }
  return out;
}

function parseList(value) {
  if (typeof value !== "string") return [];
  return Array.from(new Set(value.split(",").map((item) => item.trim()).filter(Boolean)));
}

function safeSegment(value) {
  return String(value ?? "target").replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 48) || "target";
}

function raceWithTimeout(promise, ms, onTimeout) {
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(typeof onTimeout === "function" ? onTimeout() : onTimeout), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

async function isObservedProcessStillAlive(entry) {
  if (!entry || !Number.isInteger(entry.pid) || entry.pid <= 1) return false;
  if (entry.process_started_at) {
    const status = await observeProcessIncarnation({
      pid: entry.pid,
      process_started_at: entry.process_started_at
    });
    return status === "matching";
  }
  return isPidAlive(entry.pid);
}

const SENSITIVE_ARG_FLAG_RE = /^--?(?:[a-z0-9_-]*(?:key|token|secret|pass|passwd|password|auth|cred|cookie|bearer)[a-z0-9_-]*|p)$/i;

export function sanitizeDiscoveredArgs(args, san) {
  if (!Array.isArray(args)) return [];
  const out = [];
  let redactNext = false;
  for (const raw of args) {
    const str = String(raw);
    if (redactNext) {
      out.push("[REDACTED]");
      redactNext = false;
      continue;
    }
    const eqIndex = str.indexOf("=");
    if (eqIndex > 0) {
      const flag = str.slice(0, eqIndex);
      if (SENSITIVE_ARG_FLAG_RE.test(flag)) {
        out.push(`${flag}=[REDACTED]`);
        continue;
      }
    } else if (SENSITIVE_ARG_FLAG_RE.test(str)) {
      out.push(str);
      redactNext = true;
      continue;
    }
    out.push(san.text(str, 120));
  }
  return out;
}

function makeSanitizer(scrubPaths) {
  const opts = { scrubPaths, secrets: [], limit: 240 };
  return {
    text: (value, limit = 240) => sanitizeMatrixText(value, { ...opts, limit }),
    deep: (value, limit = 200) => sanitizeMatrixValue(value, { ...opts, limit })
  };
}

function summarizeError(error, san) {
  if (!error) return null;
  return {
    code: typeof error.code === "string" ? error.code : null,
    message: san.text(error.message ?? String(error), 240),
    retryable: typeof error.retryable === "boolean" ? error.retryable : null,
    details: error.details ? san.deep(error.details, 160) : undefined
  };
}

function summarizePending(pending, san) {
  if (!Array.isArray(pending)) return [];
  return pending.slice(0, 5).map((item) => ({
    request_id: typeof item?.request_id === "string" ? item.request_id : null,
    kind: item?.kind ?? null,
    title: typeof item?.title === "string" ? san.text(item.title, 120) : null,
    locations: Array.isArray(item?.locations) ? san.deep(item.locations, 120) : [],
    available_decisions: Array.isArray(item?.available_decisions)
      ? item.available_decisions.slice(0, 6).map((decision) => ({
        kind: decision?.kind ?? null,
        name: typeof decision?.name === "string" ? san.text(decision.name, 80) : null
      }))
      : []
  }));
}

function summarizeDiagnostics(diagnostics, san) {
  if (!diagnostics || typeof diagnostics !== "object") return null;
  return san.deep({
    phase: diagnostics.phase ?? null,
    error_class: diagnostics.error_class ?? null,
    error_code: diagnostics.error_code ?? null,
    error_message: diagnostics.error_message ?? null,
    exit_code: Number.isInteger(diagnostics.exit_code) ? diagnostics.exit_code : null,
    signal: typeof diagnostics.signal === "string" ? diagnostics.signal : null,
    stderr_summary: diagnostics.stderr_summary ?? null,
    warnings: Array.isArray(diagnostics.warnings) ? diagnostics.warnings : undefined,
    acp_error: diagnostics.acp_error ?? null,
    permission_mode_fallback: diagnostics.permission_mode_fallback ?? null,
    mode_ignored: diagnostics.mode_ignored ?? null,
    interrupted_reason: diagnostics.interrupted_reason ?? null,
    forced_cancel: diagnostics.forced_cancel ?? null,
    cancel_reason: diagnostics.cancel_reason ?? null,
    stream_error: diagnostics.stream_error ?? undefined,
    drain_timeout: diagnostics.drain_timeout ?? undefined,
    exit_timeout: diagnostics.exit_timeout ?? undefined
  }, 160);
}

function summarizeResultFromInspect(inspected, san) {
  const result = inspected?.result;
  const task = inspected?.task;
  if (!result) {
    return { final: false, state: task?.state ?? null, output_chars: 0 };
  }
  const output = typeof result.output_text === "string" ? result.output_text : "";
  return {
    final: result.final === true,
    turn_id: result.turn_id ?? task?.latest_turn_id ?? null,
    state: result.state ?? task?.state ?? null,
    stop_reason: result.stop_reason ?? null,
    output_chars: Array.from(output).length,
    output_preview: san.text(output.slice(0, 160), 160),
    truncated: result.truncated === true,
    has_more: result.has_more === true,
    next_result_cursor: result.next_result_cursor ?? null,
    tool_calls_count: Array.isArray(result.tool_calls_summary) ? result.tool_calls_summary.length : 0,
    diagnostics: summarizeDiagnostics(result.diagnostics, san),
    error: summarizeError(result.error, san)
  };
}

function isAuthFailure(payload) {
  if (!payload || typeof payload !== "object") return false;
  const latestTurn = Array.isArray(payload?.task?.turns) && payload.task.turns.length > 0
    ? payload.task.turns[payload.task.turns.length - 1]
    : null;
  const errorCandidates = [
    payload.error,
    payload.result?.error,
    payload.last_error,
    payload.task?.last_error,
    latestTurn?.error
  ];
  for (const error of errorCandidates) {
    if (error?.code === "auth_required") return true;
  }
  const diagnosticCandidates = [
    payload.diagnostics,
    payload.result?.diagnostics,
    latestTurn?.diagnostics
  ];
  for (const diagnostics of diagnosticCandidates) {
    if (diagnostics?.error_class === "auth_required" || diagnostics?.error_code === "auth_required") return true;
  }
  const state = payload.state ?? payload.task?.state ?? null;
  if (state && state !== "completed") {
    const events = payload.events?.events;
    if (Array.isArray(events) && events.some((event) => event?.kind === "auth_required")) return true;
  }
  return false;
}

function countEventKinds(events) {
  const counts = {};
  for (const event of Array.isArray(events) ? events : []) {
    const kind = event?.kind ?? "unknown";
    counts[kind] = (counts[kind] ?? 0) + 1;
  }
  return counts;
}

function summarizeDiscoveredAgent(agent, san) {
  return {
    id: agent?.id ?? "",
    name: agent?.name ?? "",
    driver: agent?.driver ?? "acp",
    command: san.text(agent?.command ?? "", 160),
    args: sanitizeDiscoveredArgs(agent?.args, san),
    installed: agent?.installed === true,
    available: agent?.available === true,
    probe_level: agent?.probe_level ?? null,
    readiness: agent?.readiness ?? null,
    failure_phase: agent?.failure_phase ?? null,
    reason: agent?.reason ?? null,
    version: typeof agent?.version === "string" ? san.text(agent.version, 120) : null,
    auth_status: ["ready", "auth_required", "unknown"].includes(agent?.auth_status) ? agent.auth_status : "unknown",
    auth_methods: Array.isArray(agent?.auth_methods) ? agent.auth_methods.map(String) : [],
    source: ["builtin", "config", "custom"].includes(agent?.source) ? agent.source : "builtin",
    error_code: typeof agent?.error_code === "string" ? agent.error_code : null,
    error_message: typeof agent?.error_message === "string" ? san.text(agent.error_message, 200) : null
  };
}

function copyOptionalConfig(configPath, dataDir) {
  if (!configPath) return;
  fs.mkdirSync(dataDir, { recursive: true });
  fs.copyFileSync(configPath, path.join(dataDir, "config.json"));
}

async function createStdioClient({ dataDir, timeoutMs, env, san }) {
  const childEnv = {
    ...(env ?? process.env),
    BUNNY_ACP_DATA_DIR: dataDir
  };
  const child = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: path.dirname(SERVER_ENTRY),
    env: childEnv,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true
  });
  let id = 0;
  let transportFailure = null;
  let stderrTail = "";
  const pending = new Map();
  const closedPromise = new Promise((resolve) => {
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  const failAll = (error) => {
    if (!transportFailure) transportFailure = error;
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  };
  child.on("error", failAll);
  child.stdin.on("error", failAll);
  child.stderr.on("data", (chunk) => {
    stderrTail = (stderrTail + chunk.toString("utf8")).slice(-4096);
  });
  const lines = createInterface({ input: child.stdout });
  lines.on("error", failAll);
  lines.on("close", () => failAll(new Error("MCP stdio server closed stdout unexpectedly.")));
  lines.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    const waiter = pending.get(parsed.id);
    if (!waiter) return;
    clearTimeout(waiter.timer);
    pending.delete(parsed.id);
    if (parsed.error) {
      const err = new Error(parsed.error.message ?? "MCP JSON-RPC error");
      err.code = parsed.error.code ?? "jsonrpc_error";
      waiter.reject(err);
    } else {
      waiter.resolve(parsed.result);
    }
  });

  const rpcTimeoutMs = Math.max(15000, timeoutMs + 15000);
  const request = (method, params) => {
    if (transportFailure) return Promise.reject(transportFailure);
    const reqId = ++id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(reqId);
        const err = new Error(`MCP stdio request "${method}" timed out.`);
        err.code = "mcp_request_timeout";
        reject(err);
      }, rpcTimeoutMs);
      pending.set(reqId, { resolve, reject, timer });
      try {
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: reqId, method, params }) + "\n");
      } catch (error) {
        clearTimeout(timer);
        pending.delete(reqId);
        reject(error);
      }
    });
  };

  const serverStartTimePromise = Number.isInteger(child.pid)
    ? getProcessStartTimeAsync(child.pid).catch(() => null)
    : Promise.resolve(null);

  try {
    await request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "bunny-agent-matrix", version: "1.0.0" }
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  } catch (error) {
    try { child.kill("SIGKILL"); } catch { /* ignore */ }
    await raceWithTimeout(closedPromise, 2000, null);
    throw error;
  }

  let closed = false;
  return {
    transport: "stdio",
    serverPid: Number.isInteger(child.pid) ? child.pid : null,
    async call(toolName, args) {
      const response = await request("tools/call", { name: toolName, arguments: args });
      if (response && typeof response.structuredContent === "object" && response.structuredContent !== null) {
        return response.structuredContent;
      }
      const text = response?.content?.[0]?.text;
      if (typeof text === "string") return JSON.parse(text);
      throw new Error(`Unexpected MCP response from ${toolName}`);
    },
    async close() {
      if (closed) return { runtime_closed: true, server_exit_code: 0, server_close_failed: false, residual_pids: [] };
      closed = true;
      lines.close();
      let forcedKill = false;
      try { child.stdin.end(); } catch { /* ignore */ }
      const exitResult = await raceWithTimeout(closedPromise, 5000, async () => {
        forcedKill = true;
        try { child.kill("SIGKILL"); } catch { /* ignore */ }
        return raceWithTimeout(closedPromise, 1500, { code: null, signal: "SIGKILL" });
      });
      const residual = [];
      if (Number.isInteger(child.pid)) {
        const startTime = await raceWithTimeout(serverStartTimePromise, 500, null);
        if (await isObservedProcessStillAlive({ pid: child.pid, process_started_at: startTime })) {
          residual.push(child.pid);
        }
      }
      const exitCode = Number.isInteger(exitResult?.code) ? exitResult.code : (exitResult?.signal ? 1 : null);
      const closeFailed = forcedKill || (exitCode !== 0 && exitCode !== null) || residual.length > 0;
      return {
        runtime_closed: !closeFailed,
        server_exit_code: exitCode,
        server_signal: exitResult?.signal ?? null,
        server_close_failed: closeFailed,
        close_error: closeFailed
          ? (forcedKill ? "stdio_server_forced_kill" : `stdio_server_exit_${exitCode ?? exitResult?.signal ?? "unknown"}`)
          : null,
        stderr_summary: stderrTail ? san.text(stderrTail, 240) : null,
        residual_pids: residual
      };
    }
  };
}

async function createRuntimeClient({ dataDir }) {
  const runtime = createConductorRuntime({ dataDir, logger: silentLogger });
  let closed = false;
  return {
    transport: "runtime",
    serverPid: process.pid,
    async call(toolName, args) {
      const fn = runtime.handlers[toolName];
      if (typeof fn !== "function") throw new Error(`Unknown conductor tool: ${toolName}`);
      return fn(args);
    },
    async close() {
      if (closed) return { runtime_closed: true, server_exit_code: 0, server_close_failed: false, residual_pids: [] };
      closed = true;
      try {
        await runtime.close();
        return { runtime_closed: true, server_exit_code: 0, server_close_failed: false, residual_pids: [] };
      } catch (error) {
        return {
          runtime_closed: false,
          server_exit_code: 1,
          server_close_failed: true,
          close_error: error?.code ?? "runtime_close_failed",
          residual_pids: []
        };
      }
    }
  };
}

async function createMatrixClient({ transport, dataDir, timeoutMs, env, san }) {
  if (transport === "stdio") return createStdioClient({ dataDir, timeoutMs, env, san });
  return createRuntimeClient({ dataDir });
}

function recordObservedChildPid(inspected, observedPids) {
  const child = inspected?.task?.active_child;
  const pid = child?.pid;
  if (!Number.isInteger(pid) || pid <= 1 || observedPids.has(pid)) return;
  const entry = {
    pid,
    process_started_at: typeof child.process_started_at === "string" ? child.process_started_at : null
  };
  observedPids.set(pid, entry);
  if (!entry.process_started_at) {
    getProcessStartTimeAsync(pid).then((started) => {
      if (started && !entry.process_started_at) entry.process_started_at = started;
    }).catch(() => {});
  }
}

async function inspectTask(client, taskId, options = {}, observedPids = null) {
  const result = await client.call("acp_inspect", {
    task_id: taskId,
    wait_ms: options.waitMs ?? 0,
    include_events: options.includeEvents === true,
    after_cursor: options.afterCursor ?? 0,
    include_result: options.includeResult !== false,
    max_chars: options.maxChars ?? 2000
  });
  if (observedPids && result?.ok) recordObservedChildPid(result, observedPids);
  return result;
}

async function waitForTerminal(client, taskId, timeoutMs, { stopOnPermission = false, observedPids = null } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastState = null;
  let lastInspected = null;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { ok: true, timedOut: true, state: lastState, inspected: lastInspected };
    const waitMs = Math.max(1, Math.min(30000, remaining));
    const inspected = await inspectTask(client, taskId, { waitMs, includeEvents: false, includeResult: false }, observedPids);
    lastInspected = inspected;
    if (!inspected.ok) return { ok: false, timedOut: false, state: lastState, inspected, error: inspected.error };
    lastState = inspected.task?.state ?? null;
    if (TERMINAL_STATES.has(lastState)) return { ok: true, timedOut: false, state: lastState, inspected };
    if (stopOnPermission && lastState === "waiting_permission") {
      return { ok: true, timedOut: false, state: lastState, inspected };
    }
    if (Date.now() >= deadline) return { ok: true, timedOut: true, state: lastState, inspected };
  }
}

async function cancelAndWait(client, taskId, timeoutMs, san, observedPids = null) {
  try {
    const cancelled = await client.call("acp_cancel", { task_id: taskId, reason: "agent matrix cleanup" });
    if (!cancelled.ok) return { cancel: { ok: false, error: summarizeError(cancelled.error, san) }, terminal: null };
    const waited = await waitForTerminal(client, taskId, timeoutMs, { observedPids });
    return {
      cancel: {
        ok: true,
        accepted: cancelled.accepted ?? null,
        already_terminal: cancelled.already_terminal ?? null,
        state: cancelled.state ?? null
      },
      terminal: { ok: waited.ok, timed_out: waited.timedOut === true, state: waited.state ?? null }
    };
  } catch (error) {
    return { cancel: { ok: false, error: summarizeError(error, san) }, terminal: null };
  }
}

async function runCreateAndIdempotencyAndFollowUp(client, agent, workspace, timeoutMs, nonces, prompts, san, observedPids) {
  const createStart = Date.now();
  const createArgs = {
    agent_id: agent.id,
    cwd: workspace,
    prompt: prompts.create,
    wait_ms: Math.min(timeoutMs, 30000),
    max_chars: 2000,
    metadata: { idempotency_key: "matrix-create-" + agent.id + "-" + nonces.createNonce }
  };
  const created = await client.call("acp_dispatch", createArgs);
  const createObs = {
    phase: "create",
    server_pid: client.serverPid,
    create_ok: created?.ok === true
  };
  if (!created?.ok) {
    createObs.create_error = summarizeError(created?.error, san);
    createObs.auth_required = isAuthFailure(created);
    const code = created?.error?.code ?? null;
    if (code === "agent_not_available" || code === "executable_not_found") createObs.skip_reason = code;
    if (code === "invalid_cwd" || code === "cwd_not_allowed") {
      createObs.env_blocked = true;
      createObs.skip_reason = code;
    }
    createObs.duration_ms = Date.now() - createStart;
    return {
      create: evaluateCreateScenario(createObs, { expectedTokens: [nonces.createNonce, nonces.memoryToken] }),
      idempotency: evaluateIdempotencyScenario({ skipped: true, reason: "create_failed", server_pid: client.serverPid }),
      follow_up: evaluateFollowUpScenario({ skipped: true, reason: "create_failed", server_pid: client.serverPid }),
      taskId: null,
      externalSessionId: null,
      latestTurnId: null
    };
  }

  createObs.task_id = created.task_id;
  createObs.turn_id = created.turn_id ?? null;
  let state = created.state ?? null;
  if (!TERMINAL_STATES.has(state)) {
    if (state === "waiting_permission") {
      createObs.unexpected_waiting_permission = summarizePending(created.pending_permissions, san);
      createObs.cleanup = await cancelAndWait(client, created.task_id, Math.min(timeoutMs, 15000), san, observedPids);
    } else {
      const waited = await waitForTerminal(client, created.task_id, timeoutMs, { stopOnPermission: true, observedPids });
      state = waited.state ?? state;
      if (!waited.ok) {
        createObs.wait_error = summarizeError(waited.error, san);
      } else if (waited.timedOut) {
        createObs.timed_out = true;
        createObs.cleanup = await cancelAndWait(client, created.task_id, Math.min(timeoutMs, 15000), san, observedPids);
      } else if (state === "waiting_permission") {
        createObs.unexpected_waiting_permission = summarizePending(waited.inspected?.pending_permissions, san);
        createObs.cleanup = await cancelAndWait(client, created.task_id, Math.min(timeoutMs, 15000), san, observedPids);
      }
    }
  }

  const detail = await inspectTask(client, created.task_id, { includeEvents: true, includeResult: true, maxChars: 2000 }, observedPids);
  if (!detail?.ok) {
    createObs.inspect_error = summarizeError(detail?.error, san);
  } else {
    const rawOutput = typeof detail.result?.output_text === "string" ? detail.result.output_text : "";
    createObs.terminal_state = detail.task?.state ?? state;
    createObs.result_final = detail.result?.final === true;
    createObs.external_session_id = detail.task?.external_session_id ?? created.external_session_id ?? null;
    createObs.turn_id = detail.result?.turn_id ?? detail.task?.latest_turn_id ?? created.turn_id ?? null;
    createObs.output_text = rawOutput;
    createObs.output_chars = Array.from(rawOutput).length;
    createObs.auth_required = isAuthFailure(detail);
    createObs.diagnostics = summarizeDiagnostics(detail.result?.diagnostics, san);
    createObs.result_summary = summarizeResultFromInspect(detail, san);
    createObs.events = {
      count: Array.isArray(detail.events?.events) ? detail.events.events.length : 0,
      kinds: countEventKinds(detail.events?.events)
    };
  }

  const history = await client.call("acp_inspect", { list_history: true, limit: 20 });
  createObs.history_contains_task = history?.ok === true &&
    Array.isArray(history.tasks) &&
    history.tasks.some((task) => task.task_id === created.task_id);
  createObs.duration_ms = Date.now() - createStart;

  const createEval = {
    ...evaluateCreateScenario(createObs, { expectedTokens: [nonces.createNonce, nonces.memoryToken] }),
    diagnostics: createObs.diagnostics ?? null,
    result: createObs.result_summary ?? null,
    events: createObs.events ?? null,
    error: createObs.create_error ?? createObs.inspect_error ?? createObs.wait_error ?? null
  };

  if (createEval.status !== "passed") {
    const skipReason = createEval.status === "auth_required" ? "auth_required" : "create_not_passed";
    return {
      create: createEval,
      idempotency: evaluateIdempotencyScenario({ skipped: true, reason: skipReason, server_pid: client.serverPid }),
      follow_up: evaluateFollowUpScenario({ skipped: true, reason: skipReason, server_pid: client.serverPid }),
      taskId: created.task_id,
      externalSessionId: createObs.external_session_id ?? null,
      latestTurnId: createObs.turn_id ?? null
    };
  }

  // Idempotency replay on the same key.
  const idemStart = Date.now();
  const duplicate = await client.call("acp_dispatch", { ...createArgs, wait_ms: 0 });
  const idemObs = {
    phase: "idempotency",
    server_pid: client.serverPid,
    duration_ms: Date.now() - idemStart,
    ok: duplicate?.ok === true,
    same_task: duplicate?.ok === true && duplicate.task_id === created.task_id,
    same_turn: duplicate?.ok === true && duplicate.turn_id === createObs.turn_id,
    error: duplicate?.ok ? null : summarizeError(duplicate?.error, san)
  };
  const idemEval = {
    ...evaluateIdempotencyScenario(idemObs),
    error: idemObs.error
  };

  // Follow-up in same session, requiring memory recall without repeating memoryToken in prompt.
  const followStart = Date.now();
  const followed = await client.call("acp_dispatch", {
    task_id: created.task_id,
    prompt: prompts.follow_up,
    wait_ms: Math.min(timeoutMs, 30000),
    max_chars: 2000,
    metadata: { idempotency_key: "matrix-follow-" + agent.id + "-" + nonces.followNonce }
  });
  const followObs = {
    phase: "follow_up",
    server_pid: client.serverPid,
    dispatch_ok: followed?.ok === true
  };
  if (!followed?.ok) {
    followObs.error = summarizeError(followed?.error, san);
    followObs.auth_required = isAuthFailure(followed);
  } else {
    let followState = followed.state ?? null;
    if (!TERMINAL_STATES.has(followState)) {
      const waited = await waitForTerminal(client, created.task_id, timeoutMs, { stopOnPermission: true, observedPids });
      followState = waited.state ?? followState;
      if (!waited.ok) {
        followObs.error = summarizeError(waited.error, san);
      } else if (waited.timedOut) {
        followObs.timed_out = true;
        followObs.cleanup = await cancelAndWait(client, created.task_id, Math.min(timeoutMs, 15000), san, observedPids);
      } else if (followState === "waiting_permission") {
        followObs.unexpected_waiting_permission = summarizePending(waited.inspected?.pending_permissions, san);
        followObs.cleanup = await cancelAndWait(client, created.task_id, Math.min(timeoutMs, 15000), san, observedPids);
      }
    }
    const followDetail = await inspectTask(client, created.task_id, { includeEvents: true, includeResult: true, maxChars: 2000 }, observedPids);
    if (!followDetail?.ok) {
      followObs.inspect_error = summarizeError(followDetail?.error, san);
    } else {
      const rawOutput = typeof followDetail.result?.output_text === "string" ? followDetail.result.output_text : "";
      followObs.terminal_state = followDetail.task?.state ?? followState;
      followObs.result_final = followDetail.result?.final === true;
      followObs.external_session_id = followDetail.task?.external_session_id ?? followed.external_session_id ?? null;
      followObs.turn_id = followDetail.result?.turn_id ?? followDetail.task?.latest_turn_id ?? followed.turn_id ?? null;
      followObs.output_text = rawOutput;
      followObs.output_chars = Array.from(rawOutput).length;
      followObs.auth_required = isAuthFailure(followDetail);
      followObs.diagnostics = summarizeDiagnostics(followDetail.result?.diagnostics, san);
      followObs.result_summary = summarizeResultFromInspect(followDetail, san);
      followObs.events = {
        count: Array.isArray(followDetail.events?.events) ? followDetail.events.events.length : 0,
        kinds: countEventKinds(followDetail.events?.events)
      };
    }
  }
  followObs.duration_ms = Date.now() - followStart;
  const followEval = {
    ...evaluateFollowUpScenario(followObs, {
      initialExternalSessionId: createObs.external_session_id,
      initialTurnId: createObs.turn_id,
      expectedTokens: [nonces.followNonce, nonces.memoryToken]
    }),
    diagnostics: followObs.diagnostics ?? null,
    result: followObs.result_summary ?? null,
    events: followObs.events ?? null,
    error: followObs.error ?? followObs.inspect_error ?? null
  };

  return {
    create: createEval,
    idempotency: idemEval,
    follow_up: followEval,
    taskId: created.task_id,
    externalSessionId: followObs.external_session_id ?? createObs.external_session_id ?? null,
    latestTurnId: followObs.turn_id ?? createObs.turn_id ?? null
  };
}

async function runRestore(client, agent, taskId, beforeTurnId, timeoutMs, nonces, prompts, capabilities, san, observedPids) {
  const start = Date.now();
  if (!taskId) {
    return evaluateRestoreScenario({ skipped: true, reason: "create_not_passed", server_pid: client.serverPid, duration_ms: 0 });
  }
  const before = await inspectTask(client, taskId, { includeEvents: false, includeResult: false }, observedPids);
  if (!before?.ok) {
    return {
      ...evaluateRestoreScenario({
        phase: "restore",
        server_pid: client.serverPid,
        duration_ms: Date.now() - start,
        before_external_session_present: false,
        dispatch_ok: false,
        error: summarizeError(before?.error, san)
      }, { capabilities }),
      error: summarizeError(before?.error, san)
    };
  }
  const beforeSessionId = typeof before.task?.external_session_id === "string" && before.task.external_session_id.length > 0
    ? before.task.external_session_id
    : null;
  const obs = {
    phase: "restore",
    server_pid: client.serverPid,
    before_state: before.task?.state ?? null,
    before_external_session_present: beforeSessionId !== null
  };

  const dispatched = await client.call("acp_dispatch", {
    task_id: taskId,
    prompt: prompts.restore,
    wait_ms: Math.min(timeoutMs, 30000),
    max_chars: 2000,
    metadata: { idempotency_key: "matrix-restore-" + agent.id + "-" + nonces.restoreNonce }
  });
  obs.dispatch_ok = dispatched?.ok === true;
  if (!dispatched?.ok) {
    obs.error = summarizeError(dispatched?.error, san);
    obs.auth_required = isAuthFailure(dispatched);
  } else {
    let state = dispatched.state ?? null;
    if (!TERMINAL_STATES.has(state)) {
      const waited = await waitForTerminal(client, taskId, timeoutMs, { stopOnPermission: true, observedPids });
      state = waited.state ?? state;
      obs.timed_out = waited.timedOut === true;
      if (!waited.ok) {
        obs.error = summarizeError(waited.error, san);
      } else if (waited.timedOut || state === "waiting_permission") {
        if (state === "waiting_permission") {
          obs.unexpected_waiting_permission = summarizePending(waited.inspected?.pending_permissions, san);
        }
        if (!TERMINAL_STATES.has(state)) {
          obs.cleanup = await cancelAndWait(client, taskId, Math.min(timeoutMs, 15000), san, observedPids);
        }
      }
    }
    const detail = await inspectTask(client, taskId, { includeEvents: false, includeResult: true, maxChars: 2000 }, observedPids);
    if (!detail?.ok) {
      obs.inspect_error = summarizeError(detail?.error, san);
    } else {
      const rawOutput = typeof detail.result?.output_text === "string" ? detail.result.output_text : "";
      obs.terminal_state = detail.task?.state ?? state;
      obs.result_final = detail.result?.final === true;
      obs.external_session_id = detail.task?.external_session_id ?? dispatched.external_session_id ?? null;
      obs.turn_id = detail.result?.turn_id ?? detail.task?.latest_turn_id ?? dispatched.turn_id ?? null;
      obs.output_text = rawOutput;
      obs.output_chars = Array.from(rawOutput).length;
      obs.auth_required = isAuthFailure(detail);
      obs.result_error = summarizeError(detail.result?.error, san);
      obs.diagnostics = summarizeDiagnostics(detail.result?.diagnostics, san);
      obs.result_summary = summarizeResultFromInspect(detail, san);
    }
  }
  obs.duration_ms = Date.now() - start;
  return {
    ...evaluateRestoreScenario(obs, {
      beforeExternalSessionId: beforeSessionId,
      beforeTurnId: beforeTurnId ?? before.task?.latest_turn_id ?? null,
      expectedTokens: [nonces.restoreNonce, nonces.memoryToken],
      capabilities
    }),
    diagnostics: obs.diagnostics ?? null,
    result: obs.result_summary ?? null,
    error: obs.error ?? obs.inspect_error ?? obs.result_error ?? null
  };
}

async function runCancel(client, agent, workspace, timeoutMs, nonces, prompts, san, observedPids) {
  const start = Date.now();
  const created = await client.call("acp_dispatch", {
    agent_id: agent.id,
    cwd: workspace,
    prompt: prompts.cancel,
    wait_ms: 0,
    max_chars: 2000,
    metadata: { idempotency_key: "matrix-cancel-" + agent.id + "-" + nonces.createNonce }
  });
  const obs = {
    phase: "cancel",
    server_pid: client.serverPid,
    create_ok: created?.ok === true
  };
  if (!created?.ok) {
    obs.create_error = summarizeError(created?.error, san);
    obs.auth_required = isAuthFailure(created);
    obs.duration_ms = Date.now() - start;
    return { ...evaluateCancelScenario(obs), error: obs.create_error };
  }
  obs.task_id = created.task_id;
  // Wait briefly for the turn to begin running/streaming before cancelling.
  const probe = await inspectTask(client, created.task_id, {
    waitMs: Math.min(timeoutMs, 500),
    includeEvents: true,
    includeResult: false,
    maxChars: 2000
  }, observedPids);
  const probeState = probe?.ok ? probe.task?.state ?? null : null;
  obs.observed_streaming = probe?.ok === true && Array.isArray(probe.events?.events) && probe.events.events.length > 0;
  obs.state_before_cancel = probeState;
  if (probeState && TERMINAL_STATES.has(probeState)) {
    obs.cancel_skipped = "already_terminal";
    const detail = await inspectTask(client, created.task_id, { includeEvents: false, includeResult: true, maxChars: 2000 }, observedPids);
    if (detail?.ok) {
      obs.final_state = detail.task?.state ?? probeState;
      obs.stop_reason = detail.result?.stop_reason ?? null;
      obs.auth_required = isAuthFailure(detail);
      obs.diagnostics = summarizeDiagnostics(detail.result?.diagnostics, san);
      obs.result_summary = summarizeResultFromInspect(detail, san);
    }
    obs.duration_ms = Date.now() - start;
    return {
      ...evaluateCancelScenario(obs),
      diagnostics: obs.diagnostics ?? null,
      result: obs.result_summary ?? null
    };
  }

  const cancelled = await client.call("acp_cancel", { task_id: created.task_id, reason: "agent matrix cancel probe" });
  obs.cancel_ok = cancelled?.ok === true;
  if (!cancelled?.ok) {
    obs.cancel_error = summarizeError(cancelled?.error, san);
    obs.cleanup = await cancelAndWait(client, created.task_id, Math.min(timeoutMs, 15000), san, observedPids);
  } else {
    obs.cancel_response = {
      accepted: cancelled.accepted ?? null,
      already_terminal: cancelled.already_terminal ?? null,
      state: cancelled.state ?? null
    };
    const waited = await waitForTerminal(client, created.task_id, timeoutMs, { observedPids });
    obs.timed_out = waited.timedOut === true;
    obs.terminal_state = waited.state ?? null;
    if (!TERMINAL_STATES.has(obs.terminal_state)) {
      obs.cleanup = await cancelAndWait(client, created.task_id, Math.min(timeoutMs, 15000), san, observedPids);
    }
    const detail = await inspectTask(client, created.task_id, { includeEvents: false, includeResult: true, maxChars: 2000 }, observedPids);
    if (detail?.ok) {
      obs.final_state = detail.task?.state ?? obs.terminal_state;
      obs.forced_cancel = detail.task?.forced_cancel === true;
      obs.stop_reason = detail.result?.stop_reason ?? null;
      obs.auth_required = isAuthFailure(detail);
      obs.diagnostics = summarizeDiagnostics(detail.result?.diagnostics, san);
      obs.result_summary = summarizeResultFromInspect(detail, san);
    } else {
      obs.inspect_error = summarizeError(detail?.error, san);
    }
  }
  obs.duration_ms = Date.now() - start;
  return {
    ...evaluateCancelScenario(obs),
    diagnostics: obs.diagnostics ?? null,
    result: obs.result_summary ?? null,
    error: obs.cancel_error ?? obs.inspect_error ?? null
  };
}

async function runPermission(client, agent, workspace, timeoutMs, nonces, prompts, capabilities, san, observedPids) {
  const start = Date.now();
  const obs = {
    phase: "permission",
    server_pid: client.serverPid,
    driver: agent.driver
  };

  if (agent.driver === "codex" || capabilities.permission_capable === false) {
    const created = await client.call("acp_dispatch", {
      agent_id: agent.id,
      cwd: workspace,
      prompt: prompts.permission_codex,
      permission_mode: "on-request",
      wait_ms: Math.min(timeoutMs, 30000),
      max_chars: 2000,
      metadata: { idempotency_key: "matrix-permission-fallback-" + agent.id + "-" + nonces.createNonce }
    });
    obs.create_ok = created?.ok === true;
    if (!created?.ok) {
      obs.create_error = summarizeError(created?.error, san);
      obs.auth_required = isAuthFailure(created);
      obs.duration_ms = Date.now() - start;
      return { ...evaluatePermissionScenario(obs, { driver: agent.driver, capabilities }), error: obs.create_error };
    }
    obs.task_id = created.task_id;
    let state = created.state ?? null;
    if (!TERMINAL_STATES.has(state)) {
      const waited = await waitForTerminal(client, created.task_id, timeoutMs, { observedPids });
      state = waited.state ?? state;
      obs.timed_out = waited.timedOut === true;
      if (!TERMINAL_STATES.has(state)) {
        obs.cleanup = await cancelAndWait(client, created.task_id, Math.min(timeoutMs, 15000), san, observedPids);
      }
    }
    const detail = await inspectTask(client, created.task_id, { includeEvents: false, includeResult: true, maxChars: 2000 }, observedPids);
    if (detail?.ok) {
      obs.final_state = detail.task?.state ?? state;
      obs.diagnostics = summarizeDiagnostics(detail.result?.diagnostics, san);
      obs.result_summary = summarizeResultFromInspect(detail, san);
      obs.permission_mode_fallback = detail.result?.diagnostics?.permission_mode_fallback ?? null;
      obs.fallback_observed = typeof obs.permission_mode_fallback === "string" && obs.permission_mode_fallback.length > 0;
      obs.pending_permissions = Array.isArray(detail.pending_permissions) ? detail.pending_permissions.length : 0;
      obs.auth_required = isAuthFailure(detail);
    } else {
      obs.inspect_error = summarizeError(detail?.error, san);
    }
    const unsupported = await client.call("acp_respond_permission", {
      task_id: created.task_id,
      request_id: "matrix-not-pending",
      decision: "allow_once",
      wait_ms: 0
    });
    obs.respond_permission_succeeded_unexpectedly = unsupported?.ok === true;
    obs.respond_permission_error_code = unsupported?.ok ? null : (unsupported?.error?.code ?? null);
    obs.respond_permission_rejected_as_expected = unsupported?.ok === false &&
      obs.respond_permission_error_code === "permission_request_not_found";
    obs.duration_ms = Date.now() - start;
    return {
      ...evaluatePermissionScenario(obs, { driver: agent.driver, capabilities }),
      permission_mode_fallback: obs.permission_mode_fallback ? san.text(obs.permission_mode_fallback, 160) : null,
      respond_permission_error_code: obs.respond_permission_error_code,
      diagnostics: obs.diagnostics ?? null,
      result: obs.result_summary ?? null,
      error: obs.inspect_error ?? null
    };
  }

  const created = await client.call("acp_dispatch", {
    agent_id: agent.id,
    cwd: workspace,
    prompt: prompts.permission_acp,
    permission_mode: "on-request",
    wait_ms: Math.min(timeoutMs, 30000),
    max_chars: 2000,
    metadata: { idempotency_key: "matrix-permission-" + agent.id + "-" + nonces.createNonce }
  });
  obs.create_ok = created?.ok === true;
  if (!created?.ok) {
    obs.create_error = summarizeError(created?.error, san);
    obs.auth_required = isAuthFailure(created);
    obs.duration_ms = Date.now() - start;
    return { ...evaluatePermissionScenario(obs, { driver: agent.driver, capabilities }), error: obs.create_error };
  }
  obs.task_id = created.task_id;
  let state = created.state ?? null;
  if (!TERMINAL_STATES.has(state) && state !== "waiting_permission") {
    const waited = await waitForTerminal(client, created.task_id, timeoutMs, { stopOnPermission: true, observedPids });
    state = waited.state ?? state;
    obs.timed_out = waited.timedOut === true;
    if (!waited.ok) {
      obs.wait_error = summarizeError(waited.error, san);
    } else if (waited.timedOut && !TERMINAL_STATES.has(state) && state !== "waiting_permission") {
      obs.cleanup = await cancelAndWait(client, created.task_id, Math.min(timeoutMs, 15000), san, observedPids);
    }
  }

  const responses = [];
  let firstPending = summarizePending(created.pending_permissions, san);
  if (firstPending.length === 0 && state === "waiting_permission") {
    const initialDetail = await inspectTask(client, created.task_id, { includeEvents: false, includeResult: false }, observedPids);
    if (initialDetail?.ok) firstPending = summarizePending(initialDetail.pending_permissions, san);
  }
  obs.pending_observed = firstPending.length > 0;
  obs.initial_pending = firstPending;

  for (let index = 0; index < 5; index += 1) {
    if (obs.timed_out || obs.wait_error) break;
    const detail = await inspectTask(client, created.task_id, { includeEvents: false, includeResult: false }, observedPids);
    if (!detail?.ok) {
      obs.inspect_error = summarizeError(detail?.error, san);
      break;
    }
    state = detail.task?.state ?? null;
    if (TERMINAL_STATES.has(state) || state !== "waiting_permission") break;
    const pending = detail.pending_permissions ?? [];
    if (pending.length === 0) break;
    const item = pending[0];
    const decision = responses.length === 0 ? "allow_once" : "reject_once";
    const responded = await client.call("acp_respond_permission", {
      task_id: created.task_id,
      request_id: item.request_id,
      decision,
      wait_ms: Math.min(timeoutMs, 30000)
    });
    responses.push({
      request_id: typeof item.request_id === "string" ? item.request_id : null,
      kind: item.kind ?? null,
      title: typeof item.title === "string" ? san.text(item.title, 120) : null,
      decision,
      ok: responded?.ok === true,
      applied: responded?.ok ? responded.applied === true : null,
      state: responded?.ok ? responded.state ?? null : null,
      timed_out: responded?.ok ? responded.timed_out === true : null,
      error: responded?.ok ? null : summarizeError(responded?.error, san)
    });
    if (!responded?.ok) break;
    if (TERMINAL_STATES.has(responded.state)) {
      state = responded.state;
      break;
    }
    if (responded.state === "waiting_permission") continue;
    const waited = await waitForTerminal(client, created.task_id, timeoutMs, { stopOnPermission: true, observedPids });
    state = waited.state ?? state;
    if (!waited.ok || waited.timedOut) {
      obs.timed_out = obs.timed_out === true || waited.timedOut === true;
      if (!waited.ok) obs.wait_error = summarizeError(waited.error, san);
      if (!TERMINAL_STATES.has(state)) {
        obs.cleanup = await cancelAndWait(client, created.task_id, Math.min(timeoutMs, 15000), san, observedPids);
      }
      break;
    }
    if (!TERMINAL_STATES.has(state) && state !== "waiting_permission") break;
  }

  const finalDetail = await inspectTask(client, created.task_id, { includeEvents: false, includeResult: true, maxChars: 2000 }, observedPids);
  if (finalDetail?.ok) {
    obs.final_state = finalDetail.task?.state ?? state;
    obs.diagnostics = summarizeDiagnostics(finalDetail.result?.diagnostics, san);
    obs.result_summary = summarizeResultFromInspect(finalDetail, san);
    obs.remaining_pending = summarizePending(finalDetail.pending_permissions, san);
    obs.auth_required = isAuthFailure(finalDetail);
  } else {
    obs.inspect_error = obs.inspect_error ?? summarizeError(finalDetail?.error, san);
    obs.final_state = state;
  }
  if (!TERMINAL_STATES.has(obs.final_state ?? state)) {
    obs.cleanup = await cancelAndWait(client, created.task_id, Math.min(timeoutMs, 15000), san, observedPids);
  }
  obs.responses = responses;
  obs.duration_ms = Date.now() - start;
  return {
    ...evaluatePermissionScenario(obs, { driver: agent.driver, capabilities }),
    responses,
    diagnostics: obs.diagnostics ?? null,
    result: obs.result_summary ?? null,
    error: obs.wait_error ?? obs.inspect_error ?? null
  };
}

export async function runMatrix({
  outPath,
  only = [],
  requireTargets = [],
  cwdParent = os.tmpdir(),
  timeoutMs = 90000,
  transport = "runtime",
  strict = false,
  configPath = null,
  capabilitiesByAgent = null,
  env = null,
  quiet = false
} = {}) {
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  if (transport !== "runtime" && transport !== "stdio") {
    throw new Error(`Invalid transport "${String(transport)}"; expected "runtime" or "stdio".`);
  }
  const effectiveTransport = transport;
  const resolvedCwdParent = path.resolve(cwdParent);
  const resolvedConfigPath = configPath ? path.resolve(configPath) : null;
  let root = null;
  let discoveryDataDir = null;

  const scrubPaths = [resolvedCwdParent, process.cwd()];
  if (resolvedConfigPath) scrubPaths.push(resolvedConfigPath, path.dirname(resolvedConfigPath));
  const san = makeSanitizer(scrubPaths);
  const log = (line) => { if (!quiet) process.stdout.write(line + "\n"); };

  const onlySet = only.length > 0 ? new Set(only) : null;
  const report = {
    schemaVersion: 3,
    startedAt,
    finishedAt: null,
    duration_ms: null,
    node: process.version,
    platform: process.platform,
    transport: effectiveTransport,
    options: {
      timeoutMs,
      only: only.length > 0 ? [...only] : null,
      require: requireTargets.length > 0 ? [...requireTargets] : null,
      strict: strict === true,
      transport: effectiveTransport
    },
    discovery: null,
    summary: { discovered: 0, passed: 0, failed: 0, skipped: 0, auth_required: 0, unsupported: 0 },
    overall: null,
    agents: [],
    tracked_processes_after_close: 0,
    residual_processes: [],
    cleanup: "pending",
    error: null
  };

  const globalResidualPids = new Set();
  let discoveryClient = null;
  let fatalError = null;

  try {
    fs.mkdirSync(resolvedCwdParent, { recursive: true });
    root = fs.mkdtempSync(path.join(resolvedCwdParent, "bac-matrix-"));
    discoveryDataDir = path.join(root, "discovery-data");
    scrubPaths.push(root, discoveryDataDir);
    fs.mkdirSync(discoveryDataDir, { recursive: true });
    copyOptionalConfig(resolvedConfigPath, discoveryDataDir);
    log(`discovering agents (transport=${effectiveTransport})...`);
    const discoveryStart = Date.now();
    discoveryClient = await createMatrixClient({
      transport: effectiveTransport,
      dataDir: discoveryDataDir,
      timeoutMs,
      env,
      san
    });
    const discoveryServerPid = discoveryClient.serverPid;
    let discoveredAgents = [];
    let availableIds = [];
    let discoveredAt = null;
    let fromCache = false;
    if (only.length > 0) {
      for (const id of only) {
        const single = await discoveryClient.call("acp_discover_agents", { refresh: true, agent_id: id });
        if (!single?.ok) {
          const err = new Error("acp_discover_agents failed: " + (single?.error?.message ?? "unknown error"));
          err.code = single?.error?.code ?? "discovery_failed";
          throw err;
        }
        discoveredAt = single.discovered_at ?? discoveredAt;
        fromCache = fromCache || single.from_cache === true;
        if (Array.isArray(single.agents)) discoveredAgents.push(...single.agents);
        if (Array.isArray(single.available_ids)) availableIds.push(...single.available_ids);
      }
      availableIds = Array.from(new Set(availableIds));
    } else {
      const discovered = await discoveryClient.call("acp_discover_agents", { refresh: true });
      if (!discovered?.ok) {
        const err = new Error("acp_discover_agents failed: " + (discovered?.error?.message ?? "unknown error"));
        err.code = discovered?.error?.code ?? "discovery_failed";
        throw err;
      }
      discoveredAt = discovered.discovered_at ?? null;
      fromCache = discovered.from_cache === true;
      discoveredAgents = Array.isArray(discovered.agents) ? discovered.agents : [];
      availableIds = Array.isArray(discovered.available_ids) ? [...discovered.available_ids] : [];
    }
    const discoveryDurationMs = Date.now() - discoveryStart;
    const discoveryClose = await discoveryClient.close();
    discoveryClient = null;
    for (const pid of discoveryClose.residual_pids ?? []) globalResidualPids.add(pid);

    report.discovery = {
      server_pid: discoveryServerPid,
      server_exit_code: discoveryClose.server_exit_code ?? 0,
      server_close_failed: discoveryClose.server_close_failed === true,
      close_error: discoveryClose.close_error ?? null,
      discovered_at: discoveredAt,
      duration_ms: discoveryDurationMs,
      from_cache: fromCache,
      available_ids: availableIds,
      agents: discoveredAgents.map((item) => summarizeDiscoveredAgent(item, san))
    };

    const selected = discoveredAgents.filter((agent) => !onlySet || onlySet.has(agent.id));
    if (onlySet) {
      for (const id of onlySet) {
        if (!discoveredAgents.some((agent) => agent.id === id)) {
          selected.push({
            id,
            name: id,
            driver: "acp",
            installed: false,
            available: false,
            reason: "not_discovered",
            source: "builtin"
          });
        }
      }
    }

    for (const agent of selected) {
      const targetStart = Date.now();
      const targetRoot = path.join(root, "targets", safeSegment(agent.id));
      const targetWorkspace = path.join(targetRoot, "workspace");
      const targetDataDir = path.join(targetRoot, "data");
      scrubPaths.push(targetRoot, targetWorkspace, targetDataDir);

      const capOverride = capabilitiesByAgent && typeof capabilitiesByAgent === "object"
        ? capabilitiesByAgent[agent.id] ?? null
        : null;
      const capabilities = resolveCapabilities(agent.driver ?? "acp", capOverride);

      const discoveryScenario = evaluateDiscoveryScenario(agent, { durationMs: discoveryDurationMs });
      const record = {
        id: agent.id,
        name: agent.name ?? agent.id,
        driver: agent.driver ?? "acp",
        source: agent.source ?? "builtin",
        installed: agent.installed === true,
        available: agent.available === true,
        version: typeof agent.version === "string" ? san.text(agent.version, 120) : null,
        auth_status: ["ready", "auth_required", "unknown"].includes(agent.auth_status) ? agent.auth_status : "unknown",
        capabilities,
        server_pids: [],
        status: "failed",
        classification: "case_failed",
        reason: null,
        skipped: false,
        skip_reason: null,
        auth_required: false,
        failed_scenarios: [],
        duration_ms: null,
        scenarios: {
          discovery: discoveryScenario
        },
        error: null
      };

      if (discoveryScenario.status !== "passed") {
        const verdict = evaluateAgentRecord(record.scenarios, { driver: record.driver, capabilities });
        record.status = verdict.status;
        record.classification = verdict.classification;
        record.reason = verdict.reason;
        record.failed_scenarios = verdict.failed_scenarios;
        record.skipped = verdict.status === "skipped";
        record.skip_reason = verdict.status === "skipped" || verdict.status === "auth_required" ? verdict.reason : null;
        record.auth_required = verdict.status === "auth_required";
        record.duration_ms = Date.now() - targetStart;
        report.agents.push(record);
        log(`done ${record.id}: status=${record.status} (${record.reason ?? "ok"})`);
        continue;
      }

      fs.mkdirSync(targetWorkspace, { recursive: true });
      fs.mkdirSync(targetDataDir, { recursive: true });
      copyOptionalConfig(resolvedConfigPath, targetDataDir);

      const nonces = generateMatrixNonces();
      const prompts = buildMatrixPrompts(nonces);
      const observedPids = new Map();
      let client = null;
      let targetFatal = null;
      let closeResults = [];

      try {
        client = await createMatrixClient({
          transport: effectiveTransport,
          dataDir: targetDataDir,
          timeoutMs,
          env,
          san
        });
        if (Number.isInteger(client.serverPid)) record.server_pids.push(client.serverPid);

        const lifecycle = await runCreateAndIdempotencyAndFollowUp(
          client,
          agent,
          targetWorkspace,
          timeoutMs,
          nonces,
          prompts,
          san,
          observedPids
        );
        record.scenarios.create = lifecycle.create;
        record.scenarios.idempotency = lifecycle.idempotency;
        record.scenarios.follow_up = lifecycle.follow_up;

        const firstClose = await client.close();
        closeResults.push(firstClose);
        client = null;

        if (lifecycle.create.status === "auth_required" || lifecycle.follow_up.status === "auth_required") {
          record.scenarios.restore = evaluateRestoreScenario({ skipped: true, reason: "auth_required" });
          record.scenarios.cancel = evaluateCancelScenario({ skipped: true, reason: "auth_required" });
          record.scenarios.permission = evaluatePermissionScenario({ skipped: true, reason: "auth_required" }, { driver: record.driver, capabilities });
        } else {
          // Restart a fresh runtime/stdio server reusing ONLY this target's dataDir.
          client = await createMatrixClient({
            transport: effectiveTransport,
            dataDir: targetDataDir,
            timeoutMs,
            env,
            san
          });
          if (Number.isInteger(client.serverPid)) record.server_pids.push(client.serverPid);

          record.scenarios.restore = lifecycle.create.status === "passed"
            ? await runRestore(client, agent, lifecycle.taskId, lifecycle.latestTurnId, timeoutMs, nonces, prompts, capabilities, san, observedPids)
            : evaluateRestoreScenario({ skipped: true, reason: "create_not_passed", server_pid: client.serverPid });

          if (record.scenarios.restore.status === "auth_required") {
            record.scenarios.cancel = evaluateCancelScenario({ skipped: true, reason: "auth_required", server_pid: client.serverPid });
            record.scenarios.permission = evaluatePermissionScenario({ skipped: true, reason: "auth_required", server_pid: client.serverPid }, { driver: record.driver, capabilities });
          } else {
            record.scenarios.cancel = await runCancel(client, agent, targetWorkspace, timeoutMs, nonces, prompts, san, observedPids);
            record.scenarios.permission = await runPermission(client, agent, targetWorkspace, timeoutMs, nonces, prompts, capabilities, san, observedPids);
          }
        }
      } catch (error) {
        targetFatal = summarizeError(error, san);
        record.error = targetFatal;
      } finally {
        const cleanupStart = Date.now();
        if (client) {
          const finalClose = await client.close();
          closeResults.push(finalClose);
          client = null;
        }
        const residualPids = [];
        for (const res of closeResults) {
          for (const pid of res.residual_pids ?? []) {
            if (!residualPids.includes(pid)) residualPids.push(pid);
            globalResidualPids.add(pid);
          }
        }
        for (const [pid, identity] of observedPids.entries()) {
          if (pid !== process.pid && await isObservedProcessStillAlive(identity)) {
            if (!residualPids.includes(pid)) residualPids.push(pid);
            globalResidualPids.add(pid);
          }
        }
        let targetRemoved = false;
        try {
          fs.rmSync(targetRoot, { recursive: true, force: true, maxRetries: 3 });
          targetRemoved = !fs.existsSync(targetRoot);
        } catch {
          targetRemoved = false;
        }
        const closeFailed = closeResults.some((res) => res.server_close_failed === true || res.runtime_closed === false);
        const failedClose = closeResults.find((res) => res.server_close_failed === true || res.runtime_closed === false);
        const trackedAfterClose = effectiveTransport === "runtime" ? getTrackedProcessCount() : 0;
        record.scenarios.cleanup = evaluateCleanupScenario({
          phase: "cleanup",
          duration_ms: Date.now() - cleanupStart,
          runtime_closed: !closeFailed,
          server_close_failed: closeFailed,
          server_exit_code: failedClose?.server_exit_code ?? 0,
          close_error: failedClose?.close_error ?? null,
          tracked_processes_after_close: trackedAfterClose,
          residual_pids: residualPids,
          temp_dir_removed: targetRemoved
        });
      }

      const verdict = evaluateAgentRecord(record.scenarios, {
        driver: record.driver,
        capabilities,
        fatalError: targetFatal
      });
      record.status = verdict.status;
      record.classification = verdict.classification;
      record.reason = verdict.reason;
      record.failed_scenarios = verdict.failed_scenarios;
      record.skipped = verdict.status === "skipped";
      record.skip_reason = verdict.status === "skipped" || verdict.status === "auth_required" ? verdict.reason : null;
      record.auth_required = verdict.status === "auth_required";
      record.duration_ms = Date.now() - targetStart;
      report.agents.push(record);
      const summaryPairs = Object.entries(record.scenarios)
        .map(([name, value]) => `${name}=${value?.status ?? "unknown"}`)
        .join(",");
      log(`done ${record.id}: status=${record.status} (${summaryPairs})`);
    }
  } catch (error) {
    fatalError = error;
    report.error = summarizeError(error, san);
  } finally {
    if (discoveryClient) {
      try {
        const res = await discoveryClient.close();
        for (const pid of res.residual_pids ?? []) globalResidualPids.add(pid);
      } catch {
        // Best-effort close on fatal error.
      }
    }
    report.tracked_processes_after_close = effectiveTransport === "runtime" ? getTrackedProcessCount() : 0;
    report.residual_processes = [...globalResidualPids];
    if (root) {
      try {
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
        report.cleanup = fs.existsSync(root) ? "failed" : "removed";
      } catch {
        report.cleanup = "failed";
      }
    } else {
      report.cleanup = "removed";
    }
  }

  const finishedMs = Date.now();
  report.finishedAt = new Date(finishedMs).toISOString();
  report.duration_ms = finishedMs - startedMs;

  const evaluated = evaluateMatrixReport(report, { strict, requiredTargets: requireTargets });
  report.summary = evaluated.summary;
  report.overall = { ...evaluated.overall, duration_ms: report.duration_ms };

  if (outPath) {
    const resolvedOut = path.resolve(outPath);
    fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
    fs.writeFileSync(resolvedOut, JSON.stringify(report, null, 2) + "\n", "utf8");
    log(`results written to ${outPath}`);
  }
  if (fatalError && !quiet) {
    process.stderr.write("matrix run failed: " + san.text(fatalError.message ?? String(fatalError), 300) + "\n");
  }
  return { report, exitCode: report.overall.exit_code };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.out) {
    process.stderr.write(
      "Usage: node scripts/run-agent-matrix.mjs --out <results.json> [--only id1,id2] [--require id1,id2] [--cwd <workspace-parent>] [--timeout-ms 90000] [--transport runtime|stdio | --stdio] [--strict] [--config <config.json>]\n"
    );
    process.exit(2);
  }
  const timeoutMs = Number.isFinite(Number(args["timeout-ms"])) && Number(args["timeout-ms"]) >= 1000
    ? Math.floor(Number(args["timeout-ms"]))
    : 90000;
  let transport = "runtime";
  if (args.stdio === true && args.transport !== undefined && args.transport !== "stdio") {
    process.stderr.write(`Conflicting flags: --stdio cannot be combined with --transport ${String(args.transport)}\n`);
    process.exit(2);
  }
  if (args.stdio === true) {
    transport = "stdio";
  } else if (args.transport !== undefined) {
    if (args.transport !== "runtime" && args.transport !== "stdio") {
      process.stderr.write(`Invalid --transport value "${String(args.transport)}"; expected "runtime" or "stdio".\n`);
      process.exit(2);
    }
    transport = args.transport;
  }
  const { exitCode } = await runMatrix({
    outPath: args.out,
    only: parseList(args.only),
    requireTargets: parseList(args.require),
    cwdParent: typeof args.cwd === "string" && args.cwd.trim() !== "" ? args.cwd : os.tmpdir(),
    timeoutMs,
    transport,
    strict: args.strict === true || args.strict === "true",
    configPath: typeof args.config === "string" && args.config.trim() !== "" ? args.config : null
  });
  process.exit(exitCode);
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  main().catch((error) => {
    process.stderr.write("matrix run failed: " + sanitizeMatrixText(error?.message ?? String(error), { limit: 300 }) + "\n");
    process.exit(1);
  });
}
