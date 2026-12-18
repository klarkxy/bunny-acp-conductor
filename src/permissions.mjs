import fs from "node:fs";
import path from "node:path";
import { ERROR_CODES, createError, isPlainObject } from "./errors.mjs";
import { AcpError } from "./acp/errors.mjs";
import { redactText } from "./log.mjs";
import { isAbsolutePath, validatePermissionPolicy } from "./profiles.mjs";

const MAX_TOOL_CALL_ID_CHARS = 256;
const MAX_TITLE_CHARS = 120;
const MAX_LOCATION_CHARS = 200;
const MAX_AUDIT_LOCATIONS = 16;
const MAX_OPTION_ID_CHARS = 128;
const MAX_CACHED_TOOL_CALLS = 512;
const MAX_CACHED_TITLE_CHARS = 512;

function clipChars(value, maxChars) {
  const chars = Array.from(value);
  if (chars.length <= maxChars) return value;
  return `${chars.slice(0, maxChars).join("")}…`;
}

function singleLine(value) {
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
}

function defaultRealpathSync(target) {
  if (typeof fs.realpathSync.native === "function") return fs.realpathSync.native(target);
  return fs.realpathSync(target);
}

function normalizePathText(input) {
  let text = path.resolve(input).replace(/\\/g, "/");
  if (text.length > 1 && text.endsWith("/") && !/^[A-Za-z]:\/$/.test(text)) {
    text = text.replace(/\/+$/, "");
  }
  return text;
}

// Resolve symlinks on the existing prefix of a path so non-existent targets still compare by their real ancestor.
function canonicalizePath(input, realpathSync) {
  const lexical = path.resolve(input);
  let resolved = lexical;
  try {
    resolved = realpathSync(lexical);
  } catch {
    let current = lexical;
    const tail = [];
    for (;;) {
      const parent = path.dirname(current);
      if (parent === current) break;
      tail.unshift(path.basename(current));
      current = parent;
      try {
        const realAncestor = realpathSync(current);
        resolved = tail.length > 0 ? path.join(realAncestor, ...tail) : realAncestor;
        break;
      } catch {
        // Keep walking up until an existing ancestor can be resolved.
      }
    }
  }
  return normalizePathText(resolved);
}

function compareKey(text, platform) {
  return platform === "win32" || platform === "darwin" ? text.toLowerCase() : text;
}

function isPathInsideRoot(candidateKey, prefixKey) {
  if (prefixKey === "/" || /^[a-z]:\/$/.test(prefixKey)) return candidateKey.startsWith(prefixKey);
  return candidateKey === prefixKey || candidateKey.startsWith(`${prefixKey}/`);
}

function extractLocations(list) {
  const paths = [];
  let valid = true;
  if (!Array.isArray(list)) return { paths, valid };
  for (const entry of list) {
    if (!isPlainObject(entry) || typeof entry.path !== "string" || entry.path.length === 0 || entry.path.length > 2048) {
      valid = false;
      continue;
    }
    paths.push(entry.path);
  }
  return { paths, valid };
}

function selectOption(options, kind) {
  if (!Array.isArray(options)) return null;
  for (const option of options) {
    if (!isPlainObject(option)) continue;
    if (option.kind !== kind) continue;
    if (typeof option.optionId !== "string" || option.optionId.length === 0) continue;
    if (option.optionId.length > 512) continue;
    return { optionId: option.optionId, kind };
  }
  return null;
}

function denyDecision(options, { policy, reason, matchedRule }) {
  const rejectOnce = selectOption(options, "reject_once");
  const rejectAlways = rejectOnce ? null : selectOption(options, "reject_always");
  const chosen = rejectOnce ?? rejectAlways;
  if (chosen) {
    return {
      decision: "denied",
      outcome: { outcome: "selected", optionId: chosen.optionId },
      option: chosen,
      policy,
      reason,
      matched_rule: matchedRule
    };
  }
  return {
    decision: "denied",
    outcome: { outcome: "cancelled" },
    option: null,
    policy,
    reason,
    matched_rule: matchedRule
  };
}

export function cancelledDecision(reason) {
  return {
    decision: "cancelled",
    outcome: { outcome: "cancelled" },
    option: null,
    policy: "cancelled",
    reason,
    matched_rule: null
  };
}

export class PermissionPolicy {
  constructor(permissionConfig, { platform = process.platform, realpathSync = defaultRealpathSync } = {}) {
    if (typeof realpathSync !== "function") throw new TypeError("realpathSync must be a function");
    const validation = validatePermissionPolicy(permissionConfig, "$.permission");
    if (!validation.ok) {
      throw new AcpError(createError(
        ERROR_CODES.INVALID_PARAMS,
        "Permission policy configuration is invalid.",
        { retryable: false, details: { reason: "config_invalid", errors: validation.errors } }
      ));
    }
    this.platform = platform;
    this.realpathSync = realpathSync;
    this.rules = validation.value.allow.map((rule, index) => ({
      id: rule.id ?? `allow[${index}]`,
      toolKinds: Array.isArray(rule.tool_kinds) ? new Set(rule.tool_kinds) : null,
      pathPrefixes: Array.isArray(rule.path_prefixes)
        ? rule.path_prefixes.map((prefix) => canonicalizePath(prefix, realpathSync))
        : null
    }));
  }

  evaluate({ cachedToolCall = null, requestToolCall = {}, options = [] } = {}) {
    const request = isPlainObject(requestToolCall) ? requestToolCall : {};
    const cached = isPlainObject(cachedToolCall) ? cachedToolCall : null;
    if (!cached) {
      // A permission request whose toolCallId was never announced through tool_call/tool_call_update is fail-closed.
      return denyDecision(options, { policy: "default_deny", reason: "cache_miss", matchedRule: null });
    }

    const kinds = [];
    for (const source of [cached.kind, request.kind]) {
      if (typeof source === "string" && source.length > 0 && !kinds.includes(source)) kinds.push(source);
    }

    const cachedLocations = Array.isArray(cached.locations) ? cached.locations : [];
    const requestLocations = Array.isArray(request.locations) ? request.locations : [];
    let locationsValid = cached.locationsValid !== false && request.locationsValid !== false;
    const rawLocations = [];
    for (const entry of [...cachedLocations, ...requestLocations]) {
      const raw = typeof entry === "string"
        ? entry
        : (isPlainObject(entry) && typeof entry.path === "string" ? entry.path : null);
      if (raw === null || raw.length === 0 || raw.length > 2048) {
        locationsValid = false;
        continue;
      }
      if (!rawLocations.includes(raw)) rawLocations.push(raw);
    }
    const canonicalLocations = [];
    for (const raw of rawLocations) {
      if (!isAbsolutePath(raw)) {
        locationsValid = false;
        continue;
      }
      canonicalLocations.push(canonicalizePath(raw, this.realpathSync));
    }

    for (const rule of this.rules) {
      let matched = true;
      if (rule.toolKinds) {
        if (kinds.length === 0 || !kinds.every((kind) => rule.toolKinds.has(kind))) matched = false;
      }
      if (matched && rule.pathPrefixes) {
        if (!locationsValid || canonicalLocations.length === 0) {
          matched = false;
        } else {
          const prefixKeys = rule.pathPrefixes.map((prefix) => compareKey(prefix, this.platform));
          for (const location of canonicalLocations) {
            const locationKey = compareKey(location, this.platform);
            if (!prefixKeys.some((prefixKey) => isPathInsideRoot(locationKey, prefixKey))) {
              matched = false;
              break;
            }
          }
        }
      }
      if (!matched) continue;
      const allowOnce = selectOption(options, "allow_once");
      if (allowOnce) {
        return {
          decision: "allowed",
          outcome: { outcome: "selected", optionId: allowOnce.optionId },
          option: allowOnce,
          policy: "allowlist",
          reason: "allowlist_match",
          matched_rule: rule.id
        };
      }
      return denyDecision(options, {
        policy: "allowlist",
        reason: "no_allow_once_option",
        matchedRule: rule.id
      });
    }

    return denyDecision(options, { policy: "default_deny", reason: "default_deny", matchedRule: null });
  }
}

function applyToolCallFields(entry, update) {
  if (typeof update.kind === "string" && update.kind.length > 0 && update.kind.length <= 64) {
    entry.kind = update.kind;
  }
  if (typeof update.title === "string" && update.title.length > 0) {
    entry.title = clipChars(update.title, MAX_CACHED_TITLE_CHARS);
  }
  if (Array.isArray(update.locations)) {
    const extracted = extractLocations(update.locations);
    entry.locations = extracted.paths;
    entry.locationsValid = extracted.valid;
  }
}

export class PermissionController {
  constructor({
    profile,
    taskId = null,
    platform = process.platform,
    secrets = [],
    now = () => new Date().toISOString(),
    resolveTurnId = null,
    auditSink = null,
    reportIssue = null,
    logger = null,
    realpathSync = defaultRealpathSync,
    beforeRespond = null,
    maxCachedToolCalls = MAX_CACHED_TOOL_CALLS
  } = {}) {
    this._policy = new PermissionPolicy(isPlainObject(profile) ? profile.permission : undefined, { platform, realpathSync });
    this._taskId = typeof taskId === "string" ? taskId : null;
    this._secrets = Array.isArray(secrets) ? secrets.filter((item) => typeof item === "string" && item.length > 0) : [];
    this._now = typeof now === "function" ? now : () => new Date().toISOString();
    this._resolveTurnId = typeof resolveTurnId === "function" ? resolveTurnId : () => null;
    this._auditSink = typeof auditSink === "function" ? auditSink : null;
    this._reportIssue = typeof reportIssue === "function" ? reportIssue : null;
    this._logger = logger;
    this._beforeRespond = typeof beforeRespond === "function"
      ? beforeRespond
      : () => new Promise((resolve) => setImmediate(resolve));
    this._maxCachedToolCalls = Number.isInteger(maxCachedToolCalls) && maxCachedToolCalls > 0
      ? maxCachedToolCalls
      : MAX_CACHED_TOOL_CALLS;
    this._pending = new Map();
    this._cancellingSessions = new Set();
    this._toolCalls = new Map();
    this._recordedUnsupported = new Set();
    this._disposed = false;
  }

  get pendingCount() {
    return this._pending.size;
  }

  get cancellingSessions() {
    return new Set(this._cancellingSessions);
  }

  observeSessionUpdate(sessionId, update) {
    if (typeof sessionId !== "string" || sessionId.length === 0 || !isPlainObject(update)) return;
    const updateKind = update.sessionUpdate;
    if (updateKind !== "tool_call" && updateKind !== "tool_call_update") return;
    const toolCallId = update.toolCallId;
    if (typeof toolCallId !== "string" || toolCallId.length === 0 || toolCallId.length > MAX_TOOL_CALL_ID_CHARS) return;
    const key = `${sessionId}\u0000${toolCallId}`;
    let entry = this._toolCalls.get(key) ?? null;
    if (updateKind === "tool_call") {
      entry = { kind: null, title: null, locations: [], locationsValid: true };
      applyToolCallFields(entry, update);
    } else if (entry) {
      applyToolCallFields(entry, update);
    } else {
      entry = { kind: null, title: null, locations: [], locationsValid: true };
      applyToolCallFields(entry, update);
    }
    this._toolCalls.delete(key);
    this._toolCalls.set(key, entry);
    while (this._toolCalls.size > this._maxCachedToolCalls) {
      this._toolCalls.delete(this._toolCalls.keys().next().value);
    }
  }

  beginTurn(sessionId) {
    if (typeof sessionId === "string" && sessionId.length > 0) this._cancellingSessions.delete(sessionId);
  }

  cancelSessionPermissions(sessionId, reason = "session_cancel") {
    if (typeof sessionId !== "string" || sessionId.length === 0) return 0;
    this._cancellingSessions.add(sessionId);
    let cancelled = 0;
    for (const entry of [...this._pending.values()]) {
      if (entry.sessionId !== sessionId) continue;
      if (this.#cancelEntry(entry, reason)) cancelled += 1;
    }
    return cancelled;
  }

  cancelPendingByRequestId(requestId, reason = "cancel_request") {
    const entry = this._pending.get(requestId);
    if (!entry) return false;
    return this.#cancelEntry(entry, reason);
  }

  async handleAgentRequest(method, params, context) {
    if (method === "session/request_permission") {
      return this.#handlePermissionRequest(params, context);
    }
    const safeMethod = typeof method === "string" && method.length > 0 ? method.slice(0, 128) : "unknown";
    this.#report("unsupported_request", safeMethod, { onceKey: `unsupported_request:${safeMethod}` });
    void this.#recordUnsupportedRequest(safeMethod, context?.requestId ?? null);
    return {
      error: {
        code: -32601,
        message: `Method not found or not supported by this client: ${safeMethod}`
      }
    };
  }

  dispose() {
    this._disposed = true;
    for (const entry of [...this._pending.values()]) {
      this.#cancelEntry(entry, "connection_closed");
    }
    this._pending.clear();
    this._toolCalls.clear();
    this._cancellingSessions.clear();
  }

  #lookupCached(sessionId, toolCallId) {
    if (typeof toolCallId !== "string" || toolCallId.length === 0) return null;
    const entry = this._toolCalls.get(`${sessionId}\u0000${toolCallId}`);
    if (!entry) return null;
    return {
      kind: entry.kind,
      title: entry.title,
      locations: [...entry.locations],
      locationsValid: entry.locationsValid
    };
  }

  #respond(entry, outcome) {
    try {
      entry.context.respondResult({ outcome });
      entry.delivered = true;
    } catch (error) {
      entry.delivered = false;
      this.#report("permission_response_failed", error instanceof Error ? error.message : "respond_failed", {
        onceKey: "permission_response_failed"
      });
    }
  }

  #cancelEntry(entry, reason) {
    if (entry.settled) return false;
    entry.settled = true;
    entry.finalDecision = cancelledDecision(reason);
    entry.decidedAt = this._now();
    this._pending.delete(entry.requestId);
    this.#respond(entry, { outcome: "cancelled" });
    return true;
  }

  #report(type, detail, options) {
    if (!this._reportIssue) return;
    try {
      this._reportIssue(type, detail, options);
    } catch {
      // Diagnostics must never break permission handling.
    }
  }

  async #handlePermissionRequest(params, context) {
    const invalid = (detail) => {
      this.#report("invalid_permission_request", detail, { onceKey: "invalid_permission_request" });
      return {
        error: {
          code: -32602,
          message: "Invalid params: session/request_permission requires sessionId, toolCall and options."
        }
      };
    };
    if (!isPlainObject(params)) return invalid("params_not_object");
    if (typeof params.sessionId !== "string" || params.sessionId.length === 0 || params.sessionId.length > 1024) {
      return invalid("invalid_session_id");
    }
    if (!isPlainObject(params.toolCall)) return invalid("invalid_tool_call");
    if (!Array.isArray(params.options)) return invalid("invalid_options");
    if (!context || typeof context.respondResult !== "function") {
      return { error: { code: -32603, message: "Internal error: missing agent request responder." } };
    }

    const toolCall = params.toolCall;
    const toolCallId = typeof toolCall.toolCallId === "string" &&
      toolCall.toolCallId.length > 0 &&
      toolCall.toolCallId.length <= MAX_TOOL_CALL_ID_CHARS
      ? toolCall.toolCallId
      : null;
    const cached = this.#lookupCached(params.sessionId, toolCallId);
    const locationExtract = Array.isArray(toolCall.locations)
      ? extractLocations(toolCall.locations)
      : { paths: [], valid: true };
    const requestSnapshot = {
      toolCallId,
      kind: typeof toolCall.kind === "string" && toolCall.kind.length > 0 && toolCall.kind.length <= 64 ? toolCall.kind : null,
      title: typeof toolCall.title === "string" && toolCall.title.length > 0 ? toolCall.title : null,
      locations: locationExtract.paths,
      locationsValid: locationExtract.valid
    };

    const entry = {
      requestId: context.requestId,
      sessionId: params.sessionId,
      request: requestSnapshot,
      cached,
      options: params.options,
      context,
      settled: false,
      delivered: false,
      decidedAt: null,
      finalDecision: null,
      turnId: this._resolveTurnId(),
      auditLogged: false
    };
    this._pending.set(entry.requestId, entry);
    try {
      await this._beforeRespond(entry);
    } catch {
      // A failing hook must not prevent a fail-closed decision.
    }
    if (!entry.settled) {
      let decision;
      if (this._disposed) decision = cancelledDecision("connection_closed");
      else if (this._cancellingSessions.has(entry.sessionId)) decision = cancelledDecision("session_cancelling");
      else {
        decision = this._policy.evaluate({
          cachedToolCall: entry.cached,
          requestToolCall: entry.request,
          options: entry.options
        });
      }
      entry.finalDecision = decision;
      entry.decidedAt = this._now();
      entry.settled = true;
      this._pending.delete(entry.requestId);
      this.#respond(entry, decision.outcome);
    }
    await this.#flushAudit(entry);
    return { deferred: true };
  }

  async #flushAudit(entry) {
    if (entry.auditLogged) return;
    entry.auditLogged = true;
    if (!this._auditSink) return;
    const event = {
      type: "permission_decision",
      task_id: this._taskId,
      turn_id: entry.turnId,
      payload: buildPermissionAuditPayload(entry, entry.finalDecision, {
        taskId: this._taskId,
        secrets: this._secrets,
        now: entry.decidedAt ?? this._now()
      })
    };
    try {
      await this._auditSink(event);
    } catch {
      if (this._logger && typeof this._logger.warn === "function") {
        this._logger.warn("permission_audit_failed", {
          task_id: this._taskId,
          turn_id: entry.turnId,
          error_code: ERROR_CODES.INTERNAL_ERROR,
          count: 1
        });
      }
    }
  }

  async #recordUnsupportedRequest(method, requestId) {
    if (this._recordedUnsupported.has(method)) return;
    this._recordedUnsupported.add(method);
    if (!this._auditSink) return;
    const turnId = this._resolveTurnId();
    const event = {
      type: "unsupported_client_request",
      task_id: this._taskId,
      turn_id: turnId,
      payload: {
        task_id: this._taskId,
        turn_id: turnId,
        method,
        request_id: typeof requestId === "string" || typeof requestId === "number" ? requestId : null,
        recorded_at: this._now()
      }
    };
    try {
      await this._auditSink(event);
    } catch {
      if (this._logger && typeof this._logger.warn === "function") {
        this._logger.warn("unsupported_request_event_failed", {
          task_id: this._taskId,
          error_code: ERROR_CODES.INTERNAL_ERROR,
          count: 1
        });
      }
    }
  }
}

function buildPermissionAuditPayload(entry, decision, { taskId, secrets, now }) {
  const req = entry.request;
  const cached = entry.cached;
  const locations = [];
  for (const raw of [...(cached?.locations ?? []), ...(req.locations ?? [])]) {
    if (!locations.includes(raw)) locations.push(raw);
  }
  const titleSource = req.title ?? cached?.title ?? null;
  const kind = req.kind ?? cached?.kind ?? null;
  return {
    task_id: taskId,
    turn_id: entry.turnId,
    request_id: entry.requestId,
    tool_call: {
      tool_call_id: req.toolCallId ? clipChars(redactText(req.toolCallId, secrets), MAX_TOOL_CALL_ID_CHARS) : null,
      kind: typeof kind === "string" ? clipChars(redactText(kind, secrets), 64) : null,
      title: typeof titleSource === "string"
        ? clipChars(redactText(singleLine(titleSource), secrets), MAX_TITLE_CHARS)
        : null,
      locations: locations.slice(0, MAX_AUDIT_LOCATIONS).map((location) =>
        clipChars(redactText(location, secrets), MAX_LOCATION_CHARS))
    },
    policy: decision.policy,
    matched_rule: decision.matched_rule ?? null,
    decision: decision.decision,
    reason: decision.reason,
    outcome: decision.outcome,
    option: decision.option
      ? {
        option_id: clipChars(redactText(decision.option.optionId, secrets), MAX_OPTION_ID_CHARS),
        kind: decision.option.kind
      }
      : null,
    delivered: entry.delivered === true,
    decided_at: entry.decidedAt ?? now
  };
}

export function createPermissionController(options = {}) {
  return new PermissionController(options);
}
