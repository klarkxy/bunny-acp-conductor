// Pure snapshot, progress, cursor, and summary formatting helpers for ConductorRuntime.

import { ERROR_CODES, createError, isPlainObject } from "../errors.mjs";
import { TERMINAL_LIFECYCLE_STATES, toTaskSummary } from "../task-store.mjs";
import { summarizeToolCalls } from "./results.mjs";

export function isTerminalLifecycleState(state) {
  return TERMINAL_LIFECYCLE_STATES.has(state);
}

export function progressFields(diagnostics) {
  return {
    phase: diagnostics?.phase ?? null,
    last_activity_at: diagnostics?.last_activity_at ?? null,
    silent_for_ms: diagnostics?.silent_for_ms ?? null,
    elapsed_ms: diagnostics?.elapsed_ms ?? null
  };
}

export function deliveryEvidence(run) {
  if (run.turn.prompt_delivered !== true) return null;
  return run.driverName === "codex" ? "turn.started" : "session/prompt.result";
}

export function liveProgress(run) {
  if (run.watchdog) {
    const snap = run.watchdog.getSnapshot();
    return {
      phase: run.waitingSince !== null ? "waiting_permission" : run.phase,
      last_activity_at: run.lastActivity,
      silent_for_ms: snap.silentForMs,
      elapsed_ms: snap.elapsedMs
    };
  }
  const now = run.clock ? run.clock.now() : performance.now();
  const elapsed = Math.max(0, Math.floor(now - run.started));
  return {
    phase: run.waitingSince !== null ? "waiting_permission" : run.phase,
    last_activity_at: run.lastActivity,
    silent_for_ms: run.silentSince === null ? null : Math.max(0, Math.floor((run.waitingSince ?? now) - run.silentSince)),
    elapsed_ms: elapsed
  };
}

export function publicAgentSnapshot(agent) {
  if (!isPlainObject(agent)) return null;
  const authStatus = ["ready", "auth_required", "unknown"].includes(agent.auth_status) ? agent.auth_status : "unknown";
  const source = ["builtin", "config", "custom"].includes(agent.source) ? agent.source : "builtin";
  return {
    id: typeof agent.id === "string" ? agent.id : "",
    name: typeof agent.name === "string" ? agent.name : "",
    driver: typeof agent.driver === "string" ? agent.driver : "acp",
    command: typeof agent.command === "string" ? agent.command : "",
    args: Array.isArray(agent.args) ? agent.args.map(String) : [],
    resolved_path: typeof agent.resolved_path === "string" ? agent.resolved_path : null,
    installed: agent.installed === true,
    available: agent.available === true,
    reason: agent.reason === null || agent.reason === undefined ? null : String(agent.reason),
    ...(typeof agent.probe_level === "string" ? { probe_level: agent.probe_level } : {}),
    ...(isPlainObject(agent.readiness) ? { readiness: agent.readiness } : {}),
    ...(agent.failure_phase !== undefined ? { failure_phase: typeof agent.failure_phase === "string" ? agent.failure_phase : null } : {}),
    ...(agent.skipped === true ? { skipped: true } : {}),
    version: typeof agent.version === "string" ? agent.version : null,
    capabilities: isPlainObject(agent.capabilities) ? agent.capabilities : null,
    auth_status: authStatus,
    auth_methods: Array.isArray(agent.auth_methods) ? agent.auth_methods.map(String) : [],
    source,
    ...(typeof agent.shim_type === "string" ? { shim_type: agent.shim_type } : {}),
    ...(typeof agent.signature === "string" ? { signature: agent.signature } : {}),
    launch: agent.launch ?? null,
    ...(isPlainObject(agent.session_preflight) ? { session_preflight: agent.session_preflight } : {}),
    error_message: typeof agent.error_message === "string" ? agent.error_message : null,
    ...(typeof agent.error_code === "string" ? { error_code: agent.error_code } : {})
  };
}

export function taskForcedCancel(record) {
  if (record.reopened_for_force_resume === true) return false;
  const turns = Array.isArray(record.turns) ? record.turns : [];
  const latest = turns.length > 0 ? turns[turns.length - 1] : null;
  if (record.forced_cancel === true) return true;
  if (latest && latest.forced_cancel === true) return true;
  if (latest && isPlainObject(latest.diagnostics) && latest.diagnostics.forced_cancel === true) return true;
  return false;
}

export function latestTurnOf(record) {
  if (!record || !Array.isArray(record.turns) || record.turns.length === 0) return null;
  if (typeof record.latest_turn_id === "string") {
    const matched = record.turns.find((turn) => turn && turn.turn_id === record.latest_turn_id);
    if (matched) return matched;
  }
  return record.turns[record.turns.length - 1];
}

export function lastTurnSummary(record) {
  const turn = latestTurnOf(record);
  if (!turn) return null;
  return {
    turn_id: turn.turn_id,
    turn_index: Number.isInteger(turn.turn_index) ? turn.turn_index : null,
    state: turn.state ?? turn.phase ?? null,
    stop_reason: turn.stop_reason ?? null,
    error: turn.error ?? null,
    diagnostics: turn.diagnostics ?? null,
    forced_cancel: turn.forced_cancel === true,
    started_at: turn.started_at ?? null,
    completed_at: turn.completed_at ?? turn.finished_at ?? null
  };
}

export function parseResultCursor(value) {
  const text = value === undefined || value === null ? "0" : String(value);
  if (!/^[0-9]+$/.test(text)) {
    throw createError(ERROR_CODES.INVALID_PARAMS, "result_cursor must be a decimal string.", {
      retryable: false,
      details: { reason: "invalid_cursor", cursor: text.slice(0, 64) }
    });
  }
  const parsed = Number(text);
  if (!Number.isSafeInteger(parsed)) {
    throw createError(ERROR_CODES.INVALID_PARAMS, "result_cursor is outside the supported integer range.", {
      retryable: false,
      details: { reason: "invalid_cursor", cursor: text.slice(0, 64) }
    });
  }
  return parsed;
}

export function parseInspectResultCursor(record, rawCursor) {
  const raw = rawCursor ?? "0";
  const separator = raw.indexOf(":");
  const prefix = raw.slice(0, separator + 1);
  const cursor = parseResultCursor(raw.slice(separator + 1));
  const turnId = prefix ? raw.slice(0, separator) : null;
  if (turnId !== null && !(Array.isArray(record.turns) && record.turns.some((item) => item.turn_id === turnId))) {
    throw createError(ERROR_CODES.INVALID_PARAMS, "Result cursor does not belong to this task.", {
      retryable: false,
      details: { reason: "invalid_cursor" }
    });
  }
  return { prefix, cursor, turnId };
}

export function terminalInline(turn, maxChars) {
  const output = typeof turn?.output_text === "string" ? turn.output_text : "";
  const chars = Array.from(output);
  const limit = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : 32000;
  const truncated = chars.length > limit;
  return {
    stop_reason: turn?.stop_reason ?? null,
    output_text: truncated ? chars.slice(0, limit).join("") : output,
    truncated,
    next_result_cursor: truncated ? String(limit) : null,
    tool_calls_summary: Array.isArray(turn?.tool_calls_summary) ? turn.tool_calls_summary : [],
    usage: turn?.usage ?? null,
    diagnostics: turn?.diagnostics ?? null,
    error: turn?.error ?? null
  };
}

export function buildInspectResult(record, args, { activeRun = null, parsed = parseInspectResultCursor(record, args.result_cursor) } = {}) {
  const { prefix, cursor, turnId } = parsed;
  const maxChars = args.max_chars ?? 32000;
  const turn = turnId
    ? record.turns.find((item) => item.turn_id === turnId)
    : latestTurnOf(record);
  if (turnId !== null && !turn) {
    throw createError(ERROR_CODES.INVALID_PARAMS, "Result cursor does not belong to this task.", {
      retryable: false,
      details: { reason: "invalid_cursor" }
    });
  }
  const state = turnId !== null && turn.turn_id !== record.latest_turn_id ? turn.state : record.lifecycle_state;
  const terminal = isTerminalLifecycleState(state);
  let text = "";
  let toolCallsSummary = [];
  let usage = null;
  let diagnostics = null;
  let error = null;
  let stopReason = null;
  if (terminal) {
    text = typeof turn?.output_text === "string" ? turn.output_text : "";
    toolCallsSummary = Array.isArray(turn?.tool_calls_summary) ? turn.tool_calls_summary : [];
    usage = turn?.usage ?? null;
    diagnostics = turn?.diagnostics ?? null;
    error = turn?.error ?? null;
    stopReason = turn?.stop_reason ?? null;
  } else if (activeRun) {
    text = activeRun.outputChunks.join("");
    toolCallsSummary = summarizeToolCalls(activeRun.events, activeRun.turnId).tool_calls;
  }
  const chars = Array.from(text);
  const start = Math.min(cursor, chars.length);
  const end = Math.min(start + maxChars, chars.length);
  return {
    final: terminal,
    turn_id: turn?.turn_id ?? null,
    state,
    stop_reason: stopReason,
    output_text: chars.slice(start, end).join(""),
    result_cursor: prefix + cursor,
    next_result_cursor: prefix + end,
    has_more: end < chars.length,
    truncated: end < chars.length,
    tool_calls_summary: toolCallsSummary,
    usage,
    diagnostics,
    error
  };
}

export function buildInspectDetail({
  record,
  args,
  timedOut,
  parsedResultCursor,
  snapshotSource,
  progress,
  pendingPermissions,
  activeRun,
  store
}) {
  const response = {
    ok: true,
    timed_out: timedOut === true,
    task: { ...toTaskSummary(record), ...progress, snapshot_source: snapshotSource },
    pending_permissions: pendingPermissions
  };
  if (args.include_events === true) {
    const afterCursor = args.after_cursor ?? 0;
    const limit = args.limit ?? 20;
    const page = store
      ? store.listEventsForRecord(record, { after_cursor: afterCursor, limit })
      : { events: [], next_cursor: afterCursor, has_more: false };
    response.events = {
      events: page.events.map((event) => ({
        cursor: event.seq,
        turn_id: event.turn_id ?? null,
        seq: event.seq,
        kind: event.type,
        replay: event.replay === true,
        late: event.late === true,
        payload: event.payload ?? {},
        created_at: event.ts
      })),
      next_cursor: page.next_cursor,
      has_more: page.has_more === true
    };
  }
  if (args.include_result !== false) {
    response.result = buildInspectResult(record, args, { activeRun, parsed: parsedResultCursor });
  }
  return response;
}
