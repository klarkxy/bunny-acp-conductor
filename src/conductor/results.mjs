import { Buffer } from "node:buffer";
import { isPlainObject } from "../errors.mjs";
import { redactText } from "../log.mjs";
import { truncateTextBytes } from "../acp/text.mjs";
import { redactStructuredValue } from "./events.mjs";

export const RESULT_OUTPUT_MAX_CHARS = 1_000_000;
export const RESULT_TOOL_CALLS_MAX = 500;
export const TRANSCRIPT_ITEM_MAX_CHARS = 2048;

export const DIAGNOSTIC_PHASES = Object.freeze([
  "spawn",
  "initialize",
  "session_new",
  "session_resume",
  "session_load",
  "prompt_validate",
  "prompt_dispatch",
  "turn_running",
  "cancel",
  "restart_recovery"
]);

const DIAGNOSTIC_PHASE_SET = new Set(DIAGNOSTIC_PHASES);
const MESSAGE_EVENT_TYPES = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "user_message_chunk",
  "session_message",
  "session_message_chunk",
  "subagent_update",
  "compaction_summary_chunk"
]);
const USER_EVENT_TYPES = new Set(["user_message_chunk"]);
const AGENT_EVENT_TYPES = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "session_message",
  "session_message_chunk",
  "subagent_update",
  "compaction_summary_chunk"
]);
const TOOL_EVENT_TYPES = new Set(["tool_call", "tool_call_update"]);

function charsOf(value) {
  return Array.from(value);
}

function clipChars(value, maxChars) {
  const chars = charsOf(value);
  if (chars.length <= maxChars) return { text: value, truncated: false };
  return { text: chars.slice(0, maxChars).join(""), truncated: true };
}

function safeJson(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function extractTextFromContent(content) {
  if (!isPlainObject(content)) return null;
  if (content.type === "text" && typeof content.text === "string") return content.text;
  return null;
}

export function extractEventText(payload) {
  if (!isPlainObject(payload)) return null;
  const direct = extractTextFromContent(payload.content);
  if (direct !== null) return direct;
  if (Array.isArray(payload.content)) {
    const parts = [];
    for (const block of payload.content) {
      const text = extractTextFromContent(block);
      if (text !== null) parts.push(text);
    }
    if (parts.length > 0) return parts.join("");
  }
  if (typeof payload.text === "string") return payload.text;
  return null;
}

function isCurrentTurnEvent(event, turnId) {
  return Boolean(
    event &&
    event.turn_id === turnId &&
    event.replay !== true &&
    event.late !== true
  );
}

export function summarizeToolCalls(events, turnId, { secrets = [], maxToolCalls = RESULT_TOOL_CALLS_MAX } = {}) {
  const byId = new Map();
  for (const event of Array.isArray(events) ? events : []) {
    if (!TOOL_EVENT_TYPES.has(event?.type) || !isCurrentTurnEvent(event, turnId)) continue;
    if (!isPlainObject(event.payload)) continue;
    const toolCallId = event.payload.toolCallId;
    if (typeof toolCallId !== "string" || toolCallId.length === 0) continue;
    let entry = byId.get(toolCallId);
    if (!entry) {
      entry = {
        tool_call_id: toolCallId,
        name: null,
        kind: null,
        status: null,
        title: null,
        locations: null,
        output_summary: null
      };
      byId.set(toolCallId, entry);
    }
    if (typeof event.payload.kind === "string") entry.kind = event.payload.kind;
    if (typeof event.payload.status === "string") entry.status = event.payload.status;
    if (typeof event.payload.title === "string") entry.title = redactText(event.payload.title, secrets);
    if (Array.isArray(event.payload.locations)) {
      entry.locations = event.payload.locations.map((location) => {
        if (!isPlainObject(location)) return null;
        const copy = {};
        if (typeof location.path === "string") copy.path = redactText(location.path, secrets);
        if (Number.isInteger(location.line)) copy.line = location.line;
        return Object.keys(copy).length > 0 ? copy : null;
      }).filter(Boolean);
    }
    if (typeof event.payload.output_summary === "string") {
      entry.output_summary = redactText(event.payload.output_summary, secrets);
    }
    entry.name = entry.title ?? entry.kind ?? null;
  }
  const all = [...byId.values()];
  const truncated = all.length > maxToolCalls;
  return {
    tool_calls: all.slice(0, maxToolCalls),
    tool_calls_truncated: truncated
  };
}

function latestUsage(events, turnId, secrets) {
  let usage = null;
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.type !== "usage_update" || !isCurrentTurnEvent(event, turnId)) continue;
    if (isPlainObject(event.payload)) usage = redactStructuredValue(event.payload, secrets);
  }
  return usage;
}

export function findLatestCancelDiagnostics(events, turnId) {
  let latest = null;
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.type !== "cancel_diagnostics" || !isPlainObject(event.payload)) continue;
    const payload = event.payload;
    if (event.turn_id !== turnId && payload.turn_id !== turnId) continue;
    if (!latest || (event.seq ?? 0) > (latest.seq ?? 0)) latest = event;
  }
  return latest ? latest.payload : null;
}

function resolveDiagnosticPhase(turn, error, cancelDiagnostics = null) {
  const status = turn.phase;
  const reason = typeof turn.reason === "string" ? turn.reason : null;
  const details = isPlainObject(error?.details) ? error.details : {};
  const rawPhase = typeof details.phase === "string" ? details.phase : null;
  if (reason === "conductor_restarted_before_dispatch" ||
      reason === "conductor_restarted_during_dispatch" ||
      reason === "conductor_restarted_while_running" ||
      reason === "conductor_restarted_during_cancel" ||
      reason === "conductor_restarted_without_turn") {
    return "restart_recovery";
  }
  if (reason === "prompt_dispatch_unknown") return "prompt_dispatch";
  if (cancelDiagnostics && status !== "completed") return "cancel";
  if (reason === "prompt_response_unknown") return "turn_running";
  if (rawPhase && DIAGNOSTIC_PHASE_SET.has(rawPhase)) return rawPhase;
  if (rawPhase === "process" || rawPhase === "process_exited") {
    if (status === "dispatching") return "prompt_dispatch";
    return status === "unknown" || status === "interrupted" ? "turn_running" : "initialize";
  }
  if (status === "completed") return null;
  if (status === "failed" || status === "unknown" || status === "cancelled") {
    if (reason && /^cancel/.test(reason)) return "cancel";
    const code = error?.code;
    if (code === "spawn_failed" || code === "agent_unavailable") return "spawn";
    if (code === "handshake_failed" || code === "protocol_version_unsupported") return "initialize";
    if (code === "session_setup_failed") return "session_new";
    if (code === "session_unresumable") {
      return details.phase === "session_load" ? "session_load" : "session_resume";
    }
    if (code === "conductor_state_incomplete") return "restart_recovery";
    if (code === "request_timeout") return typeof details.phase === "string" && DIAGNOSTIC_PHASE_SET.has(details.phase)
      ? details.phase
      : "prompt_dispatch";
    if (status === "cancelled") return "cancel";
    if (turn.prompt_delivered === true) return "turn_running";
  }
  if (status === "interrupted") return "restart_recovery";
  if (error && turn.phase === "prepared") return "prompt_validate";
  return status === "completed" ? null : "turn_running";
}

function resolveErrorClass(turn, error) {
  if (typeof error?.code === "string" && error.code.length > 0) return error.code;
  if (turn.phase === "completed") return null;
  if (typeof turn.reason === "string" && turn.reason.length > 0) return turn.reason;
  if (turn.phase === "cancelled") return "cancelled";
  return turn.phase;
}

function normalizeStderrSummary(raw, secrets) {
  if (raw === null || raw === undefined) return null;
  let summary;
  if (typeof raw === "string") {
    summary = { text: raw, max_bytes: 16384, truncated: false };
  } else if (isPlainObject(raw)) {
    if (typeof raw.text !== "string") return null;
    summary = {
      text: raw.text,
      bytes: Number.isInteger(raw.bytes) ? raw.bytes : undefined,
      max_bytes: Number.isInteger(raw.max_bytes) && raw.max_bytes > 0 ? raw.max_bytes : 16384,
      retained_bytes: Number.isInteger(raw.retained_bytes) ? raw.retained_bytes : undefined,
      total_bytes: Number.isInteger(raw.total_bytes) ? raw.total_bytes : undefined,
      truncated: raw.truncated === true
    };
  } else {
    return null;
  }
  const redacted = redactText(summary.text, secrets);
  const text = truncateTextBytes(redacted, summary.max_bytes);
  const truncated = summary.truncated === true || text.length < redacted.length;
  const result = {
    text,
    bytes: Buffer.byteLength(text, "utf8"),
    max_bytes: summary.max_bytes,
    truncated
  };
  if (summary.retained_bytes !== undefined) result.retained_bytes = summary.retained_bytes;
  if (summary.total_bytes !== undefined) result.total_bytes = summary.total_bytes;
  return result;
}

function firstInteger(...values) {
  for (const value of values) {
    if (Number.isInteger(value)) return value;
  }
  return null;
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

function summarizeCancelDiagnostics(cancel, cancelTermination, termination, secrets) {
  if (!isPlainObject(cancel)) return null;
  const redactMaybe = (value) => (typeof value === "string" ? redactText(value, secrets) : null);
  return {
    outcome: redactMaybe(cancel.outcome),
    forced_cancel: typeof cancel.forced_cancel === "boolean" ? cancel.forced_cancel : null,
    prompt_delivered: [false, true, "unknown"].includes(cancel.prompt_delivered) ? cancel.prompt_delivered : null,
    reason: redactMaybe(cancel.reason),
    grace_ms: Number.isInteger(cancel.grace_ms) ? cancel.grace_ms : null,
    termination: isPlainObject(cancelTermination) || isPlainObject(termination)
      ? {
          confirmed: (cancelTermination ?? termination).confirmed !== false,
          method: redactMaybe((cancelTermination ?? termination).method),
          pid: Number.isInteger((cancelTermination ?? termination).pid) ? (cancelTermination ?? termination).pid : null,
          exit_code: firstInteger(cancelTermination?.exit_code, termination?.exit_code),
          signal: firstString(cancelTermination?.signal, termination?.signal),
          process_alive: (cancelTermination ?? termination).process_alive === true,
          taskkill_code: firstInteger(cancelTermination?.taskkill_code, termination?.taskkill_code),
          signal_sent: firstString(cancelTermination?.signal_sent, termination?.signal_sent)
        }
      : null
  };
}

export function buildResultDiagnostics({ turn, snapshot = null, secrets = [], cancelDiagnostics = null } = {}) {
  const error = isPlainObject(turn?.error) ? turn.error : null;
  const details = isPlainObject(error?.details) ? error.details : {};
  const snap = isPlainObject(snapshot) ? snapshot : {};
  const cancel = isPlainObject(cancelDiagnostics) ? cancelDiagnostics : null;
  const cancelTermination = isPlainObject(cancel?.forced_termination) ? cancel.forced_termination : null;
  const errorTermination = isPlainObject(details.forced_termination) ? details.forced_termination : null;
  const status = turn?.phase ?? null;
  const uncertain = status === "unknown" || status === "interrupted";
  const promptDelivered = turn?.prompt_delivered ?? "unknown";
  const exitCode = firstInteger(
    cancelTermination?.exit_code,
    errorTermination?.exit_code,
    snap.exit_code,
    details.exit_code
  );
  const signal = firstString(
    cancelTermination?.signal,
    errorTermination?.signal,
    snap.signal,
    details.signal
  );
  const stderrRaw = cancelTermination?.stderr_summary ?? errorTermination?.stderr_summary ?? snap.stderr_summary ?? snap.stderr ?? details.stderr_summary;
  const stderrSummary = normalizeStderrSummary(stderrRaw, secrets);
  const hasAcpError = Number.isInteger(details.jsonrpc_code) || typeof details.agent_message === "string";
  const errorMessage = typeof error?.message === "string" ? redactText(error.message, secrets) : null;
  return {
    phase: resolveDiagnosticPhase(turn, error, cancel),
    error_class: resolveErrorClass(turn, error),
    error_code: error?.code ?? null,
    error_message: errorMessage,
    retry_safe: promptDelivered === false,
    prompt_delivered: promptDelivered,
    uncertain,
    reason: turn?.reason ?? null,
    forced_cancel: turn?.forced_cancel ?? null,
    exit_code: exitCode,
    signal,
    stderr_summary: stderrSummary,
    cancel_diagnostics: summarizeCancelDiagnostics(cancel, cancelTermination, errorTermination, secrets),
    acp_error: hasAcpError
      ? {
          jsonrpc_code: Number.isInteger(details.jsonrpc_code) ? details.jsonrpc_code : null,
          method: typeof details.method === "string" ? details.method : null,
          agent_message: typeof details.agent_message === "string"
            ? redactText(details.agent_message, secrets)
            : null,
          reason: typeof details.reason === "string" ? details.reason : null
        }
      : null
  };
}

export function assembleTurnResult({
  task,
  turn,
  events = [],
  snapshot = null,
  secrets = [],
  finalizedAt,
  maxOutputChars = RESULT_OUTPUT_MAX_CHARS
} = {}) {
  const turnId = turn.turn_id;
  const chunks = [];
  let collectedChars = 0;
  let outputTruncated = false;
  const collectLimit = Math.max(1, maxOutputChars) + 4096;
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.type !== "agent_message_chunk" || !isCurrentTurnEvent(event, turnId)) continue;
    if (event.truncated === true) outputTruncated = true;
    const text = extractEventText(event.payload);
    if (text === null || text.length === 0) continue;
    const chars = charsOf(text);
    if (collectedChars + chars.length > collectLimit) {
      const remaining = Math.max(0, collectLimit - collectedChars);
      if (remaining > 0) chunks.push(chars.slice(0, remaining).join(""));
      collectedChars = collectLimit;
      outputTruncated = true;
      break;
    }
    chunks.push(text);
    collectedChars += chars.length;
  }
  const joined = chunks.join("");
  const redacted = redactText(joined, secrets);
  const clipped = clipChars(redacted, maxOutputChars);
  if (clipped.truncated) outputTruncated = true;
  const outputText = clipped.text;

  const toolSummary = summarizeToolCalls(events, turnId, { secrets });
  const usage = latestUsage(events, turnId, secrets);
  const cancelDiagnostics = findLatestCancelDiagnostics(events, turnId);
  const finishedAt = typeof turn.finished_at === "string" ? turn.finished_at : finalizedAt;
  let durationMs = null;
  if (typeof turn.started_at === "string" && typeof finishedAt === "string") {
    const started = Date.parse(turn.started_at);
    const finished = Date.parse(finishedAt);
    if (Number.isFinite(started) && Number.isFinite(finished) && finished >= started) {
      durationMs = finished - started;
    }
  }
  const status = turn.phase;
  const error = isPlainObject(turn.error)
    ? redactStructuredValue(turn.error, secrets)
    : null;
  return {
    task_id: task.task_id,
    turn_id: turn.turn_id,
    status,
    outcome: status,
    stop_reason: turn.stop_reason ?? null,
    prompt_delivered: turn.prompt_delivered,
    forced_cancel: turn.forced_cancel ?? null,
    reason: turn.reason ?? null,
    output_text: outputText,
    output_chars: charsOf(outputText).length,
    output_truncated: outputTruncated,
    tool_calls: toolSummary.tool_calls,
    tool_calls_truncated: toolSummary.tool_calls_truncated,
    usage,
    duration_ms: durationMs,
    started_at: turn.started_at ?? null,
    finished_at: finishedAt ?? null,
    finalized_at: finalizedAt,
    diagnostics: buildResultDiagnostics({ turn, snapshot, secrets, cancelDiagnostics }),
    error
  };
}

export function transcriptRoleFor(type) {
  if (USER_EVENT_TYPES.has(type)) return "user";
  if (AGENT_EVENT_TYPES.has(type)) return "agent";
  if (TOOL_EVENT_TYPES.has(type)) return "tool";
  return "system";
}

export function buildTranscriptItem(event, { secrets = [], maxChars = TRANSCRIPT_ITEM_MAX_CHARS } = {}) {
  const payload = redactStructuredValue(event?.payload ?? null, secrets);
  let truncated = event?.truncated === true;
  let text = null;
  if (MESSAGE_EVENT_TYPES.has(event?.type)) {
    const candidate = extractEventText(payload);
    if (candidate !== null) {
      const clipped = clipChars(redactText(candidate, secrets), maxChars);
      text = clipped.text;
      if (clipped.truncated) truncated = true;
    }
  }
  let itemPayload = payload;
  const serialized = safeJson(payload);
  if (typeof serialized === "string" && serialized.length > maxChars) {
    const preview = clipChars(redactText(serialized, secrets), maxChars).text;
    itemPayload = { truncated: true, preview };
    truncated = true;
  }
  return {
    seq: event.seq,
    ts: event.ts,
    turn_id: event.turn_id ?? null,
    type: event.type,
    role: transcriptRoleFor(event.type),
    replay: event.replay === true,
    late: event.late === true,
    truncated,
    unknown: event.unknown === true,
    text,
    payload: itemPayload
  };
}

export function buildTranscriptPrompt(request, { secrets = [] } = {}) {
  if (!isPlainObject(request)) return null;
  const promptBlocks = Array.isArray(request.prompt)
    ? request.prompt.map((block) => {
        if (!isPlainObject(block) || typeof block.text !== "string") return block;
        return { ...block, text: redactText(block.text, secrets) };
      })
    : null;
  return {
    turn_id: request.turn_id ?? null,
    seq: request.seq ?? null,
    prompt_summary: typeof request.prompt_summary === "string"
      ? redactText(request.prompt_summary, secrets)
      : null,
    prompt_sha256: request.prompt_sha256 ?? null,
    prompt_bytes: request.prompt_bytes ?? null,
    truncated: request.truncated === true,
    prompt: promptBlocks
  };
}
