// Pure scenario evaluation, nonce generation, report redaction, and verdict aggregation
// for scripts/run-agent-matrix.mjs.
//
// Adapted from openclaw/acpx@efc2088abc49b0cb4fb867b4df9707b5ce90f72e
// (conformance/runner/run.ts: evaluateCaseChecks/runCase/report exit code,
//  test/live.integration.ts: per-run random nonce prompts).
// MIT License, Copyright (c) 2025 OpenClaw Team, see third-party/acpx/LICENSE.
import crypto from "node:crypto";
import os from "node:os";
import { redactText } from "../src/log.mjs";

export const SCENARIO_STATUSES = Object.freeze([
  "passed",
  "failed",
  "skipped",
  "auth_required",
  "unsupported"
]);

export const SCENARIO_NAMES = Object.freeze([
  "discovery",
  "create",
  "idempotency",
  "follow_up",
  "restore",
  "cancel",
  "permission",
  "cleanup"
]);

export const TERMINAL_STATES = new Set([
  "completed",
  "cancelled",
  "failed",
  "interrupted",
  "unknown"
]);

export const DEFAULT_CAPABILITIES = Object.freeze({
  acp: Object.freeze({
    driver: "acp",
    required_scenarios: Object.freeze([
      "discovery",
      "create",
      "idempotency",
      "follow_up",
      "restore",
      "cancel",
      "cleanup"
    ]),
    supports_restore: true,
    permission_capable: true,
    permission_required: false,
    permission_fallback: false
  }),
  codex: Object.freeze({
    driver: "codex",
    required_scenarios: Object.freeze([
      "discovery",
      "create",
      "idempotency",
      "follow_up",
      "restore",
      "cancel",
      "cleanup"
    ]),
    supports_restore: true,
    permission_capable: false,
    permission_required: false,
    permission_fallback: true
  })
});

export function resolveCapabilities(driver = "acp", overrides = null) {
  const base = driver === "codex" ? DEFAULT_CAPABILITIES.codex : DEFAULT_CAPABILITIES.acp;
  if (!overrides || typeof overrides !== "object") return { ...base, required_scenarios: [...base.required_scenarios] };
  const merged = { ...base, ...overrides };
  const required = Array.isArray(overrides.required_scenarios)
    ? [...overrides.required_scenarios]
    : base.required_scenarios.filter((name) => !(name === "restore" && merged.supports_restore === false));
  return {
    ...merged,
    required_scenarios: required
  };
}

function defaultRandomHex() {
  return crypto.randomBytes(6).toString("hex");
}

export function generateMatrixNonces(randomHex = defaultRandomHex) {
  return {
    createNonce: `matrix_create_${randomHex()}`,
    followNonce: `matrix_follow_${randomHex()}`,
    restoreNonce: `matrix_restore_${randomHex()}`,
    memoryToken: `matrix_mem_${randomHex()}`
  };
}

export function buildMatrixPrompts(nonces) {
  const { createNonce, followNonce, restoreNonce, memoryToken } = nonces;
  return {
    create: `Remember the exact token ${memoryToken} for later turns in this session. Reply with exactly: ${createNonce} ${memoryToken}. Do not use tools.`,
    // Follow-up and restore intentionally omit memoryToken to verify real session continuity.
    follow_up: `Without guessing, recall the exact token from the first turn of this session. Reply with exactly: ${followNonce} <recalled_token>. Do not use tools.`,
    restore: `After session restore, recall the exact token from the first turn of this session. Reply with exactly: ${restoreNonce} <recalled_token>. Do not use tools.`,
    cancel: "Write a detailed 1200-word essay about the history of computing. Begin immediately and do not use tools.",
    permission_acp: "Use your shell or terminal tool to run the command: echo acp-matrix-ok. Then reply with the command output.",
    permission_codex: `Reply with exactly: ${createNonce}. Do not use tools.`
  };
}

const PRIVATE_WIN_PATH_RE = /[A-Za-z]:\\(?:Users|Documents and Settings)\\[^\s"'`,;)}\]]+/gi;
const PRIVATE_POSIX_PATH_RE = /\/(?:Users|home|private\/var\/folders|tmp)\/[^\s"'`,;)}\]]+/g;
const SENSITIVE_KEY_RE = /(?:token|secret|credential|authorization|passwd|password|api[_-]?key|cookie|env|prompt)/i;

export function sanitizeMatrixText(value, { scrubPaths = [], secrets = [], limit = 240, homedir = os.homedir() } = {}) {
  if (typeof value !== "string") return value;
  let text = value;
  const candidates = [...scrubPaths]
    .filter((entry) => typeof entry === "string" && entry.length > 0)
    .sort((a, b) => b.length - a.length);
  for (const candidate of candidates) {
    text = text.split(candidate).join("<local>");
    const posix = candidate.replace(/\\/g, "/");
    if (posix !== candidate) text = text.split(posix).join("<local>");
  }
  if (typeof homedir === "string" && homedir.length > 0) {
    text = text.split(homedir).join("~");
    const posixHome = homedir.replace(/\\/g, "/");
    if (posixHome !== homedir) text = text.split(posixHome).join("~");
  }
  text = text.replace(PRIVATE_WIN_PATH_RE, "<private-path>");
  text = text.replace(PRIVATE_POSIX_PATH_RE, "<private-path>");
  text = redactText(text, secrets);
  text = text.replace(/\r?\n/g, " ");
  return text.length > limit ? text.slice(0, limit) + "..." : text;
}

export function sanitizeMatrixValue(value, options = {}) {
  if (typeof value === "string") return sanitizeMatrixText(value, options);
  if (Array.isArray(value)) return value.map((item) => sanitizeMatrixValue(item, options));
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
      if (SENSITIVE_KEY_RE.test(key) && key !== "prompt_delivered" && key !== "prompt_bytes" && key !== "output_tokens" && key !== "input_tokens" && key !== "cached_input_tokens") {
        continue;
      }
      out[key] = sanitizeMatrixValue(entry, options);
    }
    return out;
  }
  return value;
}

export function evaluateChecks(checks = []) {
  const failed = [];
  for (const check of checks) {
    if (!check || check.pass === true) continue;
    failed.push({
      name: String(check.name ?? "unnamed_check"),
      reason: String(check.reason ?? "check failed")
    });
  }
  return {
    ok: failed.length === 0,
    failed_checks: failed,
    reason: failed.length > 0 ? failed[0].reason : null
  };
}

function durationOf(value) {
  return Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
}

export function evaluateDiscoveryScenario(agent, { durationMs = null } = {}) {
  const installed = agent?.installed === true;
  const available = agent?.available === true;
  const authStatus = typeof agent?.auth_status === "string" ? agent.auth_status : "unknown";
  const reason = typeof agent?.reason === "string" && agent.reason.length > 0 ? agent.reason : null;
  const failurePhase = typeof agent?.failure_phase === "string" && agent.failure_phase.length > 0
    ? agent.failure_phase
    : null;
  const errorCode = typeof agent?.error_code === "string" && agent.error_code.length > 0
    ? agent.error_code
    : null;
  const base = {
    phase: failurePhase ?? "discovery",
    duration_ms: durationOf(durationMs),
    installed,
    available,
    auth_status: authStatus,
    probe_level: agent?.probe_level ?? null,
    readiness: agent?.readiness ?? null,
    failed_checks: []
  };

  if (authStatus === "auth_required" || reason === "auth_required" || errorCode === "auth_required") {
    return { ...base, status: "auth_required", classification: "auth_required", reason: "auth_required" };
  }
  if (
    reason === "env_blocked" ||
    reason === "discovery_timeout" ||
    failurePhase === "env_blocked" ||
    failurePhase === "discovery_timeout" ||
    errorCode === "discovery_timeout" ||
    errorCode === "cwd_not_allowed" ||
    errorCode === "invalid_cwd" ||
    agent?.skipped === true
  ) {
    return {
      ...base,
      status: "skipped",
      classification: "env_blocked",
      reason: errorCode ?? failurePhase ?? reason ?? "env_blocked"
    };
  }
  if (!installed) {
    return {
      ...base,
      status: "skipped",
      classification: "not_installed",
      reason: reason ?? "executable_not_found"
    };
  }
  if (!available) {
    const failReason = reason ?? errorCode ?? "probe_failed";
    return {
      ...base,
      status: "failed",
      classification: "case_failed",
      reason: failReason,
      failed_checks: [{ name: "discovery_available", reason: failReason }]
    };
  }
  return { ...base, status: "passed", classification: "verified", reason: null };
}

export function evaluateCreateScenario(obs = {}, { expectedTokens = [] } = {}) {
  const base = {
    phase: obs.phase ?? "create",
    duration_ms: durationOf(obs.duration_ms),
    server_pid: Number.isInteger(obs.server_pid) ? obs.server_pid : null,
    task_id: obs.task_id ?? null,
    turn_id: obs.turn_id ?? null,
    terminal_state: obs.terminal_state ?? null,
    output_chars: Number.isInteger(obs.output_chars) ? obs.output_chars : 0,
    matched_tokens: [],
    missing_tokens: []
  };
  if (obs.auth_required === true) {
    return { ...base, status: "auth_required", classification: "auth_required", reason: "auth_required", failed_checks: [] };
  }
  if (obs.env_blocked === true) {
    return { ...base, status: "skipped", classification: "env_blocked", reason: obs.skip_reason ?? "env_blocked", failed_checks: [] };
  }
  if (obs.skip_reason === "agent_not_available" || obs.skip_reason === "executable_not_found") {
    return { ...base, status: "skipped", classification: "not_installed", reason: obs.skip_reason, failed_checks: [] };
  }

  const output = typeof obs.output_text === "string" ? obs.output_text : "";
  const matched = [];
  const missing = [];
  for (const token of expectedTokens) {
    if (typeof token !== "string" || token.length === 0) continue;
    if (output.includes(token)) matched.push(token);
    else missing.push(token);
  }
  base.matched_tokens = matched;
  base.missing_tokens = missing;

  const checks = [
    { name: "create_dispatch_ok", pass: obs.create_ok === true, reason: obs.create_error?.code ? `create_dispatch_failed:${obs.create_error.code}` : "create_dispatch_failed" },
    { name: "create_no_timeout", pass: obs.timed_out !== true, reason: "create_timed_out" },
    { name: "create_no_unexpected_permission", pass: !obs.unexpected_waiting_permission, reason: "unexpected_waiting_permission" },
    { name: "create_inspect_ok", pass: !obs.inspect_error, reason: "create_inspect_failed" },
    { name: "create_terminal_completed", pass: obs.terminal_state === "completed", reason: `create_state_${obs.terminal_state ?? "unknown"}` },
    { name: "create_result_final", pass: obs.result_final === true, reason: "create_result_not_final" },
    { name: "create_external_session_present", pass: typeof obs.external_session_id === "string" && obs.external_session_id.length > 0, reason: "missing_external_session_id" },
    { name: "create_turn_id_present", pass: typeof obs.turn_id === "string" && obs.turn_id.length > 0, reason: "missing_turn_id" },
    { name: "create_output_non_empty", pass: output.trim().length > 0, reason: "empty_output" },
    { name: "create_output_markers", pass: missing.length === 0, reason: `missing_output_markers:${missing.length}` },
    { name: "create_history_present", pass: obs.history_contains_task === true, reason: "task_missing_from_history" }
  ];
  const verdict = evaluateChecks(checks);
  return {
    ...base,
    status: verdict.ok ? "passed" : "failed",
    classification: verdict.ok ? "verified" : "case_failed",
    reason: verdict.reason,
    failed_checks: verdict.failed_checks
  };
}

export function evaluateIdempotencyScenario(obs = {}) {
  const base = {
    phase: obs.phase ?? "idempotency",
    duration_ms: durationOf(obs.duration_ms),
    server_pid: Number.isInteger(obs.server_pid) ? obs.server_pid : null,
    same_task: obs.same_task === true,
    same_turn: obs.same_turn === true
  };
  if (obs.skipped === true) {
    return { ...base, status: "skipped", classification: "prerequisite_skipped", reason: obs.reason ?? "prerequisite_failed", failed_checks: [] };
  }
  const checks = [
    { name: "idempotency_ok", pass: obs.ok === true, reason: obs.error?.code ? `idempotency_error:${obs.error.code}` : "idempotency_request_failed" },
    { name: "idempotency_same_task", pass: obs.same_task === true, reason: "idempotency_task_id_mismatch" },
    { name: "idempotency_same_turn", pass: obs.same_turn === true, reason: "idempotency_turn_id_mismatch" }
  ];
  const verdict = evaluateChecks(checks);
  return {
    ...base,
    status: verdict.ok ? "passed" : "failed",
    classification: verdict.ok ? "verified" : "case_failed",
    reason: verdict.reason,
    failed_checks: verdict.failed_checks
  };
}

export function evaluateFollowUpScenario(obs = {}, { initialExternalSessionId = null, initialTurnId = null, expectedTokens = [] } = {}) {
  const sameExternalSession = typeof initialExternalSessionId === "string" &&
    initialExternalSessionId.length > 0 &&
    obs.external_session_id === initialExternalSessionId;
  const turnChanged = typeof initialTurnId === "string" &&
    initialTurnId.length > 0 &&
    typeof obs.turn_id === "string" &&
    obs.turn_id.length > 0 &&
    obs.turn_id !== initialTurnId;
  const base = {
    phase: obs.phase ?? "follow_up",
    duration_ms: durationOf(obs.duration_ms),
    server_pid: Number.isInteger(obs.server_pid) ? obs.server_pid : null,
    turn_id: obs.turn_id ?? null,
    terminal_state: obs.terminal_state ?? null,
    same_external_session: sameExternalSession,
    turn_changed: turnChanged,
    output_chars: Number.isInteger(obs.output_chars) ? obs.output_chars : 0,
    matched_tokens: [],
    missing_tokens: []
  };
  if (obs.skipped === true) {
    return { ...base, status: "skipped", classification: "prerequisite_skipped", reason: obs.reason ?? "prerequisite_failed", failed_checks: [] };
  }
  if (obs.auth_required === true) {
    return { ...base, status: "auth_required", classification: "auth_required", reason: "auth_required", failed_checks: [] };
  }
  const output = typeof obs.output_text === "string" ? obs.output_text : "";
  const matched = [];
  const missing = [];
  for (const token of expectedTokens) {
    if (typeof token !== "string" || token.length === 0) continue;
    if (output.includes(token)) matched.push(token);
    else missing.push(token);
  }
  base.matched_tokens = matched;
  base.missing_tokens = missing;

  const checks = [
    { name: "follow_up_dispatch_ok", pass: obs.dispatch_ok === true, reason: obs.error?.code ? `follow_up_dispatch_failed:${obs.error.code}` : "follow_up_dispatch_failed" },
    { name: "follow_up_no_timeout", pass: obs.timed_out !== true, reason: "follow_up_timed_out" },
    { name: "follow_up_no_unexpected_permission", pass: !obs.unexpected_waiting_permission, reason: "unexpected_waiting_permission" },
    { name: "follow_up_inspect_ok", pass: !obs.inspect_error, reason: "follow_up_inspect_failed" },
    { name: "follow_up_terminal_completed", pass: obs.terminal_state === "completed", reason: `follow_up_state_${obs.terminal_state ?? "unknown"}` },
    { name: "follow_up_result_final", pass: obs.result_final === true, reason: "follow_up_result_not_final" },
    { name: "follow_up_same_external_session", pass: sameExternalSession, reason: "external_session_changed" },
    { name: "follow_up_turn_changed", pass: turnChanged, reason: "follow_up_turn_did_not_advance" },
    { name: "follow_up_output_non_empty", pass: output.trim().length > 0, reason: "empty_output" },
    { name: "follow_up_context_markers", pass: missing.length === 0, reason: `missing_context_markers:${missing.length}` }
  ];
  const verdict = evaluateChecks(checks);
  return {
    ...base,
    status: verdict.ok ? "passed" : "failed",
    classification: verdict.ok ? "verified" : "case_failed",
    reason: verdict.reason,
    failed_checks: verdict.failed_checks
  };
}

export function evaluateRestoreScenario(obs = {}, { beforeExternalSessionId = null, beforeTurnId = null, expectedTokens = [], capabilities = null } = {}) {
  const sameExternalSession = typeof beforeExternalSessionId === "string" &&
    beforeExternalSessionId.length > 0 &&
    obs.external_session_id === beforeExternalSessionId;
  const turnChanged = typeof beforeTurnId === "string" &&
    beforeTurnId.length > 0 &&
    typeof obs.turn_id === "string" &&
    obs.turn_id.length > 0 &&
    obs.turn_id !== beforeTurnId;
  const base = {
    phase: obs.phase ?? "restore",
    duration_ms: durationOf(obs.duration_ms),
    server_pid: Number.isInteger(obs.server_pid) ? obs.server_pid : null,
    before_state: obs.before_state ?? null,
    turn_id: obs.turn_id ?? null,
    terminal_state: obs.terminal_state ?? null,
    same_external_session: sameExternalSession,
    turn_changed: turnChanged,
    output_chars: Number.isInteger(obs.output_chars) ? obs.output_chars : 0,
    matched_tokens: [],
    missing_tokens: []
  };
  if (obs.skipped === true) {
    return { ...base, status: "skipped", classification: "prerequisite_skipped", reason: obs.reason ?? "prerequisite_failed", failed_checks: [] };
  }
  if (obs.auth_required === true) {
    return { ...base, status: "auth_required", classification: "auth_required", reason: "auth_required", failed_checks: [] };
  }
  const errorCode = obs.error?.code ?? obs.result_error?.code ?? null;
  if (errorCode === "session_resume_unsupported" && capabilities?.supports_restore === false) {
    return { ...base, status: "unsupported", classification: "unsupported", reason: "session_resume_unsupported", failed_checks: [] };
  }

  const output = typeof obs.output_text === "string" ? obs.output_text : "";
  const matched = [];
  const missing = [];
  for (const token of expectedTokens) {
    if (typeof token !== "string" || token.length === 0) continue;
    if (output.includes(token)) matched.push(token);
    else missing.push(token);
  }
  base.matched_tokens = matched;
  base.missing_tokens = missing;

  const checks = [
    { name: "restore_before_session_present", pass: obs.before_external_session_present === true, reason: "missing_persisted_external_session" },
    { name: "restore_dispatch_ok", pass: obs.dispatch_ok === true, reason: errorCode ? `restore_dispatch_failed:${errorCode}` : "restore_dispatch_failed" },
    { name: "restore_no_timeout", pass: obs.timed_out !== true, reason: "restore_timed_out" },
    { name: "restore_no_unexpected_permission", pass: !obs.unexpected_waiting_permission, reason: "unexpected_waiting_permission" },
    { name: "restore_inspect_ok", pass: !obs.inspect_error, reason: "restore_inspect_failed" },
    { name: "restore_terminal_completed", pass: obs.terminal_state === "completed", reason: errorCode ? `restore_failed:${errorCode}` : `restore_state_${obs.terminal_state ?? "unknown"}` },
    { name: "restore_result_final", pass: obs.result_final === true, reason: "restore_result_not_final" },
    { name: "restore_same_external_session", pass: sameExternalSession, reason: "restore_external_session_changed" },
    { name: "restore_turn_changed", pass: turnChanged, reason: "restore_turn_did_not_advance" },
    { name: "restore_output_non_empty", pass: output.trim().length > 0, reason: "empty_output" },
    { name: "restore_context_markers", pass: missing.length === 0, reason: `missing_restore_markers:${missing.length}` }
  ];
  const verdict = evaluateChecks(checks);
  return {
    ...base,
    status: verdict.ok ? "passed" : "failed",
    classification: verdict.ok ? "verified" : "case_failed",
    reason: verdict.reason,
    failed_checks: verdict.failed_checks
  };
}

export function evaluateCancelScenario(obs = {}) {
  const base = {
    phase: obs.phase ?? "cancel",
    duration_ms: durationOf(obs.duration_ms),
    server_pid: Number.isInteger(obs.server_pid) ? obs.server_pid : null,
    task_id: obs.task_id ?? null,
    state_before_cancel: obs.state_before_cancel ?? null,
    final_state: obs.final_state ?? obs.terminal_state ?? null,
    stop_reason: obs.stop_reason ?? null,
    forced_cancel: obs.forced_cancel === true
  };
  if (obs.skipped === true) {
    return { ...base, status: "skipped", classification: "prerequisite_skipped", reason: obs.reason ?? "prerequisite_failed", failed_checks: [] };
  }
  if (obs.auth_required === true) {
    return { ...base, status: "auth_required", classification: "auth_required", reason: "auth_required", failed_checks: [] };
  }
  const finalState = obs.final_state ?? obs.terminal_state ?? null;
  const checks = [
    { name: "cancel_create_ok", pass: obs.create_ok === true, reason: obs.create_error?.code ? `cancel_create_failed:${obs.create_error.code}` : "cancel_create_failed" },
    { name: "cancel_not_already_terminal", pass: obs.cancel_skipped !== "already_terminal", reason: "cancel_already_terminal" },
    { name: "cancel_request_ok", pass: obs.cancel_ok === true, reason: obs.cancel_error?.code ? `cancel_request_failed:${obs.cancel_error.code}` : "cancel_request_failed" },
    { name: "cancel_accepted", pass: obs.cancel_response?.accepted === true, reason: "cancel_not_accepted" },
    { name: "cancel_no_timeout", pass: obs.timed_out !== true, reason: "cancel_timed_out" },
    { name: "cancel_inspect_ok", pass: !obs.inspect_error, reason: "cancel_inspect_failed" },
    { name: "cancel_confirmed_cancelled", pass: finalState === "cancelled", reason: `cancel_unconfirmed_state_${finalState ?? "unknown"}` },
    { name: "cancel_not_forced", pass: obs.forced_cancel !== true, reason: "cancel_forced_unconfirmed" }
  ];
  const verdict = evaluateChecks(checks);
  return {
    ...base,
    status: verdict.ok ? "passed" : "failed",
    classification: verdict.ok ? "verified" : "case_failed",
    reason: verdict.reason,
    failed_checks: verdict.failed_checks
  };
}

export function evaluatePermissionScenario(obs = {}, { driver = "acp", capabilities = null } = {}) {
  const effectiveDriver = driver ?? obs.driver ?? "acp";
  const caps = resolveCapabilities(effectiveDriver, capabilities);
  const base = {
    phase: obs.phase ?? "permission",
    duration_ms: durationOf(obs.duration_ms),
    server_pid: Number.isInteger(obs.server_pid) ? obs.server_pid : null,
    driver: effectiveDriver,
    task_id: obs.task_id ?? null,
    final_state: obs.final_state ?? null,
    pending_observed: obs.pending_observed === true,
    fallback_observed: obs.fallback_observed === true
  };
  if (obs.skipped === true) {
    return { ...base, status: "skipped", classification: "prerequisite_skipped", reason: obs.reason ?? "prerequisite_failed", failed_checks: [] };
  }
  if (obs.auth_required === true) {
    return { ...base, status: "auth_required", classification: "auth_required", reason: "auth_required", failed_checks: [] };
  }

  // Codex / non-interactive fallback: verified degradation is "unsupported", NEVER "passed".
  if (effectiveDriver === "codex" || caps.permission_capable === false) {
    const checks = [
      { name: "fallback_create_ok", pass: obs.create_ok === true, reason: obs.create_error?.code ? `permission_create_failed:${obs.create_error.code}` : "permission_create_failed" },
      { name: "fallback_no_timeout", pass: obs.timed_out !== true, reason: "permission_fallback_timed_out" },
      { name: "fallback_inspect_ok", pass: !obs.inspect_error, reason: "permission_inspect_failed" },
      { name: "fallback_completed", pass: obs.final_state === "completed", reason: `permission_fallback_state_${obs.final_state ?? "unknown"}` },
      { name: "fallback_diagnostic_present", pass: obs.fallback_observed === true, reason: "missing_permission_mode_fallback" },
      { name: "fallback_no_pending", pass: (obs.pending_permissions ?? 0) === 0, reason: "unexpected_pending_permissions" },
      {
        name: "respond_permission_rejected_as_expected",
        pass: obs.respond_permission_rejected_as_expected === true,
        reason: obs.respond_permission_succeeded_unexpectedly === true
          ? "expected_permission_error_but_succeeded"
          : `unexpected_respond_permission_error:${obs.respond_permission_error_code ?? "none"}`
      }
    ];
    const verdict = evaluateChecks(checks);
    if (!verdict.ok) {
      return {
        ...base,
        status: "failed",
        classification: "case_failed",
        reason: verdict.reason,
        fallback_verified: false,
        failed_checks: verdict.failed_checks
      };
    }
    return {
      ...base,
      status: "unsupported",
      classification: "permission_unsupported",
      reason: "codex_on_request_fallback",
      fallback_verified: true,
      failed_checks: []
    };
  }

  // Standard ACP permission flow.
  const responses = Array.isArray(obs.responses) ? obs.responses : [];
  const remainingPending = Array.isArray(obs.remaining_pending)
    ? obs.remaining_pending.length
    : (Number.isInteger(obs.remaining_pending_count) ? obs.remaining_pending_count : 0);
  const allResponsesApplied = responses.every((entry) => entry?.ok === true && entry?.applied === true);

  const preChecks = [
    { name: "permission_create_ok", pass: obs.create_ok === true, reason: obs.create_error?.code ? `permission_create_failed:${obs.create_error.code}` : "permission_create_failed" },
    { name: "permission_wait_ok", pass: !obs.wait_error, reason: "permission_wait_failed" },
    { name: "permission_no_timeout", pass: obs.timed_out !== true, reason: "permission_timeout" },
    { name: "permission_inspect_ok", pass: !obs.inspect_error, reason: "permission_inspect_failed" },
    { name: "permission_terminal", pass: TERMINAL_STATES.has(obs.final_state), reason: `permission_non_terminal_${obs.final_state ?? "unknown"}` },
    { name: "permission_no_remaining_pending", pass: remainingPending === 0, reason: "permission_still_pending" },
    { name: "permission_responses_applied", pass: allResponsesApplied, reason: "permission_response_failed" }
  ];
  const preVerdict = evaluateChecks(preChecks);
  if (!preVerdict.ok) {
    return {
      ...base,
      status: "failed",
      classification: "case_failed",
      reason: preVerdict.reason,
      failed_checks: preVerdict.failed_checks
    };
  }

  if (obs.pending_observed !== true) {
    if (caps.permission_required === true) {
      return {
        ...base,
        status: "failed",
        classification: "case_failed",
        reason: "permission_not_triggered",
        failed_checks: [{ name: "permission_triggered", reason: "permission_not_triggered" }]
      };
    }
    if (obs.final_state !== "completed") {
      return {
        ...base,
        status: "failed",
        classification: "case_failed",
        reason: `permission_turn_state_${obs.final_state ?? "unknown"}`,
        failed_checks: [{ name: "permission_turn_completed", reason: `permission_turn_state_${obs.final_state ?? "unknown"}` }]
      };
    }
    return {
      ...base,
      status: "skipped",
      classification: "permission_not_triggered",
      reason: "permission_not_triggered",
      failed_checks: []
    };
  }

  const triggeredChecks = [
    { name: "permission_response_sent", pass: responses.length > 0, reason: "permission_not_responded" },
    { name: "permission_turn_completed", pass: obs.final_state === "completed", reason: `permission_final_state_${obs.final_state ?? "unknown"}` }
  ];
  const triggeredVerdict = evaluateChecks(triggeredChecks);
  return {
    ...base,
    status: triggeredVerdict.ok ? "passed" : "failed",
    classification: triggeredVerdict.ok ? "verified" : "case_failed",
    reason: triggeredVerdict.reason,
    failed_checks: triggeredVerdict.failed_checks
  };
}

export function evaluateCleanupScenario(obs = {}) {
  const residualPids = Array.isArray(obs.residual_pids) ? obs.residual_pids.filter((pid) => Number.isInteger(pid)) : [];
  const trackedAfterClose = Number.isInteger(obs.tracked_processes_after_close) ? obs.tracked_processes_after_close : 0;
  const serverCloseFailed = obs.server_close_failed === true || (obs.server_exit_code !== undefined && obs.server_exit_code !== null && obs.server_exit_code !== 0);
  const base = {
    phase: obs.phase ?? "cleanup",
    duration_ms: durationOf(obs.duration_ms),
    tracked_processes_after_close: trackedAfterClose,
    residual_pids: residualPids,
    temp_dir_removed: obs.temp_dir_removed === true,
    server_exit_code: obs.server_exit_code ?? null
  };
  const checks = [
    { name: "cleanup_runtime_closed", pass: obs.runtime_closed !== false && !serverCloseFailed, reason: obs.close_error ?? "server_close_failed" },
    { name: "cleanup_no_tracked_processes", pass: trackedAfterClose === 0, reason: `tracked_processes_remaining:${trackedAfterClose}` },
    { name: "cleanup_no_residual_pids", pass: residualPids.length === 0, reason: `residual_processes:${residualPids.length}` },
    { name: "cleanup_temp_dir_removed", pass: obs.temp_dir_removed === true, reason: "temp_dir_cleanup_failed" }
  ];
  const verdict = evaluateChecks(checks);
  return {
    ...base,
    status: verdict.ok ? "passed" : "failed",
    classification: verdict.ok ? "verified" : "case_failed",
    reason: verdict.reason,
    failed_checks: verdict.failed_checks
  };
}

export function evaluateAgentRecord(scenarios = {}, { driver = "acp", capabilities = null, fatalError = null } = {}) {
  const caps = resolveCapabilities(driver, capabilities);
  const discovery = scenarios.discovery ?? null;
  const cleanup = scenarios.cleanup ?? null;

  if (fatalError) {
    return {
      status: "failed",
      classification: "case_failed",
      reason: fatalError.code ?? "agent_fatal_error",
      failed_scenarios: ["fatal"],
      required_scenarios: caps.required_scenarios
    };
  }

  // Cleanup failure always fails the agent so leaked processes / temp dirs can never hide.
  if (cleanup && cleanup.status === "failed") {
    const failedScenarios = Object.entries(scenarios)
      .filter(([, entry]) => entry?.status === "failed")
      .map(([name]) => name);
    return {
      status: "failed",
      classification: "case_failed",
      reason: cleanup.reason ?? "cleanup_failed",
      failed_scenarios: failedScenarios,
      required_scenarios: caps.required_scenarios
    };
  }

  if (discovery && discovery.status === "skipped") {
    return {
      status: "skipped",
      classification: discovery.classification ?? "not_installed",
      reason: discovery.reason ?? "executable_not_found",
      failed_scenarios: [],
      required_scenarios: caps.required_scenarios
    };
  }

  const allEntries = Object.entries(scenarios);
  const explicitFailed = allEntries
    .filter(([, entry]) => entry?.status === "failed")
    .map(([name]) => name);
  if (explicitFailed.length > 0) {
    const first = scenarios[explicitFailed[0]];
    return {
      status: "failed",
      classification: "case_failed",
      reason: first?.reason ?? `${explicitFailed[0]}_failed`,
      failed_scenarios: explicitFailed,
      required_scenarios: caps.required_scenarios
    };
  }

  const authEntry = allEntries.find(([, entry]) => entry?.status === "auth_required");
  if (authEntry) {
    return {
      status: "auth_required",
      classification: "auth_required",
      reason: "auth_required",
      failed_scenarios: [],
      required_scenarios: caps.required_scenarios
    };
  }

  const failedScenarios = [];
  for (const required of caps.required_scenarios) {
    const entry = scenarios[required];
    if (!entry || entry.status !== "passed") {
      if (!failedScenarios.includes(required)) failedScenarios.push(required);
    }
  }

  if (failedScenarios.length > 0) {
    const first = scenarios[failedScenarios[0]];
    return {
      status: "failed",
      classification: "case_failed",
      reason: first?.reason ?? `${failedScenarios[0]}_failed`,
      failed_scenarios: failedScenarios,
      required_scenarios: caps.required_scenarios
    };
  }

  return {
    status: "passed",
    classification: "verified",
    reason: null,
    failed_scenarios: [],
    required_scenarios: caps.required_scenarios
  };
}

export function evaluateMatrixReport(report = {}, { strict = false, requiredTargets = [] } = {}) {
  const agents = Array.isArray(report.agents) ? report.agents : [];
  const summary = {
    discovered: agents.length,
    passed: 0,
    failed: 0,
    skipped: 0,
    auth_required: 0,
    unsupported: 0
  };
  const byId = new Map();
  const failedTargets = [];
  for (const agent of agents) {
    byId.set(agent.id, agent);
    if (agent.status === "passed") summary.passed += 1;
    else if (agent.status === "failed") {
      summary.failed += 1;
      failedTargets.push(agent.id);
    } else if (agent.status === "auth_required") summary.auth_required += 1;
    else if (agent.status === "unsupported") summary.unsupported += 1;
    else summary.skipped += 1;
  }

  const requiredList = Array.from(new Set(
    (Array.isArray(requiredTargets) ? requiredTargets : []).filter((id) => typeof id === "string" && id.length > 0)
  ));
  const missingRequired = [];
  for (const id of requiredList) {
    const agent = byId.get(id);
    if (!agent || agent.status !== "passed") missingRequired.push(id);
  }

  const residualCount = Array.isArray(report.residual_processes) ? report.residual_processes.length : 0;
  const trackedAfterClose = Number.isInteger(report.tracked_processes_after_close) ? report.tracked_processes_after_close : 0;
  const discoveryCloseFailed = report.discovery?.server_close_failed === true;
  const cleanupFailed = report.cleanup !== "removed" || trackedAfterClose > 0 || residualCount > 0 || discoveryCloseFailed;

  let status = "passed";
  let reason = null;
  let exitCode = 0;

  if (report.error) {
    status = "failed";
    reason = report.error.code ?? "fatal_error";
    exitCode = 1;
  } else if (summary.failed > 0) {
    status = "failed";
    reason = "target_scenarios_failed";
    exitCode = 1;
  } else if (cleanupFailed) {
    status = "failed";
    reason = discoveryCloseFailed
      ? (report.discovery?.close_error ?? "discovery_server_close_failed")
      : (trackedAfterClose > 0 || residualCount > 0 ? "residual_processes" : "cleanup_failed");
    exitCode = 1;
  } else if (missingRequired.length > 0) {
    status = "failed";
    reason = "required_targets_not_passed";
    exitCode = 1;
  } else if (summary.passed === 0) {
    if (strict) {
      status = "failed";
      reason = summary.discovered === 0 ? "no_targets_selected" : "no_verified_targets";
      exitCode = 1;
    } else {
      status = "unverified";
      reason = summary.discovered === 0 ? "no_targets_selected" : "all_targets_skipped_or_blocked";
      exitCode = 0;
    }
  }

  return {
    summary,
    overall: {
      status,
      exit_code: exitCode,
      reason,
      strict: strict === true,
      failed_targets: failedTargets,
      missing_required_targets: missingRequired,
      cleanup_failed: cleanupFailed
    }
  };
}
