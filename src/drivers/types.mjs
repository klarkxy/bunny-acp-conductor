export const DRIVER_NAMES = Object.freeze({
  ACP: "acp",
  CODEX: "codex"
});

export const SUPPORTED_DRIVERS = Object.freeze([DRIVER_NAMES.ACP, DRIVER_NAMES.CODEX]);

export const PERMISSION_MODES = Object.freeze([
  "readonly",
  "workspace-write",
  "full-auto",
  "on-request"
]);

export const UNIFIED_EVENT_TYPES = Object.freeze([
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "usage_update",
  "end_turn",
  "auth_required",
  "agent_error"
]);

export const AGENT_DRIVER_METHODS = Object.freeze(["runTurn", "cancel", "close"]);

export const CODEX_SANDBOX_BY_PERMISSION_MODE = Object.freeze({
  readonly: "read-only",
  "workspace-write": "workspace-write",
  "full-auto": "danger-full-access",
  "on-request": "workspace-write"
});

export const CODEX_ON_REQUEST_FALLBACK_DIAGNOSTIC =
  "codex exec runs non-interactively; downgraded on-request to workspace-write";

export const CODEX_CAPABILITIES = Object.freeze({
  loadSession: true,
  promptCapabilities: Object.freeze({ image: false, embeddedContext: false }),
  supportsResume: true
});

export const AUTH_FAILURE_PATTERN = /api[_ -]?key|unauthorized|authentication|login|401/i;
