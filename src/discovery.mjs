import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { createError, isPlainObject } from "./errors.mjs";
import { buildInitializeParams, parseInitializeResult } from "./acp/protocol.mjs";
import { terminateProcessTree } from "./acp/process-tree.mjs";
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

const CACHE_SCHEMA_VERSION = 1;
const DEFAULT_PROBE_TIMEOUT_MS = 8000;
const DEFAULT_CACHE_TTL_MS = 600_000;
const INITIALIZE_REQUEST_ID = 1;
const MAX_PROBE_OUTPUT_CHARS = 64 * 1024;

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
function buildCandidateSpecs({ configPath, customAgent }) {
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

  const loaded = loadOptionalProfilesConfig({ configPath });
  for (const [profileId, profile] of Object.entries(loaded.profiles)) {
    const spec = {
      id: profileId,
      name: profile.display_name,
      driver: profile.driver ?? "acp",
      command: profile.command,
      args: [...profile.args],
      env: { ...profile.env },
      source: "config"
    };
    if (indexById.has(profileId)) {
      specs[indexById.get(profileId)] = spec;
    } else {
      indexById.set(profileId, specs.length);
      specs.push(spec);
    }
  }

  if (customAgent !== null && customAgent !== undefined) {
    const spec = normalizeCustomAgent(customAgent);
    if (indexById.has(spec.id)) {
      specs[indexById.get(spec.id)] = spec;
    } else {
      indexById.set(spec.id, specs.length);
      specs.push(spec);
    }
  }
  return specs;
}

function normalizeCachedAgent(agent) {
  if (!isPlainObject(agent)) return null;
  try {
    checkLaunchInput(agent);
  } catch (error) {
    if (error.code === 'invalid_params') return null;
    throw error;
  }
  const authStatus = agent.auth_status === "ready" || agent.auth_status === "auth_required" || agent.auth_status === "unknown"
    ? agent.auth_status
    : "unknown";
  const reason = agent.reason === "executable_not_found" || agent.reason === "probe_failed" ? agent.reason : null;
  return {
    ...agent,
    resolved_path: typeof agent.resolved_path === "string" ? agent.resolved_path : null,
    installed: agent.installed === true,
    available: agent.available === true,
    reason,
    version: typeof agent.version === "string" ? agent.version : null,
    capabilities: isPlainObject(agent.capabilities) ? agent.capabilities : null,
    auth_status: authStatus,
    auth_methods: Array.isArray(agent.auth_methods) ? agent.auth_methods : [],
    error_message: typeof agent.error_message === "string" ? agent.error_message : null,
    env: isPlainObject(agent.env) ? agent.env : {}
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
function readFreshCache(cachePath, cacheTtlMs) {
  const parsed = readCacheFile(cachePath);
  if (parsed === null) return null;
  const age = Date.now() - Date.parse(parsed.discovered_at);
  if (age < 0 || age > cacheTtlMs) return null;
  return parsed;
}

function writeCacheAtomically(cachePath, payload) {
  const directory = path.dirname(cachePath);
  fs.mkdirSync(directory, { recursive: true });
  const tempPath = path.join(
    directory,
    `.discovery-cache.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
  );
  try {
    fs.writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    fs.renameSync(tempPath, cachePath);
  } catch (error) {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // Best effort cleanup for a failed atomic write.
    }
    throw error;
  }
}

function mergePersistedCustomAgents(agents, cachePath) {
  const previous = readCacheFile(cachePath);
  if (previous === null) return agents;
  const ids = new Set(agents.map((agent) => agent.id));
  const extras = previous.agents.filter(
    (agent) => isPlainObject(agent) && agent.source === "custom" && typeof agent.id === "string" && !ids.has(agent.id)
  );
  return extras.length === 0 ? agents : [...agents, ...extras];
}

function availableIds(agents) {
  return agents.filter((agent) => agent && agent.available === true).map((agent) => agent.id);
}

export function cachedAgent(dataDir, id) {
  return readCacheFile(getDataPaths(dataDir).discoveryCache)?.agents.find(agent => agent.id === id);
}

function spawnProbe(launch, args, env, platform) {
  return spawn(launch.spawnCommand, args, {
    cwd: launch.cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
    windowsHide: true,
    detached: platform !== "win32",
    ...launch.spawnOptions
  });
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
  const message = typeof error.message === "string" ? error.message : "";
  return /authentication required|auth required|unauthori[sz]ed|login required/i.test(message);
}

function failedProbe(message, authStatus, errorCode) {
  return {
    available: false,
    reason: "probe_failed",
    version: null,
    capabilities: null,
    auth_status: authStatus || "unknown",
    auth_methods: [],
    error_message: sanitizeErrorMessage(message),
    ...(typeof errorCode === "string" ? { error_code: errorCode } : {})
  };
}

async function probeAcp(launch, { env, platform, probeTimeoutMs }) {
  let child;
  try {
    child = spawnProbe(launch, launch.spawnArgs, env, platform);
  } catch (error) {
    return failedProbe(error, "unknown");
  }
  let timer = null;
  try {
    const response = await new Promise((resolve, reject) => {
      let settled = false;
      let buffered = "";
      let stderrTail = "";
      const finish = (handler, value) => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        handler(value);
      };
      timer = setTimeout(() => {
        finish(reject, probeError("probe_timeout", "ACP initialize probe timed out after " + probeTimeoutMs + " ms."));
      }, Math.max(1, probeTimeoutMs));
      child.once("error", (error) => finish(reject, error));
      child.once("exit", (code, signal) => {
        finish(
          reject,
          probeError("probe_exited", "ACP probe process exited before an initialize response (code=" + (code ?? "null") + ", signal=" + (signal ?? "null") + ").")
        );
      });
      child.stdin.on("error", () => {});
      child.stdout.on("error", () => {});
      child.stderr.on("error", () => {});
      child.stderr.on("data", (chunk) => {
        stderrTail = (stderrTail + chunk.toString("utf8")).slice(-1024);
      });
      child.stdout.on("data", (chunk) => {
        buffered += chunk.toString("utf8");
        if (buffered.length > MAX_PROBE_OUTPUT_CHARS) buffered = buffered.slice(-MAX_PROBE_OUTPUT_CHARS);
        let newlineIndex;
        while ((newlineIndex = buffered.indexOf("\n")) >= 0) {
          const line = buffered.slice(0, newlineIndex).replace(/\r$/, "");
          buffered = buffered.slice(newlineIndex + 1);
          if (line.trim() === "") continue;
          let message;
          try {
            message = JSON.parse(line);
          } catch {
            continue;
          }
          if (isPlainObject(message) && message.id === INITIALIZE_REQUEST_ID) {
            finish(resolve, message);
            return;
          }
        }
      });
      try {
        const request = {
          jsonrpc: "2.0",
          id: INITIALIZE_REQUEST_ID,
          method: "initialize",
          params: buildInitializeParams()
        };
        child.stdin.write(JSON.stringify(request) + "\n");
      } catch (error) {
        finish(reject, error);
      }
    });

    if (response.error !== undefined) {
      const message = isPlainObject(response.error) && typeof response.error.message === "string"
        ? response.error.message
        : "ACP initialize returned an error response.";
      return failedProbe(message, isAuthRequiredError(response.error) ? "auth_required" : "unknown");
    }
    const parsed = parseInitializeResult(response.result);
    if (!parsed.ok) {
      return failedProbe(parsed.error.message, "unknown");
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
    return {
      available: true,
      reason: null,
      version: agentInfo && typeof agentInfo.version === "string" ? agentInfo.version : null,
      protocol_version: value.protocolVersion,
      agent_info: agentInfo,
      capabilities: value.agentCapabilities,
      auth_status: "unknown",
      auth_methods: authMethods,
      error_message: null
    };
  } catch (error) {
    return failedProbe(error, "unknown", typeof error?.code === "string" ? error.code : "probe_failed");
  } finally {
    await cleanupProbeChild(child, platform, probeTimeoutMs);
  }
}
async function probeCodex(launch, { env, platform, probeTimeoutMs }) {
  let child;
  try {
    child = spawnProbe(launch, [...launch.spawnArgs, "--version"], env, platform);
  } catch (error) {
    return failedProbe(error, "unknown");
  }
  let timer = null;
  try {
    const outcome = await new Promise((resolve, reject) => {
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
        finish(reject, probeError("probe_timeout", "codex --version probe timed out after " + probeTimeoutMs + " ms."));
      }, Math.max(1, probeTimeoutMs));
      child.once("error", (error) => finish(reject, error));
      child.stdout.on("error", () => {});
      child.stderr.on("error", () => {});
      child.stdin.on("error", () => {});
      try {
        if (child.stdin) child.stdin.end();
      } catch {
        // Best effort stdin close for version probes.
      }
      child.stdout.on("data", (chunk) => {
        stdout = (stdout + chunk.toString("utf8")).slice(0, MAX_PROBE_OUTPUT_CHARS);
      });
      child.stderr.on("data", (chunk) => {
        stderr = (stderr + chunk.toString("utf8")).slice(-1024);
      });
      child.once("close", (code, signal) => finish(resolve, { code, signal, stdout, stderr }));
    });
    if (outcome.code !== 0) {
      return failedProbe(
        "codex --version exited with code " + (outcome.code ?? "null") + " (signal " + (outcome.signal ?? "null") + ").",
        "unknown"
      );
    }
    const firstLine = outcome.stdout.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0) ?? "";
    if (firstLine === "") {
      return failedProbe("codex --version produced no output.", "unknown");
    }
    const versionMatch = /^codex-cli\s+([0-9A-Za-z._+-]+)/i.exec(firstLine) ?? /([0-9]+\.[0-9A-Za-z._+-]*)/.exec(firstLine);
    const versionNumber = versionMatch ? versionMatch[1] : null;
    return {
      available: true,
      reason: null,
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
      error_message: null
    };
  } catch (error) {
    return failedProbe(error, "unknown", typeof error?.code === "string" ? error.code : "probe_failed");
  } finally {
    await cleanupProbeChild(child, platform, probeTimeoutMs);
  }
}
async function probeSpec(spec, { env, platform, probeTimeoutMs }) {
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
    launch = resolveAgentLaunchPlan(spec, { cwd: process.cwd(), env, platform });
  } catch (error) {
    if (error?.code === 'invalid_params') {
      if (spec.source !== 'config') throw error;
      return { ...base, command: '', args: [], reason: 'probe_failed', error_message: 'Invalid profile launch options.' };
    }
    return {
      ...base,
      launch: { source: spec.source, environment: launchEnvironment(spec, env, platform).environment },
      ...(error?.code === "invalid_command" ? { error_message: sanitizeErrorMessage(error) } : {})
    };
  }

  const installedBase = {
    ...base,
    installed: true,
    resolved_path: launch.resolvedPath,
    shim_type: launch.shimType,
    signature: launch.signature,
    launch: launch.summary,
    reason: null
  };

  let probeResult;
  if (spec.driver === "acp") {
    probeResult = await probeAcp(launch, {
      env: launch.env,
      platform,
      probeTimeoutMs
    });
  } else if (spec.driver === "codex") {
    probeResult = await probeCodex(launch, {
      env: launch.env,
      platform,
      probeTimeoutMs
    });
  } else {
    probeResult = failedProbe("Unsupported driver: " + String(spec.driver), "unknown");
  }

  return {
    ...installedBase,
    ...probeResult,
    available: probeResult.available === true
  };
}
export async function discoverAgents({
  dataDir: dataDirOption,
  configPath: configPathOption,
  refresh = false,
  customAgent = null,
  env = process.env,
  platform = process.platform,
  probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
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
  const ttlMs = Number.isFinite(cacheTtlMs) && cacheTtlMs >= 0 ? cacheTtlMs : DEFAULT_CACHE_TTL_MS;
  const hasCustomAgent = customAgent !== null && customAgent !== undefined;

  if (refresh === false && !hasCustomAgent) {
    const cached = readFreshCache(cachePath, ttlMs);
    if (cached !== null) {
      return {
        discovered_at: cached.discovered_at,
        from_cache: true,
        agents: cached.agents,
        available_ids: availableIds(cached.agents)
      };
    }
  }

  const specs = buildCandidateSpecs({ configPath, customAgent });
  const agents = [];
  for (const spec of specs) {
    agents.push(await probeSpec(spec, { env, platform, probeTimeoutMs: timeoutMs }));
  }
  const mergedAgents = mergePersistedCustomAgents(agents, cachePath);
  const discoveredAt = new Date().toISOString();
  writeCacheAtomically(cachePath, {
    schema_version: CACHE_SCHEMA_VERSION,
    discovered_at: discoveredAt,
    agents: mergedAgents
  });
  return {
    discovered_at: discoveredAt,
    from_cache: false,
    agents: mergedAgents,
    available_ids: availableIds(mergedAgents)
  };
}
