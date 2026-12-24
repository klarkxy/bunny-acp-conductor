export const ERROR_CODES = Object.freeze({
  INVALID_PARAMS: "invalid_params",
  PROFILE_NOT_FOUND: "profile_not_found",
  CWD_NOT_ALLOWED: "cwd_not_allowed",
  UNSUPPORTED_CONTENT_BLOCK: "unsupported_content_block",
  PROMPT_TOO_LARGE: "prompt_too_large",
  IDEMPOTENCY_CONFLICT: "idempotency_conflict",
  TURN_IN_PROGRESS: "turn_in_progress",
  PROFILE_CONCURRENCY_LIMIT: "profile_concurrency_limit",
  TASK_NOT_FOUND: "task_not_found",
  TASK_MAPPING_MISMATCH: "task_mapping_mismatch",
  TASK_NOT_FOLLOWABLE: "task_not_followable",
  TASK_UNCERTAIN: "task_uncertain",
  SESSION_UNRESUMABLE: "session_unresumable",
  AGENT_UNAVAILABLE: "agent_unavailable",
  SPAWN_FAILED: "spawn_failed",
  PROTOCOL_VERSION_UNSUPPORTED: "protocol_version_unsupported",
  AUTH_REQUIRED: "auth_required",
  HANDSHAKE_FAILED: "handshake_failed",
  SESSION_SETUP_FAILED: "session_setup_failed",
  AGENT_ERROR: "agent_error",
  PROTOCOL_ERROR: "protocol_error",
  PROCESS_EXITED: "process_exited",
  REQUEST_TIMEOUT: "request_timeout",
  CONDUCTOR_STATE_INCOMPLETE: "conductor_state_incomplete",
  CREATE_RETRY_NOT_ALLOWED: "create_retry_not_allowed",
  CONDUCTOR_INSTANCE_LOCKED: "conductor_instance_locked",
  RESULT_NOT_READY: "result_not_ready",
  TASK_PERSIST_FAILED: "task_persist_failed",
  NOT_IMPLEMENTED: "not_implemented",
  INTERNAL_ERROR: "internal_error"
});

export const RETRYABLE_BY_CODE = Object.freeze({
  invalid_params: false,
  profile_not_found: false,
  cwd_not_allowed: false,
  unsupported_content_block: false,
  prompt_too_large: false,
  idempotency_conflict: false,
  turn_in_progress: true,
  profile_concurrency_limit: true,
  task_not_found: false,
  task_mapping_mismatch: false,
  task_not_followable: false,
  task_uncertain: false,
  session_unresumable: false,
  agent_unavailable: false,
  spawn_failed: false,
  protocol_version_unsupported: false,
  auth_required: false,
  handshake_failed: false,
  session_setup_failed: false,
  agent_error: false,
  protocol_error: false,
  process_exited: false,
  request_timeout: false,
  conductor_state_incomplete: false,
  create_retry_not_allowed: false,
  conductor_instance_locked: true,
  result_not_ready: true,
  task_persist_failed: false,
  not_implemented: false,
  internal_error: false
});

export function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function createError(code, message, options = {}) {
  if (typeof code !== "string" || code.trim() === "") {
    throw new TypeError("error code must be a non-empty string");
  }
  if (typeof message !== "string" || message.trim() === "") {
    throw new TypeError("error message must be a non-empty string");
  }
  const retryable = options.retryable ?? RETRYABLE_BY_CODE[code] ?? false;
  if (typeof retryable !== "boolean") {
    throw new TypeError("error retryable must be a boolean");
  }
  const details = options.details ?? {};
  if (!isPlainObject(details)) {
    throw new TypeError("error details must be a plain object");
  }
  return { code, message, retryable, details: structuredClone(details) };
}

export function invalidParams(message, errors) {
  return createError(ERROR_CODES.INVALID_PARAMS, message, {
    retryable: false,
    details: { errors }
  });
}

export function notImplemented(toolName) {
  const error = createError(
    ERROR_CODES.NOT_IMPLEMENTED,
    `Tool ${toolName} is defined but its business handler is not implemented yet.`,
    { retryable: false, details: { tool: toolName } }
  );
  return { ok: false, error };
}

export function errorResult(error) {
  return { ok: false, error };
}
