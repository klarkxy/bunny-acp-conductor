import fs from "node:fs";
import os from "node:os";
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
const DEFAULT_PERMISSION_TIMEOUT_MS = 300_000;

export const VALID_PERMISSION_MODES = new Set(["readonly", "workspace-write", "full-auto", "on-request"]);
export const DEFAULT_PERMISSION_MODE = "workspace-write";
const VALID_PERMISSION_DECISIONS = new Set(["allow_once", "allow_always", "reject_once", "reject_always", "cancel"]);
const READONLY_KINDS = new Set(["read", "search", "think"]);
const FILE_CHANGE_KINDS = new Set(["edit", "delete", "move"]);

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
  if (prefixKey.endsWith("/")) return candidateKey.startsWith(prefixKey);
  return candidateKey === prefixKey || candidateKey.startsWith(`${prefixKey}/`);
}

function defaultRealpathSync(target) {
  return fs.realpathSync.native(target);
}

function normalizePathForCompare(value, platform, pathImpl) {
  let text = value;
  if (platform === "win32" || pathImpl === path.win32) text = text.replace(/\\/g, "/");
  while (text.length > 1 && text.endsWith("/") && !/^[A-Za-z]:\/$/.test(text)) {
    text = text.slice(0, -1);
  }
  return compareKey(text, platform);
}

// Resolve one location against resolvedCwd using real paths. Existing targets use realpathSync.native;
// targets that do not exist yet resolve through their nearest existing ancestor directory before the
// remaining suffix is appended, so a workspace symlink cannot be used to write outside the workspace.
export function isLocationInsideCwd(targetPath, resolvedCwd, {
  platform = process.platform,
  pathImpl = defaultPathImpl(platform),
  realpathSync = defaultRealpathSync
} = {}) {
  if (
    typeof targetPath !== "string" ||
    targetPath.length === 0 ||
    targetPath.length > MAX_RAW_PATH_CHARS ||
    targetPath.includes("\0")
  ) {
    return false;
  }
  if (typeof resolvedCwd !== "string" || resolvedCwd.length === 0 || resolvedCwd.includes("\0")) {
    return false;
  }
  let cwdReal;
  try {
    cwdReal = realpathSync(resolvedCwd);
  } catch {
    return false;
  }
  let rawTarget;
  if (pathImpl.isAbsolute(targetPath)) {
    rawTarget = targetPath;
  } else {
    const separator = pathImpl === path.win32 ? "\\" : "/";
    const endsWithSeparator = resolvedCwd.endsWith("/") || resolvedCwd.endsWith("\\");
    rawTarget = endsWithSeparator
      ? `${resolvedCwd}${targetPath}`
      : `${resolvedCwd}${separator}${targetPath}`;
  }
  let current = rawTarget;
  const suffix = [];
  for (let step = 0; step < MAX_PATH_COMPONENTS; step += 1) {
    try {
      const resolved = realpathSync(current);
      const candidate = suffix.length > 0
        ? pathImpl.join(resolved, ...[...suffix].reverse())
        : resolved;
      const candidateKey = normalizePathForCompare(candidate, platform, pathImpl);
      const cwdKey = normalizePathForCompare(cwdReal, platform, pathImpl);
      return isPathInsideRoot(candidateKey, cwdKey);
    } catch (error) {
      const code = error && typeof error.code === "string" ? error.code : null;
      if (code !== "ENOENT" && code !== "ENOTDIR") return false;
      const parent = pathImpl.dirname(current);
      if (!parent || parent === current) return false;
      const base = pathImpl.basename(current);
      if (!base) return false;
      suffix.push(base);
      current = parent;
    }
  }
  return false;
}

function validatePermissionModeValue(mode, fieldPath = "$.permission_mode") {
  if (typeof mode !== "string" || !VALID_PERMISSION_MODES.has(mode)) {
    throw new AcpError(createError(
      ERROR_CODES.INVALID_PARAMS,
      "Permission mode is invalid.",
      {
        retryable: false,
        details: {
          reason: "config_invalid",
          errors: [{ path: fieldPath, message: "must be one of readonly, workspace-write, full-auto, on-request" }]
        }
      }
    ));
  }
  return mode;
}

function resolvePolicySelection(permissionConfig, options) {
  const explicitMode = options.permission_mode ?? options.permissionMode ?? options.mode ??
    (isPlainObject(permissionConfig)
      ? (permissionConfig.permission_mode ?? permissionConfig.permissionMode ?? permissionConfig.mode)
      : undefined);
  const cwd = (isPlainObject(permissionConfig)
    ? (permissionConfig.cwd ?? permissionConfig.resolvedCwd)
    : undefined) ?? options.cwd ?? options.resolvedCwd ?? process.cwd();
  if (typeof permissionConfig === "string") {
    return { legacy: false, mode: explicitMode ?? permissionConfig, cwd };
  }
  if (isPlainObject(permissionConfig) &&
    (Object.prototype.hasOwnProperty.call(permissionConfig, "default") ||
      Object.prototype.hasOwnProperty.call(permissionConfig, "allow")) &&
    (explicitMode === undefined || explicitMode === null)) {
    return { legacy: true, permissionConfig };
  }
  return { legacy: false, mode: explicitMode ?? DEFAULT_PERMISSION_MODE, cwd };
}

function categorizeKind(kind) {
  if (typeof kind !== "string" || kind.length === 0) return "other";
  if (READONLY_KINDS.has(kind)) return "read";
  if (FILE_CHANGE_KINDS.has(kind)) return kind;
  if (kind === "execute") return "execute";
  return "other";
}

function extractCommandText(toolCall) {
  const parts = [];
  const raw = toolCall?.rawInput;
  if (typeof raw === "string") {
    parts.push(raw);
  } else if (Array.isArray(raw)) {
    parts.push(raw.filter((item) => typeof item === "string").join(" "));
  } else if (isPlainObject(raw)) {
    for (const key of ["command", "cmd", "CommandLine", "script"]) {
      if (typeof raw[key] === "string") parts.push(raw[key]);
    }
    if (Array.isArray(raw.args)) {
      parts.push(raw.args.filter((item) => typeof item === "string").join(" "));
    }
  }
  if (typeof toolCall?.title === "string" && toolCall.title.length > 0) parts.push(toolCall.title);
  return parts.join("\n");
}

const DESTRUCTIVE_COMMAND_PATTERNS = [
  /(?:^|[;&|]\s*|\s)(?:sudo\s+)?rm\s+(?:-[^\s]+\s+)*(?:--\s+)?(?:\/(?:\*|\s|$)|~\/?(?:\s|$)|\$HOME\/?(?:\s|$)|["']\/(?:\*)?["'])/i,
  /\brm\s+(?:-[^\s]+\s+)*[A-Za-z]:[\\/]?\*?(?:\s|$)/i,
  /\b(?:rd|rmdir)\s+[^&|;\n]*(?:[A-Za-z]:[\\/]?(?:\*|\\|\s|$)|["']?\\\\[^"']*["']?)/i,
  /\bdel\s+(?:\/[a-zA-Z]\s+)*[A-Za-z]:[\\/]?\*?/i,
  /\bformat\s+[A-Za-z]:/i,
  /\bmkfs(?:\.\w+)?\b/i,
  /\bdd\s+[^&|;\n]*\bof=\/dev\//i,
  /\bdiskpart\b/i,
  /\b(?:remove-item|ri)\b[^&|;\n]*-recurse[^&|;\n]*(?:[A-Za-z]:[\\/]?(?:\*|\s|$)|["']\/(?:\*)?["'])/i,
  /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/
];

function isDestructiveCommand(commandText) {
  if (typeof commandText !== "string" || commandText.trim().length === 0) return false;
  return DESTRUCTIVE_COMMAND_PATTERNS.some((pattern) => pattern.test(commandText));
}

function selectManualOption(options, decision) {
  if (!Array.isArray(options) || !VALID_PERMISSION_DECISIONS.has(decision)) return null;
  if (decision === "cancel") return null;
  const exact = selectOption(options, decision);
  if (exact) return exact;
  if (decision === "allow_always") return selectOption(options, "allow_once");
  if (decision === "reject_always") return selectOption(options, "reject_once");
  return null;
}

function autoAllowDecision(options, { policy, reason }) {
  const chosen = selectOption(options, "allow_once") ?? selectOption(options, "allow_always");
  if (chosen) {
    return {
      decision: "allowed",
      outcome: { outcome: "selected", optionId: chosen.optionId },
      option: chosen,
      policy,
      reason,
      matched_rule: null
    };
  }
  return {
    decision: "denied",
    outcome: { outcome: "cancelled" },
    option: null,
    policy,
    reason: "no_allow_option",
    matched_rule: null
  };
}

function autoDenyDecision(options, { policy, reason }) {
  const chosen = selectOption(options, "reject_once");
  if (chosen) {
    return {
      decision: "denied",
      outcome: { outcome: "selected", optionId: chosen.optionId },
      option: chosen,
      policy,
      reason,
      matched_rule: null
    };
  }
  return {
    decision: "denied",
    outcome: { outcome: "cancelled" },
    option: null,
    policy,
    reason,
    matched_rule: null
  };
}

function pendingDecision() {
  return {
    decision: "pending",
    outcome: null,
    option: null,
    policy: "on-request",
    reason: "requires_approval",
    matched_rule: null
  };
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
  constructor(permissionConfig, options = {}) {
    const {
      platform = process.platform,
      pathImpl = defaultPathImpl(platform),
      lstatSync = fs.lstatSync,
      readlinkSync = fs.readlinkSync,
      realpathSync = defaultRealpathSync,
      homeDir = os.homedir()
    } = options;
    if (typeof lstatSync !== "function" || typeof readlinkSync !== "function") {
      throw new TypeError("lstatSync and readlinkSync must be functions");
    }
    if (typeof realpathSync !== "function") {
      throw new TypeError("realpathSync must be a function");
    }
    const selection = resolvePolicySelection(permissionConfig, options);
    this.platform = platform;
    this._pathImpl = pathImpl;
    this._lstatSync = lstatSync;
    this._readlinkSync = readlinkSync;
    this._realpathSync = realpathSync;
    this._homeDir = typeof homeDir === "string" && homeDir.length > 0 ? homeDir : os.homedir();
    this.mode = null;
    this.permissionMode = null;
    if (!selection.legacy) {
      this.mode = validatePermissionModeValue(selection.mode);
      this.permissionMode = this.mode;
      if (typeof selection.cwd !== "string" || selection.cwd.length === 0 || selection.cwd.includes("\0")) {
        throw new AcpError(createError(
          ERROR_CODES.INVALID_PARAMS,
          "Permission cwd is invalid.",
          {
            retryable: false,
            details: {
              reason: "config_invalid",
              errors: [{ path: "$.permission_mode.cwd", message: "must be a non-empty path string" }]
            }
          }
        ));
      }
      this._cwd = selection.cwd;
      this.rules = [];
      return;
    }
    const validation = validatePermissionPolicy(selection.permissionConfig, "$.permission");
    if (!validation.ok) {
      throw new AcpError(createError(
        ERROR_CODES.INVALID_PARAMS,
        "Permission policy configuration is invalid.",
        { retryable: false, details: { reason: "config_invalid", errors: validation.errors } }
      ));
    }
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
    if (this.mode !== null) {
      return this._evaluateMode({ cachedToolCall, requestToolCall, options });
    }
    return this._evaluateLegacy({ cachedToolCall, requestToolCall, options });
  }

  _evaluateLegacy({ cachedToolCall = null, requestToolCall = {}, options = [] } = {}) {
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

  _mergeModeToolCall(cachedToolCall, requestToolCall) {
    const req = isPlainObject(requestToolCall) ? requestToolCall : {};
    const cached = isPlainObject(cachedToolCall) ? cachedToolCall : {};
    let kindInvalid = req.kindValid === false || cached.kindValid === false;
    const reqOwnKind = Object.prototype.hasOwnProperty.call(req, "kind");
    if (reqOwnKind && req.hasKind !== false && req.kind !== undefined) {
      if (req.kind === null || typeof req.kind !== "string" || req.kind.length === 0 || req.kind.length > MAX_KIND_CHARS) {
        kindInvalid = true;
      }
    }
    if (typeof req.kind === "string" && (req.kind.length === 0 || req.kind.length > MAX_KIND_CHARS)) {
      kindInvalid = true;
    }
    if (Object.prototype.hasOwnProperty.call(cached, "kind") && cached.kind !== undefined && cached.kind !== null) {
      if (typeof cached.kind !== "string" || cached.kind.length === 0 || cached.kind.length > MAX_KIND_CHARS) {
        kindInvalid = true;
      }
    }
    let kind = null;
    if (typeof req.kind === "string" && req.kind.length > 0) kind = req.kind;
    else if (typeof cached.kind === "string" && cached.kind.length > 0) kind = cached.kind;

    let locationSource;
    const reqOwnLocations = Object.prototype.hasOwnProperty.call(req, "locations") && req.locations !== undefined;
    if (req.hasLocations === true || (req.hasLocations === undefined && reqOwnLocations)) {
      locationSource = req.locations;
    } else if (Object.prototype.hasOwnProperty.call(cached, "locations") && cached.locations !== undefined) {
      locationSource = cached.locations;
    } else {
      locationSource = [];
    }
    let locationsValid = req.locationsValid !== false && cached.locationsValid !== false;
    const locations = [];
    if (locationSource === null) {
      locationsValid = false;
    } else if (!Array.isArray(locationSource)) {
      locationsValid = false;
    } else {
      for (const entry of locationSource) {
        const raw = typeof entry === "string"
          ? entry
          : (isPlainObject(entry) && typeof entry.path === "string" ? entry.path : null);
        if (raw === null || raw.length === 0 || raw.length > MAX_RAW_PATH_CHARS) {
          locationsValid = false;
          continue;
        }
        if (!locations.includes(raw)) locations.push(raw);
      }
    }

    const reqOwnRawInput = Object.prototype.hasOwnProperty.call(req, "rawInput") && req.rawInput !== undefined;
    const hasReqRawInput = req.hasRawInput === true || (req.hasRawInput === undefined && reqOwnRawInput);
    const rawInput = hasReqRawInput
      ? req.rawInput
      : (Object.prototype.hasOwnProperty.call(cached, "rawInput") ? cached.rawInput : null);
    const title = typeof req.title === "string" && req.title.length > 0
      ? req.title
      : (typeof cached.title === "string" ? cached.title : "");
    return { kind, kindInvalid, locations, locationsValid, rawInput, title };
  }

  _sensitiveCredentialRoots() {
    const roots = [];
    const add = (value) => {
      if (typeof value === "string" && value.length > 0) roots.push(value);
    };
    const home = this._homeDir;
    if (typeof home === "string" && home.length > 0) {
      for (const relative of [".ssh", ".aws", ".gnupg", ".kube", ".azure", ".docker"]) {
        add(this._pathImpl.join(home, relative));
      }
      add(this._pathImpl.join(home, ".config", "gcloud"));
      add(this._pathImpl.join(home, ".config", "gh"));
      add(this._pathImpl.join(home, ".netrc"));
      add(this._pathImpl.join(home, ".git-credentials"));
      if (this.platform === "win32") {
        add(this._pathImpl.join(home, "AppData", "Roaming", "gcloud"));
        add(this._pathImpl.join(home, "AppData", "Roaming", "GitHub CLI"));
      }
    }
    if (this.platform === "win32") {
      if (typeof process.env.APPDATA === "string" && process.env.APPDATA.length > 0) {
        add(this._pathImpl.join(process.env.APPDATA, "gcloud"));
        add(this._pathImpl.join(process.env.APPDATA, "GitHub CLI"));
      }
    } else {
      for (const systemPath of ["/etc/ssh", "/etc/shadow", "/etc/gshadow", "/etc/sudoers"]) {
        add(systemPath);
      }
    }
    return roots;
  }

  _isSensitiveLocation(rawPath) {
    if (typeof rawPath !== "string" || rawPath.length === 0) return false;
    let absolute;
    if (this._pathImpl.isAbsolute(rawPath)) absolute = rawPath;
    else absolute = this._pathImpl.join(this._cwd, rawPath);
    const candidates = [absolute];
    try {
      candidates.push(this._realpathSync(absolute));
    } catch {
      // Missing paths are still compared lexically.
    }
    const rootKeys = this._sensitiveCredentialRoots()
      .map((root) => normalizePathForCompare(root, this.platform, this._pathImpl));
    for (const candidate of candidates) {
      const candidateKey = normalizePathForCompare(candidate, this.platform, this._pathImpl);
      if (rootKeys.some((rootKey) => isPathInsideRoot(candidateKey, rootKey))) return true;
    }
    return false;
  }

  _evaluateMode({ cachedToolCall = null, requestToolCall = {}, options = [] } = {}) {
    const policy = this.mode;
    if (policy === "full-auto") {
      return autoAllowDecision(options, { policy, reason: "full_auto_allowed" });
    }
    const merged = this._mergeModeToolCall(cachedToolCall, requestToolCall);
    if (merged.kindInvalid) {
      return autoDenyDecision(options, { policy, reason: "invalid_kind" });
    }
    if (!merged.locationsValid) {
      return autoDenyDecision(options, { policy, reason: "invalid_locations" });
    }
    const locations = merged.locations;
    const insideFlags = locations.map((location) => isLocationInsideCwd(location, this._cwd, {
      platform: this.platform,
      pathImpl: this._pathImpl,
      realpathSync: this._realpathSync
    }));
    const allInside = locations.length > 0 && insideFlags.every(Boolean);
    const anyOutside = insideFlags.some((inside) => !inside);
    const category = categorizeKind(merged.kind);
    const outsideReason = locations.length === 0 ? "locations_missing" : "path_outside_cwd";

    if (policy === "readonly") {
      if (category === "read") {
        return autoAllowDecision(options, { policy, reason: "readonly_read_allowed" });
      }
      return autoDenyDecision(options, { policy, reason: "readonly_denied" });
    }

    if (policy === "workspace-write") {
      if (category === "read") {
        if (locations.some((location) => this._isSensitiveLocation(location))) {
          return autoDenyDecision(options, { policy, reason: "sensitive_location" });
        }
        return autoAllowDecision(options, { policy, reason: "workspace_read_allowed" });
      }
      if (category === "edit" || category === "delete" || category === "move") {
        if (allInside) {
          return autoAllowDecision(options, { policy, reason: "workspace_inside_cwd" });
        }
        return autoDenyDecision(options, { policy, reason: outsideReason });
      }
      if (category === "execute") {
        if (isDestructiveCommand(extractCommandText(merged))) {
          return autoDenyDecision(options, { policy, reason: "destructive_command" });
        }
        return autoAllowDecision(options, { policy, reason: "workspace_execute_allowed" });
      }
      if (locations.length > 0 && anyOutside) {
        return autoDenyDecision(options, { policy, reason: "path_outside_cwd" });
      }
      return autoAllowDecision(options, { policy, reason: "workspace_other_allowed" });
    }

    // on-request: auto-allow cwd-internal read and edit; escalate everything else to Bunny.
    if (category === "read") {
      if (locations.length === 0 || !anyOutside) {
        return autoAllowDecision(options, { policy, reason: "on_request_read_allowed" });
      }
      return pendingDecision();
    }
    if (category === "edit") {
      if (allInside) {
        return autoAllowDecision(options, { policy, reason: "on_request_edit_inside" });
      }
      return pendingDecision();
    }
    return pendingDecision();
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
  if (Object.prototype.hasOwnProperty.call(update, "rawInput") && update.rawInput !== undefined) {
    entry.rawInput = update.rawInput;
  }
  if (Object.prototype.hasOwnProperty.call(update, "status") && update.status !== undefined) {
    if (typeof update.status === "string" && update.status.length > 0 && update.status.length <= 64) {
      entry.status = update.status;
    } else {
      entry.status = null;
    }
  }
}

export class PermissionCoordinator {
  constructor({
    setTimeout: setTimeoutFn = globalThis.setTimeout.bind(globalThis),
    clearTimeout: clearTimeoutFn = globalThis.clearTimeout.bind(globalThis),
    now = () => new Date().toISOString()
  } = {}) {
    if (typeof setTimeoutFn !== "function" || typeof clearTimeoutFn !== "function") {
      throw new TypeError("setTimeout and clearTimeout must be functions");
    }
    this._setTimeout = setTimeoutFn;
    this._clearTimeout = clearTimeoutFn;
    this._now = typeof now === "function" ? now : () => new Date().toISOString();
    this._pending = new Map();
  }

  // AbortSignal pending-permission cancellation adapted from openclaw/acpx@efc2088a
  // src/acp/client.ts (MIT, see ./acp/acpx-LICENSE.txt and ../THIRD_PARTY_NOTICES.md).
  enqueuePendingRequest({
    taskId,
    turnId = null,
    requestId,
    toolCall = null,
    options = [],
    onStateChange = null,
    timeoutMs = DEFAULT_PERMISSION_TIMEOUT_MS,
    signal = null
  } = {}) {
    if (signal?.aborted) {
      return Promise.resolve({ outcome: { outcome: "cancelled" } });
    }
    const requestIdText = String(requestId);
    const key = `${taskId}:${requestIdText}`;
    const existing = this._pending.get(key);
    if (existing) {
      this._settle(existing, { outcome: "cancelled" }, { notifyRunning: false });
    }
    const safeToolCall = isPlainObject(toolCall) ? toolCall : {};
    const locations = Array.isArray(safeToolCall.locations) ? [...safeToolCall.locations] : [];
    const optionList = Array.isArray(options) ? [...options] : [];
    const snapshot = {
      request_id: requestIdText,
      task_id: taskId,
      turn_id: turnId,
      tool_call_id: safeToolCall.toolCallId ?? null,
      kind: safeToolCall.kind ?? "other",
      title: safeToolCall.title ?? "",
      locations,
      available_decisions: optionList
        .filter((option) => isPlainObject(option))
        .map((option) => ({ option_id: option.optionId, kind: option.kind, name: option.name })),
      created_at: this._now()
    };
    let resolvePromise;
    const promise = new Promise((resolve) => { resolvePromise = resolve; });
    const entry = {
      key,
      taskId,
      turnId,
      requestId: requestIdText,
      snapshot,
      options: optionList,
      resolve: resolvePromise,
      timer: null,
      signal: signal && typeof signal.addEventListener === "function" ? signal : null,
      onAbort: null,
      onStateChange: typeof onStateChange === "function" ? onStateChange : null,
      settled: false
    };
    this._pending.set(key, entry);
    if (entry.signal) {
      entry.onAbort = () => {
        this._settle(entry, { outcome: "cancelled" }, { notifyRunning: false });
      };
      entry.signal.addEventListener("abort", entry.onAbort, { once: true });
    }
    const normalizedTimeout = typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs >= 0
      ? timeoutMs
      : DEFAULT_PERMISSION_TIMEOUT_MS;
    entry.timer = this._setTimeout(() => {
      const current = this._pending.get(key);
      if (!current || current !== entry || entry.settled) return;
      const rejectOnce = selectOption(entry.options, "reject_once");
      const outcome = rejectOnce
        ? { outcome: "selected", optionId: rejectOnce.optionId }
        : { outcome: "cancelled" };
      this._settle(entry, outcome, { notifyRunning: true });
    }, normalizedTimeout);
    try {
      entry.onStateChange?.("waiting_permission", clonePendingSnapshot(snapshot));
    } catch {
      // State-change notifications must not break request enqueueing.
    }
    return promise;
  }

  listPending(taskId) {
    const snapshots = [];
    for (const entry of this._pending.values()) {
      if (taskId !== undefined && entry.taskId !== taskId) continue;
      snapshots.push(clonePendingSnapshot(entry.snapshot));
    }
    return snapshots;
  }

  respond({ taskId, requestId, decision } = {}) {
    if (!VALID_PERMISSION_DECISIONS.has(decision)) {
      const error = new Error(`Invalid permission decision: ${String(decision)}`);
      error.code = "invalid_params";
      error.details = { decision };
      throw error;
    }
    const requestIdText = String(requestId);
    const key = `${taskId}:${requestIdText}`;
    const entry = this._pending.get(key);
    if (!entry) {
      const error = new Error("Pending permission request not found.");
      error.code = "permission_request_not_found";
      error.details = { task_id: taskId, request_id: requestIdText };
      throw error;
    }
    let outcome;
    if (decision === "cancel") {
      outcome = { outcome: "cancelled" };
    } else {
      const matched = selectManualOption(entry.options, decision);
      outcome = matched
        ? { outcome: "selected", optionId: matched.optionId }
        : { outcome: "cancelled" };
    }
    this._settle(entry, outcome, { notifyRunning: true });
    return outcome;
  }

  cancelTaskRequests(taskId) {
    let cancelled = 0;
    for (const entry of [...this._pending.values()]) {
      if (entry.taskId !== taskId) continue;
      this._settle(entry, { outcome: "cancelled" }, { notifyRunning: false });
      cancelled += 1;
    }
    return cancelled;
  }

  _settle(entry, outcome, { notifyRunning = false } = {}) {
    if (entry.settled) return outcome;
    entry.settled = true;
    if (entry.timer !== null) {
      try {
        this._clearTimeout(entry.timer);
      } catch {
        // Clearing a timer must not fail permission settlement.
      }
      entry.timer = null;
    }
    if (entry.signal && entry.onAbort) {
      try {
        entry.signal.removeEventListener("abort", entry.onAbort);
      } catch {
        // Abort listener cleanup is best effort.
      }
      entry.signal = null;
      entry.onAbort = null;
    }
    this._pending.delete(entry.key);
    entry.resolve({ outcome });
    if (notifyRunning && !this._hasPendingForTask(entry.taskId)) {
      try {
        entry.onStateChange?.("running", null);
      } catch {
        // State-change notifications must not break settlement.
      }
    }
    return outcome;
  }

  _hasPendingForTask(taskId) {
    for (const entry of this._pending.values()) {
      if (entry.taskId === taskId) return true;
    }
    return false;
  }
}

function clonePendingSnapshot(snapshot) {
  return {
    ...snapshot,
    locations: Array.isArray(snapshot.locations) ? [...snapshot.locations] : [],
    available_decisions: Array.isArray(snapshot.available_decisions)
      ? snapshot.available_decisions.map((decision) => ({ ...decision }))
      : []
  };
}

export class PermissionController {
  constructor({
    profile,
    taskId = null,
    platform = process.platform,
    pathImpl = defaultPathImpl(platform),
    lstatSync = fs.lstatSync,
    readlinkSync = fs.readlinkSync,
    realpathSync = null,
    homeDir = null,
    permissionMode = null,
    permission_mode = null,
    cwd = null,
    resolvedCwd = null,
    coordinator = null,
    permissionTimeoutMs = DEFAULT_PERMISSION_TIMEOUT_MS,
    onPermissionStateChange = null,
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
    const profileObject = isPlainObject(profile) ? profile : {};
    const explicitMode = permissionMode ?? permission_mode ?? profileObject.permission_mode ?? profileObject.permissionMode ?? null;
    const effectiveCwd = cwd ?? resolvedCwd ?? profileObject.cwd ?? process.cwd();
    const policyOptions = {
      platform,
      pathImpl,
      lstatSync,
      readlinkSync
    };
    if (typeof realpathSync === "function") policyOptions.realpathSync = realpathSync;
    if (typeof homeDir === "string" && homeDir.length > 0) policyOptions.homeDir = homeDir;
    if (explicitMode !== null && explicitMode !== undefined) {
      this._policy = new PermissionPolicy(explicitMode, { ...policyOptions, cwd: effectiveCwd });
    } else if (profileObject.permission !== undefined) {
      this._policy = new PermissionPolicy(profileObject.permission, policyOptions);
    } else {
      this._policy = new PermissionPolicy(
        { permission_mode: DEFAULT_PERMISSION_MODE, cwd: effectiveCwd },
        policyOptions
      );
    }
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
    this._coordinator = coordinator && typeof coordinator.enqueuePendingRequest === "function" &&
      typeof coordinator.respond === "function" && typeof coordinator.cancelTaskRequests === "function"
      ? coordinator
      : new PermissionCoordinator();
    this._permissionTimeoutMs = typeof permissionTimeoutMs === "number" &&
      Number.isFinite(permissionTimeoutMs) && permissionTimeoutMs >= 0
      ? permissionTimeoutMs
      : DEFAULT_PERMISSION_TIMEOUT_MS;
    this._onPermissionStateChange = typeof onPermissionStateChange === "function"
      ? onPermissionStateChange
      : null;
    this._pending = new Map();
    this._cancellingSessions = new Set();
    this._toolCalls = new Map();
    this._recordedUnsupported = new Set();
    this._disposed = false;
  }

  get coordinator() {
    return this._coordinator;
  }

  get permissionMode() {
    return this._policy.mode;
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
      entry = { sessionId, toolCallId, kind: null, kindValid: true, title: null, locations: [], locationsValid: true, status: null, rawInput: null };
      applyToolCallFields(entry, update);
    } else if (entry) {
      applyToolCallFields(entry, update);
    } else {
      entry = { sessionId, toolCallId, kind: null, kindValid: true, title: null, locations: [], locationsValid: true, status: null, rawInput: null };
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
      locationsValid: entry.locationsValid,
      rawInput: entry.rawInput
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
    if (entry.coordinatorPending) {
      entry.coordinatorPending = false;
      try {
        this._coordinator.respond({
          taskId: entry.taskId,
          requestId: entry.requestId,
          decision: "cancel"
        });
      } catch {
        // The coordinator entry may already be settled by timeout or task cancellation.
      }
    }
    this.#respond(entry, { outcome: "cancelled" });
    return true;
  }

  #finalizeDecision(entry, decision) {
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

  #decisionFromPendingOutcome(entry, outcome) {
    let normalized = { outcome: "cancelled" };
    if (isPlainObject(outcome)) {
      if (isPlainObject(outcome.outcome)) normalized = outcome.outcome;
      else if (typeof outcome.outcome === "string") normalized = outcome;
    }
    if (normalized.outcome === "selected" && typeof normalized.optionId === "string") {
      const matched = Array.isArray(entry.options)
        ? entry.options.find((option) => isPlainObject(option) && option.optionId === normalized.optionId)
        : null;
      const option = matched && typeof matched.kind === "string"
        ? { optionId: matched.optionId, kind: matched.kind }
        : null;
      if (option && option.kind.startsWith("allow")) {
        return {
          decision: "allowed",
          outcome: normalized,
          option,
          policy: "on-request",
          reason: "on_request_approved",
          matched_rule: null
        };
      }
      return {
        decision: "denied",
        outcome: normalized,
        option,
        policy: "on-request",
        reason: "on_request_rejected",
        matched_rule: null
      };
    }
    return cancelledDecision("on_request_cancelled");
  }

  async #resolvePendingDecision(entry) {
    const req = entry.request;
    const cached = entry.cached;
    const kind = typeof req.kind === "string" && req.kind.length > 0
      ? req.kind
      : (typeof cached?.kind === "string" && cached.kind.length > 0 ? cached.kind : null);
    const title = typeof req.title === "string" && req.title.length > 0
      ? req.title
      : (typeof cached?.title === "string" ? cached.title : "");
    let locations;
    if (req.hasLocations) {
      locations = Array.isArray(req.locations) ? [...req.locations] : [];
    } else {
      locations = Array.isArray(cached?.locations) ? [...cached.locations] : [];
    }
    let rawInput = null;
    const reqHasRawInput = req.hasRawInput === true || (
      req.hasRawInput === undefined &&
      Object.prototype.hasOwnProperty.call(req, "rawInput") &&
      req.rawInput !== undefined
    );
    if (reqHasRawInput) {
      rawInput = req.rawInput;
    } else if (cached && Object.prototype.hasOwnProperty.call(cached, "rawInput")) {
      rawInput = cached.rawInput;
    }
    const toolCall = {
      toolCallId: req.toolCallId ?? null,
      kind: kind ?? "other",
      title,
      locations
    };
    if (rawInput !== null && rawInput !== undefined) toolCall.rawInput = rawInput;
    entry.coordinatorPending = true;
    let outcome;
    try {
      outcome = await this._coordinator.enqueuePendingRequest({
        taskId: entry.taskId,
        turnId: entry.turnId,
        requestId: entry.requestId,
        toolCall,
        options: entry.options,
        onStateChange: this._onPermissionStateChange,
        timeoutMs: this._permissionTimeoutMs,
        signal: entry.signal
      });
    } catch {
      outcome = { outcome: "cancelled" };
    } finally {
      entry.coordinatorPending = false;
    }
    if (entry.settled) return;
    if (entry.signal?.aborted) {
      this.#finalizeDecision(entry, cancelledDecision("session_cancelling"));
      return;
    }
    this.#finalizeDecision(entry, this.#decisionFromPendingOutcome(entry, outcome));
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
    const hasRequestRawInput = Object.prototype.hasOwnProperty.call(toolCall, "rawInput") && toolCall.rawInput !== undefined;
    const requestSnapshot = {
      toolCallId,
      kind: requestKindValid && hasRequestKind ? toolCall.kind : null,
      kindValid: requestKindValid,
      hasKind: hasRequestKind,
      title: typeof toolCall.title === "string" && toolCall.title.length > 0 ? toolCall.title : null,
      locations: locationExtract.paths,
      locationsValid: locationExtract.valid,
      hasLocations: hasRequestLocations,
      rawInput: hasRequestRawInput ? toolCall.rawInput : undefined,
      hasRawInput: hasRequestRawInput
    };

    const entry = {
      requestId: context.requestId,
      taskId: this._taskId,
      sessionId: params.sessionId,
      request: requestSnapshot,
      cached,
      options: params.options,
      context,
      signal: context?.signal && typeof context.signal.addEventListener === "function" ? context.signal : null,
      settled: false,
      delivered: false,
      decidedAt: null,
      finalDecision: null,
      turnId: this._resolveTurnId(),
      coordinatorPending: false,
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
      else if (entry.signal?.aborted || this._cancellingSessions.has(entry.sessionId)) decision = cancelledDecision("session_cancelling");
      else {
        decision = this._policy.evaluate({
          cachedToolCall: entry.cached,
          requestToolCall: entry.request,
          options: entry.options
        });
      }
      if (decision.decision === "pending") {
        await this.#resolvePendingDecision(entry);
      } else {
        this.#finalizeDecision(entry, decision);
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
