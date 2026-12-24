/* Adapted from:
 * - openclaw/acpx @ efc2088abc49b0cb4fb867b4df9707b5ce90f72e
 *   src/runtime/public/probe.ts (probeRuntime, handshakeSnapshot, withInspectionClient, session-only inspection)
 * - Fei-Craft/Agent-Bridge @ 50f154f21fb7df37aaf65dfa0883a8b771e91911
 *   src/agent_bridge/codex_exec.py (looks_like_codex_version, exec_help_problem, codex_command_problem, _identity)
 * - sindresorhus/p-memoize @ 2822ff68ddecfef0abbddb8b52295f6d2f012fa4 (in-flight Promise sharing)
MIT License

Copyright (c) 2025 OpenClaw Team
Copyright (c) 2026 Fei2411
Copyright (c) Sindre Sorhus <sindresorhus@gmail.com> (https://sindresorhus.com)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { createError, isPlainObject } from "./errors.mjs";
import { buildInitializeParams, parseInitializeResult } from "./acp/protocol.mjs";
import { killProcessTreeSync, terminateProcessTree } from "./acp/process-tree.mjs";
import { resolveAgentLaunchPlan, launchEnvironment, checkLaunchInput } from './launch-plan.mjs';
import { redactText } from "./log.mjs";
import { getDataPaths, resolveDataDir } from "./paths.mjs";
import { PROFILE_ID_PATTERN, loadOptionalProfilesConfig, validateEnvConstants } from "./profiles.mjs";

export const BUILTIN_AGENT_SPECS = [
  { id: "opencode", name: "OpenCode", driver: "acp", command: "opencode", args: ["acp"] },
  { id: "claude-agent-acp", name: "Claude Agent ACP", driver: "acp", command: "claude-agent-acp", args: [] },
  { id: "gemini", name: "Gemini CLI", driver: "acp", command: "gemini", args: ["--acp"] },
  { id: "kimi", name: "Kimi CLI", driver: "acp", command: "kimi", args: ["acp"] },
  { id: "codex", name: "Codex CLI", driver: "codex", command: "codex", args: [] }
];

export const REQUIRED_CODEX_EXEC_FLAGS = Object.freeze([
  "--json",
  "--skip-git-repo-check",
  "--sandbox",
  "-C"
]);

const CACHE_SCHEMA_VERSION = 1;
const CUSTOM_AGENTS_SCHEMA_VERSION = 1;
const DEFAULT_PROBE_TIMEOUT_MS = 8000;
const DEFAULT_DISCOVERY_TIMEOUT_MS = 25_000;
const DEFAULT_PROBE_CONCURRENCY = 4;
const DEFAULT_CACHE_TTL_MS = 600_000;
const INITIALIZE_REQUEST_ID = 1;
const SESSION_NEW_REQUEST_ID = 2;
const MAX_PROBE_OUTPUT_CHARS = 64 * 1024;
const MAX_ACP_PROBE_LINE_BYTES = 4 * 1024 * 1024;
const ACP_PROBE_EXIT_DRAIN_MS = 500;

const inFlightSpecProbes = new Map();
const inFlightFullDiscoveries = new Map();
const activeProbePids = new Map();
let probeExitHookInstalled = false;

function ensureProbeExitHook() {
  if (probeExitHookInstalled) return;
  probeExitHookInstalled = true;
  process.once("exit", () => {
    for (const [pid, platform] of activeProbePids.entries()) {
      try {
        killProcessTreeSync(pid, { platform, processGroup: platform !== "win32" });
      } catch {
        // Best-effort synchronous cleanup on host exit.
      }
    }
    activeProbePids.clear();
  });
}

function registerProbeChild(child, platform) {
  if (!child || !Number.isInteger(child.pid) || child.pid <= 0) return;
  ensureProbeExitHook();
  activeProbePids.set(child.pid, platform);
}

function unregisterProbeChild(child) {
  if (!child || !Number.isInteger(child.pid)) return;
  activeProbePids.delete(child.pid);
}

const CODEX_VALUE_OPTIONS = new Set([
  "-c", "--config", "-i", "--image", "-m", "--model", "-p", "--profile",
  "-s", "--sandbox", "-a", "--ask-for-approval", "-C", "--cd", "--add-dir",
  "-o", "--output-last-message", "--output-schema", "--color",
  "--enable", "--disable", "--local-provider", "resume"
]);

function isForbiddenCodexFlag(arg) {
  if (typeof arg !== "string") return false;
  if (arg === "--full-auto" || arg.startsWith("--full-auto=")) return true;
  if (arg === "-a" || arg.startsWith("-a=")) return true;
  return arg.length > 2 && arg.startsWith("-a") && !arg.startsWith("--");
}

function findForbiddenCodexFlag(argv) {
  let expectsValue = false;
  for (const token of Array.isArray(argv) ? argv : []) {
    if (typeof token !== "string") continue;
    if (expectsValue) {
      expectsValue = false;
      continue;
    }
    if (isForbiddenCodexFlag(token)) return token;
    if (CODEX_VALUE_OPTIONS.has(token)) expectsValue = true;
  }
  return null;
}

function tokenizeCommandLine(value) {
  const tokens = [];
  const pattern = /"((?:[^"]|"")*)"|(\S+)/g;
  let match;
  while ((match = pattern.exec(value)) !== null) {
    const token = match[1] !== undefined ? match[1].replace(/""/g, '"') : match[2];
    if (token.length > 0) tokens.push(token);
  }
  return tokens;
}

function findForbiddenCodexFlagInLaunch(launch, rawArgs) {
  const fromRaw = findForbiddenCodexFlag(rawArgs);
  if (fromRaw !== null) return fromRaw;
  const spawnArgs = Array.isArray(launch?.spawnArgs) ? launch.spawnArgs : [];
  if (launch?.shimType === "cmd-wrapper" && spawnArgs.length > 0) {
    const fromPrefix = findForbiddenCodexFlag(spawnArgs.slice(0, -1));
    if (fromPrefix !== null) return fromPrefix;
    const last = spawnArgs[spawnArgs.length - 1];
    if (typeof last === "string") return findForbiddenCodexFlag(tokenizeCommandLine(last));
    return null;
  }
  return findForbiddenCodexFlag(spawnArgs);
}

export function looksLikeCodexVersion(text) {
  if (typeof text !== "string") return false;
  const firstLine = text.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0) ?? "";
  if (firstLine === "") return false;
  return /(?:^|\b)codex(?:-cli)?\b/i.test(firstLine) && /[0-9]+\.[0-9]+/.test(firstLine);
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function execHelpProblem(helpText) {
  const text = typeof helpText === "string" ? helpText : "";
  const missing = REQUIRED_CODEX_EXEC_FLAGS.filter((flag) => {
    const pattern = new RegExp(`(?:^|[\\s,\\[(/])${escapeRegExp(flag)}(?=$|[\\s,=\\]/)])`);
    return !pattern.test(text);
  });
  if (missing.length > 0) return `exec lacks ${missing.join(", ")}`;
  return null;
}

function fileIdentity(filePath) {
  if (typeof filePath !== "string" || filePath.length === 0) return null;
  try {
    const resolved = path.resolve(filePath);
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) return null;
    return { path: resolved, mtime_ms: stat.mtimeMs, size: stat.size };
  } catch {
    return null;
  }
}

function matchesFileIdentity(expected) {
  if (!isPlainObject(expected) || typeof expected.path !== "string") return true;
  const current = fileIdentity(expected.path);
  if (current === null) return false;
  return current.mtime_ms === expected.mtime_ms && current.size === expected.size;
}

function statToken(filePath) {
  try {
    const stat = fs.statSync(filePath);
    return { exists: true, mtime_ms: stat.mtimeMs, size: stat.size };
  } catch (error) {
    return { exists: false, code: error?.code ?? "ENOENT" };
  }
}

function envLookup(env, key, platform) {
  if (!env || typeof env !== "object") return "";
  if (platform === "win32") {
    const upper = key.toUpperCase();
    const match = Object.keys(env).find((name) => name.toUpperCase() === upper);
    return match && typeof env[match] === "string" ? env[match] : "";
  }
  return typeof env[key] === "string" ? env[key] : "";
}

function computeDiscoveryContextFingerprint({ configPath, customAgentsPath, env, platform, base = process.cwd() }) {
  return createHash("sha256").update(JSON.stringify({
    config: statToken(configPath),
    customAgents: statToken(customAgentsPath),
    platform,
    base: path.resolve(base),
    path: envLookup(env, "PATH", platform),
    pathext: platform === "win32" ? envLookup(env, "PATHEXT", platform) : ""
  })).digest("hex");
}

function quoteCmdArgument(value) {
  let text = String(value);
  text = text.replace(/(\\*)"/g, (_, backslashes) => backslashes + backslashes + '""');
  text = text.replace(/(\\+)$/, "$1$1");
  return '"' + text + '"';
}

function appendProbeArgs(launch, extraArgs) {
  const baseArgs = Array.isArray(launch.spawnArgs) ? [...launch.spawnArgs] : [];
  if (!Array.isArray(extraArgs) || extraArgs.length === 0) return baseArgs;
  if (launch.shimType === "cmd-wrapper" && baseArgs.length > 0) {
    const lastIndex = baseArgs.length - 1;
    const last = baseArgs[lastIndex];
    if (typeof last === "string" && last.startsWith('"') && last.endsWith('"')) {
      const quoted = extraArgs.map(quoteCmdArgument).join(" ");
      baseArgs[lastIndex] = `${last.slice(0, -1)} ${quoted}"`;
      return baseArgs;
    }
  }
  return [...baseArgs, ...extraArgs];
}

function deriveReadiness(agent) {
  const installed = agent.installed === true;
  const available = agent.available === true;
  if (isPlainObject(agent.readiness)) {
    return {
      installed: agent.readiness.installed === true,
      protocol_ready: agent.readiness.protocol_ready === true,
      session_ready: typeof agent.readiness.session_ready === "boolean" ? agent.readiness.session_ready : null
    };
  }
  // Conservative for legacy pre-v2.1 Codex cache entries that never verified exec --help.
  if (agent.driver === "codex" && typeof agent.probe_level !== "string") {
    return {
      installed,
      protocol_ready: false,
      session_ready: null
    };
  }
  return {
    installed,
    protocol_ready: available,
    session_ready: null
  };
}

function deriveProbeLevel(agent, readiness) {
  if (agent.probe_level === "none" || agent.probe_level === "installed" || agent.probe_level === "protocol" || agent.probe_level === "session") {
    return agent.probe_level;
  }
  if (readiness.session_ready === true) return "session";
  if (readiness.protocol_ready) return "protocol";
  if (readiness.installed) return "installed";
  return "none";
}

function sanitizeErrorMessage(value, maxChars = 300) {
  let text = value instanceof Error ? value.message : typeof value === "string" ? value : String(value ?? "unknown error");
  text = redactText(text).replace(/[\r\n]+/g, " ").trim();
  if (text.length === 0) text = "probe failed";
  return text.length > maxChars ? text.slice(0, maxChars) : text;
}

function probeError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function deriveAgentId(command) {
  const base = path.basename(command.replace(/\\/g, "/"));
  const dot = base.lastIndexOf(".");
  const stem = (dot > 0 ? base.slice(0, dot) : base).toLowerCase();
  let cleaned = stem
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z]+/, "")
    .replace(/[-._]+$/g, "");
  if (cleaned === "") cleaned = "agent";
  if (cleaned.length > 64) cleaned = cleaned.slice(0, 64).replace(/[-._]+$/g, "");
  if (!PROFILE_ID_PATTERN.test(cleaned)) {
    cleaned = ("agent-" + cleaned).replace(/[^a-z0-9._-]+/g, "-").slice(0, 64).replace(/[-._]+$/g, "");
    if (!PROFILE_ID_PATTERN.test(cleaned)) cleaned = "agent";
  }
  return cleaned;
}

function normalizeCustomAgent(customAgent) {
  if (!isPlainObject(customAgent)) {
    throw createError("invalid_params", "customAgent must be an object with a command.", { retryable: false });
  }
  const { command } = customAgent;
  if (typeof command !== "string" || command.trim() === "" || command.includes("\0") || /[\r\n]/.test(command)) {
    throw createError("invalid_params", "customAgent.command must be a non-empty command string.", { retryable: false });
  }
  const args = customAgent.args === undefined ? [] : customAgent.args;
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string" || arg.includes("\0"))) {
    throw createError("invalid_params", "customAgent.args must be an array of strings without NUL characters.", { retryable: false });
  }
  const envCheck = validateEnvConstants(customAgent.env, "$.customAgent.env");
  if (!envCheck.ok) {
    throw createError("invalid_params", "customAgent.env must contain only valid non-sensitive string constants.", {
      retryable: false,
      details: { errors: envCheck.errors }
    });
  }
  const driver = customAgent.driver === undefined ? "acp" : customAgent.driver;
  if (driver !== "acp" && driver !== "codex") {
    throw createError("invalid_params", 'customAgent.driver must be "acp" or "codex".', { retryable: false });
  }
  let id;
  if (customAgent.id !== undefined) {
    if (typeof customAgent.id !== "string" || !PROFILE_ID_PATTERN.test(customAgent.id)) {
      throw createError("invalid_params", "customAgent.id must match " + PROFILE_ID_PATTERN.source + ".", {
        retryable: false
      });
    }
    id = customAgent.id;
  } else {
    id = deriveAgentId(command);
  }
  const name = typeof customAgent.name === "string" && customAgent.name.trim() !== "" ? customAgent.name : id;
  return {
    id,
    name,
    driver,
    command,
    args: [...args],
    env: { ...envCheck.value },
    source: "custom"
  };
}
function invalidAgentEntry(agent, message, { sessionPreflight = false, cwd = null } = {}) {
  const id = typeof agent?.id === "string" && agent.id.trim() !== "" ? agent.id : null;
  if (!id) return null;
  const source = agent.source === "builtin" || agent.source === "config" || agent.source === "custom"
    ? agent.source
    : "custom";
  const driver = agent.driver === "codex" ? "codex" : "acp";
  const preflight = sessionPreflight
    ? (driver === "codex"
        ? {
            session_preflight: {
              checked: false,
              ready: null,
              supported: false,
              cwd,
              failure_phase: "validate",
              error_code: "invalid_params",
              error_message: message,
              reason: "codex_session_preflight_unsupported"
            }
          }
        : {
            session_preflight: {
              checked: false,
              ready: false,
              supported: true,
              cwd,
              failure_phase: "validate",
              error_code: "invalid_params",
              error_message: message
            }
          })
    : {};
  return {
    id,
    name: typeof agent.name === "string" && agent.name.trim() !== "" ? agent.name : id,
    driver,
    command: "",
    args: [],
    resolved_path: null,
    installed: false,
    available: false,
    reason: "probe_failed",
    version: null,
    capabilities: null,
    auth_status: "unknown",
    auth_methods: [],
    source,
    probe_level: "none",
    readiness: { installed: false, protocol_ready: false, session_ready: sessionPreflight && driver === "acp" ? false : null },
    failure_phase: "validate",
    error_message: message,
    error_code: "invalid_params",
    ...preflight,
    env: {}
  };
}

function normalizePersistedCustomSpec(entry) {
  if (!isPlainObject(entry) || typeof entry.id !== "string" || !PROFILE_ID_PATTERN.test(entry.id)) return null;
  const name = typeof entry.name === "string" && entry.name.trim() !== "" ? entry.name : entry.id;
  const driver = entry.driver === "codex" ? "codex" : "acp";
  const rawArgs = entry.args === undefined ? [] : entry.args;
  const rawEnv = entry.env === undefined ? {} : entry.env;
  if (entry.error_code === "invalid_params" || typeof entry.command !== "string" || entry.command.trim() === "") {
    return {
      id: entry.id,
      name,
      driver,
      command: "",
      args: [],
      env: {},
      source: "custom",
      invalid: true,
      error_message: typeof entry.error_message === "string" && entry.error_message.trim() !== ""
        ? entry.error_message
        : "Invalid custom registration launch options. Re-register without sensitive or internal options."
    };
  }
  try {
    checkLaunchInput({ command: entry.command, args: rawArgs, env: rawEnv });
  } catch (error) {
    if (error.code === "invalid_params") {
      return {
        id: entry.id,
        name,
        driver,
        command: "",
        args: [],
        env: {},
        source: "custom",
        invalid: true,
        error_message: "Invalid custom registration launch options. Re-register without sensitive or internal options."
      };
    }
    throw error;
  }
  return {
    id: entry.id,
    name,
    driver,
    command: entry.command,
    args: [...rawArgs],
    env: isPlainObject(rawEnv) ? { ...rawEnv } : {},
    source: "custom"
  };
}

function readCustomAgentsFile(customAgentsPath) {
  let text;
  try {
    text = fs.readFileSync(customAgentsPath, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") {
      return { ok: true, exists: false, agents: [] };
    }
    return { ok: false, exists: true, reason: `Cannot read custom-agents.json (${error?.code ?? "read_error"}).` };
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { ok: false, exists: true, reason: `Invalid JSON in custom-agents.json: ${error.message}` };
  }
  if (!isPlainObject(parsed) || parsed.schema_version !== CUSTOM_AGENTS_SCHEMA_VERSION || !Array.isArray(parsed.agents)) {
    return {
      ok: false,
      exists: true,
      reason: `Unsupported or invalid custom-agents.json schema (expected schema_version ${CUSTOM_AGENTS_SCHEMA_VERSION}).`
    };
  }
  return {
    ok: true,
    exists: true,
    agents: parsed.agents.map(normalizePersistedCustomSpec).filter((agent) => agent !== null)
  };
}

function writeJsonAtomically(targetPath, tempPrefix, payload) {
  const directory = path.dirname(targetPath);
  fs.mkdirSync(directory, { recursive: true });
  const tempPath = path.join(
    directory,
    `${tempPrefix}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
  );
  try {
    fs.writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    fs.renameSync(tempPath, targetPath);
  } catch (error) {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // Best effort cleanup for a failed atomic write.
    }
    throw error;
  }
}

function serializePersistedCustomSpec(spec) {
  if (spec.invalid) {
    return {
      id: spec.id,
      name: spec.name,
      driver: spec.driver,
      command: "",
      args: [],
      env: {},
      source: "custom",
      error_code: "invalid_params",
      error_message: spec.error_message
    };
  }
  return {
    id: spec.id,
    name: spec.name,
    driver: spec.driver,
    command: spec.command,
    args: [...spec.args],
    env: { ...spec.env },
    source: "custom"
  };
}

function saveCustomAgentRegistration(customAgentsPath, spec) {
  const loaded = readCustomAgentsFile(customAgentsPath);
  if (!loaded.ok) {
    process.stderr.write(`[bunny-acp-conductor] refusing to overwrite corrupt/unsupported ${path.basename(customAgentsPath)}: ${loaded.reason}\n`);
    throw createError("config_invalid", `Cannot save custom agent registration: ${loaded.reason}`, {
      retryable: false,
      details: { reason: "custom_agents_invalid", path: customAgentsPath }
    });
  }
  const existing = loaded.agents.filter((entry) => entry.id !== spec.id);
  const agents = [...existing, spec].map(serializePersistedCustomSpec);
  writeJsonAtomically(customAgentsPath, ".custom-agents", {
    schema_version: CUSTOM_AGENTS_SCHEMA_VERSION,
    updated_at: new Date().toISOString(),
    agents
  });
}

function loadPersistedCustomSpecs(dataDir) {
  const paths = getDataPaths(dataDir);
  const loaded = readCustomAgentsFile(paths.customAgents);
  if (!loaded.ok) {
    process.stderr.write(`[bunny-acp-conductor] skipping corrupt/unsupported ${path.basename(paths.customAgents)}: ${loaded.reason}\n`);
    return [];
  }
  if (loaded.exists) {
    return loaded.agents;
  }
  // Legacy fallback: only when custom-agents.json does not exist yet.
  const byId = new Map();
  const cached = readCacheFile(paths.discoveryCache);
  if (cached) {
    for (const agent of cached.agents) {
      if (agent.source !== "custom" || byId.has(agent.id)) continue;
      const spec = normalizePersistedCustomSpec(agent);
      if (spec) byId.set(spec.id, spec);
    }
  }
  return [...byId.values()];
}

export function registeredCustomAgent(dataDir, id) {
  return loadPersistedCustomSpecs(dataDir).find((agent) => agent.id === id) ?? null;
}

function buildCandidateSpecs({ dataDir, configPath, customSpec }) {
  const specs = BUILTIN_AGENT_SPECS.map((spec) => ({
    id: spec.id,
    name: spec.name,
    driver: spec.driver,
    command: spec.command,
    args: [...spec.args],
    env: {},
    source: "builtin"
  }));
  const indexById = new Map(specs.map((spec, index) => [spec.id, index]));

  const upsert = (spec) => {
    if (indexById.has(spec.id)) {
      specs[indexById.get(spec.id)] = spec;
    } else {
      indexById.set(spec.id, specs.length);
      specs.push(spec);
    }
  };

  for (const spec of loadPersistedCustomSpecs(dataDir)) {
    upsert(spec);
  }

  const loaded = loadOptionalProfilesConfig({ configPath });
  for (const [profileId, profile] of Object.entries(loaded.profiles)) {
    upsert({
      id: profileId,
      name: profile.display_name,
      driver: profile.driver ?? "acp",
      command: profile.command,
      args: [...profile.args],
      env: { ...profile.env },
      source: "config"
    });
  }

  if (customSpec !== null && customSpec !== undefined) {
    if (loaded.profiles && Object.prototype.hasOwnProperty.call(loaded.profiles, customSpec.id)) {
      throw createError(
        "invalid_params",
        `customAgent.id "${customSpec.id}" conflicts with a profile in config.json. Use a distinct id or update config.json.`,
        { retryable: false, details: { agent_id: customSpec.id, reason: "config_profile_conflict" } }
      );
    }
    upsert({ ...customSpec, explicitCustom: true });
  }
  return specs;
}

function normalizeCachedAgent(agent) {
  if (!isPlainObject(agent) || typeof agent.id !== "string" || agent.id.trim() === "") return null;
  const rawArgs = agent.args === undefined ? [] : agent.args;
  const rawEnv = agent.env === undefined ? {} : agent.env;
  if (agent.error_code === "invalid_params" && agent.available === false) {
    return invalidAgentEntry(
      agent,
      typeof agent.error_message === "string" && agent.error_message.trim() !== ""
        ? agent.error_message
        : "Invalid cached launch options. Re-register without sensitive or internal options."
    );
  }
  try {
    checkLaunchInput({ command: agent.command, args: rawArgs, env: rawEnv });
  } catch (error) {
    if (error.code === "invalid_params") {
      return invalidAgentEntry(
        agent,
        "Invalid cached launch options. Re-register without sensitive or internal options."
      );
    }
    throw error;
  }
  const authStatus = agent.auth_status === "ready" || agent.auth_status === "auth_required" || agent.auth_status === "unknown"
    ? agent.auth_status
    : "unknown";
  const reason = agent.reason === "executable_not_found" || agent.reason === "probe_failed" ? agent.reason : null;
  const readiness = deriveReadiness(agent);
  const probeLevel = deriveProbeLevel(agent, readiness);
  return {
    ...agent,
    args: [...rawArgs],
    resolved_path: typeof agent.resolved_path === "string" ? agent.resolved_path : null,
    installed: agent.installed === true,
    available: agent.available === true,
    reason,
    probe_level: probeLevel,
    readiness,
    failure_phase: typeof agent.failure_phase === "string" ? agent.failure_phase : null,
    version: typeof agent.version === "string" ? agent.version : null,
    capabilities: isPlainObject(agent.capabilities) ? agent.capabilities : null,
    auth_status: authStatus,
    auth_methods: Array.isArray(agent.auth_methods) ? agent.auth_methods : [],
    error_message: typeof agent.error_message === "string" ? agent.error_message : null,
    ...(typeof agent.error_code === "string" ? { error_code: agent.error_code } : {}),
    ...(isPlainObject(agent.session_preflight) ? { session_preflight: agent.session_preflight } : {}),
    env: isPlainObject(agent.env) ? { ...agent.env } : {}
  };
}

function readCacheFile(cachePath) {
  let text;
  try {
    text = fs.readFileSync(cachePath, "utf8");
  } catch {
    return null;
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed) || parsed.schema_version !== CACHE_SCHEMA_VERSION) return null;
  if (typeof parsed.discovered_at !== "string" || !Number.isFinite(Date.parse(parsed.discovered_at))) return null;
  if (!Array.isArray(parsed.agents)) return null;
  const agents = parsed.agents.map(normalizeCachedAgent).filter((agent) => agent !== null);
  return { ...parsed, agents };
}
function isFreshCacheValid(parsed, { cacheTtlMs, contextFingerprint, targetAgentId = null }) {
  if (parsed === null) return false;
  if (!targetAgentId && parsed.complete === false) return false;
  const age = Date.now() - Date.parse(parsed.discovered_at);
  if (age < 0 || age > cacheTtlMs) return false;
  if (typeof parsed.cache_fingerprint === "string" && typeof contextFingerprint === "string" && parsed.cache_fingerprint !== contextFingerprint) {
    return false;
  }
  const agentsToCheck = targetAgentId
    ? parsed.agents.filter((agent) => agent.id === targetAgentId)
    : parsed.agents;
  if (targetAgentId && agentsToCheck.length === 0) return false;
  for (const agent of agentsToCheck) {
    if (agent.failure_phase === "discovery_timeout") return false;
    // Legacy pre-v2.1 Codex cache entries without exec --help verification must be re-probed.
    if (agent.driver === "codex" && agent.installed === true && !agent.readiness?.protocol_ready && agent.available === true) {
      return false;
    }
    if (agent.file_identity && !matchesFileIdentity(agent.file_identity)) return false;
    if (agent.entry_identity && !matchesFileIdentity(agent.entry_identity)) return false;
  }
  return true;
}

export function cachedAvailableIds(dataDir, { configPath, env = process.env, platform = process.platform, cacheTtlMs = DEFAULT_CACHE_TTL_MS } = {}) {
  const paths = getDataPaths(dataDir);
  const resolvedConfigPath = typeof configPath === "string" && configPath.trim() !== "" ? path.resolve(configPath) : paths.config;
  const contextFingerprint = computeDiscoveryContextFingerprint({
    configPath: resolvedConfigPath,
    customAgentsPath: paths.customAgents,
    env,
    platform
  });
  const parsed = readCacheFile(paths.discoveryCache);
  if (parsed === null) return [];
  const age = Date.now() - Date.parse(parsed.discovered_at);
  if (age < 0 || age > cacheTtlMs) return [];
  if (typeof parsed.cache_fingerprint === "string" && parsed.cache_fingerprint !== contextFingerprint) return [];
  return parsed.agents
    .filter((agent) => {
      if (!agent || agent.available !== true) return false;
      if (agent.file_identity && !matchesFileIdentity(agent.file_identity)) return false;
      if (agent.entry_identity && !matchesFileIdentity(agent.entry_identity)) return false;
      return true;
    })
    .map((agent) => agent.id);
}

function readFreshCache(cachePath, cacheTtlMs, options = {}) {
  const parsed = readCacheFile(cachePath);
  if (!isFreshCacheValid(parsed, { cacheTtlMs, ...options })) return null;
  return parsed;
}

function writeCacheAtomically(cachePath, payload) {
  writeJsonAtomically(cachePath, ".discovery-cache", payload);
}

function availableIds(agents) {
  return agents.filter((agent) => agent && agent.available === true).map((agent) => agent.id);
}

export function cachedAgent(dataDir, id) {
  return readCacheFile(getDataPaths(dataDir).discoveryCache)?.agents.find(agent => agent.id === id);
}

function spawnProbe(launch, args, env, platform) {
  const child = spawn(launch.spawnCommand, args, {
    cwd: launch.cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
    windowsHide: true,
    detached: platform !== "win32",
    ...launch.spawnOptions
  });
  registerProbeChild(child, platform);
  return child;
}

async function cleanupProbeChild(child, platform, probeTimeoutMs) {
  if (!child) return;
  try {
    if (child.stdin && !child.stdin.destroyed) child.stdin.end();
  } catch {
    // Best effort stdin close.
  }
  const pid = Number.isInteger(child.pid) ? child.pid : null;
  try {
    await terminateProcessTree(pid, {
      platform,
      child,
      confirmTimeoutMs: Math.max(500, Math.min(2000, probeTimeoutMs))
    });
  } catch {
    // Termination is best effort; streams are destroyed below.
  }
  // On POSIX detached process groups, ensure surviving grandchildren are signalled even if the leader already exited.
  if (pid !== null && platform !== "win32") {
    try {
      killProcessTreeSync(pid, { platform, processGroup: true });
    } catch {
      // Group already empty or gone.
    }
  }
  unregisterProbeChild(child);
  for (const stream of [child.stdin, child.stdout, child.stderr]) {
    try {
      if (stream && typeof stream.destroy === "function") stream.destroy();
    } catch {
      // Best effort stream cleanup.
    }
  }
}

function isAuthRequiredError(error) {
  if (!isPlainObject(error)) return false;
  if (error.code === -32000) return true;
  const message = typeof error.message === "string" ? error.message : "";
  return /authentication required|auth required|unauthori[sz]ed|login required/i.test(message);
}

function failedProbe(message, authStatus, errorCode, failurePhase = null, extra = {}) {
  return {
    available: false,
    reason: "probe_failed",
    probe_level: "installed",
    readiness: { installed: true, protocol_ready: false, session_ready: null },
    failure_phase: failurePhase,
    version: null,
    capabilities: null,
    auth_status: authStatus || "unknown",
    auth_methods: [],
    error_message: sanitizeErrorMessage(message),
    ...(typeof errorCode === "string" ? { error_code: errorCode } : {}),
    ...extra
  };
}

async function probeAcp(launch, { env, platform, probeTimeoutMs, sessionPreflight = false, cwd = null }) {
  let child;
  const effectiveCwd = sessionPreflight && typeof cwd === "string" && cwd.length > 0 ? cwd : launch.cwd;
  try {
    child = spawnProbe({ ...launch, cwd: effectiveCwd }, launch.spawnArgs, env, platform);
  } catch (error) {
    const errMsg = sanitizeErrorMessage(error);
    return failedProbe(
      errMsg,
      "unknown",
      typeof error?.code === "string" ? error.code : "spawn_failed",
      "initialize",
      sessionPreflight
        ? {
            readiness: { installed: true, protocol_ready: false, session_ready: false },
            session_preflight: {
              checked: true,
              ready: false,
              supported: true,
              cwd: effectiveCwd,
              failure_phase: "initialize",
              error_code: typeof error?.code === "string" ? error.code : "spawn_failed",
              error_message: errMsg
            }
          }
        : {}
    );
  }

  const deadline = Date.now() + Math.max(1, probeTimeoutMs);
  const stdoutDecoder = new StringDecoder("utf8");
  let buffered = "";
  let stderrTail = "";
  let exitInfo = null;
  let spawnError = null;
  let stdoutEnded = false;
  let exitDrainTimer = null;
  const pending = new Map();

  const rejectAllPending = (err) => {
    if (exitDrainTimer !== null) {
      clearTimeout(exitDrainTimer);
      exitDrainTimer = null;
    }
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    pending.clear();
  };

  const replyToAgentRequest = (message) => {
    if (!child.stdin || child.stdin.destroyed) return;
    const response = message.method === "session/request_permission"
      ? { jsonrpc: "2.0", id: message.id, result: { outcome: { outcome: "cancelled" } } }
      : { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not supported during discovery probe." } };
    try {
      child.stdin.write(JSON.stringify(response) + "\n", () => {});
    } catch {
      // Best effort reply to agent-initiated request during probe.
    }
  };

  const handleStdoutLine = (rawLine) => {
    const line = rawLine.replace(/\r$/, "");
    if (line.trim() === "") return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!isPlainObject(message)) return;
    const hasId = Object.prototype.hasOwnProperty.call(message, "id") && message.id !== undefined && message.id !== null;
    const hasMethod = typeof message.method === "string" && message.method.length > 0;
    const hasResult = Object.prototype.hasOwnProperty.call(message, "result");
    const hasError = Object.prototype.hasOwnProperty.call(message, "error");
    if (hasMethod && hasId) {
      // Incoming agent-to-client JSON-RPC request: never resolve our outgoing pending requests.
      replyToAgentRequest(message);
      return;
    }
    if (!hasMethod && hasId && (hasResult || hasError) && pending.has(message.id)) {
      const entry = pending.get(message.id);
      pending.delete(message.id);
      clearTimeout(entry.timer);
      entry.resolve(message);
    }
  };

  const flushBufferedLines = (finalFlush = false) => {
    let newlineIndex;
    while ((newlineIndex = buffered.indexOf("\n")) >= 0) {
      const line = buffered.slice(0, newlineIndex);
      buffered = buffered.slice(newlineIndex + 1);
      handleStdoutLine(line);
    }
    if (finalFlush) {
      const tail = buffered + stdoutDecoder.end();
      buffered = "";
      if (tail.trim() !== "") handleStdoutLine(tail);
    }
  };

  const failOnExitAfterDrain = () => {
    if (!exitInfo || pending.size === 0) return;
    rejectAllPending(
      probeError(
        "probe_exited",
        "ACP probe process exited before responding (code=" + (exitInfo.code ?? "null") + ", signal=" + (exitInfo.signal ?? "null") + ")."
      )
    );
  };

  child.once("error", (error) => {
    spawnError = error;
    rejectAllPending(error);
  });
  child.once("exit", (code, signal) => {
    exitInfo = { code, signal };
    if (stdoutEnded) {
      flushBufferedLines(true);
      failOnExitAfterDrain();
      return;
    }
    if (pending.size > 0 && exitDrainTimer === null) {
      exitDrainTimer = setTimeout(() => {
        exitDrainTimer = null;
        flushBufferedLines(true);
        failOnExitAfterDrain();
      }, Math.min(ACP_PROBE_EXIT_DRAIN_MS, Math.max(50, deadline - Date.now())));
    }
  });
  child.stdin.on("error", (error) => {
    rejectAllPending(probeError("write_failed", sanitizeErrorMessage(error)));
  });
  child.stdout.on("error", () => {});
  child.stderr.on("error", () => {});
  child.stderr.on("data", (chunk) => {
    stderrTail = (stderrTail + chunk.toString("utf8")).slice(-1024);
  });
  child.stdout.on("data", (chunk) => {
    buffered += stdoutDecoder.write(chunk);
    flushBufferedLines(false);
    if (Buffer.byteLength(buffered, "utf8") > MAX_ACP_PROBE_LINE_BYTES) {
      buffered = "";
      rejectAllPending(probeError("line_too_long", "ACP probe stdout line exceeded maximum allowed size."));
    }
  });
  child.stdout.once("end", () => {
    stdoutEnded = true;
    flushBufferedLines(true);
    if (exitInfo) {
      failOnExitAfterDrain();
    } else if (pending.size > 0) {
      rejectAllPending(probeError("probe_stdout_closed", "ACP probe closed stdout before responding."));
    }
  });

  const sendRequest = (id, method, params, phase) => {
    if (spawnError) return Promise.reject(spawnError);
    if (exitInfo) {
      return Promise.reject(
        probeError(
          "probe_exited",
          `ACP probe process exited before ${method} response (code=${exitInfo.code ?? "null"}, signal=${exitInfo.signal ?? "null"}).`
        )
      );
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return Promise.reject(probeError("probe_timeout", `ACP ${phase} probe timed out after ${probeTimeoutMs} ms.`));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(probeError("probe_timeout", `ACP ${phase} probe timed out after ${probeTimeoutMs} ms.`));
      }, Math.max(1, remaining));
      pending.set(id, { resolve, reject, timer });
      try {
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n", (writeErr) => {
          if (!writeErr) return;
          if (!pending.has(id)) return;
          pending.delete(id);
          clearTimeout(timer);
          reject(probeError("write_failed", sanitizeErrorMessage(writeErr)));
        });
      } catch (error) {
        pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  };

  try {
    let initResponse;
    try {
      initResponse = await sendRequest(INITIALIZE_REQUEST_ID, "initialize", buildInitializeParams(), "initialize");
    } catch (error) {
      const errCode = typeof error?.code === "string" ? error.code : "probe_failed";
      const errMsg = sanitizeErrorMessage(error);
      return failedProbe(
        errMsg,
        "unknown",
        errCode,
        "initialize",
        sessionPreflight
          ? {
              readiness: { installed: true, protocol_ready: false, session_ready: false },
              session_preflight: {
                checked: true,
                ready: false,
                supported: true,
                cwd: effectiveCwd,
                failure_phase: "initialize",
                error_code: errCode,
                error_message: errMsg
              }
            }
          : {}
      );
    }

    if (initResponse.error !== undefined) {
      const message = isPlainObject(initResponse.error) && typeof initResponse.error.message === "string"
        ? initResponse.error.message
        : "ACP initialize returned an error response.";
      const authReq = isAuthRequiredError(initResponse.error);
      const errCode = authReq ? "auth_required" : "initialize_failed";
      const sanitized = sanitizeErrorMessage(message);
      return failedProbe(
        sanitized,
        authReq ? "auth_required" : "unknown",
        errCode,
        "initialize",
        sessionPreflight
          ? {
              readiness: { installed: true, protocol_ready: false, session_ready: false },
              session_preflight: {
                checked: true,
                ready: false,
                supported: true,
                cwd: effectiveCwd,
                failure_phase: "initialize",
                error_code: errCode,
                error_message: sanitized
              }
            }
          : {}
      );
    }
    const parsed = parseInitializeResult(initResponse.result);
    if (!parsed.ok) {
      const errCode = parsed.error.code || "handshake_failed";
      const sanitized = sanitizeErrorMessage(parsed.error.message);
      return failedProbe(
        sanitized,
        "unknown",
        errCode,
        "initialize",
        sessionPreflight
          ? {
              readiness: { installed: true, protocol_ready: false, session_ready: false },
              session_preflight: {
                checked: true,
                ready: false,
                supported: true,
                cwd: effectiveCwd,
                failure_phase: "initialize",
                error_code: errCode,
                error_message: sanitized
              }
            }
          : {}
      );
    }
    const value = parsed.value;
    const agentInfo = value.agentInfo;
    const authMethods = Array.isArray(value.authMethods)
      ? value.authMethods
        .map((method) => {
          if (method && typeof method.id === "string") return method.id;
          if (method && typeof method.name === "string") return method.name;
          return null;
        })
        .filter((item) => typeof item === "string" && item.length > 0)
      : [];
    const handshakeData = {
      version: agentInfo && typeof agentInfo.version === "string" ? agentInfo.version : null,
      protocol_version: value.protocolVersion,
      agent_info: agentInfo,
      capabilities: value.agentCapabilities,
      auth_methods: authMethods
    };

    if (!sessionPreflight) {
      return {
        available: true,
        reason: null,
        probe_level: "protocol",
        readiness: { installed: true, protocol_ready: true, session_ready: null },
        failure_phase: null,
        ...handshakeData,
        auth_status: "unknown",
        error_message: null
      };
    }

    // Explicit single-target session preflight: run session/new only, never session/prompt.
    let sessionResponse;
    try {
      sessionResponse = await sendRequest(
        SESSION_NEW_REQUEST_ID,
        "session/new",
        { cwd: effectiveCwd, mcpServers: [] },
        "session_new"
      );
    } catch (error) {
      const errCode = typeof error?.code === "string" ? error.code : "session_new_failed";
      const sanitized = sanitizeErrorMessage(error);
      return {
        ...handshakeData,
        available: false,
        reason: "probe_failed",
        probe_level: "protocol",
        readiness: { installed: true, protocol_ready: true, session_ready: false },
        failure_phase: "session_new",
        auth_status: "unknown",
        error_code: errCode,
        error_message: sanitized,
        session_preflight: {
          checked: true,
          ready: false,
          supported: true,
          cwd: effectiveCwd,
          failure_phase: "session_new",
          error_code: errCode,
          error_message: sanitized
        }
      };
    }

    if (sessionResponse.error !== undefined) {
      const message = isPlainObject(sessionResponse.error) && typeof sessionResponse.error.message === "string"
        ? sessionResponse.error.message
        : "ACP session/new returned an error response.";
      const authReq = isAuthRequiredError(sessionResponse.error);
      const errCode = authReq ? "auth_required" : "session_new_failed";
      const sanitized = sanitizeErrorMessage(message);
      return {
        ...handshakeData,
        available: false,
        reason: "probe_failed",
        probe_level: "protocol",
        readiness: { installed: true, protocol_ready: true, session_ready: false },
        failure_phase: "session_new",
        auth_status: authReq ? "auth_required" : "unknown",
        error_code: errCode,
        error_message: sanitized,
        session_preflight: {
          checked: true,
          ready: false,
          supported: true,
          cwd: effectiveCwd,
          failure_phase: "session_new",
          error_code: errCode,
          error_message: sanitized
        }
      };
    }

    const sessionId = isPlainObject(sessionResponse.result) && typeof sessionResponse.result.sessionId === "string"
      ? sessionResponse.result.sessionId.trim()
      : "";
    if (!sessionId) {
      const sanitized = "ACP session/new returned no valid sessionId.";
      return {
        ...handshakeData,
        available: false,
        reason: "probe_failed",
        probe_level: "protocol",
        readiness: { installed: true, protocol_ready: true, session_ready: false },
        failure_phase: "session_new",
        auth_status: "unknown",
        error_code: "protocol_error",
        error_message: sanitized,
        session_preflight: {
          checked: true,
          ready: false,
          supported: true,
          cwd: effectiveCwd,
          failure_phase: "session_new",
          error_code: "protocol_error",
          error_message: sanitized
        }
      };
    }

    return {
      ...handshakeData,
      available: true,
      reason: null,
      probe_level: "session",
      readiness: { installed: true, protocol_ready: true, session_ready: true },
      failure_phase: null,
      auth_status: "ready",
      error_message: null,
      session_preflight: {
        checked: true,
        ready: true,
        supported: true,
        cwd: effectiveCwd,
        note: "Verified with session/new (may create an empty native session); no prompt sent."
      }
    };
  } finally {
    rejectAllPending(probeError("probe_closed", "ACP probe closed."));
    await cleanupProbeChild(child, platform, probeTimeoutMs);
  }
}

async function runCodexProbeCommand(launch, extraArgs, { env, platform, timeoutMs, label }) {
  let child;
  const args = appendProbeArgs(launch, extraArgs);
  try {
    child = spawnProbe(launch, args, env, platform);
  } catch (error) {
    return { error };
  }
  let timer = null;
  try {
    return await new Promise((resolve, reject) => {
      let settled = false;
      let stdout = "";
      let stderr = "";
      const finish = (handler, value) => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        handler(value);
      };
      timer = setTimeout(() => {
        finish(reject, probeError("probe_timeout", `${label} probe timed out after ${timeoutMs} ms.`));
      }, Math.max(1, timeoutMs));
      child.once("error", (error) => finish(reject, error));
      child.stdout.on("error", () => {});
      child.stderr.on("error", () => {});
      child.stdin.on("error", () => {});
      try {
        if (child.stdin) child.stdin.end();
      } catch {
        // Best effort stdin close for version/help probes.
      }
      child.stdout.on("data", (chunk) => {
        stdout = (stdout + chunk.toString("utf8")).slice(0, MAX_PROBE_OUTPUT_CHARS);
      });
      child.stderr.on("data", (chunk) => {
        stderr = (stderr + chunk.toString("utf8")).slice(0, MAX_PROBE_OUTPUT_CHARS);
      });
      child.once("close", (code, signal) => finish(resolve, { code, signal, stdout, stderr }));
    });
  } catch (error) {
    return { error };
  } finally {
    await cleanupProbeChild(child, platform, timeoutMs);
  }
}

async function probeCodex(launch, { env, platform, probeTimeoutMs, sessionPreflight = false, cwd = null, rawArgs = [] }) {
  const deadline = Date.now() + Math.max(1, probeTimeoutMs);
  const preflightNotice = sessionPreflight
    ? {
        session_preflight: {
          checked: false,
          ready: null,
          supported: false,
          cwd,
          reason: "codex_session_preflight_unsupported",
          message: "Codex CLI has no prompt-free session preflight; verified binary identity and exec flags only."
        }
      }
    : {};

  // Reject forbidden Codex flags (-a, --full-auto) before spawning (covers native, shim, and cmd-wrapper args).
  const forbiddenFlag = findForbiddenCodexFlagInLaunch(launch, rawArgs);
  if (forbiddenFlag !== null) {
    return failedProbe(
      `Forbidden codex exec flag: ${forbiddenFlag}.`,
      "unknown",
      "forbidden_flag",
      "validate",
      preflightNotice
    );
  }

  // Step 1: verify Codex CLI identity via --version (preserving wrapper prefix argv).
  const versionBudget = Math.max(1, deadline - Date.now());
  const versionOutcome = await runCodexProbeCommand(launch, ["--version"], {
    env,
    platform,
    timeoutMs: versionBudget,
    label: "codex --version"
  });
  if (versionOutcome.error) {
    return failedProbe(
      versionOutcome.error,
      "unknown",
      typeof versionOutcome.error?.code === "string" ? versionOutcome.error.code : "probe_failed",
      "version",
      preflightNotice
    );
  }
  if (versionOutcome.code !== 0) {
    return failedProbe(
      "codex --version exited with code " + (versionOutcome.code ?? "null") + " (signal " + (versionOutcome.signal ?? "null") + ").",
      "unknown",
      "probe_failed",
      "version",
      preflightNotice
    );
  }
  const stdoutTrimmed = (versionOutcome.stdout || "").trim();
  const versionText = stdoutTrimmed !== "" ? stdoutTrimmed : (versionOutcome.stderr || "").trim();
  const firstLine = versionText.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0) ?? "";
  if (firstLine === "") {
    return failedProbe("codex --version produced no output.", "unknown", "not_codex_cli", "version", preflightNotice);
  }
  if (!looksLikeCodexVersion(firstLine)) {
    return failedProbe(
      `${launch.resolvedPath} is not a Codex CLI.`,
      "unknown",
      "not_codex_cli",
      "version",
      preflightNotice
    );
  }

  // Step 2: verify `exec --help` exposes all flags required by Bunny's Codex driver.
  const helpRemaining = deadline - Date.now();
  if (helpRemaining <= 0) {
    return failedProbe(
      `codex exec --help probe timed out after ${probeTimeoutMs} ms.`,
      "unknown",
      "probe_timeout",
      "exec_help",
      preflightNotice
    );
  }
  const helpOutcome = await runCodexProbeCommand(launch, ["exec", "--help"], {
    env,
    platform,
    timeoutMs: Math.max(1, helpRemaining),
    label: "codex exec --help"
  });
  if (helpOutcome.error) {
    return failedProbe(
      helpOutcome.error,
      "unknown",
      typeof helpOutcome.error?.code === "string" ? helpOutcome.error.code : "probe_failed",
      "exec_help",
      preflightNotice
    );
  }
  if (helpOutcome.code !== 0) {
    return failedProbe(
      "codex exec --help exited with code " + (helpOutcome.code ?? "null") + " (signal " + (helpOutcome.signal ?? "null") + ").",
      "unknown",
      "unsupported_codex_cli",
      "exec_help",
      preflightNotice
    );
  }
  const helpText = (helpOutcome.stdout || helpOutcome.stderr || "").trim();
  const problem = execHelpProblem(helpText);
  if (problem !== null) {
    return failedProbe(
      `${launch.resolvedPath} ${problem}.`,
      "unknown",
      "unsupported_codex_cli",
      "exec_help",
      preflightNotice
    );
  }

  const versionMatch = /^codex-cli\s+([0-9A-Za-z._+-]+)/i.exec(firstLine) ?? /([0-9]+\.[0-9A-Za-z._+-]*)/.exec(firstLine);
  const versionNumber = versionMatch ? versionMatch[1] : null;
  return {
    available: true,
    reason: null,
    probe_level: "protocol",
    readiness: { installed: true, protocol_ready: true, session_ready: null },
    failure_phase: null,
    version: firstLine,
    version_number: versionNumber,
    agent_info: { name: "codex", title: "Codex CLI", version: versionNumber },
    capabilities: {
      loadSession: true,
      promptCapabilities: { image: false, embeddedContext: false },
      supportsResume: true
    },
    auth_status: "unknown",
    auth_methods: [],
    error_message: null,
    ...preflightNotice
  };
}

async function probeSpec(spec, { env, platform, probeTimeoutMs, sessionPreflight = false, cwd = null }) {
  if (spec.invalid) {
    return invalidAgentEntry(
      spec,
      spec.error_message ?? "Invalid custom registration launch options. Re-register without sensitive or internal options.",
      { sessionPreflight, cwd }
    );
  }
  const snapshotEnv = spec.source === 'custom' ? { ...spec.env } : {};
  const base = {
    id: spec.id,
    name: spec.name,
    driver: spec.driver,
    command: spec.command,
    args: [...spec.args],
    resolved_path: null,
    installed: false,
    available: false,
    reason: "executable_not_found",
    probe_level: "none",
    readiness: { installed: false, protocol_ready: false, session_ready: sessionPreflight && spec.driver === "acp" ? false : null },
    failure_phase: "resolve",
    version: null,
    capabilities: null,
    auth_status: "unknown",
    auth_methods: [],
    source: spec.source,
    error_message: null,
    env: snapshotEnv
  };
  let launch;
  try {
    launch = resolveAgentLaunchPlan(spec, {
      cwd: sessionPreflight && typeof cwd === "string" && cwd.length > 0 ? cwd : process.cwd(),
      base: process.cwd(),
      env,
      platform
    });
  } catch (error) {
    if (error?.code === 'invalid_params') {
      if (spec.explicitCustom) throw error;
      return invalidAgentEntry(
        spec,
        spec.source === 'config'
          ? 'Invalid profile launch options.'
          : 'Invalid custom registration launch options. Re-register without sensitive or internal options.',
        { sessionPreflight, cwd }
      );
    }
    const errCode = error?.code ?? "executable_not_found";
    const errMsg = error?.code === "invalid_command" ? sanitizeErrorMessage(error) : null;
    const preflightSummary = sessionPreflight
      ? (spec.driver === "codex"
          ? {
              session_preflight: {
                checked: false,
                ready: null,
                supported: false,
                cwd,
                failure_phase: "resolve",
                error_code: errCode,
                error_message: errMsg ?? `Executable "${spec.command}" was not found.`,
                reason: "codex_session_preflight_unsupported"
              }
            }
          : {
              session_preflight: {
                checked: false,
                ready: false,
                supported: true,
                cwd,
                failure_phase: "resolve",
                error_code: errCode,
                error_message: errMsg ?? `Executable "${spec.command}" was not found.`
              }
            })
      : {};
    return {
      ...base,
      launch: { source: spec.source, environment: launchEnvironment(spec, env, platform).environment },
      ...(sessionPreflight ? { error_code: errCode, error_message: errMsg ?? `Executable "${spec.command}" was not found.` } : (errMsg ? { error_message: errMsg } : {})),
      ...preflightSummary
    };
  }

  const resolvedIdentity = fileIdentity(launch.resolvedPath);
  let entryIdentity = launch.summary?.entry && launch.summary.entry !== launch.summary?.target
    ? fileIdentity(launch.summary.entry)
    : null;
  if (!entryIdentity && launch.spawnCommand === process.execPath && Array.isArray(launch.spawnArgs)) {
    const valueFlags = new Set(["-r", "--require", "--import", "--loader", "--experimental-loader", "-e", "--eval", "-p", "--print", "-C", "--conditions", "--env-file"]);
    let skipNext = false;
    for (const arg of launch.spawnArgs) {
      if (skipNext) {
        skipNext = false;
        continue;
      }
      if (typeof arg !== "string") continue;
      if (arg === "--") continue;
      if (valueFlags.has(arg)) {
        skipNext = true;
        continue;
      }
      if (arg.startsWith("-")) continue;
      const scriptId = fileIdentity(arg);
      if (scriptId && (!resolvedIdentity || scriptId.path !== resolvedIdentity.path)) {
        entryIdentity = scriptId;
      }
      break;
    }
  }
  const installedBase = {
    ...base,
    installed: true,
    resolved_path: launch.resolvedPath,
    shim_type: launch.shimType,
    signature: launch.signature,
    launch: launch.summary,
    ...(resolvedIdentity ? { file_identity: resolvedIdentity } : {}),
    ...(entryIdentity ? { entry_identity: entryIdentity } : {}),
    probe_level: "installed",
    readiness: { installed: true, protocol_ready: false, session_ready: null },
    failure_phase: null,
    reason: null
  };

  let probeResult;
  if (spec.driver === "acp") {
    probeResult = await probeAcp(launch, {
      env: launch.env,
      platform,
      probeTimeoutMs,
      sessionPreflight,
      cwd
    });
  } else if (spec.driver === "codex") {
    probeResult = await probeCodex(launch, {
      env: launch.env,
      platform,
      probeTimeoutMs,
      sessionPreflight,
      cwd,
      rawArgs: spec.args
    });
  } else {
    probeResult = failedProbe("Unsupported driver: " + String(spec.driver), "unknown", "unsupported_driver", "unsupported_driver");
  }

  return {
    ...installedBase,
    ...probeResult,
    available: probeResult.available === true
  };
}

function envFingerprint(env) {
  if (!env || typeof env !== "object") return "";
  const entries = Object.entries(env)
    .filter(([, value]) => typeof value === "string")
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

function probeSpecShared(spec, { dataDir, contextFingerprint, env, platform, probeTimeoutMs, sessionPreflight = false, cwd = null }) {
  const key = createHash("sha256").update(JSON.stringify({
    dataDir,
    contextFingerprint,
    envHash: envFingerprint(env),
    id: spec.id,
    driver: spec.driver,
    command: spec.command,
    args: spec.args,
    env: spec.env,
    source: spec.source,
    probeTimeoutMs,
    sessionPreflight,
    cwd: sessionPreflight ? cwd : null
  })).digest("hex");
  const existing = inFlightSpecProbes.get(key);
  if (existing) return existing;
  const promise = Promise.resolve()
    .then(() => probeSpec(spec, { env, platform, probeTimeoutMs, sessionPreflight, cwd }))
    .finally(() => {
      if (inFlightSpecProbes.get(key) === promise) inFlightSpecProbes.delete(key);
    });
  inFlightSpecProbes.set(key, promise);
  return promise;
}

async function runWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  let nextIndex = 0;
  const runners = Array.from({ length: limit }, async () => {
    while (nextIndex < items.length) {
      const current = nextIndex;
      nextIndex += 1;
      results[current] = await worker(items[current], current);
    }
  });
  await Promise.all(runners);
  return results;
}

function updateSingleCachedAgent(cachePath, customAgentsPath, probed, contextFingerprint, cacheTtlMs) {
  const existing = readCacheFile(cachePath);
  const existingAge = existing ? Date.now() - Date.parse(existing.discovered_at) : Infinity;
  const freshExisting = existing !== null && existingAge >= 0 && existingAge <= cacheTtlMs;
  const reusable = freshExisting && (typeof existing.cache_fingerprint !== "string" || existing.cache_fingerprint === contextFingerprint);
  if (!reusable) {
    // Preserve any legacy cached custom entries when custom-agents.json does not exist yet.
    const legacyCustom = !fs.existsSync(customAgentsPath) && existing !== null
      ? existing.agents.filter((agent) => agent.source === "custom" && agent.id !== probed.id)
      : [];
    writeCacheAtomically(cachePath, {
      schema_version: CACHE_SCHEMA_VERSION,
      discovered_at: new Date().toISOString(),
      cache_fingerprint: contextFingerprint,
      complete: false,
      agents: [...legacyCustom, probed]
    });
    return;
  }
  const updated = existing.agents.some((agent) => agent.id === probed.id)
    ? existing.agents.map((agent) => (agent.id === probed.id ? probed : agent))
    : [...existing.agents, probed];
  writeCacheAtomically(cachePath, {
    schema_version: CACHE_SCHEMA_VERSION,
    discovered_at: existing.discovered_at,
    cache_fingerprint: contextFingerprint,
    complete: existing.complete !== false,
    agents: updated
  });
}

function validatePreflightDirectory(cwd) {
  let stat;
  try {
    stat = fs.statSync(cwd);
  } catch (error) {
    throw createError("invalid_cwd", `Working directory "${cwd}" does not exist or cannot be accessed.`, {
      retryable: false,
      details: { reason: error?.code === "ENOENT" ? "cwd_not_found" : "cwd_unreadable", cwd }
    });
  }
  if (!stat.isDirectory()) {
    throw createError("invalid_cwd", `Working directory "${cwd}" is not a directory.`, {
      retryable: false,
      details: { reason: "cwd_not_directory", cwd }
    });
  }
}

export async function discoverAgents({
  dataDir: dataDirOption,
  configPath: configPathOption,
  refresh = false,
  customAgent = null,
  agentId = null,
  sessionPreflight = false,
  cwd = null,
  env = process.env,
  platform = process.platform,
  probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  totalTimeoutMs = null,
  concurrency = DEFAULT_PROBE_CONCURRENCY,
  cacheTtlMs = DEFAULT_CACHE_TTL_MS
} = {}) {
  const dataDir = typeof dataDirOption === "string" && dataDirOption.trim() !== ""
    ? path.resolve(dataDirOption)
    : resolveDataDir({ env });
  const paths = getDataPaths(dataDir);
  const cachePath = paths.discoveryCache;
  const configPath = typeof configPathOption === "string" && configPathOption.trim() !== ""
    ? path.resolve(configPathOption)
    : paths.config;
  const timeoutMs = Number.isFinite(probeTimeoutMs) && probeTimeoutMs > 0 ? probeTimeoutMs : DEFAULT_PROBE_TIMEOUT_MS;
  const overallTimeoutMs = Number.isFinite(totalTimeoutMs) && totalTimeoutMs > 0
    ? totalTimeoutMs
    : Math.max(DEFAULT_DISCOVERY_TIMEOUT_MS, timeoutMs);
  const maxConcurrency = Number.isInteger(concurrency) && concurrency > 0 ? concurrency : DEFAULT_PROBE_CONCURRENCY;
  const ttlMs = Number.isFinite(cacheTtlMs) && cacheTtlMs >= 0 ? cacheTtlMs : DEFAULT_CACHE_TTL_MS;
  const hasCustomAgent = customAgent !== null && customAgent !== undefined;
  const targetAgentId = typeof agentId === "string" && agentId.trim() !== "" ? agentId.trim() : null;
  const preflight = sessionPreflight === true;
  const preflightCwd = preflight && typeof cwd === "string" && cwd.trim() !== "" ? path.resolve(cwd) : null;

  if (targetAgentId !== null && hasCustomAgent) {
    throw createError("invalid_params", "agent_id must not be combined with custom_agent.", {
      retryable: false,
      details: { errors: [{ path: "$.agent_id", message: "must not be combined with custom_agent" }] }
    });
  }

  if (preflight) {
    if (!hasCustomAgent && !targetAgentId) {
      throw createError("invalid_params", "session_preflight requires agent_id or custom_agent.", {
        retryable: false,
        details: { errors: [{ path: "$.session_preflight", message: "requires agent_id or custom_agent" }] }
      });
    }
    if (!preflightCwd) {
      throw createError("invalid_params", "cwd is required when session_preflight is true.", {
        retryable: false,
        details: { errors: [{ path: "$.cwd", message: "is required when session_preflight is true" }] }
      });
    }
    validatePreflightDirectory(preflightCwd);
  }

  const contextFingerprint = computeDiscoveryContextFingerprint({
    configPath,
    customAgentsPath: paths.customAgents,
    env,
    platform
  });

  // Single-target fast path (agent_id without custom_agent)
  if (targetAgentId !== null && !hasCustomAgent) {
    const specs = buildCandidateSpecs({ dataDir, configPath, customSpec: null });
    const targetSpec = specs.find((spec) => spec.id === targetAgentId) ?? null;
    if (refresh === false && !preflight) {
      const cached = readFreshCache(cachePath, ttlMs, { contextFingerprint, targetAgentId });
      if (cached !== null) {
        const entry = cached.agents.find((agent) => agent.id === targetAgentId);
        if (entry) {
          // If a previously missing executable now exists on PATH/disk, re-probe instead of serving stale negative cache.
          let newlyInstalled = false;
          if (entry.installed === false && entry.reason === "executable_not_found" && targetSpec && !targetSpec.invalid) {
            try {
              resolveAgentLaunchPlan(targetSpec, { cwd: process.cwd(), base: process.cwd(), env, platform });
              newlyInstalled = true;
            } catch {
              newlyInstalled = false;
            }
          }
          if (!newlyInstalled) {
            return {
              discovered_at: cached.discovered_at,
              from_cache: true,
              agents: [entry],
              available_ids: entry.available === true ? [entry.id] : []
            };
          }
        }
      }
    }
    if (targetSpec === null) {
      return {
        discovered_at: new Date().toISOString(),
        from_cache: false,
        agents: [],
        available_ids: []
      };
    }
    const probed = await probeSpecShared(targetSpec, {
      dataDir,
      contextFingerprint,
      env,
      platform,
      probeTimeoutMs: timeoutMs,
      sessionPreflight: preflight,
      cwd: preflightCwd
    });
    if (!preflight) {
      updateSingleCachedAgent(cachePath, paths.customAgents, probed, contextFingerprint, ttlMs);
    }
    return {
      discovered_at: new Date().toISOString(),
      from_cache: false,
      agents: [probed],
      available_ids: probed.available === true ? [probed.id] : []
    };
  }

  // Single-target custom_agent session preflight (read-only: does not mutate custom-agents.json or discovery-cache.json)
  if (hasCustomAgent && preflight) {
    const customSpec = normalizeCustomAgent(customAgent);
    checkLaunchInput(customSpec);
    const specs = buildCandidateSpecs({ dataDir, configPath, customSpec });
    const targetSpec = specs.find((spec) => spec.id === customSpec.id);
    const probed = await probeSpecShared(targetSpec, {
      dataDir,
      contextFingerprint,
      env,
      platform,
      probeTimeoutMs: timeoutMs,
      sessionPreflight: true,
      cwd: preflightCwd
    });
    return {
      discovered_at: new Date().toISOString(),
      from_cache: false,
      agents: [probed],
      available_ids: probed.available === true ? [probed.id] : []
    };
  }

  // Full discovery cache hit
  if (refresh === false && !hasCustomAgent) {
    const cached = readFreshCache(cachePath, ttlMs, { contextFingerprint });
    if (cached !== null) {
      return {
        discovered_at: cached.discovered_at,
        from_cache: true,
        agents: cached.agents,
        available_ids: availableIds(cached.agents)
      };
    }
  }

  let customSpec = null;
  if (hasCustomAgent) {
    customSpec = normalizeCustomAgent(customAgent);
    checkLaunchInput(customSpec);
  }

  const runFullScan = async () => {
    const specs = buildCandidateSpecs({ dataDir, configPath, customSpec });
    const deadline = Date.now() + overallTimeoutMs;
    let hadBudgetSkip = false;
    const agents = await runWithConcurrency(specs, maxConcurrency, async (spec) => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        hadBudgetSkip = true;
        return {
          id: spec.id,
          name: spec.name,
          driver: spec.driver,
          command: spec.command,
          args: [...spec.args],
          resolved_path: null,
          installed: false,
          available: false,
          reason: "probe_failed",
          probe_level: "none",
          readiness: { installed: false, protocol_ready: false, session_ready: null },
          failure_phase: "discovery_timeout",
          skipped: true,
          version: null,
          capabilities: null,
          auth_status: "unknown",
          auth_methods: [],
          source: spec.source,
          error_code: "discovery_timeout",
          error_message: `Discovery budget exhausted after ${overallTimeoutMs} ms.`,
          env: spec.source === "custom" ? { ...spec.env } : {}
        };
      }
      const budget = Math.min(timeoutMs, remaining);
      return probeSpecShared(spec, {
        dataDir,
        contextFingerprint,
        env,
        platform,
        probeTimeoutMs: budget,
        sessionPreflight: false,
        cwd: null
      });
    });
    if (customSpec !== null) {
      saveCustomAgentRegistration(paths.customAgents, customSpec);
    }
    // Check if concurrent registrations added new custom agents while this scan was running.
    const latestCustomSpecs = loadPersistedCustomSpecs(dataDir);
    const scannedIds = new Set(agents.map((agent) => agent.id));
    const missingConcurrent = latestCustomSpecs.filter((spec) => !scannedIds.has(spec.id));
    const updatedFingerprint = computeDiscoveryContextFingerprint({
      configPath,
      customAgentsPath: paths.customAgents,
      env,
      platform
    });
    const configChangedDuringScan = customSpec === null && updatedFingerprint !== contextFingerprint;
    const isComplete = !hadBudgetSkip && !configChangedDuringScan && missingConcurrent.length === 0;
    const discoveredAt = new Date().toISOString();
    if (!configChangedDuringScan) {
      writeCacheAtomically(cachePath, {
        schema_version: CACHE_SCHEMA_VERSION,
        discovered_at: discoveredAt,
        cache_fingerprint: updatedFingerprint,
        complete: isComplete,
        agents
      });
    }
    return {
      discovered_at: discoveredAt,
      from_cache: false,
      agents,
      available_ids: availableIds(agents)
    };
  };

  if (hasCustomAgent) {
    return runFullScan();
  }

  const scanKey = `${dataDir}\0${configPath}\0${contextFingerprint}\0${envFingerprint(env)}\0${refresh ? "refresh" : "scan"}\0${timeoutMs}\0${overallTimeoutMs}\0${maxConcurrency}`;
  const existingScan = inFlightFullDiscoveries.get(scanKey);
  if (existingScan) return existingScan;
  const promise = runFullScan().finally(() => {
    if (inFlightFullDiscoveries.get(scanKey) === promise) inFlightFullDiscoveries.delete(scanKey);
  });
  inFlightFullDiscoveries.set(scanKey, promise);
  return promise;
}
