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
const MAX_OPTION_KIND_CHARS = 32;
const MAX_METHOD_CHARS = 128;
const MAX_REQUEST_ID_CHARS = 128;
const MAX_KIND_CHARS = 64;
const MAX_RAW_PATH_CHARS = 2048;
const MAX_CACHED_TOOL_CALLS = 512;
const MAX_CACHED_TITLE_CHARS = 512;
const MAX_SYMLINK_EXPANSIONS = 40;
const MAX_PATH_COMPONENTS = 4096;

function clipChars(value, maxChars) {
  const chars = Array.from(value);
  if (chars.length <= maxChars) return value;
  return `${chars.slice(0, maxChars).join("")}…`;
}

function singleLine(value) {
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
}

function auditText(value, secrets, maxChars) {
  return clipChars(redactText(singleLine(value), secrets), maxChars);
}

function auditRequestId(value, secrets) {
  if (typeof value === "string") return auditText(value, secrets, MAX_REQUEST_ID_CHARS);
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return null;
}

function isClosedTransportError(error) {
  if (!error || typeof error !== "object") return false;
  if (error.code === ERROR_CODES.PROCESS_EXITED) return true;
  const reason = error.details && typeof error.details === "object" ? error.details.reason : null;
  if (reason === "connection_closed" || reason === "unknown_request_id") return true;
  const message = typeof error.message === "string" ? error.message.toLowerCase() : "";
  return message.includes("transport closed") || message.includes("connection is closed") || message.includes("connection closed");
}

function defaultPathImpl(platform) {
  return platform === "win32" ? path.win32 : path.posix;
}

function splitPathComponents(text, pathImpl) {
  const pattern = pathImpl === path.win32 ? /[\\/]+/ : /\/+/;
  return text.split(pattern).filter((component) => component.length > 0);
}

function joinResolvedRoot(pathImpl, root, segments) {
  if (segments.length === 0) return root;
  return pathImpl.join(root, ...segments);
}

function normalizeCanonicalText(pathImpl, root, segments) {
  let joined = joinResolvedRoot(pathImpl, root, segments);
  if (pathImpl === path.win32) joined = joined.replace(/\\/g, "/");
  if (joined.length > 1 && joined.endsWith("/") && joined !== "/" && !/^[A-Za-z]:\/$/.test(joined)) {
    joined = joined.replace(/\/+$/, "");
  }
  return joined;
}

// Resolve an absolute path component by component on the original raw text, following symlinks in order.
// Lexical path.resolve() is intentionally avoided because it collapses "symlink/.." before symlink expansion.
// A component that is missing after traversing a symlink target (dangling symlink) or any path that cannot be
// verified is reported as unresolvable so callers can fail closed.
function resolveRealPath(input, { pathImpl, lstatSync, readlinkSync, maxSymlinks = MAX_SYMLINK_EXPANSIONS }) {
  if (typeof input !== "string" || input.length === 0 || input.includes("\0") || input.length > MAX_RAW_PATH_CHARS) {
    return { ok: false, reason: "invalid_path" };
  }
  if (!isAbsolutePath(input)) return { ok: false, reason: "not_absolute" };
  const rootText = pathImpl.parse(input).root;
  if (!rootText) return { ok: false, reason: "not_absolute" };
  let root = rootText;
  let segments = [];
  let queue = splitPathComponents(input.slice(rootText.length), pathImpl)
    .map((component) => ({ component, fromSymlink: false }));
  let symlinkExpansions = 0;
  let processed = 0;

  while (queue.length > 0) {
    processed += 1;
    if (processed > MAX_PATH_COMPONENTS) return { ok: false, reason: "too_many_components" };
    const item = queue.shift();
    const component = item.component;
    if (component === "" || component === ".") continue;
    if (component === "..") {
      if (segments.length > 0) segments.pop();
      continue;
    }
    const candidate = joinResolvedRoot(pathImpl, root, [...segments, component]);
    let stats;
    try {
      stats = lstatSync(candidate);
    } catch (error) {
      const code = error && typeof error.code === "string" ? error.code : null;
      if (code === "ENOENT") {
        if (item.fromSymlink) return { ok: false, reason: "dangling_symlink" };
        // The missing component has no symlink below it; resolve the remaining non-symlink suffix lexically.
        // A ".." after a missing component is rejected because it could re-enter an existing path with symlinks.
        segments.push(component);
        for (const rest of queue) {
          if (rest.component === "" || rest.component === ".") continue;
          if (rest.component === ".." || rest.fromSymlink) return { ok: false, reason: "unresolvable" };
          segments.push(rest.component);
        }
        break;
      }
      if (code === "ELOOP") return { ok: false, reason: "symlink_loop" };
      return { ok: false, reason: "unresolvable" };
    }
    if (stats && typeof stats.isSymbolicLink === "function" && stats.isSymbolicLink()) {
      symlinkExpansions += 1;
      if (symlinkExpansions > maxSymlinks) return { ok: false, reason: "symlink_loop" };
      let target;
      try {
        target = readlinkSync(candidate);
      } catch {
        return { ok: false, reason: "unresolvable" };
      }
      if (typeof target !== "string" || target.length === 0 || target.includes("\0")) {
        return { ok: false, reason: "unresolvable" };
      }
      const targetRoot = pathImpl.parse(target).root;
      const remaining = queue;
      if (targetRoot) {
        root = targetRoot;
        segments = [];
        queue = [
          ...splitPathComponents(target.slice(targetRoot.length), pathImpl).map((comp) => ({ component: comp, fromSymlink: true })),
          ...remaining
        ];
      } else {
        queue = [
          ...splitPathComponents(target, pathImpl).map((comp) => ({ component: comp, fromSymlink: true })),
          ...remaining
        ];
      }
      continue;
    }
    if (queue.length > 0 && stats && typeof stats.isDirectory === "function" && !stats.isDirectory()) {
      return { ok: false, reason: "not_a_directory" };
    }
    segments.push(component);
  }
  return { ok: true, path: normalizeCanonicalText(pathImpl, root, segments) };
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
  if (!Array.isArray(list)) return { paths, valid: false };
  let valid = true;
  for (const entry of list) {
    if (
      !isPlainObject(entry) ||
      typeof entry.path !== "string" ||
      entry.path.length === 0 ||
      entry.path.length > MAX_RAW_PATH_CHARS
    ) {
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

function permissionCacheKey(sessionId, toolCallId) {
  // JSON tuple encoding is collision-free for arbitrary sessionId / toolCallId strings (including NULs).
  return JSON.stringify([sessionId, toolCallId]);
}

export class PermissionPolicy {
  constructor(permissionConfig, {
    platform = process.platform,
    pathImpl = defaultPathImpl(platform),
    lstatSync = fs.lstatSync,
    readlinkSync = fs.readlinkSync
  } = {}) {
    if (typeof lstatSync !== "function" || typeof readlinkSync !== "function") {
      throw new TypeError("lstatSync and readlinkSync must be functions");
    }
    const validation = validatePermissionPolicy(permissionConfig, "$.permission");
    if (!validation.ok) {
      throw new AcpError(createError(
        ERROR_CODES.INVALID_PARAMS,
        "Permission policy configuration is invalid.",
        { retryable: false, details: { reason: "config_invalid", errors: validation.errors } }
      ));
    }
    this.platform = platform;
    this._pathImpl = pathImpl;
    this._lstatSync = lstatSync;
    this._readlinkSync = readlinkSync;
    this.rules = validation.value.allow.map((rule, index) => {
      let pathPrefixes = null;
      let ruleUsable = true;
      if (Array.isArray(rule.path_prefixes)) {
        pathPrefixes = [];
        for (const prefix of rule.path_prefixes) {
          const resolved = resolveRealPath(prefix, {
            pathImpl: this._pathImpl,
            lstatSync: this._lstatSync,
            readlinkSync: this._readlinkSync
          });
          if (!resolved.ok) {
            ruleUsable = false;
            break;
          }
          pathPrefixes.push(resolved.path);
        }
      }
      return {
        id: rule.id ?? `allow[${index}]`,
        toolKinds: Array.isArray(rule.tool_kinds) ? new Set(rule.tool_kinds) : null,
        pathPrefixes,
        usable: ruleUsable
      };
    });
  }

  evaluate({ cachedToolCall = null, requestToolCall = {}, options = [] } = {}) {
    const request = isPlainObject(requestToolCall) ? requestToolCall : {};
    const cached = isPlainObject(cachedToolCall) ? cachedToolCall : null;
    if (!cached) {
      // A permission request whose toolCallId was never announced for the current turn is fail-closed.
      return denyDecision(options, { policy: "default_deny", reason: "cache_miss", matchedRule: null });
    }

    let kindValid = cached.kindValid !== false && request.kindValid !== false;
    if (cached.kind !== undefined && cached.kind !== null && typeof cached.kind !== "string") kindValid = false;
    if (request.kind !== undefined && request.kind !== null && typeof request.kind !== "string") kindValid = false;
    if (!kindValid) {
      return denyDecision(options, { policy: "default_deny", reason: "invalid_kind", matchedRule: null });
    }
    const kinds = [];
    for (const source of [cached.kind, request.kind]) {
      if (typeof source === "string" && source.length > 0 && !kinds.includes(source)) kinds.push(source);
    }

    let locationsValid = cached.locationsValid !== false && request.locationsValid !== false;
    if (cached.locations !== undefined && cached.locations !== null && !Array.isArray(cached.locations)) locationsValid = false;
    if (request.locations !== undefined && request.locations !== null && !Array.isArray(request.locations)) locationsValid = false;
    const cachedLocations = Array.isArray(cached.locations) ? cached.locations : [];
    const requestLocations = Array.isArray(request.locations) ? request.locations : [];
    const rawLocations = [];
    for (const entry of [...cachedLocations, ...requestLocations]) {
      const raw = typeof entry === "string"
        ? entry
        : (isPlainObject(entry) && typeof entry.path === "string" ? entry.path : null);
      if (raw === null || raw.length === 0 || raw.length > MAX_RAW_PATH_CHARS) {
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
      const resolved = resolveRealPath(raw, {
        pathImpl: this._pathImpl,
        lstatSync: this._lstatSync,
        readlinkSync: this._readlinkSync
      });
      if (!resolved.ok) {
        locationsValid = false;
        continue;
      }
      canonicalLocations.push(resolved.path);
    }

    for (const rule of this.rules) {
      if (!rule.usable) continue;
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
  if (Object.prototype.hasOwnProperty.call(update, "kind") && update.kind !== undefined) {
    if (typeof update.kind === "string" && update.kind.length > 0 && update.kind.length <= MAX_KIND_CHARS) {
      entry.kind = update.kind;
      entry.kindValid = true;
    } else {
      entry.kind = null;
      entry.kindValid = false;
    }
  }
  if (typeof update.title === "string" && update.title.length > 0) {
    entry.title = clipChars(update.title, MAX_CACHED_TITLE_CHARS);
  }
  if (Object.prototype.hasOwnProperty.call(update, "locations") && update.locations !== undefined) {
    if (Array.isArray(update.locations)) {
      const extracted = extractLocations(update.locations);
      entry.locations = extracted.paths;
      entry.locationsValid = extracted.valid;
    } else {
      entry.locations = [];
      entry.locationsValid = false;
    }
  }
  if (Object.prototype.hasOwnProperty.call(update, "status") && update.status !== undefined) {
    if (typeof update.status === "string" && update.status.length > 0 && update.status.length <= 64) {
      entry.status = update.status;
    } else {
      entry.status = null;
    }
  }
}

export class PermissionController {
  constructor({
    profile,
    taskId = null,
    platform = process.platform,
    pathImpl = defaultPathImpl(platform),
    lstatSync = fs.lstatSync,
    readlinkSync = fs.readlinkSync,
    secrets = [],
    now = () => new Date().toISOString(),
    resolveTurnId = null,
    auditSink = null,
    reportIssue = null,
    logger = null,
    isKnownSession = null,
    hasRecordedUnsupported = null,
    isConnectionAlive = null,
    beforeRespond = null,
    maxCachedToolCalls = MAX_CACHED_TOOL_CALLS
  } = {}) {
    this._policy = new PermissionPolicy(isPlainObject(profile) ? profile.permission : undefined, {
      platform,
      pathImpl,
      lstatSync,
      readlinkSync
    });
    this._taskId = typeof taskId === "string" ? taskId : null;
    this._secrets = Array.isArray(secrets) ? secrets.filter((item) => typeof item === "string" && item.length > 0) : [];
    this._now = typeof now === "function" ? now : () => new Date().toISOString();
    this._resolveTurnId = typeof resolveTurnId === "function" ? resolveTurnId : () => null;
    this._auditSink = typeof auditSink === "function" ? auditSink : null;
    this._reportIssue = typeof reportIssue === "function" ? reportIssue : null;
    this._logger = logger;
    this._isKnownSession = typeof isKnownSession === "function" ? isKnownSession : null;
    this._hasRecordedUnsupported = typeof hasRecordedUnsupported === "function" ? hasRecordedUnsupported : null;
    this._isConnectionAlive = typeof isConnectionAlive === "function" ? isConnectionAlive : null;
    this._beforeRespond = typeof beforeRespond === "function"
      ? beforeRespond
      : () => new Promise((resolve) => setTimeout(resolve, 10));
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

  observeSessionUpdate(sessionId, update, meta = null) {
    if (isPlainObject(meta) && meta.replay === true) return;
    if (typeof sessionId !== "string" || sessionId.length === 0 || !isPlainObject(update)) return;
    const updateKind = update.sessionUpdate;
    if (updateKind !== "tool_call" && updateKind !== "tool_call_update") return;
    const toolCallId = update.toolCallId;
    if (typeof toolCallId !== "string" || toolCallId.length === 0 || toolCallId.length > MAX_TOOL_CALL_ID_CHARS) return;
    const key = permissionCacheKey(sessionId, toolCallId);
    let entry = this._toolCalls.get(key) ?? null;
    if (updateKind === "tool_call") {
      entry = { sessionId, toolCallId, kind: null, kindValid: true, title: null, locations: [], locationsValid: true, status: null };
      applyToolCallFields(entry, update);
    } else if (entry) {
      applyToolCallFields(entry, update);
    } else {
      entry = { sessionId, toolCallId, kind: null, kindValid: true, title: null, locations: [], locationsValid: true, status: null };
      applyToolCallFields(entry, update);
    }
    this._toolCalls.delete(key);
    this._toolCalls.set(key, entry);
    while (this._toolCalls.size > this._maxCachedToolCalls) {
      this._toolCalls.delete(this._toolCalls.keys().next().value);
    }
  }

  beginTurn(sessionId) {
    if (typeof sessionId !== "string" || sessionId.length === 0) return;
    this._cancellingSessions.delete(sessionId);
    for (const [key, entry] of [...this._toolCalls]) {
      if (entry.sessionId === sessionId) this._toolCalls.delete(key);
    }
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

  markUnfinishedToolCallsCancelled(sessionId) {
    if (typeof sessionId !== "string" || sessionId.length === 0) return [];
    const terminalStatuses = new Set(["completed", "failed", "cancelled"]);
    const cancelled = [];
    for (const entry of this._toolCalls.values()) {
      if (entry.sessionId !== sessionId) continue;
      if (terminalStatuses.has(entry.status)) continue;
      entry.status = "cancelled";
      if (typeof entry.toolCallId === "string") cancelled.push(entry.toolCallId);
    }
    return cancelled;
  }

  async handleAgentRequest(method, params, context) {
    if (method === "session/request_permission") {
      return this.#handlePermissionRequest(params, context);
    }
    const safeMethod = typeof method === "string" && method.length > 0 ? method.slice(0, MAX_METHOD_CHARS) : "unknown";
    this.#report("unsupported_request", auditText(safeMethod, this._secrets, MAX_METHOD_CHARS), {
      onceKey: `unsupported_request:${safeMethod}`
    });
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
    const entry = this._toolCalls.get(permissionCacheKey(sessionId, toolCallId));
    if (!entry) return null;
    return {
      kind: entry.kind,
      kindValid: entry.kindValid !== false,
      title: entry.title,
      locations: [...entry.locations],
      locationsValid: entry.locationsValid
    };
  }

  #connectionClosed() {
    if (this._disposed) return true;
    if (!this._isConnectionAlive) return false;
    try {
      return this._isConnectionAlive() !== true;
    } catch {
      return true;
    }
  }

  #respond(entry, outcome) {
    entry.delivered = false;
    if (this.#connectionClosed()) return;
    try {
      entry.context.respondResult({ outcome });
      entry.delivered = true;
    } catch (error) {
      entry.delivered = false;
      if (this.#connectionClosed() || isClosedTransportError(error)) return;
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
    if (this._isKnownSession && !this._isKnownSession(params.sessionId)) {
      this.#report("unknown_session_permission_request", auditText(params.sessionId, this._secrets, MAX_REQUEST_ID_CHARS), {
        onceKey: "unknown_session_permission_request"
      });
      return {
        error: {
          code: -32602,
          message: "Invalid params: sessionId is not a registered ACP session for this connection."
        }
      };
    }

    const toolCall = params.toolCall;
    const toolCallId = typeof toolCall.toolCallId === "string" &&
      toolCall.toolCallId.length > 0 &&
      toolCall.toolCallId.length <= MAX_TOOL_CALL_ID_CHARS
      ? toolCall.toolCallId
      : null;
    const cached = this.#lookupCached(params.sessionId, toolCallId);
    const hasRequestLocations = Object.prototype.hasOwnProperty.call(toolCall, "locations") && toolCall.locations !== undefined;
    const locationExtract = hasRequestLocations
      ? extractLocations(toolCall.locations)
      : { paths: [], valid: true };
    const hasRequestKind = Object.prototype.hasOwnProperty.call(toolCall, "kind") && toolCall.kind !== undefined;
    const requestKindValid = !hasRequestKind ||
      (typeof toolCall.kind === "string" && toolCall.kind.length > 0 && toolCall.kind.length <= MAX_KIND_CHARS);
    const requestSnapshot = {
      toolCallId,
      kind: requestKindValid && hasRequestKind ? toolCall.kind : null,
      kindValid: requestKindValid,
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
      if (this.#connectionClosed()) decision = cancelledDecision("connection_closed");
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
      if (!entry.delivered && this.#connectionClosed()) {
        entry.finalDecision = cancelledDecision("connection_closed");
        entry.decidedAt = this._now();
        entry.delivered = false;
      }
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
    const auditedMethod = auditText(method, this._secrets, MAX_METHOD_CHARS);
    if (this._hasRecordedUnsupported) {
      try {
        if (await this._hasRecordedUnsupported(auditedMethod) === true) return;
      } catch {
        if (this._logger && typeof this._logger.warn === "function") {
          this._logger.warn("unsupported_request_dedupe_failed", {
            task_id: this._taskId,
            error_code: ERROR_CODES.INTERNAL_ERROR,
            count: 1
          });
        }
      }
    }
    const turnId = this._resolveTurnId();
    const event = {
      type: "unsupported_client_request",
      task_id: this._taskId,
      turn_id: turnId,
      payload: {
        task_id: this._taskId,
        turn_id: turnId,
        method: auditedMethod,
        request_id: auditRequestId(requestId, this._secrets),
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
  const kind = decision.reason === "invalid_kind" ? null : (req.kind ?? cached?.kind ?? null);
  const safeOptionId = decision.option
    ? auditText(decision.option.optionId, secrets, MAX_OPTION_ID_CHARS)
    : null;
  let outcome;
  if (decision.outcome && decision.outcome.outcome === "selected") {
    const outcomeOptionId = typeof decision.outcome.optionId === "string" ? decision.outcome.optionId : "";
    outcome = {
      outcome: "selected",
      optionId: safeOptionId ?? auditText(outcomeOptionId, secrets, MAX_OPTION_ID_CHARS)
    };
  } else {
    outcome = { outcome: "cancelled" };
  }
  return {
    task_id: taskId,
    turn_id: entry.turnId,
    request_id: auditRequestId(entry.requestId, secrets),
    tool_call: {
      tool_call_id: req.toolCallId ? auditText(req.toolCallId, secrets, MAX_TOOL_CALL_ID_CHARS) : null,
      kind: typeof kind === "string" ? auditText(kind, secrets, MAX_KIND_CHARS) : null,
      title: typeof titleSource === "string" ? auditText(titleSource, secrets, MAX_TITLE_CHARS) : null,
      locations: locations.slice(0, MAX_AUDIT_LOCATIONS).map((location) => auditText(location, secrets, MAX_LOCATION_CHARS))
    },
    policy: decision.policy,
    matched_rule: decision.matched_rule ?? null,
    decision: decision.decision,
    reason: decision.reason,
    outcome,
    option: decision.option
      ? {
        option_id: safeOptionId,
        kind: auditText(decision.option.kind, secrets, MAX_OPTION_KIND_CHARS)
      }
      : null,
    delivered: entry.delivered === true,
    decided_at: entry.decidedAt ?? now
  };
}

export function createPermissionController(options = {}) {
  return new PermissionController(options);
}
