#!/usr/bin/env node
// Zero-config v2 dual-track compatibility matrix runner.
// Usage: node scripts/run-agent-matrix.mjs --out <results.json> [--only id1,id2] [--cwd <workspace-parent>] [--timeout-ms 90000]
// Discovery runs through acp_discover_agents; every available CLI is exercised through the five v2 tools.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createConductorRuntime } from "../src/conductor/runtime.mjs";
import { createLogger, redactText } from "../src/log.mjs";
import { getTrackedProcessCount } from "../src/acp/index.mjs";

const TERMINAL = new Set(["completed", "cancelled", "failed", "interrupted", "unknown"]);
const silentLogger = createLogger({ stream: { write() { return true; } } });
const scrubPaths = [];

const PROMPT_CREATE = "Reply with exactly: OK";
const PROMPT_FOLLOW = "Reply with exactly: PONG";
const PROMPT_RESTORE = "Reply with exactly: AGAIN";
const PROMPT_CANCEL = "Write a detailed 1200-word essay about the history of computing. Begin immediately and do not use tools.";
const PROMPT_PERMISSION = "Use your shell or terminal tool to run the command: echo acp-matrix-ok. Then reply with the command output.";

function parseArgs(argv) {
  const out = {};
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (!key.startsWith("--")) continue;
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--")) {
      out[key.slice(2)] = true;
    } else {
      out[key.slice(2)] = next;
      index += 1;
    }
  }
  return out;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sanitize(value, limit = 200) {
  if (typeof value !== "string") return value;
  let text = value;
  for (const candidate of scrubPaths) {
    if (typeof candidate !== "string" || candidate.length === 0) continue;
    text = text.split(candidate).join("<local>");
    text = text.split(candidate.replace(/\\/g, "/")).join("<local>");
  }
  const home = os.homedir();
  if (home) {
    text = text.split(home).join("~");
    text = text.split(home.replace(/\\/g, "/")).join("~");
  }
  text = redactText(text, []);
  text = text.replace(/\r?\n/g, " ");
  return text.length > limit ? text.slice(0, limit) + "..." : text;
}

function sanitizeDeep(value, limit = 200) {
  if (typeof value === "string") return sanitize(value, limit);
  if (Array.isArray(value)) return value.map((item) => sanitizeDeep(item, limit));
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
      if (/token|secret|credential|authorization|passwd/i.test(key)) continue;
      out[key] = sanitizeDeep(entry, limit);
    }
    return out;
  }
  return value;
}

function summarizeError(error) {
  if (!error) return null;
  return {
    code: error.code ?? null,
    message: sanitize(error.message ?? String(error)),
    retryable: typeof error.retryable === "boolean" ? error.retryable : null,
    details: error.details ? sanitizeDeep(error.details, 160) : undefined
  };
}

function summarizePending(pending) {
  if (!Array.isArray(pending)) return [];
  return pending.slice(0, 5).map((item) => ({
    request_id: typeof item?.request_id === "string" ? item.request_id : null,
    kind: item?.kind ?? null,
    title: typeof item?.title === "string" ? sanitize(item.title, 120) : null,
    locations: Array.isArray(item?.locations) ? sanitizeDeep(item.locations, 120) : [],
    available_decisions: Array.isArray(item?.available_decisions)
      ? item.available_decisions.slice(0, 6).map((decision) => ({
        kind: decision?.kind ?? null,
        name: typeof decision?.name === "string" ? sanitize(decision.name, 80) : null
      }))
      : []
  }));
}

function summarizeDiagnostics(diagnostics) {
  if (!diagnostics || typeof diagnostics !== "object") return null;
  return sanitizeDeep({
    phase: diagnostics.phase ?? null,
    error_class: diagnostics.error_class ?? null,
    error_code: diagnostics.error_code ?? null,
    error_message: diagnostics.error_message ?? null,
    acp_error: diagnostics.acp_error ?? null,
    permission_mode_fallback: diagnostics.permission_mode_fallback ?? null,
    mode_ignored: diagnostics.mode_ignored ?? null,
    interrupted_reason: diagnostics.interrupted_reason ?? null,
    forced_cancel: diagnostics.forced_cancel ?? null,
    cancel_reason: diagnostics.cancel_reason ?? null
  }, 160);
}

function summarizeResultFromInspect(inspected) {
  const result = inspected?.result;
  const task = inspected?.task;
  if (!result) {
    return { final: false, state: task?.state ?? null };
  }
  const output = typeof result.output_text === "string" ? result.output_text : "";
  return {
    final: result.final === true,
    state: result.state ?? task?.state ?? null,
    stop_reason: result.stop_reason ?? null,
    output_chars: Array.from(output).length,
    output_preview: sanitize(output.slice(0, 160), 160),
    truncated: result.truncated === true,
    has_more: result.has_more === true,
    next_result_cursor: result.next_result_cursor ?? null,
    tool_calls_count: Array.isArray(result.tool_calls_summary) ? result.tool_calls_summary.length : 0,
    diagnostics: summarizeDiagnostics(result.diagnostics),
    error: summarizeError(result.error)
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

async function inspectTask(runtime, taskId, options = {}) {
  return runtime.handlers.acp_inspect({
    task_id: taskId,
    wait_ms: options.waitMs ?? 0,
    include_events: options.includeEvents === true,
    after_cursor: options.afterCursor ?? 0,
    include_result: options.includeResult !== false,
    max_chars: options.maxChars ?? 1000
  });
}

async function waitForTerminal(runtime, taskId, timeoutMs, { stopOnPermission = false } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastState = null;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { ok: true, timedOut: true, state: lastState };
    const waitMs = Math.max(1, Math.min(30000, remaining));
    const inspected = await inspectTask(runtime, taskId, { waitMs, includeEvents: false, includeResult: false });
    if (!inspected.ok) return { ok: false, timedOut: false, state: lastState, error: summarizeError(inspected.error) };
    lastState = inspected.task?.state ?? null;
    if (TERMINAL.has(lastState)) return { ok: true, timedOut: false, state: lastState };
    if (stopOnPermission && lastState === "waiting_permission") return { ok: true, timedOut: false, state: lastState };
    if (Date.now() >= deadline) return { ok: true, timedOut: true, state: lastState };
  }
}

async function cancelAndWait(runtime, taskId, timeoutMs) {
  try {
    const cancelled = await runtime.handlers.acp_cancel({ task_id: taskId, reason: "agent matrix cleanup" });
    if (!cancelled.ok) return { cancel: { ok: false, error: summarizeError(cancelled.error) }, terminal: null };
    const waited = await waitForTerminal(runtime, taskId, timeoutMs);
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
    return { cancel: { ok: false, error: summarizeError(error) }, terminal: null };
  }
}

function summarizeDiscoveredAgent(agent) {
  return {
    id: agent?.id ?? "",
    name: agent?.name ?? "",
    driver: agent?.driver ?? "acp",
    command: sanitize(agent?.command ?? "", 160),
    args: Array.isArray(agent?.args) ? agent.args.map((arg) => sanitize(String(arg), 120)) : [],
    installed: agent?.installed === true,
    available: agent?.available === true,
    reason: agent?.reason ?? null,
    version: typeof agent?.version === "string" ? sanitize(agent.version, 120) : null,
    auth_status: ["ready", "auth_required", "unknown"].includes(agent?.auth_status) ? agent.auth_status : "unknown",
    auth_methods: Array.isArray(agent?.auth_methods) ? agent.auth_methods.map(String) : [],
    source: ["builtin", "config", "custom"].includes(agent?.source) ? agent.source : "builtin",
    error_message: typeof agent?.error_message === "string" ? sanitize(agent.error_message, 200) : null
  };
}

async function runLifecycle(runtime, agent, workspace, timeoutMs, record) {
  const scenario = { ok: false, create_ok: false };
  record.scenarios.lifecycle = scenario;
  const createArgs = {
    agent_id: agent.id,
    cwd: workspace,
    prompt: PROMPT_CREATE,
    wait_ms: Math.min(timeoutMs, 30000),
    max_chars: 1000,
    metadata: { idempotency_key: "matrix-create-" + agent.id }
  };
  const created = await runtime.handlers.acp_dispatch(createArgs);
  if (!created.ok) {
    scenario.create_error = summarizeError(created.error);
    if (isAuthFailure(created)) return { outcome: "auth_required" };
    const code = created.error?.code ?? null;
    if (code === "agent_not_available" || code === "executable_not_found") {
      scenario.skip_reason = code;
      return { outcome: "skipped", skip_reason: code };
    }
    return { outcome: "failed" };
  }
  scenario.create_ok = true;
  scenario.task_id = created.task_id;
  scenario.create_state = created.state ?? null;
  record.taskId = created.task_id;
  let state = created.state ?? null;
  if (!TERMINAL.has(state)) {
    if (state === "waiting_permission") {
      scenario.unexpected_waiting_permission = summarizePending(created.pending_permissions);
      scenario.cleanup = await cancelAndWait(runtime, created.task_id, Math.min(timeoutMs, 15000));
      return { outcome: "failed" };
    }
    const waited = await waitForTerminal(runtime, created.task_id, timeoutMs, { stopOnPermission: true });
    state = waited.state ?? state;
    if (!waited.ok) {
      scenario.wait_error = waited.error ?? null;
      return { outcome: "failed" };
    }
    if (waited.timedOut) {
      scenario.timed_out = true;
      scenario.cleanup = await cancelAndWait(runtime, created.task_id, Math.min(timeoutMs, 15000));
      return { outcome: "failed" };
    }
    if (state === "waiting_permission") {
      scenario.unexpected_waiting_permission = summarizePending(waited.inspected?.pending_permissions);
      scenario.cleanup = await cancelAndWait(runtime, created.task_id, Math.min(timeoutMs, 15000));
      return { outcome: "failed" };
    }
  }
  const detail = await inspectTask(runtime, created.task_id, { includeEvents: true, includeResult: true, maxChars: 1000 });
  if (!detail.ok) {
    scenario.inspect_error = summarizeError(detail.error);
    return { outcome: "failed" };
  }
  scenario.create_terminal_state = detail.task?.state ?? state;
  scenario.create_result = summarizeResultFromInspect(detail);
  scenario.create_events = {
    count: Array.isArray(detail.events?.events) ? detail.events.events.length : 0,
    kinds: countEventKinds(detail.events?.events)
  };
  scenario.pending_permissions = (detail.pending_permissions ?? []).length;
  if (isAuthFailure(detail)) return { outcome: "auth_required" };
  if (scenario.create_terminal_state !== "completed") return { outcome: "failed" };

  const duplicate = await runtime.handlers.acp_dispatch({ ...createArgs, wait_ms: 0 });
  scenario.duplicate_same_task = duplicate.ok ? duplicate.task_id === created.task_id : false;
  if (!duplicate.ok) scenario.duplicate_error = summarizeError(duplicate.error);

  const history = await runtime.handlers.acp_inspect({ list_history: true, limit: 20 });
  scenario.history_contains_task = history.ok
    ? Array.isArray(history.tasks) && history.tasks.some((task) => task.task_id === created.task_id)
    : false;

  const initialExternalSession = detail.task?.external_session_id ?? created.external_session_id ?? null;
  const followed = await runtime.handlers.acp_dispatch({
    task_id: created.task_id,
    prompt: PROMPT_FOLLOW,
    wait_ms: Math.min(timeoutMs, 30000),
    max_chars: 1000,
    metadata: { idempotency_key: "matrix-follow-" + agent.id }
  });
  if (!followed.ok) {
    scenario.follow_up_ok = false;
    scenario.follow_up_error = summarizeError(followed.error);
    if (isAuthFailure(followed)) return { outcome: "auth_required" };
    return { outcome: "failed" };
  }
  let followState = followed.state ?? null;
  if (!TERMINAL.has(followState)) {
    const waited = await waitForTerminal(runtime, created.task_id, timeoutMs, { stopOnPermission: true });
    followState = waited.state ?? followState;
    if (!waited.ok || waited.timedOut) {
      scenario.follow_up_ok = false;
      scenario.follow_up_timed_out = waited.timedOut === true;
      scenario.follow_up_error = waited.error ?? null;
      if (!TERMINAL.has(followState)) {
        scenario.cleanup = await cancelAndWait(runtime, created.task_id, Math.min(timeoutMs, 15000));
      }
      return { outcome: "failed" };
    }
    if (followState === "waiting_permission") {
      scenario.follow_up_ok = false;
      scenario.unexpected_follow_waiting_permission = summarizePending(waited.inspected?.pending_permissions);
      scenario.cleanup = await cancelAndWait(runtime, created.task_id, Math.min(timeoutMs, 15000));
      return { outcome: "failed" };
    }
  }
  const followDetail = await inspectTask(runtime, created.task_id, { includeEvents: true, includeResult: true, maxChars: 1000 });
  if (!followDetail.ok) {
    scenario.follow_up_ok = false;
    scenario.follow_up_inspect_error = summarizeError(followDetail.error);
    return { outcome: "failed" };
  }
  const followExternalSession = followDetail.task?.external_session_id ?? followed.external_session_id ?? null;
  scenario.follow_up_state = followDetail.task?.state ?? followState;
  scenario.follow_up_result = summarizeResultFromInspect(followDetail);
  scenario.follow_up_events = {
    count: Array.isArray(followDetail.events?.events) ? followDetail.events.events.length : 0,
    kinds: countEventKinds(followDetail.events?.events)
  };
  scenario.same_external_session = typeof initialExternalSession === "string" && initialExternalSession.length > 0
    ? followExternalSession === initialExternalSession
    : false;
  scenario.follow_up_ok = scenario.follow_up_state === "completed";
  if (isAuthFailure(followDetail)) return { outcome: "auth_required" };
  scenario.ok = scenario.follow_up_ok;
  return { outcome: scenario.ok ? "passed" : "failed" };
}

async function runRestore(runtime, agent, timeoutMs, record) {
  const scenario = { ok: true, skipped: false };
  record.scenarios.restore = scenario;
  if (!record.taskId) {
    scenario.skipped = true;
    scenario.reason = "lifecycle task was not created";
    return scenario;
  }
  const before = await inspectTask(runtime, record.taskId, { includeEvents: false, includeResult: false });
  if (!before.ok) {
    scenario.ok = false;
    scenario.before_error = summarizeError(before.error);
    return scenario;
  }
  scenario.before_state = before.task?.state ?? null;
  scenario.before_external_session_present = typeof before.task?.external_session_id === "string" && before.task.external_session_id.length > 0;
  const dispatched = await runtime.handlers.acp_dispatch({
    task_id: record.taskId,
    prompt: PROMPT_RESTORE,
    wait_ms: Math.min(timeoutMs, 30000),
    max_chars: 1000,
    metadata: { idempotency_key: "matrix-restore-" + agent.id }
  });
  if (!dispatched.ok) {
    scenario.ok = false;
    scenario.error = summarizeError(dispatched.error);
    scenario.auth_required = isAuthFailure(dispatched);
    return scenario;
  }
  let state = dispatched.state ?? null;
  if (!TERMINAL.has(state)) {
    const waited = await waitForTerminal(runtime, record.taskId, timeoutMs, { stopOnPermission: true });
    state = waited.state ?? state;
    scenario.timed_out = waited.timedOut === true;
    if (!waited.ok || waited.timedOut) {
      scenario.ok = false;
      if (!TERMINAL.has(state)) {
        scenario.cleanup = await cancelAndWait(runtime, record.taskId, Math.min(timeoutMs, 15000));
      }
      return scenario;
    }
    if (state === "waiting_permission") {
      scenario.ok = false;
      scenario.cleanup = await cancelAndWait(runtime, record.taskId, Math.min(timeoutMs, 15000));
      return scenario;
    }
  }
  const detail = await inspectTask(runtime, record.taskId, { includeEvents: false, includeResult: true, maxChars: 1000 });
  if (!detail.ok) {
    scenario.ok = false;
    scenario.inspect_error = summarizeError(detail.error);
    return scenario;
  }
  scenario.state = detail.task?.state ?? state;
  scenario.result = summarizeResultFromInspect(detail);
  scenario.same_external_session = before.task?.external_session_id === detail.task?.external_session_id;
  scenario.auth_required = isAuthFailure(detail);
  scenario.ok = scenario.state === "completed" && scenario.auth_required !== true;
  return scenario;
}

async function runCancel(runtime, agent, workspace, timeoutMs, record) {
  const scenario = { ok: false, create_ok: false };
  record.scenarios.cancel = scenario;
  const created = await runtime.handlers.acp_dispatch({
    agent_id: agent.id,
    cwd: workspace,
    prompt: PROMPT_CANCEL,
    wait_ms: 0,
    max_chars: 1000,
    metadata: { idempotency_key: "matrix-cancel-" + agent.id }
  });
  if (!created.ok) {
    scenario.create_error = summarizeError(created.error);
    scenario.auth_required = isAuthFailure(created);
    return scenario;
  }
  scenario.create_ok = true;
  scenario.task_id = created.task_id;
  await sleep(200);
  const probe = await inspectTask(runtime, created.task_id, { includeEvents: true, includeResult: false, maxChars: 1000 });
  const probeState = probe.ok ? probe.task?.state ?? null : null;
  scenario.observed_streaming = probe.ok && Array.isArray(probe.events?.events) && probe.events.events.length > 0;
  scenario.state_before_cancel = probeState;
  if (probeState && TERMINAL.has(probeState)) {
    scenario.cancel_skipped = "already_terminal";
    const detail = await inspectTask(runtime, created.task_id, { includeEvents: false, includeResult: true, maxChars: 1000 });
    if (detail.ok) scenario.result = summarizeResultFromInspect(detail);
    scenario.ok = true;
    return scenario;
  }
  const cancelled = await runtime.handlers.acp_cancel({ task_id: created.task_id, reason: "agent matrix cancel probe" });
  if (!cancelled.ok) {
    scenario.cancel_ok = false;
    scenario.cancel_error = summarizeError(cancelled.error);
    scenario.cleanup = await cancelAndWait(runtime, created.task_id, Math.min(timeoutMs, 15000));
    return scenario;
  }
  scenario.cancel_response = {
    accepted: cancelled.accepted ?? null,
    already_terminal: cancelled.already_terminal ?? null,
    state: cancelled.state ?? null
  };
  const waited = await waitForTerminal(runtime, created.task_id, timeoutMs);
  scenario.timed_out = waited.timedOut === true;
  scenario.terminal_state = waited.state ?? null;
  if (!TERMINAL.has(scenario.terminal_state)) {
    scenario.cleanup = await cancelAndWait(runtime, created.task_id, Math.min(timeoutMs, 15000));
  }
  const detail = await inspectTask(runtime, created.task_id, { includeEvents: false, includeResult: true, maxChars: 1000 });
  if (detail.ok) {
    scenario.final_state = detail.task?.state ?? scenario.terminal_state;
    scenario.forced_cancel = detail.task?.forced_cancel === true;
    scenario.result = summarizeResultFromInspect(detail);
  } else {
    scenario.inspect_error = summarizeError(detail.error);
  }
  scenario.ok = TERMINAL.has(scenario.final_state ?? scenario.terminal_state);
  return scenario;
}

async function runPermission(runtime, agent, workspace, timeoutMs, record) {
  const scenario = { ok: false, create_ok: false, driver: agent.driver };
  record.scenarios.permission = scenario;
  if (agent.driver === "codex") {
    const created = await runtime.handlers.acp_dispatch({
      agent_id: agent.id,
      cwd: workspace,
      prompt: PROMPT_CREATE,
      permission_mode: "on-request",
      wait_ms: Math.min(timeoutMs, 30000),
      max_chars: 1000,
      metadata: { idempotency_key: "matrix-permission-fallback-" + agent.id }
    });
    if (!created.ok) {
      scenario.create_error = summarizeError(created.error);
      scenario.auth_required = isAuthFailure(created);
      return scenario;
    }
    scenario.create_ok = true;
    scenario.task_id = created.task_id;
    scenario.create_state = created.state ?? null;
    let state = created.state ?? null;
    if (!TERMINAL.has(state)) {
      const waited = await waitForTerminal(runtime, created.task_id, timeoutMs);
      state = waited.state ?? state;
      scenario.timed_out = waited.timedOut === true;
      if (!TERMINAL.has(state)) {
        scenario.cleanup = await cancelAndWait(runtime, created.task_id, Math.min(timeoutMs, 15000));
        return scenario;
      }
    }
    const detail = await inspectTask(runtime, created.task_id, { includeEvents: false, includeResult: true, maxChars: 1000 });
    if (detail.ok) {
      scenario.final_state = detail.task?.state ?? state;
      scenario.result = summarizeResultFromInspect(detail);
      scenario.permission_mode_fallback = detail.result?.diagnostics?.permission_mode_fallback ?? null;
      scenario.fallback_observed = typeof scenario.permission_mode_fallback === "string" && scenario.permission_mode_fallback.length > 0;
      scenario.pending_permissions = (detail.pending_permissions ?? []).length;
    } else {
      scenario.inspect_error = summarizeError(detail.error);
    }
    const unsupported = await runtime.handlers.acp_respond_permission({
      task_id: created.task_id,
      request_id: "matrix-not-pending",
      decision: "allow_once",
      wait_ms: 0
    });
    scenario.respond_permission_error_code = unsupported.ok ? null : unsupported.error?.code ?? null;
    scenario.respond_permission_rejected_as_expected = unsupported.ok === false && scenario.respond_permission_error_code === "permission_request_not_found";
    scenario.auth_required = isAuthFailure(detail);
    scenario.ok = (scenario.final_state ?? state) === "completed" && scenario.respond_permission_rejected_as_expected === true;
    return scenario;
  }

  const created = await runtime.handlers.acp_dispatch({
    agent_id: agent.id,
    cwd: workspace,
    prompt: PROMPT_PERMISSION,
    permission_mode: "on-request",
    wait_ms: Math.min(timeoutMs, 30000),
    max_chars: 1000,
    metadata: { idempotency_key: "matrix-permission-" + agent.id }
  });
  if (!created.ok) {
    scenario.create_error = summarizeError(created.error);
    scenario.auth_required = isAuthFailure(created);
    return scenario;
  }
  scenario.create_ok = true;
  scenario.task_id = created.task_id;
  scenario.create_state = created.state ?? null;
  let state = created.state ?? null;
  if (!TERMINAL.has(state) && state !== "waiting_permission") {
    const waited = await waitForTerminal(runtime, created.task_id, timeoutMs, { stopOnPermission: true });
    state = waited.state ?? state;
    scenario.timed_out = waited.timedOut === true;
    if (!waited.ok) {
      scenario.wait_error = waited.error ?? null;
      return scenario;
    }
    if (waited.timedOut && !TERMINAL.has(state) && state !== "waiting_permission") {
      scenario.cleanup = await cancelAndWait(runtime, created.task_id, Math.min(timeoutMs, 15000));
      return scenario;
    }
  }
  const responses = [];
  let firstPending = summarizePending(created.pending_permissions);
  if (firstPending.length === 0 && state === "waiting_permission") {
    const initialDetail = await inspectTask(runtime, created.task_id, { includeEvents: false, includeResult: false });
    if (initialDetail.ok) firstPending = summarizePending(initialDetail.pending_permissions);
  }
  scenario.pending_observed = firstPending.length > 0;
  scenario.initial_pending = firstPending;
  for (let index = 0; index < 5; index += 1) {
    const detail = await inspectTask(runtime, created.task_id, { includeEvents: false, includeResult: false });
    if (!detail.ok) {
      scenario.inspect_error = summarizeError(detail.error);
      break;
    }
    state = detail.task?.state ?? null;
    if (TERMINAL.has(state) || state !== "waiting_permission") break;
    const pending = detail.pending_permissions ?? [];
    if (pending.length === 0) break;
    const item = pending[0];
    const decision = responses.length === 0 ? "allow_once" : "reject_once";
    const responded = await runtime.handlers.acp_respond_permission({
      task_id: created.task_id,
      request_id: item.request_id,
      decision,
      wait_ms: Math.min(timeoutMs, 30000)
    });
    responses.push({
      request_id: typeof item.request_id === "string" ? item.request_id : null,
      kind: item.kind ?? null,
      title: typeof item.title === "string" ? sanitize(item.title, 120) : null,
      decision,
      ok: responded.ok === true,
      applied: responded.ok ? responded.applied === true : null,
      state: responded.ok ? responded.state ?? null : null,
      timed_out: responded.ok ? responded.timed_out === true : null,
      error: responded.ok ? null : summarizeError(responded.error)
    });
    if (!responded.ok) break;
    if (TERMINAL.has(responded.state)) {
      state = responded.state;
      break;
    }
    if (responded.state === "waiting_permission") continue;
    const waited = await waitForTerminal(runtime, created.task_id, timeoutMs, { stopOnPermission: true });
    state = waited.state ?? state;
    if (!waited.ok || waited.timedOut) {
      scenario.timed_out = scenario.timed_out === true || waited.timedOut === true;
      if (!TERMINAL.has(state)) {
        scenario.cleanup = await cancelAndWait(runtime, created.task_id, Math.min(timeoutMs, 15000));
      }
      break;
    }
    if (!TERMINAL.has(state) && state !== "waiting_permission") break;
  }
  const finalDetail = await inspectTask(runtime, created.task_id, { includeEvents: false, includeResult: true, maxChars: 1000 });
  if (finalDetail.ok) {
    scenario.final_state = finalDetail.task?.state ?? state;
    scenario.result = summarizeResultFromInspect(finalDetail);
    scenario.remaining_pending = summarizePending(finalDetail.pending_permissions);
  } else {
    scenario.inspect_error = summarizeError(finalDetail.error);
    scenario.final_state = state;
  }
  if (!TERMINAL.has(scenario.final_state ?? state)) {
    scenario.cleanup = await cancelAndWait(runtime, created.task_id, Math.min(timeoutMs, 15000));
  }
  scenario.responses = responses;
  scenario.auth_required = isAuthFailure(finalDetail.ok ? finalDetail : null);
  const appliedAll = responses.every((response) => response.ok && response.applied === true);
  scenario.ok = TERMINAL.has(scenario.final_state ?? state) && appliedAll && scenario.auth_required !== true;
  return scenario;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.out) {
    process.stderr.write("Usage: node scripts/run-agent-matrix.mjs --out <results.json> [--only id1,id2] [--cwd <workspace-parent>] [--timeout-ms 90000]\n");
    process.exit(2);
  }
  const timeoutMs = Number.isFinite(Number(args["timeout-ms"])) && Number(args["timeout-ms"]) >= 1000
    ? Math.floor(Number(args["timeout-ms"]))
    : 90000;
  const only = typeof args.only === "string"
    ? new Set(args.only.split(",").map((item) => item.trim()).filter(Boolean))
    : null;
  const workspaceParent = typeof args.cwd === "string" && args.cwd.trim() !== ""
    ? path.resolve(args.cwd)
    : os.tmpdir();
  fs.mkdirSync(workspaceParent, { recursive: true });
  const root = fs.mkdtempSync(path.join(workspaceParent, "bac-matrix-"));
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  scrubPaths.push(root, dataDir);
  const startedAt = new Date().toISOString();
  const report = {
    schemaVersion: 2,
    startedAt,
    node: process.version,
    platform: process.platform,
    options: { timeoutMs, only: only ? [...only] : null },
    discovery: null,
    summary: { discovered: 0, passed: 0, skipped: 0, auth_required: 0, failed: 0 },
    agents: []
  };
  let runtime = createConductorRuntime({ dataDir, logger: silentLogger });
  let fatalError = null;
  try {
    process.stdout.write("discovering agents...\n");
    const discovered = await runtime.handlers.acp_discover_agents({ refresh: true });
    if (!discovered.ok) {
      throw new Error("acp_discover_agents failed: " + (discovered.error?.message ?? "unknown error"));
    }
    report.discovery = {
      discovered_at: discovered.discovered_at ?? null,
      from_cache: discovered.from_cache === true,
      available_ids: Array.isArray(discovered.available_ids) ? [...discovered.available_ids] : [],
      agents: Array.isArray(discovered.agents) ? discovered.agents.map(summarizeDiscoveredAgent) : []
    };
    const discoveredAgents = Array.isArray(discovered.agents) ? discovered.agents : [];
    const selected = discoveredAgents.filter((agent) => !only || only.has(agent.id));
    if (only) {
      for (const id of only) {
        if (!discoveredAgents.some((agent) => agent.id === id)) {
          selected.push({ id, name: id, driver: "unknown", installed: false, available: false, reason: "not_discovered", source: "builtin" });
        }
      }
    }
    report.summary.discovered = selected.length;

    for (const agent of selected) {
      const record = {
        id: agent.id,
        name: agent.name ?? agent.id,
        driver: agent.driver ?? "acp",
        source: agent.source ?? "builtin",
        installed: agent.installed === true,
        available: agent.available === true,
        version: typeof agent.version === "string" ? sanitize(agent.version, 120) : null,
        auth_status: ["ready", "auth_required", "unknown"].includes(agent.auth_status) ? agent.auth_status : "unknown",
        status: "failed",
        skipped: false,
        skip_reason: null,
        auth_required: false,
        scenarios: {},
        error: null
      };
      if (!record.installed || !record.available) {
        record.status = "skipped";
        record.skipped = true;
        record.skip_reason = agent.reason ?? (record.installed ? "probe_failed" : "executable_not_found");
        report.agents.push(record);
        report.summary.skipped += 1;
        process.stdout.write("done " + agent.id + ": status=skipped (" + record.skip_reason + ")\n");
        continue;
      }

      const workspace = path.join(root, "workspaces", agent.id);
      fs.mkdirSync(workspace, { recursive: true });
      scrubPaths.push(workspace);
      let outcome = { outcome: "failed" };
      try {
        outcome = await runLifecycle(runtime, agent, workspace, timeoutMs, record);
        if (outcome.outcome === "passed") {
          await runtime.close();
          runtime = createConductorRuntime({ dataDir, logger: silentLogger });
          await runRestore(runtime, agent, timeoutMs, record);
          if (record.scenarios.restore?.auth_required === true) outcome = { outcome: "auth_required" };
          await runCancel(runtime, agent, workspace, timeoutMs, record);
          const permission = await runPermission(runtime, agent, workspace, timeoutMs, record);
          if (permission.auth_required === true || record.scenarios.cancel?.auth_required === true) {
            outcome = { outcome: "auth_required" };
          }
        }
      } catch (error) {
        record.error = summarizeError(error);
        outcome = { outcome: "failed" };
      }
      if (outcome.outcome === "auth_required") {
        record.status = "auth_required";
        record.auth_required = true;
        record.skip_reason = "auth_required";
        report.summary.auth_required += 1;
      } else if (outcome.outcome === "skipped") {
        record.status = "skipped";
        record.skipped = true;
        record.skip_reason = outcome.skip_reason ?? "not_available";
        report.summary.skipped += 1;
      } else if (outcome.outcome === "passed") {
        record.status = "passed";
        report.summary.passed += 1;
      } else {
        record.status = "failed";
        report.summary.failed += 1;
      }
      report.agents.push(record);
      const scenarios = Object.entries(record.scenarios)
        .map(([name, value]) => name + "=" + (value?.ok ? "ok" : value?.skipped ? "skipped" : "failed"))
        .join(",");
      process.stdout.write("done " + record.id + ": status=" + record.status + (scenarios ? " (" + scenarios + ")" : "") + "\n");
    }
  } catch (error) {
    fatalError = error;
    report.error = { message: sanitize(error?.message ?? String(error), 300), code: typeof error?.code === "string" ? error.code : null };
  } finally {
    try {
      await runtime.close();
    } catch {
      // Best-effort runtime cleanup; reported below.
    }
    report.tracked_processes_after_close = getTrackedProcessCount();
    try {
      fs.rmSync(root, { recursive: true, force: true });
      report.cleanup = "removed";
    } catch {
      report.cleanup = "failed";
    }
  }
  report.finishedAt = new Date().toISOString();
  fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
  fs.writeFileSync(args.out, JSON.stringify(report, null, 2) + "\n", "utf8");
  process.stdout.write("results written to " + args.out + "\n");
  if (fatalError) {
    process.stderr.write("matrix run failed: " + sanitize(fatalError.message ?? String(fatalError), 300) + "\n");
    process.exit(1);
  }
  process.exit(0);
}

main().catch((error) => {
  process.stderr.write("matrix run failed: " + sanitize(error?.message ?? String(error), 300) + "\n");
  process.exit(1);
});
