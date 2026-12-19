import fs from "node:fs";
import path from "node:path";
import { ERROR_CODES, createError, isPlainObject } from "./errors.mjs";
import { EVENT_RETENTION_LIMITS } from "./limits.mjs";
import { resolveDataDir } from "./paths.mjs";

export const CONFIG_SCHEMA_VERSION = 1;
export const PROFILE_ID_PATTERN = /^[a-z][a-z0-9._-]{0,63}$/;
export const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const TOOL_KINDS = Object.freeze([
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "think",
  "execute",
  "fetch",
  "switch_mode",
  "other"
]);

export const DEFAULT_SETTINGS = Object.freeze({
  stderr_tail_bytes: 16384,
  max_event_bytes: 65536,
  max_events_per_task: 20000,
  result_page_default_chars: 30000,
  result_page_max_chars: 60000,
  transcript_page_default: 100,
  transcript_page_max: 500,
  log_max_bytes: 5 * 1024 * 1024
});

export const PROFILE_DEFAULTS = Object.freeze({
  cancel_grace_ms: 10000,
  setup_timeout_ms: 30000,
  max_concurrent_turns: 4
});

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const INTERNAL_ENV_KEY_PATTERN = /^(BUNNY_ACP_|MINIMAX_|NODE_TEST_)/i;
const SENSITIVE_ENV_KEY = /(?:^|[._-])(?:api[._-]?key|apikey|token|secret|passwd|password|credential|credentials|private[._-]?key|access[._-]?key|client[._-]?secret)(?:$|[._-])/i;
const SENSITIVE_VALUE_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{8,}/,
  /\bsk-[A-Za-z0-9_-]{8,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i
];

export function isAbsolutePath(value) {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) return false;
  if (value.startsWith("/")) return true;
  if (/^[A-Za-z]:[\\/]/.test(value)) return true;
  return value.startsWith("\\\\");
}

function hasControlChars(value) {
  return CONTROL_CHARS.test(value);
}

function valueLooksSensitive(value) {
  return SENSITIVE_VALUE_PATTERNS.some((pattern) => pattern.test(value));
}

function validateIntegerRange(value, fallback, min, max, fieldPath, errors) {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    errors.push({ path: fieldPath, message: `must be an integer between ${min} and ${max}` });
    return fallback;
  }
  return value;
}

function validateEnv(raw, fieldPath, errors) {
  const normalized = {};
  if (raw === undefined) return normalized;
  if (!isPlainObject(raw)) {
    errors.push({ path: fieldPath, message: "must be an object of string values" });
    return normalized;
  }
  for (const [key, value] of Object.entries(raw)) {
    const entryPath = `${fieldPath}.${key}`;
    const validName = ENV_NAME_PATTERN.test(key) && key.length <= 128;
    if (!validName) {
      errors.push({ path: entryPath, message: "environment variable name must match ^[A-Za-z_][A-Za-z0-9_]*$" });
    }
    if (typeof value !== "string") {
      errors.push({ path: entryPath, message: "value must be a string" });
      continue;
    }
    if (SENSITIVE_ENV_KEY.test(key)) {
      errors.push({ path: entryPath, message: "environment constants must not use credential-like names; use env_passthrough for values managed by the environment" });
    }
    if (valueLooksSensitive(value)) {
      errors.push({ path: entryPath, message: "environment constants must not contain credentials or secrets" });
    }
    if (validName) normalized[key] = value;
  }
  return normalized;
}

function validatePermission(raw, fieldPath, errors) {
  const before = errors.length;
  if (!isPlainObject(raw)) {
    errors.push({ path: fieldPath, message: "must be an object with default deny and an allow list" });
    return null;
  }
  for (const key of Object.keys(raw)) {
    if (key !== "default" && key !== "allow") {
      errors.push({ path: `${fieldPath}.${key}`, message: "unknown permission field" });
    }
  }
  if (raw.default !== "deny") {
    errors.push({ path: `${fieldPath}.default`, message: 'must be "deny"' });
  }
  const normalizedAllow = [];
  if (!Array.isArray(raw.allow)) {
    errors.push({ path: `${fieldPath}.allow`, message: "must be an array of permission rules" });
  } else {
    const seenRuleIds = new Set();
    raw.allow.forEach((rule, index) => {
      const rulePath = `${fieldPath}.allow[${index}]`;
      const ruleBefore = errors.length;
      if (!isPlainObject(rule)) {
        errors.push({ path: rulePath, message: "permission rule must be an object" });
        return;
      }
      for (const key of Object.keys(rule)) {
        if (key !== "id" && key !== "tool_kinds" && key !== "path_prefixes") {
          errors.push({ path: `${rulePath}.${key}`, message: "unknown permission rule field" });
        }
      }
      let id;
      if (rule.id !== undefined) {
        if (typeof rule.id !== "string" || rule.id.trim() === "" || rule.id.length > 64 || hasControlChars(rule.id)) {
          errors.push({ path: `${rulePath}.id`, message: "must be a non-empty string of at most 64 characters without control characters" });
        } else if (seenRuleIds.has(rule.id)) {
          errors.push({ path: `${rulePath}.id`, message: `duplicate permission rule id "${rule.id}"` });
        } else {
          seenRuleIds.add(rule.id);
          id = rule.id;
        }
      }
      let toolKinds;
      if (rule.tool_kinds !== undefined) {
        if (!Array.isArray(rule.tool_kinds) || rule.tool_kinds.length === 0) {
          errors.push({ path: `${rulePath}.tool_kinds`, message: "must be a non-empty array of tool kinds" });
        } else {
          toolKinds = [];
          const seenKinds = new Set();
          rule.tool_kinds.forEach((kind, kindIndex) => {
            if (typeof kind !== "string" || !TOOL_KINDS.includes(kind)) {
              errors.push({ path: `${rulePath}.tool_kinds[${kindIndex}]`, message: `must be one of ${TOOL_KINDS.join(", ")}` });
            } else if (seenKinds.has(kind)) {
              errors.push({ path: `${rulePath}.tool_kinds[${kindIndex}]`, message: `duplicate tool kind "${kind}"` });
            } else {
              seenKinds.add(kind);
              toolKinds.push(kind);
            }
          });
        }
      }
      let pathPrefixes;
      if (rule.path_prefixes !== undefined) {
        if (!Array.isArray(rule.path_prefixes) || rule.path_prefixes.length === 0) {
          errors.push({ path: `${rulePath}.path_prefixes`, message: "must be a non-empty array of absolute paths" });
        } else {
          pathPrefixes = [];
          rule.path_prefixes.forEach((prefix, prefixIndex) => {
            if (typeof prefix !== "string" || !isAbsolutePath(prefix) || hasControlChars(prefix)) {
              errors.push({ path: `${rulePath}.path_prefixes[${prefixIndex}]`, message: "must be an absolute path without control characters" });
            } else {
              pathPrefixes.push(prefix);
            }
          });
        }
      }
      if (rule.tool_kinds === undefined && rule.path_prefixes === undefined) {
        errors.push({ path: rulePath, message: "must define at least one of tool_kinds or path_prefixes" });
      }
      if (errors.length === ruleBefore) {
        const normalizedRule = {};
        if (id !== undefined) normalizedRule.id = id;
        if (toolKinds !== undefined) normalizedRule.tool_kinds = toolKinds;
        if (pathPrefixes !== undefined) normalizedRule.path_prefixes = pathPrefixes;
        normalizedAllow.push(normalizedRule);
      }
    });
  }
  if (errors.length > before) return null;
  return { default: "deny", allow: normalizedAllow };
}

export function validatePermissionPolicy(raw, fieldPath = "$.permission") {
  const errors = [];
  const value = validatePermission(raw, fieldPath, errors);
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value };
}

function validateProfile(raw, fieldPath, errors, seenIds) {
  const before = errors.length;
  if (!isPlainObject(raw)) {
    errors.push({ path: fieldPath, message: "profile must be an object" });
    return null;
  }
  const allowedKeys = new Set([
    "profile_id",
    "display_name",
    "command",
    "args",
    "env_passthrough",
    "env",
    "allowed_cwd_roots",
    "permission",
    "cancel_grace_ms",
    "setup_timeout_ms",
    "max_concurrent_turns"
  ]);
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) {
      errors.push({ path: `${fieldPath}.${key}`, message: "unknown profile field" });
    }
  }

  let profileId = null;
  if (typeof raw.profile_id !== "string" || !PROFILE_ID_PATTERN.test(raw.profile_id)) {
    errors.push({ path: `${fieldPath}.profile_id`, message: `must match ${PROFILE_ID_PATTERN.source}` });
  } else if (seenIds.has(raw.profile_id)) {
    errors.push({ path: `${fieldPath}.profile_id`, message: `duplicate profile_id "${raw.profile_id}"` });
  } else {
    seenIds.add(raw.profile_id);
    profileId = raw.profile_id;
  }

  let displayName = null;
  if (typeof raw.display_name !== "string" || raw.display_name.trim() === "" || Array.from(raw.display_name).length > 128) {
    errors.push({ path: `${fieldPath}.display_name`, message: "must be a non-empty string of at most 128 characters" });
  } else {
    displayName = raw.display_name;
  }

  let command = null;
  if (typeof raw.command !== "string" || raw.command.trim() === "") {
    errors.push({ path: `${fieldPath}.command`, message: "must be a non-empty executable name or absolute path" });
  } else if (raw.command !== raw.command.trim()) {
    errors.push({ path: `${fieldPath}.command`, message: "must not have leading or trailing whitespace" });
  } else if (hasControlChars(raw.command)) {
    errors.push({ path: `${fieldPath}.command`, message: "must not contain control characters" });
  } else if ((raw.command.includes("/") || raw.command.includes("\\")) && !isAbsolutePath(raw.command)) {
    errors.push({ path: `${fieldPath}.command`, message: "must be an executable name or an absolute path" });
  } else if (raw.command.length > 4096) {
    errors.push({ path: `${fieldPath}.command`, message: "must be at most 4096 characters" });
  } else {
    command = raw.command;
  }

  let args = null;
  if (!Array.isArray(raw.args)) {
    errors.push({ path: `${fieldPath}.args`, message: "must be an array of strings" });
  } else {
    args = [];
    raw.args.forEach((arg, index) => {
      if (typeof arg !== "string" || arg.includes("\0")) {
        errors.push({ path: `${fieldPath}.args[${index}]`, message: "must be a string without NUL characters" });
      } else {
        args.push(arg);
      }
    });
  }

  let envPassthrough = null;
  if (!Array.isArray(raw.env_passthrough)) {
    errors.push({ path: `${fieldPath}.env_passthrough`, message: "must be an array of environment variable names" });
  } else {
    envPassthrough = [];
    const seenNames = new Set();
    raw.env_passthrough.forEach((name, index) => {
      if (typeof name !== "string" || !ENV_NAME_PATTERN.test(name) || name.length > 128) {
        errors.push({ path: `${fieldPath}.env_passthrough[${index}]`, message: "must be an environment variable name matching ^[A-Za-z_][A-Za-z0-9_]*$" });
      } else if (seenNames.has(name)) {
        errors.push({ path: `${fieldPath}.env_passthrough[${index}]`, message: `duplicate environment variable name "${name}"` });
      } else {
        seenNames.add(name);
        envPassthrough.push(name);
      }
    });
  }

  const env = validateEnv(raw.env, `${fieldPath}.env`, errors);

  let allowedCwdRoots = [];
  if (raw.allowed_cwd_roots !== undefined) {
    if (!Array.isArray(raw.allowed_cwd_roots)) {
      errors.push({ path: `${fieldPath}.allowed_cwd_roots`, message: "must be an array of absolute directory paths" });
    } else {
      raw.allowed_cwd_roots.forEach((root, index) => {
        if (typeof root !== "string" || !isAbsolutePath(root) || hasControlChars(root)) {
          errors.push({ path: `${fieldPath}.allowed_cwd_roots[${index}]`, message: "must be an absolute path without control characters" });
        } else {
          allowedCwdRoots.push(root);
        }
      });
    }
  }

  const permission = validatePermission(raw.permission, `${fieldPath}.permission`, errors);
  const cancelGraceMs = validateIntegerRange(raw.cancel_grace_ms, PROFILE_DEFAULTS.cancel_grace_ms, 1000, 300000, `${fieldPath}.cancel_grace_ms`, errors);
  const setupTimeoutMs = validateIntegerRange(raw.setup_timeout_ms, PROFILE_DEFAULTS.setup_timeout_ms, 1000, 90000, `${fieldPath}.setup_timeout_ms`, errors);
  const maxConcurrentTurns = validateIntegerRange(raw.max_concurrent_turns, PROFILE_DEFAULTS.max_concurrent_turns, 1, 64, `${fieldPath}.max_concurrent_turns`, errors);

  if (errors.length > before) return null;
  return {
    profile_id: profileId,
    display_name: displayName,
    command,
    args,
    env_passthrough: envPassthrough,
    env,
    allowed_cwd_roots: allowedCwdRoots,
    permission,
    cancel_grace_ms: cancelGraceMs,
    setup_timeout_ms: setupTimeoutMs,
    max_concurrent_turns: maxConcurrentTurns
  };
}

function validateSettings(raw, errors) {
  const settings = { ...DEFAULT_SETTINGS };
  if (raw === undefined) return settings;
  if (!isPlainObject(raw)) {
    errors.push({ path: "$.settings", message: "must be an object" });
    return settings;
  }
  for (const key of Object.keys(raw)) {
    if (!Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, key)) {
      errors.push({ path: `$.settings.${key}`, message: "unknown setting" });
    }
  }
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    if (!Object.prototype.hasOwnProperty.call(raw, key)) continue;
    const value = raw[key];
    if (Object.prototype.hasOwnProperty.call(EVENT_RETENTION_LIMITS, key)) {
      const limits = EVENT_RETENTION_LIMITS[key];
      if (typeof value !== "number" || !Number.isInteger(value) || value < limits.min || value > limits.max) {
        errors.push({ path: `$.settings.${key}`, message: `must be an integer between ${limits.min} and ${limits.max}` });
        continue;
      }
      settings[key] = value;
      continue;
    }
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
      errors.push({ path: `$.settings.${key}`, message: "must be a positive integer" });
      continue;
    }
    if (key === "result_page_max_chars" && value > 60000) {
      errors.push({ path: "$.settings.result_page_max_chars", message: "must be between 1 and 60000" });
      continue;
    }
    if (key === "transcript_page_max" && value > 500) {
      errors.push({ path: "$.settings.transcript_page_max", message: "must be between 1 and 500" });
      continue;
    }
    settings[key] = value;
  }
  if (settings.result_page_default_chars > settings.result_page_max_chars) {
    errors.push({ path: "$.settings.result_page_default_chars", message: "must be <= result_page_max_chars" });
  }
  if (settings.transcript_page_default > settings.transcript_page_max) {
    errors.push({ path: "$.settings.transcript_page_default", message: "must be <= transcript_page_max" });
  }
  return settings;
}

export function validateConfig(raw) {
  const errors = [];
  if (!isPlainObject(raw)) {
    return { ok: false, errors: [{ path: "$", message: "config must be a JSON object" }] };
  }
  for (const key of Object.keys(raw)) {
    if (key !== "schemaVersion" && key !== "settings" && key !== "profiles") {
      errors.push({ path: `$.${key}`, message: "unknown config field" });
    }
  }
  if (raw.schemaVersion !== CONFIG_SCHEMA_VERSION) {
    const message = Number.isInteger(raw.schemaVersion) && raw.schemaVersion > CONFIG_SCHEMA_VERSION
      ? `schemaVersion ${raw.schemaVersion} is newer than supported version ${CONFIG_SCHEMA_VERSION}`
      : `must be ${CONFIG_SCHEMA_VERSION}`;
    errors.push({ path: "$.schemaVersion", message });
  }
  const settings = validateSettings(raw.settings, errors);
  const profiles = [];
  if (!Array.isArray(raw.profiles)) {
    errors.push({ path: "$.profiles", message: "must be an array of agent profiles" });
  } else {
    const seenIds = new Set();
    raw.profiles.forEach((profile, index) => {
      const normalized = validateProfile(profile, `$.profiles[${index}]`, errors, seenIds);
      if (normalized !== null) profiles.push(normalized);
    });
  }
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    config: {
      schemaVersion: CONFIG_SCHEMA_VERSION,
      settings,
      profiles
    }
  };
}

export function loadConfigFile(filePath) {
  let text;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    return {
      ok: false,
      errors: [{ path: "$", message: `Cannot read config file "${filePath}" (${error.code ?? "read_error"}).` }]
    };
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return {
      ok: false,
      errors: [{ path: "$", message: `Invalid JSON in config file: ${error.message}` }]
    };
  }
  return validateConfig(raw);
}

export function loadOptionalProfilesConfig(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  let configPath = typeof opts.configPath === "string" && opts.configPath.trim() !== "" ? opts.configPath : null;
  if (configPath === null) {
    const dataDir = typeof opts.dataDir === "string" && opts.dataDir.trim() !== ""
      ? opts.dataDir
      : resolveDataDir({ env: isPlainObject(opts.env) ? opts.env : process.env, homedir: opts.homedir });
    configPath = path.join(path.resolve(dataDir), "config.json");
  }
  let text;
  try {
    text = fs.readFileSync(configPath, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") {
      return { profiles: {}, exists: false, configPath };
    }
    throw createError("config_invalid", `Cannot read config file "${configPath}" (${error?.code ?? "read_error"}).`, {
      retryable: false,
      details: { reason: "config_invalid", configPath, errors: [{ path: "$", message: "config file could not be read" }] }
    });
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw createError("config_invalid", `Invalid JSON in config file "${configPath}": ${error.message}`, {
      retryable: false,
      details: { reason: "config_invalid", configPath, errors: [{ path: "$", message: `Invalid JSON in config file: ${error.message}` }] }
    });
  }
  const validation = validateConfig(raw);
  if (!validation.ok) {
    throw createError("config_invalid", `Invalid agent profile configuration in "${configPath}": ${formatConfigErrors(validation.errors)}`, {
      retryable: false,
      details: { reason: "config_invalid", configPath, errors: validation.errors }
    });
  }
  const profiles = {};
  for (const profile of validation.config.profiles) {
    profiles[profile.profile_id] = profile;
  }
  return {
    profiles,
    exists: true,
    configPath,
    schemaVersion: validation.config.schemaVersion,
    settings: validation.config.settings
  };
}

export function formatConfigErrors(errors) {
  return errors.map((error) => `${error.path}: ${error.message}`).join("; ");
}

function getEnvValue(env, name, platform) {
  if (env === null || typeof env !== "object") return undefined;
  if (Object.prototype.hasOwnProperty.call(env, name)) return env[name];
  if (platform === "win32") {
    const lower = name.toLowerCase();
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === lower) return env[key];
    }
  }
  return undefined;
}

function setEnvValue(target, name, value, platform) {
  if (platform === "win32") {
    const lower = name.toLowerCase();
    for (const key of Object.keys(target)) {
      if (key.toLowerCase() === lower) delete target[key];
    }
  }
  target[name] = value;
}

const WINDOWS_NATIVE_EXECUTABLE_EXTENSIONS = new Set([".exe", ".com"]);

export function resolveExecutable(command, { env = process.env, platform = process.platform } = {}) {
  if (typeof command !== "string" || command.length === 0) return null;
  const isFile = (candidate) => {
    try {
      return fs.statSync(candidate).isFile();
    } catch {
      return false;
    }
  };
  const isExecutable = (candidate) => {
    if (!isFile(candidate)) return false;
    if (platform === "win32") {
      return WINDOWS_NATIVE_EXECUTABLE_EXTENSIONS.has(path.extname(candidate).toLowerCase());
    }
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };

  if (isAbsolutePath(command)) {
    const resolved = path.resolve(command);
    return isExecutable(resolved) ? resolved : null;
  }
  if (command.includes("/") || command.includes("\\")) return null;

  const pathValue = getEnvValue(env, "PATH", platform);
  if (typeof pathValue !== "string" || pathValue.trim() === "") return null;
  const delimiter = platform === "win32" ? ";" : ":";
  const directories = pathValue
    .split(delimiter)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
    .filter((entry) => entry.length > 0);

  let extensions = [""];
  if (platform === "win32") {
    const pathExt = getEnvValue(env, "PATHEXT", platform);
    const extList = typeof pathExt === "string" && pathExt.trim() !== ""
      ? pathExt.split(";").map((item) => item.trim()).filter(Boolean)
      : [".COM", ".EXE", ".BAT", ".CMD"];
    extensions = ["", ...extList];
  }

  const tried = new Set();
  for (const directory of directories) {
    for (const extension of extensions) {
      const candidate = path.resolve(directory, `${command}${extension}`);
      if (tried.has(candidate)) continue;
      tried.add(candidate);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return null;
}

function realPathSync(target) {
  if (typeof fs.realpathSync.native === "function") return fs.realpathSync.native(target);
  return fs.realpathSync(target);
}

function isWithinRoot(candidate, root, platform) {
  const relative = path.relative(root, candidate);
  if (relative === "") return true;
  if (path.isAbsolute(relative)) return false;
  if (platform === "win32") {
    const lower = relative.toLowerCase();
    return lower !== ".." && !lower.startsWith("..\\") && !lower.startsWith("../");
  }
  return relative !== ".." && !relative.startsWith(`..${path.sep}`);
}

function launchError(code, message, details) {
  return { ok: false, error: createError(code, message, { retryable: false, details }) };
}

export function buildSpawnEnvironment(profile, env = process.env, platform = process.platform) {
  const childEnv = {};
  if (env !== null && typeof env === "object") {
    for (const [key, value] of Object.entries(env)) {
      if (typeof value !== "string") continue;
      if (INTERNAL_ENV_KEY_PATTERN.test(key)) continue;
      childEnv[key] = value;
    }
  }
  for (const [key, value] of Object.entries(profile.env)) {
    setEnvValue(childEnv, key, value, platform);
  }
  return childEnv;
}

export function prepareLaunchPlan(rawProfile, { cwd, env = process.env, platform = process.platform } = {}) {
  const profileErrors = [];
  const profile = validateProfile(rawProfile, "$.profile", profileErrors, new Set());
  if (profile === null) {
    return launchError(ERROR_CODES.INVALID_PARAMS, "Agent profile configuration is invalid.", { errors: profileErrors });
  }

  if (typeof cwd !== "string" || cwd.trim() === "") {
    return launchError(ERROR_CODES.CWD_NOT_ALLOWED, "Working directory is required.", { reason: "cwd_missing" });
  }
  if (!isAbsolutePath(cwd) || hasControlChars(cwd)) {
    return launchError(ERROR_CODES.CWD_NOT_ALLOWED, "Working directory must be an absolute path.", { reason: "cwd_not_absolute", cwd });
  }
  const resolvedCwd = path.resolve(cwd);
  let cwdStat;
  try {
    cwdStat = fs.statSync(resolvedCwd);
  } catch (error) {
    const reason = error && error.code === "ENOENT" ? "cwd_not_found" : "cwd_unreadable";
    return launchError(ERROR_CODES.CWD_NOT_ALLOWED, "Working directory does not exist or cannot be accessed.", { reason, cwd });
  }
  if (!cwdStat.isDirectory()) {
    return launchError(ERROR_CODES.CWD_NOT_ALLOWED, "Working directory is not a directory.", { reason: "cwd_not_directory", cwd });
  }
  let realCwd;
  try {
    realCwd = realPathSync(resolvedCwd);
  } catch {
    return launchError(ERROR_CODES.CWD_NOT_ALLOWED, "Working directory cannot be resolved.", { reason: "cwd_unresolvable", cwd });
  }

  if (profile.allowed_cwd_roots.length > 0) {
    let matched = false;
    for (const root of profile.allowed_cwd_roots) {
      const resolvedRoot = path.resolve(root);
      let rootStat;
      try {
        rootStat = fs.statSync(resolvedRoot);
      } catch {
        return launchError(ERROR_CODES.CWD_NOT_ALLOWED, "An allowed_cwd_roots entry is not accessible.", {
          reason: "allowed_root_not_found",
          root
        });
      }
      if (!rootStat.isDirectory()) {
        return launchError(ERROR_CODES.CWD_NOT_ALLOWED, "An allowed_cwd_roots entry is not a directory.", {
          reason: "allowed_root_not_directory",
          root
        });
      }
      let realRoot;
      try {
        realRoot = realPathSync(resolvedRoot);
      } catch {
        return launchError(ERROR_CODES.CWD_NOT_ALLOWED, "An allowed_cwd_roots entry cannot be resolved.", {
          reason: "allowed_root_unresolvable",
          root
        });
      }
      if (isWithinRoot(realCwd, realRoot, platform)) {
        matched = true;
        break;
      }
    }
    if (!matched) {
      return launchError(ERROR_CODES.CWD_NOT_ALLOWED, "Working directory is outside the profile's allowed_cwd_roots.", {
        reason: "outside_allowed_roots",
        cwd: realCwd,
        allowed_cwd_roots: [...profile.allowed_cwd_roots]
      });
    }
  }

  const resolvedCommand = resolveExecutable(profile.command, { env, platform });
  if (resolvedCommand === null) {
    return launchError(ERROR_CODES.AGENT_UNAVAILABLE, "Agent command was not found or is not executable.", {
      reason: "command_not_found",
      command: profile.command
    });
  }

  const childEnv = buildSpawnEnvironment(profile, env, platform);

  return {
    ok: true,
    plan: {
      profile_id: profile.profile_id,
      command: resolvedCommand,
      args: [...profile.args],
      cwd: realCwd,
      env: childEnv,
      shell: false
    }
  };
}
