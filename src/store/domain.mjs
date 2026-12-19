import { createHash, randomUUID } from "node:crypto";
import { isPlainObject } from "../errors.mjs";
import { EVENT_RETENTION_LIMITS } from "../limits.mjs";
import { validationError } from "./errors.mjs";

export const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
export const PROFILE_ID_PATTERN = /^[a-z][a-z0-9._-]{0,63}$/;
export const SHA256_PATTERN = /^[0-9a-f]{64}$/;
export const PROMPT_MAX_BYTES = 256 * 1024;
export const MAX_OUTCOME_LENGTH = 256;
export const MAX_REASON_LENGTH = 512;

export const TASK_STATUSES = Object.freeze([
  "created",
  "starting",
  "running",
  "cancelling",
  "completed",
  "cancelled",
  "failed",
  "interrupted",
  "unknown"
]);

export const TURN_PHASES = Object.freeze([
  "prepared",
  "dispatching",
  "dispatched",
  "completed",
  "cancelled",
  "failed",
  "interrupted",
  "unknown"
]);

export const TASK_TERMINAL_STATUSES = new Set([
  "completed",
  "cancelled",
  "failed",
  "interrupted",
  "unknown"
]);

export const TURN_TERMINAL_PHASES = new Set([
  "completed",
  "cancelled",
  "failed",
  "interrupted",
  "unknown"
]);

export const TASK_FOLLOWUP_BLOCKING_STATUSES = new Set(["starting", "running", "cancelling"]);

export const TASK_TRANSITIONS = Object.freeze({
  created: Object.freeze(["starting", "failed", "cancelling", "interrupted"]),
  starting: Object.freeze(["running", "failed", "cancelling", "interrupted", "unknown"]),
  running: Object.freeze(["completed", "cancelled", "failed", "unknown", "cancelling", "interrupted"]),
  cancelling: Object.freeze(["cancelled", "completed", "failed", "unknown", "interrupted"]),
  completed: Object.freeze(["starting"]),
  cancelled: Object.freeze(["starting"]),
  failed: Object.freeze([]),
  interrupted: Object.freeze([]),
  unknown: Object.freeze([])
});

export const TURN_TRANSITIONS = Object.freeze({
  prepared: Object.freeze(["dispatching", "failed", "cancelled", "unknown"]),
  dispatching: Object.freeze(["dispatched", "unknown"]),
  dispatched: Object.freeze(["completed", "cancelled", "failed", "unknown"]),
  completed: Object.freeze([]),
  cancelled: Object.freeze([]),
  failed: Object.freeze([]),
  interrupted: Object.freeze([]),
  unknown: Object.freeze([])
});

export const VALID_STOP_REASONS = Object.freeze(["end_turn", "max_tokens", "max_turn_requests", "refusal"]);

export const TURN_PATCH_KEYS = Object.freeze([
  "outcome",
  "stop_reason",
  "error",
  "forced_cancel",
  "prompt_delivered",
  "reason",
  "jsonrpc_request_id"
]);

export const TASK_PATCH_KEYS = Object.freeze(["last_error", "cancel_requested_at"]);

export function createIndexKey(bunnyItemId, bunnyTaskId, idempotencyKey) {
  return JSON.stringify([bunnyItemId, bunnyTaskId, idempotencyKey]);
}

export function generateTaskId() {
  return `ct_${randomUUID()}`;
}

export function generateTurnId() {
  return `trn_${randomUUID()}`;
}

export function computeRequestFingerprint({ agent_profile_id, cwd, prompt_sha256 }) {
  return createHash("sha256")
    .update(JSON.stringify([agent_profile_id, cwd, prompt_sha256]))
    .digest("hex");
}

export function cloneValue(value) {
  return value === undefined ? undefined : structuredClone(value);
}

export function isTerminalTaskStatus(status) {
  return TASK_TERMINAL_STATUSES.has(status);
}

export function isTerminalTurnPhase(phase) {
  return TURN_TERMINAL_PHASES.has(phase);
}

export function isTurnDispatchAttempted(turn) {
  return Boolean(
    turn &&
    (turn.phase === "dispatching" ||
      turn.phase === "dispatched" ||
      turn.dispatching_at !== null ||
      turn.dispatched_at !== null)
  );
}

export function isTurnRetrySafe(turn) {
  return Boolean(turn && turn.prompt_delivered === false);
}

export function turnsForTask(state, taskId) {
  return Object.values(state.turns)
    .filter((turn) => turn.task_id === taskId)
    .sort((a, b) => a.seq - b.seq);
}

export function findTurnByKey(state, taskId, idempotencyKey) {
  return Object.values(state.turns).find(
    (turn) => turn.task_id === taskId && turn.idempotency_key === idempotencyKey
  ) ?? null;
}

export function findBindingBySession(state, externalSessionId) {
  return Object.values(state.bindings).find(
    (binding) => binding.external_session_id === externalSessionId
  ) ?? null;
}

export function findInFlightTurnForSession(state, externalSessionId, { excludeTaskId = null } = {}) {
  return Object.values(state.turns).find(
    (turn) =>
      turn.external_session_id === externalSessionId &&
      !TURN_TERMINAL_PHASES.has(turn.phase) &&
      (excludeTaskId === null || turn.task_id !== excludeTaskId)
  ) ?? null;
}

export function findInFlightTurnForTask(state, taskId) {
  return turnsForTask(state, taskId).find((turn) => !TURN_TERMINAL_PHASES.has(turn.phase)) ?? null;
}

export function isTaskFollowable(state, task) {
  if (!task || task.superseded_by_task_id) return false;
  const binding = state.bindings[task.task_id];
  if (!binding) return false;
  if (task.status === "completed") return true;
  if (task.status === "cancelled") {
    const turn = task.current_turn_id ? state.turns[task.current_turn_id] : null;
    if (!turn || !TURN_TERMINAL_PHASES.has(turn.phase)) return false;
    return turn.forced_cancel === false || task.prompt_delivered === false;
  }
  return false;
}

export function classifyCreateRetry({ task, hasBinding = false, turns = [] }) {
  const attempted = turns.some((turn) => isTurnDispatchAttempted(turn));
  if (!isTerminalTaskStatus(task.status) || hasBinding || attempted) return "reuse";
  if (
    (task.status === "failed" || task.status === "cancelled") &&
    task.prompt_delivered === false &&
    !hasBinding &&
    !attempted &&
    !task.superseded_by_task_id
  ) {
    return "safe_retry";
  }
  return "not_allowed";
}

function pushError(errors, path, message) {
  errors.push({ path, message });
}

function isOpaqueString(value, maxLength) {
  return typeof value === "string" && value.length >= 1 && value.length <= maxLength && !CONTROL_CHARS.test(value);
}

function validateOpaque(errors, value, path, label, maxLength) {
  if (!isOpaqueString(value, maxLength)) {
    pushError(errors, path, `${label} must be a non-empty string of at most ${maxLength} characters without control characters`);
    return false;
  }
  return true;
}

function validateSha256(errors, value, path, label) {
  if (typeof value !== "string" || !SHA256_PATTERN.test(value)) {
    pushError(errors, path, `${label} must be a 64-character lowercase hexadecimal SHA-256 digest`);
    return false;
  }
  return true;
}

function validatePromptBytes(errors, value, path) {
  if (!Number.isInteger(value) || value < 0 || value > PROMPT_MAX_BYTES) {
    pushError(errors, path, `must be an integer between 0 and ${PROMPT_MAX_BYTES}`);
    return false;
  }
  return true;
}

function validatePromptSummary(errors, value, path) {
  if (value === undefined) return "";
  if (typeof value !== "string" || value.length > 2048 || CONTROL_CHARS.test(value)) {
    pushError(errors, path, "must be a string of at most 2048 characters without control characters");
    return "";
  }
  return value;
}

function validatePromptHashFields(errors, input) {
  validateSha256(errors, input.prompt_sha256, "$.prompt_sha256", "prompt_sha256");
  validatePromptBytes(errors, input.prompt_bytes, "$.prompt_bytes");
  return validatePromptSummary(errors, input.prompt_summary, "$.prompt_summary");
}

function validateOptionalBunnyRef(errors, input, target) {
  if (input.bunny_item_id !== undefined) {
    if (validateOpaque(errors, input.bunny_item_id, "$.bunny_item_id", "bunny_item_id", 128)) {
      target.bunny_item_id = input.bunny_item_id;
    }
  }
  if (input.bunny_task_id !== undefined) {
    if (validateOpaque(errors, input.bunny_task_id, "$.bunny_task_id", "bunny_task_id", 128)) {
      target.bunny_task_id = input.bunny_task_id;
    }
  }
}

export function validateCreateTaskInput(input) {
  if (!isPlainObject(input)) {
    throw validationError([{ path: "$", message: "must be an object" }], "Create task input must be an object.");
  }
  const errors = [];
  validateOpaque(errors, input.bunny_item_id, "$.bunny_item_id", "bunny_item_id", 128);
  validateOpaque(errors, input.bunny_task_id, "$.bunny_task_id", "bunny_task_id", 128);
  if (typeof input.agent_profile_id !== "string" || !PROFILE_ID_PATTERN.test(input.agent_profile_id)) {
    pushError(errors, "$.agent_profile_id", `must match ${PROFILE_ID_PATTERN.source}`);
  }
  if (typeof input.cwd !== "string" || input.cwd.length < 1 || input.cwd.length > 4096 || input.cwd.includes("\0") || CONTROL_CHARS.test(input.cwd)) {
    pushError(errors, "$.cwd", "must be a non-empty path string of at most 4096 characters without control characters");
  }
  validateOpaque(errors, input.idempotency_key, "$.idempotency_key", "idempotency_key", 128);
  validateSha256(errors, input.request_fingerprint, "$.request_fingerprint", "request_fingerprint");
  const promptSummary = validatePromptHashFields(errors, input);
  if (errors.length > 0) throw validationError(errors, "Create task input is invalid.");
  return {
    bunny_item_id: input.bunny_item_id,
    bunny_task_id: input.bunny_task_id,
    agent_profile_id: input.agent_profile_id,
    cwd: input.cwd,
    idempotency_key: input.idempotency_key,
    request_fingerprint: input.request_fingerprint,
    prompt_sha256: input.prompt_sha256,
    prompt_bytes: input.prompt_bytes,
    prompt_summary: promptSummary
  };
}

export function validateFollowUpInput(input) {
  if (!isPlainObject(input)) {
    throw validationError([{ path: "$", message: "must be an object" }], "Follow-up input must be an object.");
  }
  const errors = [];
  validateOpaque(errors, input.task_id, "$.task_id", "task_id", 256);
  validateOpaque(errors, input.idempotency_key, "$.idempotency_key", "idempotency_key", 128);
  const promptSummary = validatePromptHashFields(errors, input);
  const target = {};
  validateOptionalBunnyRef(errors, input, target);
  if (errors.length > 0) throw validationError(errors, "Follow-up input is invalid.");
  return {
    task_id: input.task_id,
    idempotency_key: input.idempotency_key,
    prompt_sha256: input.prompt_sha256,
    prompt_bytes: input.prompt_bytes,
    prompt_summary: promptSummary,
    bunny_item_id: target.bunny_item_id,
    bunny_task_id: target.bunny_task_id
  };
}

export function normalizeCapabilitiesSnapshot(raw, path, errors) {
  const fallback = { load_session: false, session_resume: false, prompt_capabilities: null };
  if (raw === undefined) return fallback;
  if (!isPlainObject(raw)) {
    pushError(errors, path, "must be an object");
    return fallback;
  }
  for (const key of Object.keys(raw)) {
    if (!["load_session", "session_resume", "prompt_capabilities"].includes(key)) {
      pushError(errors, `${path}.${key}`, "unknown capability snapshot field");
    }
  }
  for (const key of ["load_session", "session_resume"]) {
    if (raw[key] !== undefined && typeof raw[key] !== "boolean") {
      pushError(errors, `${path}.${key}`, "must be a boolean");
    }
  }
  if (
    raw.prompt_capabilities !== undefined &&
    raw.prompt_capabilities !== null &&
    !isPlainObject(raw.prompt_capabilities)
  ) {
    pushError(errors, `${path}.prompt_capabilities`, "must be an object or null");
  }
  return {
    load_session: raw.load_session === true,
    session_resume: raw.session_resume === true,
    prompt_capabilities: raw.prompt_capabilities === undefined || raw.prompt_capabilities === null
      ? null
      : cloneValue(raw.prompt_capabilities)
  };
}

export function validateBindSessionInput(input) {
  if (!isPlainObject(input)) {
    throw validationError([{ path: "$", message: "must be an object" }], "Bind session input must be an object.");
  }
  const errors = [];
  validateOpaque(errors, input.task_id, "$.task_id", "task_id", 256);
  validateOpaque(errors, input.external_session_id, "$.external_session_id", "external_session_id", 1024);
  if (
    input.agent_profile_id !== undefined &&
    (typeof input.agent_profile_id !== "string" || !PROFILE_ID_PATTERN.test(input.agent_profile_id))
  ) {
    pushError(errors, "$.agent_profile_id", `must match ${PROFILE_ID_PATTERN.source}`);
  }
  if (
    input.cwd !== undefined &&
    (typeof input.cwd !== "string" || input.cwd.length < 1 || input.cwd.length > 4096 || input.cwd.includes("\0"))
  ) {
    pushError(errors, "$.cwd", "must be a non-empty path string of at most 4096 characters without control characters");
  }
  if (input.protocol_version !== undefined && input.protocol_version !== 1) {
    pushError(errors, "$.protocol_version", "must equal 1; ACP v2 and other versions are not supported by v1 storage");
  }
  if (input.agent_info !== undefined && input.agent_info !== null && !isPlainObject(input.agent_info)) {
    pushError(errors, "$.agent_info", "must be an object or null");
  }
  const capabilities = normalizeCapabilitiesSnapshot(input.capabilities_snapshot, "$.capabilities_snapshot", errors);
  if (errors.length > 0) throw validationError(errors, "Bind session input is invalid.");
  return {
    task_id: input.task_id,
    external_session_id: input.external_session_id,
    agent_profile_id: input.agent_profile_id,
    cwd: input.cwd,
    agent_info: input.agent_info === undefined || input.agent_info === null ? null : cloneValue(input.agent_info),
    capabilities_snapshot: capabilities
  };
}

export function normalizeErrorObject(raw, path, errors, { allowNull = true } = {}) {
  if (raw === undefined || raw === null) {
    if (!allowNull) pushError(errors, path, "is required");
    return null;
  }
  if (!isPlainObject(raw)) {
    pushError(errors, path, "must be an error object or null");
    return null;
  }
  const local = [];
  if (typeof raw.code !== "string" || raw.code.trim() === "") {
    pushError(local, `${path}.code`, "must be a non-empty string");
  }
  if (typeof raw.message !== "string" || raw.message.trim() === "") {
    pushError(local, `${path}.message`, "must be a non-empty string");
  }
  if (raw.retryable !== undefined && typeof raw.retryable !== "boolean") {
    pushError(local, `${path}.retryable`, "must be a boolean");
  }
  if (raw.details !== undefined && !isPlainObject(raw.details)) {
    pushError(local, `${path}.details`, "must be an object");
  }
  errors.push(...local);
  if (local.length > 0) return null;
  return {
    code: raw.code,
    message: raw.message,
    retryable: raw.retryable === true,
    details: raw.details === undefined ? {} : cloneValue(raw.details)
  };
}

export function validateIsoTimestamp(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

export function validatePatchKeys(patch, allowedKeys, errors, path = "$.patch") {
  if (patch === undefined) return {};
  if (!isPlainObject(patch)) {
    pushError(errors, path, "must be an object");
    return {};
  }
  for (const key of Object.keys(patch)) {
    if (!allowedKeys.includes(key)) pushError(errors, `${path}.${key}`, "is not a supported patch field");
  }
  return patch;
}

export function validateTaskTransitionInput(input) {
  if (!isPlainObject(input)) {
    throw validationError([{ path: "$", message: "must be an object" }], "Task transition input must be an object.");
  }
  const errors = [];
  validateOpaque(errors, input.task_id, "$.task_id", "task_id", 256);
  if (!TASK_STATUSES.includes(input.to)) {
    pushError(errors, "$.to", `must be one of ${TASK_STATUSES.join(", ")}`);
  }
  const patch = validatePatchKeys(input.patch, TASK_PATCH_KEYS, errors);
  let lastError = null;
  let hasLastError = false;
  if (patch.last_error !== undefined) {
    hasLastError = true;
    lastError = normalizeErrorObject(patch.last_error, "$.patch.last_error", errors, { allowNull: true });
  }
  let cancelRequestedAt = null;
  let hasCancelRequestedAt = false;
  if (patch.cancel_requested_at !== undefined) {
    if (patch.cancel_requested_at !== null && !validateIsoTimestamp(patch.cancel_requested_at)) {
      pushError(errors, "$.patch.cancel_requested_at", "must be an ISO-8601 timestamp or null");
    } else {
      hasCancelRequestedAt = true;
      cancelRequestedAt = patch.cancel_requested_at;
    }
  }
  if (errors.length > 0) throw validationError(errors, "Task transition input is invalid.");
  return {
    task_id: input.task_id,
    to: input.to,
    hasLastError,
    lastError,
    hasCancelRequestedAt,
    cancelRequestedAt
  };
}

export function validateTurnTransitionInput(input) {
  if (!isPlainObject(input)) {
    throw validationError([{ path: "$", message: "must be an object" }], "Turn transition input must be an object.");
  }
  const errors = [];
  validateOpaque(errors, input.turn_id, "$.turn_id", "turn_id", 256);
  if (input.task_id !== undefined) validateOpaque(errors, input.task_id, "$.task_id", "task_id", 256);
  if (!TURN_PHASES.includes(input.to)) {
    pushError(errors, "$.to", `must be one of ${TURN_PHASES.join(", ")}`);
  }
  const patch = validatePatchKeys(input.patch, TURN_PATCH_KEYS, errors);
  if (
    patch.outcome !== undefined &&
    patch.outcome !== null &&
    (typeof patch.outcome !== "string" || patch.outcome.length > MAX_OUTCOME_LENGTH || CONTROL_CHARS.test(patch.outcome))
  ) {
    pushError(errors, "$.patch.outcome", `must be a string of at most ${MAX_OUTCOME_LENGTH} characters without control characters or null`);
  }
  if (patch.stop_reason !== undefined && patch.stop_reason !== null && typeof patch.stop_reason !== "string") {
    pushError(errors, "$.patch.stop_reason", "must be a string or null");
  }
  if (
    patch.jsonrpc_request_id !== undefined &&
    patch.jsonrpc_request_id !== null &&
    typeof patch.jsonrpc_request_id !== "string" &&
    typeof patch.jsonrpc_request_id !== "number"
  ) {
    pushError(errors, "$.patch.jsonrpc_request_id", "must be a string, number or null");
  }
  if (patch.reason !== undefined && patch.reason !== null && (typeof patch.reason !== "string" || patch.reason.length > 512 || CONTROL_CHARS.test(patch.reason))) {
    pushError(errors, "$.patch.reason", "must be a string of at most 512 characters without control characters or null");
  }
  if (
    patch.prompt_delivered !== undefined &&
    patch.prompt_delivered !== false &&
    patch.prompt_delivered !== true &&
    patch.prompt_delivered !== "unknown"
  ) {
    pushError(errors, "$.patch.prompt_delivered", 'must be false, true or "unknown"');
  }
  if (patch.forced_cancel !== undefined && patch.forced_cancel !== null && typeof patch.forced_cancel !== "boolean") {
    pushError(errors, "$.patch.forced_cancel", "must be a boolean or null");
  }
  let errorObject = null;
  if (patch.error !== undefined) {
    errorObject = normalizeErrorObject(patch.error, "$.patch.error", errors, { allowNull: true });
  }
  if (errors.length > 0) throw validationError(errors, "Turn transition input is invalid.");
  return {
    task_id: input.task_id,
    turn_id: input.turn_id,
    to: input.to,
    patch,
    errorObject
  };
}

export function validateRetentionPolicyPatch(patch) {
  if (!isPlainObject(patch)) {
    throw validationError([{ path: "$", message: "must be an object" }], "Retention policy patch must be an object.");
  }
  const errors = [];
  const normalized = {};
  const integerRange = (key, min, max, nullable = false) => {
    if (patch[key] === undefined) return;
    const value = patch[key];
    if (nullable && value === null) {
      normalized[key] = null;
      return;
    }
    if (!Number.isInteger(value) || value < min || value > max) {
      pushError(errors, `$.${key}`, `must be an integer between ${min} and ${max}${nullable ? " or null" : ""}`);
      return;
    }
    normalized[key] = value;
  };
  for (const key of Object.keys(patch)) {
    if (!["max_events_per_task", "max_event_bytes", "superseded_task_retention_ms", "result_retention_ms"].includes(key)) {
      pushError(errors, `$.${key}`, "is not a supported retention policy field");
    }
  }
  integerRange(
    "max_events_per_task",
    EVENT_RETENTION_LIMITS.max_events_per_task.min,
    EVENT_RETENTION_LIMITS.max_events_per_task.max,
    false
  );
  integerRange(
    "max_event_bytes",
    EVENT_RETENTION_LIMITS.max_event_bytes.min,
    EVENT_RETENTION_LIMITS.max_event_bytes.max,
    false
  );
  integerRange("superseded_task_retention_ms", 0, Number.MAX_SAFE_INTEGER, true);
  integerRange("result_retention_ms", 0, Number.MAX_SAFE_INTEGER, true);
  if (errors.length > 0) throw validationError(errors, "Retention policy is invalid.");
  return normalized;
}


function resultTaskStatus(task) {
  if (typeof task === "string") return task;
  return task && typeof task === "object" ? task.status ?? null : null;
}

export function evaluateTurnResult(task, turn, result) {
  const conflict = (reason) => ({ ok: false, reason });
  const ok = (status, promptDelivered, forcedCancel, stopReason, error) => ({
    ok: true,
    normalized: {
      status,
      prompt_delivered: promptDelivered,
      forced_cancel: forcedCancel,
      stop_reason: stopReason,
      error: error ?? null
    }
  });
  if (!isPlainObject(result) || !TASK_TERMINAL_STATUSES.has(result.status)) {
    return conflict("invalid_result_status");
  }
  if (result.task_id !== undefined && typeof result.task_id !== "string") return conflict("invalid_result_task_id");
  if (result.turn_id !== undefined && typeof result.turn_id !== "string") return conflict("invalid_result_turn_id");
  if (result.prompt_delivered !== undefined && ![false, true, "unknown"].includes(result.prompt_delivered)) {
    return conflict("invalid_result_prompt_delivered");
  }
  if (result.forced_cancel !== undefined && result.forced_cancel !== null && typeof result.forced_cancel !== "boolean") {
    return conflict("invalid_result_forced_cancel");
  }
  if (result.stop_reason !== undefined && result.stop_reason !== null && typeof result.stop_reason !== "string") {
    return conflict("invalid_result_stop_reason");
  }
  if (
    result.outcome !== undefined &&
    result.outcome !== null &&
    (typeof result.outcome !== "string" || result.outcome.length > MAX_OUTCOME_LENGTH || CONTROL_CHARS.test(result.outcome))
  ) {
    return conflict("invalid_result_outcome");
  }
  if (
    result.reason !== undefined &&
    result.reason !== null &&
    (typeof result.reason !== "string" || result.reason.length > MAX_REASON_LENGTH || CONTROL_CHARS.test(result.reason))
  ) {
    return conflict("invalid_result_reason");
  }
  let normalizedError = null;
  const hasError = result.error !== undefined && result.error !== null;
  if (hasError) {
    const errorErrors = [];
    normalizedError = normalizeErrorObject(result.error, "$.result.error", errorErrors, { allowNull: false });
    if (errorErrors.length > 0 || normalizedError === null) return conflict("invalid_result_error");
  }

  const status = result.status;
  const phase = turn.phase;
  const taskStatus = resultTaskStatus(task);

  if (TURN_TERMINAL_PHASES.has(phase)) {
    if (phase !== status) return conflict("turn_terminal_status_mismatch");
    if (taskStatus !== phase) return conflict("task_status_terminal_mismatch");
    if (result.prompt_delivered !== undefined && result.prompt_delivered !== turn.prompt_delivered) {
      return conflict("result_prompt_delivered_mismatch");
    }
    if (result.forced_cancel !== undefined && (result.forced_cancel ?? null) !== (turn.forced_cancel ?? null)) {
      return conflict("result_forced_cancel_mismatch");
    }
    if (result.stop_reason !== undefined && (result.stop_reason ?? null) !== (turn.stop_reason ?? null)) {
      return conflict("result_stop_reason_mismatch");
    }
    return ok(
      status,
      turn.prompt_delivered,
      turn.forced_cancel ?? null,
      turn.stop_reason ?? null,
      hasError ? normalizedError : (turn.error ? structuredClone(turn.error) : null)
    );
  }

  if (phase === "prepared") {
    if (status === "failed") {
      if (!["created", "starting"].includes(taskStatus)) {
        return conflict("prepared_failed_incompatible_with_task_status");
      }
      if (!hasError) return conflict("failed_result_requires_error");
      if (result.prompt_delivered !== undefined && result.prompt_delivered !== false) {
        return conflict("prepared_turn_cannot_report_prompt_delivered");
      }
      if (result.forced_cancel !== undefined && result.forced_cancel !== null) return conflict("result_forced_cancel_mismatch");
      if (result.stop_reason !== undefined && result.stop_reason !== null) return conflict("result_stop_reason_mismatch");
      return ok("failed", false, null, null, normalizedError);
    }
    if (status === "cancelled") {
      if (taskStatus !== "cancelling") return conflict("prepared_cancelled_requires_cancelling_task");
      if (result.forced_cancel !== true) return conflict("pre_dispatch_cancel_result_requires_forced_cancel");
      if (result.prompt_delivered !== undefined && result.prompt_delivered !== false) {
        return conflict("prepared_turn_cannot_report_prompt_delivered");
      }
      if (result.stop_reason !== undefined && result.stop_reason !== null) return conflict("result_stop_reason_mismatch");
      return ok("cancelled", false, true, null, normalizedError);
    }
    if (status === "unknown") {
      if (taskStatus !== "cancelling") return conflict("prepared_unknown_requires_cancelling_task");
      if (result.prompt_delivered !== undefined && result.prompt_delivered !== "unknown") {
        return conflict("prepared_unknown_requires_unknown_prompt_delivery");
      }
      if (result.forced_cancel !== undefined && result.forced_cancel !== null) return conflict("result_forced_cancel_mismatch");
      if (result.stop_reason !== undefined && result.stop_reason !== null) return conflict("result_stop_reason_mismatch");
      return ok("unknown", "unknown", null, null, normalizedError);
    }
    return conflict("result_status_incompatible_with_prepared_turn");
  }

  if (phase === "dispatching") {
    if (!["starting", "running", "cancelling"].includes(taskStatus)) {
      return conflict("dispatching_result_incompatible_with_task_status");
    }
    if (status !== "unknown" && status !== "interrupted") {
      return conflict("result_status_incompatible_with_dispatching_turn");
    }
    if (result.prompt_delivered !== undefined && result.prompt_delivered !== "unknown") {
      return conflict("dispatching_turn_requires_unknown_prompt_delivery");
    }
    if (result.forced_cancel !== undefined && result.forced_cancel !== null) return conflict("result_forced_cancel_mismatch");
    if (result.stop_reason !== undefined && result.stop_reason !== null) return conflict("result_stop_reason_mismatch");
    return ok(status, "unknown", null, null, normalizedError);
  }

  if (phase === "dispatched") {
    if (!["running", "cancelling"].includes(taskStatus)) {
      return conflict("dispatched_result_incompatible_with_task_status");
    }
    if (status === "completed") {
      if (!VALID_STOP_REASONS.includes(result.stop_reason)) return conflict("completed_result_requires_valid_stop_reason");
      if (result.prompt_delivered !== undefined && result.prompt_delivered !== true) {
        return conflict("dispatched_turn_completed_requires_prompt_delivered_true");
      }
      if (result.forced_cancel !== undefined && result.forced_cancel !== null) return conflict("result_forced_cancel_mismatch");
      if (hasError) return conflict("completed_result_must_not_have_error");
      return ok("completed", true, null, result.stop_reason, null);
    }
    if (status === "cancelled") {
      if (typeof result.forced_cancel !== "boolean") return conflict("cancelled_result_requires_forced_cancel");
      if (result.forced_cancel === false) {
        if (result.prompt_delivered !== undefined && result.prompt_delivered !== true) {
          return conflict("confirmed_cancel_requires_prompt_delivered_true");
        }
        if (result.stop_reason !== "cancelled") return conflict("confirmed_cancel_requires_cancelled_stop_reason");
        return ok("cancelled", true, false, "cancelled", normalizedError);
      }
      if (taskStatus !== "cancelling") return conflict("dispatched_forced_cancel_requires_cancelling_task");
      if (result.prompt_delivered !== undefined && result.prompt_delivered !== "unknown") {
        return conflict("forced_cancel_requires_unknown_prompt_delivery");
      }
      if (result.stop_reason !== undefined && result.stop_reason !== null) return conflict("result_stop_reason_mismatch");
      return ok("cancelled", "unknown", true, null, normalizedError);
    }
    if (status === "failed") {
      if (!hasError) return conflict("failed_result_requires_error");
      if (result.prompt_delivered !== undefined && result.prompt_delivered !== true) {
        return conflict("dispatched_failure_requires_prompt_delivered_true");
      }
      if (result.forced_cancel !== undefined && result.forced_cancel !== null) return conflict("result_forced_cancel_mismatch");
      if (result.stop_reason !== undefined && result.stop_reason !== null) return conflict("result_stop_reason_mismatch");
      return ok("failed", true, null, null, normalizedError);
    }
    if (status === "unknown" || status === "interrupted") {
      if (result.prompt_delivered !== undefined && result.prompt_delivered !== "unknown") {
        return conflict("dispatched_uncertain_result_requires_unknown_prompt_delivery");
      }
      if (result.forced_cancel !== undefined && result.forced_cancel !== null) return conflict("result_forced_cancel_mismatch");
      if (result.stop_reason !== undefined && result.stop_reason !== null) return conflict("result_stop_reason_mismatch");
      return ok(status, "unknown", null, null, normalizedError);
    }
    return conflict("result_status_incompatible_with_dispatched_turn");
  }

  return conflict("turn_phase_not_recoverable");
}
