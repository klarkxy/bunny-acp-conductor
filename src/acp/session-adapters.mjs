/* Adapted from openclaw/acpx efc2088abc49b0cb4fb867b4df9707b5ce90f72e
 * (src/runtime/engine/reconnect.ts, src/acp/client.ts, src/acp/agent-command.ts)
 * and Fei-Craft/Agent-Bridge 50f154f21fb7df37aaf65dfa0883a8b771e91911
 * (src/agent_bridge/adapters/acp.py).
 *
 * MIT License
 *
 * Copyright (c) 2025 OpenClaw Team
 * Copyright (c) 2026 Fei2411
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

import path from "node:path";
import { spawn } from "node:child_process";
import { Buffer } from "node:buffer";
import { createError, ERROR_CODES, isPlainObject } from "../errors.mjs";
import { AcpError, asAcpError } from "./errors.mjs";
import { terminateProcessTree } from "./process-tree.mjs";

export const GEMINI_ACP_FLAG_VERSION = Object.freeze([0, 33, 0]);
const DEFAULT_GEMINI_VERSION_TIMEOUT_MS = 2000;
const MAX_VERSION_OUTPUT_BYTES = 64 * 1024;
const GEMINI_VERSION_LINE_PATTERN = /^(?:(?:@google\/)?gemini(?:-cli)?\s+)?v?(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?$/i;
const CMD_ACP_TOKEN_PATTERN = /(^|[\s"'])--acp(?=$|[\s"'])/g;

export function basenameToken(command) {
  if (typeof command !== "string" || command.trim() === "") return "";
  const base = path.basename(command.trim().replace(/\\/g, "/")).toLowerCase();
  return base.replace(/\.(exe|cmd|bat|ps1|com|mjs|cjs|js)$/i, "");
}

export function isGeminiCommand(command) {
  return basenameToken(command) === "gemini";
}

export function parseGeminiVersion(output) {
  if (typeof output !== "string" || output.trim() === "") return null;
  const lines = output
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  for (const line of lines) {
    const match = GEMINI_VERSION_LINE_PATTERN.exec(line);
    if (!match) continue;
    return {
      raw: `${match[1]}.${match[2]}.${match[3]}`,
      parts: [Number(match[1]), Number(match[2]), Number(match[3])]
    };
  }
  return null;
}

export function compareVersionParts(left, right) {
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const a = left[index] ?? 0;
    const b = right[index] ?? 0;
    if (a !== b) return a - b;
  }
  return 0;
}

function defaultReadCommandOutput(
  command,
  args,
  {
    env = process.env,
    cwd = process.cwd(),
    platform = process.platform,
    timeoutMs = DEFAULT_GEMINI_VERSION_TIMEOUT_MS,
    signal = null,
    windowsVerbatimArguments = false
  } = {}
) {
  if (signal?.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let overflowed = false;
    let child = null;
    let timer = null;
    let exitDrainTimer = null;
    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;

    const cleanupStreams = () => {
      for (const stream of [child?.stdout, child?.stderr]) {
        try {
          if (stream && !stream.destroyed) stream.destroy();
        } catch {
          // Stream teardown is best effort.
        }
      }
    };

    const killTree = () => {
      if (!child || !Number.isInteger(child.pid) || child.pid <= 0) return;
      if (platform !== "win32") {
        // Always signal the detached process group even if the direct child already exited
        // while a grandchild still holds stdout/stderr pipes open.
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // Process group may already have exited.
        }
      }
      void terminateProcessTree(child.pid, {
        platform,
        child,
        processGroup: platform !== "win32",
        confirmTimeoutMs: 500
      }).catch(() => {});
    };

    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      if (exitDrainTimer !== null) clearTimeout(exitDrainTimer);
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve(value);
    };

    const readCapturedOutput = () => {
      const stdoutText = Buffer.concat(stdoutChunks).toString("utf8").trim();
      const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();
      return stdoutText || stderrText || null;
    };

    const onAbort = () => {
      aborted = true;
      killTree();
      cleanupStreams();
      finish(null);
    };

    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    try {
      child = spawn(command, args, {
        cwd,
        env,
        shell: false,
        detached: platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        ...(windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {})
      });
    } catch {
      finish(null);
      return;
    }

    timer = setTimeout(() => {
      timedOut = true;
      killTree();
      cleanupStreams();
      finish(null);
    }, Math.max(1, timeoutMs));

    const appendChunk = (target, chunk, currentBytes) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      if (currentBytes + buf.length > MAX_VERSION_OUTPUT_BYTES) {
        overflowed = true;
        killTree();
        cleanupStreams();
        finish(null);
        return currentBytes;
      }
      target.push(buf);
      return currentBytes + buf.length;
    };

    child.stdout?.on("data", (chunk) => {
      stdoutBytes = appendChunk(stdoutChunks, chunk, stdoutBytes);
    });
    child.stderr?.on("data", (chunk) => {
      stderrBytes = appendChunk(stderrChunks, chunk, stderrBytes);
    });
    child.stdout?.on("error", () => {});
    child.stderr?.on("error", () => {});
    child.once("error", () => {
      cleanupStreams();
      finish(null);
    });
    child.once("exit", (code, exitSignal) => {
      if (settled || timedOut || aborted || overflowed) return;
      if (code !== 0 || exitSignal !== null) {
        killTree();
        cleanupStreams();
        finish(null);
        return;
      }
      // If a grandchild keeps stdout/stderr open after the direct child exits cleanly,
      // wait briefly for buffered chunks, then tear down the group and return captured output.
      exitDrainTimer = setTimeout(() => {
        if (settled) return;
        const captured = readCapturedOutput();
        killTree();
        cleanupStreams();
        finish(captured);
      }, 100);
    });
    child.once("close", (code, exitSignal) => {
      if (timedOut || aborted || overflowed || code !== 0 || exitSignal !== null) {
        finish(null);
        return;
      }
      finish(readCapturedOutput());
    });
  });
}

function raceOutputWithDeadline(promise, { timeoutMs, signal }) {
  if (signal?.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onAbort = () => finish(null);
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => finish(null), Math.max(1, timeoutMs) + 250);
    Promise.resolve(promise).then(
      (value) => finish(typeof value === "string" ? value : null),
      () => finish(null)
    );
  });
}

export async function resolveGeminiCommandArgs(
  command,
  args,
  {
    readVersionOutput = null,
    versionCommand = command,
    versionPrefixArgs = [],
    versionArgs = null,
    env = process.env,
    cwd = process.cwd(),
    platform = process.platform,
    timeoutMs = DEFAULT_GEMINI_VERSION_TIMEOUT_MS,
    signal = null,
    windowsVerbatimArguments = false
  } = {}
) {
  const original = Array.isArray(args) ? [...args] : [];
  if (!isGeminiCommand(command) || !original.includes("--acp") || signal?.aborted) {
    return { args: original, adapted: false, version: null, flag: null };
  }
  const probeArgs = Array.isArray(versionArgs) ? [...versionArgs] : [...versionPrefixArgs, "--version"];
  let output = null;
  try {
    const rawPromise = typeof readVersionOutput === "function"
      ? readVersionOutput(versionCommand, probeArgs, timeoutMs, { signal, windowsVerbatimArguments })
      : defaultReadCommandOutput(versionCommand, probeArgs, {
        env,
        cwd,
        platform,
        timeoutMs,
        signal,
        windowsVerbatimArguments
      });
    output = await raceOutputWithDeadline(rawPromise, { timeoutMs, signal });
  } catch {
    output = null;
  }
  if (signal?.aborted) {
    return { args: original, adapted: false, version: null, flag: null };
  }
  const version = parseGeminiVersion(output);
  if (version && compareVersionParts(version.parts, GEMINI_ACP_FLAG_VERSION) < 0) {
    return {
      args: original.map((arg) => (arg === "--acp" ? "--experimental-acp" : arg)),
      adapted: true,
      version: version.raw,
      flag: "--experimental-acp"
    };
  }
  return {
    args: original,
    adapted: false,
    version: version?.raw ?? null,
    flag: "--acp"
  };
}

function resolveLogicalGeminiIdentity(launchPlan) {
  // Identify Gemini solely from the actual launch target/executable, never from
  // the user-supplied task label `agent_id` (which may wrap a non-Gemini proxy).
  const candidates = [
    launchPlan?.command,
    launchPlan?.resolvedPath,
    launchPlan?.summary?.resolved_path,
    launchPlan?.spawnCommand
  ];
  for (const candidate of candidates) {
    if (isGeminiCommand(candidate)) return candidate;
  }
  return null;
}

export async function adaptLaunchPlanForAcp(
  launchPlan,
  { cwd, env, platform = process.platform, readVersionOutput, signal = null, timeoutMs = DEFAULT_GEMINI_VERSION_TIMEOUT_MS } = {}
) {
  if (!isPlainObject(launchPlan) || signal?.aborted) return { launchPlan, adaptation: null };
  const geminiIdentity = resolveLogicalGeminiIdentity(launchPlan);
  if (!geminiIdentity) return { launchPlan, adaptation: null };

  const shimType = typeof launchPlan.shimType === "string"
    ? launchPlan.shimType
    : (typeof launchPlan.summary?.shim_type === "string" ? launchPlan.summary.shim_type : "native");
  const hasSpawnArgs = Array.isArray(launchPlan.spawnArgs);
  const targetArgs = hasSpawnArgs
    ? launchPlan.spawnArgs
    : (Array.isArray(launchPlan.args) ? launchPlan.args : []);
  const spawnCommand = typeof launchPlan.spawnCommand === "string" && launchPlan.spawnCommand.length > 0
    ? launchPlan.spawnCommand
    : (typeof launchPlan.command === "string" ? launchPlan.command : "");
  const effectiveEnv = isPlainObject(launchPlan.env) ? launchPlan.env : (isPlainObject(env) ? env : process.env);
  const effectiveCwd = typeof launchPlan.cwd === "string" && launchPlan.cwd.length > 0 ? launchPlan.cwd : cwd;

  if (shimType === "cmd-wrapper") {
    const cmdIndex = hasSpawnArgs ? launchPlan.spawnArgs.length - 1 : -1;
    const cmdLine = cmdIndex >= 0 && typeof launchPlan.spawnArgs[cmdIndex] === "string"
      ? launchPlan.spawnArgs[cmdIndex]
      : null;
    if (!cmdLine || !CMD_ACP_TOKEN_PATTERN.test(cmdLine)) {
      CMD_ACP_TOKEN_PATTERN.lastIndex = 0;
      return { launchPlan, adaptation: null };
    }
    CMD_ACP_TOKEN_PATTERN.lastIndex = 0;
    const resolvedExe = launchPlan.resolvedPath ?? launchPlan.summary?.resolved_path ?? geminiIdentity;
    const versionCmdLine = `"\"${resolvedExe}\" --version"`;
    const versionArgs = [...launchPlan.spawnArgs.slice(0, cmdIndex), versionCmdLine];
    const resolved = await resolveGeminiCommandArgs(geminiIdentity, ["--acp"], {
      readVersionOutput,
      versionCommand: spawnCommand,
      versionArgs,
      env: effectiveEnv,
      cwd: effectiveCwd,
      platform,
      timeoutMs,
      signal,
      windowsVerbatimArguments: launchPlan.spawnOptions?.windowsVerbatimArguments === true || platform === "win32"
    });
    if (!resolved.adapted) {
      return {
        launchPlan,
        adaptation: resolved.version ? { cli: "gemini", version: resolved.version, acp_flag: resolved.flag } : null
      };
    }
    const rewrittenCmdLine = cmdLine.replace(CMD_ACP_TOKEN_PATTERN, "$1--experimental-acp");
    const nextSpawnArgs = [...launchPlan.spawnArgs];
    nextSpawnArgs[cmdIndex] = rewrittenCmdLine;
    const nextPlan = {
      ...launchPlan,
      spawnArgs: nextSpawnArgs
    };
    if (Array.isArray(launchPlan.args)) {
      nextPlan.args = launchPlan.args.map((arg) => (arg === "--acp" ? "--experimental-acp" : arg));
    }
    return {
      launchPlan: nextPlan,
      adaptation: {
        cli: "gemini",
        version: resolved.version,
        acp_flag: resolved.flag,
        rewritten_from: "--acp"
      }
    };
  }

  let prefixCount = 0;
  if (shimType === "npm-node-shim" && hasSpawnArgs && launchPlan.spawnArgs.length > 0) {
    prefixCount = 1;
  } else if (shimType === "ps1-wrapper" && hasSpawnArgs) {
    const fileIndex = launchPlan.spawnArgs.indexOf("-File");
    if (fileIndex >= 0 && fileIndex + 1 < launchPlan.spawnArgs.length) {
      prefixCount = fileIndex + 2;
    }
  }
  const userArgs = targetArgs.slice(prefixCount);
  if (!userArgs.includes("--acp")) {
    return { launchPlan, adaptation: null };
  }
  const versionPrefixArgs = targetArgs.slice(0, prefixCount);
  const resolved = await resolveGeminiCommandArgs(geminiIdentity, userArgs, {
    readVersionOutput,
    versionCommand: spawnCommand,
    versionPrefixArgs,
    env: effectiveEnv,
    cwd: effectiveCwd,
    platform,
    timeoutMs,
    signal
  });
  if (!resolved.adapted) {
    return {
      launchPlan,
      adaptation: resolved.version ? { cli: "gemini", version: resolved.version, acp_flag: resolved.flag } : null
    };
  }
  const combinedArgs = [...versionPrefixArgs, ...resolved.args];
  const nextPlan = {
    ...launchPlan,
    ...(hasSpawnArgs ? { spawnArgs: combinedArgs } : { args: combinedArgs })
  };
  if (Array.isArray(launchPlan.args)) {
    nextPlan.args = launchPlan.args.map((arg) => (arg === "--acp" ? "--experimental-acp" : arg));
  }
  return {
    launchPlan: nextPlan,
    adaptation: {
      cli: "gemini",
      version: resolved.version,
      acp_flag: resolved.flag,
      rewritten_from: "--acp"
    }
  };
}

export function isMethodNotFoundError(error) {
  try {
    const acpError = asAcpError(error);
    return acpError.code === ERROR_CODES.AGENT_ERROR &&
      isPlainObject(acpError.details) &&
      acpError.details.jsonrpc_code === -32601;
  } catch {
    return false;
  }
}

export function isSessionNotFoundError(error) {
  try {
    const acpError = asAcpError(error);
    if (acpError.code === "session_not_found") return true;
    return acpError.code === ERROR_CODES.AGENT_ERROR &&
      isPlainObject(acpError.details) &&
      acpError.details.jsonrpc_code === -32002;
  } catch {
    return false;
  }
}

export function planSessionRestore(capabilities) {
  const canResume = capabilities?.sessionCapabilities?.resume === true;
  const canLoad = capabilities?.loadSession === true;
  if (canResume && canLoad) {
    return { primary: "session/resume", fallback: "session/load", canResume, canLoad };
  }
  if (canResume) {
    return { primary: "session/resume", fallback: null, canResume, canLoad };
  }
  if (canLoad) {
    return { primary: "session/load", fallback: null, canResume, canLoad };
  }
  return { primary: null, fallback: null, canResume, canLoad };
}

export function shouldFallbackFromResumeToLoad(error, plan) {
  return Boolean(
    plan &&
    plan.primary === "session/resume" &&
    plan.fallback === "session/load" &&
    isMethodNotFoundError(error)
  );
}

export function mapSessionRestoreError(error, { method, sessionId, capabilities } = {}) {
  const acpError = asAcpError(error);
  const existingDetails = isPlainObject(acpError.details) ? acpError.details : {};
  const phase = method === "session/resume" ? "session_resume" : "session_load";
  if (acpError.code === ERROR_CODES.AUTH_REQUIRED) {
    return new AcpError(createError(acpError.code, acpError.message, {
      retryable: false,
      details: {
        ...existingDetails,
        phase,
        method,
        session_id: sessionId ?? null
      }
    }));
  }
  if (acpError.code === ERROR_CODES.REQUEST_TIMEOUT || acpError.code === ERROR_CODES.PROCESS_EXITED) {
    return new AcpError(createError(acpError.code, acpError.message, {
      retryable: false,
      details: {
        ...existingDetails,
        phase: existingDetails.phase ?? phase,
        method: existingDetails.method ?? method,
        session_id: sessionId ?? null
      }
    }));
  }
  if (isMethodNotFoundError(acpError)) {
    return new AcpError(createError(
      "session_resume_unsupported",
      `External agent does not support restoring session ${sessionId} through ${method}.`,
      {
        retryable: false,
        details: {
          phase,
          session_id: sessionId ?? null,
          method,
          reason: "method_not_found",
          jsonrpc_code: -32601,
          declared_load_session: capabilities?.loadSession === true,
          declared_session_resume: capabilities?.sessionCapabilities?.resume === true
        }
      }
    ));
  }
  if (isSessionNotFoundError(acpError)) {
    return new AcpError(createError(
      "session_not_found",
      `External agent could not find session ${sessionId} during ${method}.`,
      {
        retryable: false,
        details: {
          phase,
          session_id: sessionId ?? null,
          method,
          reason: "session_not_found",
          jsonrpc_code: existingDetails.jsonrpc_code ?? -32002,
          agent_message: existingDetails.agent_message ?? null
        }
      }
    ));
  }
  return acpError;
}

function normalizeNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function flattenConfigOptionChoices(rawOptions) {
  if (!Array.isArray(rawOptions)) return [];
  const entries = [];
  const seen = new Set();
  const pushOption = (value, name) => {
    const normalizedValue = normalizeNonEmptyString(value);
    if (!normalizedValue || seen.has(normalizedValue)) return;
    seen.add(normalizedValue);
    entries.push({
      value: normalizedValue,
      name: normalizeNonEmptyString(name) ?? normalizedValue
    });
  };
  for (const item of rawOptions) {
    if (typeof item === "string") {
      pushOption(item, item);
      continue;
    }
    if (!isPlainObject(item)) continue;
    if (Array.isArray(item.options)) {
      for (const nested of item.options) {
        if (typeof nested === "string") pushOption(nested, nested);
        else if (isPlainObject(nested)) pushOption(nested.value ?? nested.id, nested.name ?? nested.label);
      }
      continue;
    }
    pushOption(item.value ?? item.id, item.name ?? item.label);
  }
  return entries;
}

function normalizeConfigOptions(rawConfigOptions) {
  if (!Array.isArray(rawConfigOptions)) return null;
  const normalized = [];
  for (const entry of rawConfigOptions) {
    if (!isPlainObject(entry)) continue;
    const id = normalizeNonEmptyString(entry.id ?? entry.configId);
    if (!id) continue;
    const category = normalizeNonEmptyString(entry.category);
    const name = normalizeNonEmptyString(entry.name) ?? id;
    const currentValue = normalizeNonEmptyString(entry.currentValue ?? entry.current_value);
    const options = flattenConfigOptionChoices(entry.options);
    const values = options.map((choice) => choice.value);
    if (values.length > 0 && currentValue && !values.includes(currentValue)) {
      values.unshift(currentValue);
      options.unshift({ value: currentValue, name: currentValue });
    }
    normalized.push({
      id,
      category,
      name,
      currentValue,
      values,
      options
    });
  }
  return normalized;
}

function normalizeLegacyModes(rawModes) {
  if (!isPlainObject(rawModes)) return null;
  const currentModeId = normalizeNonEmptyString(rawModes.currentModeId ?? rawModes.current_mode_id);
  const availableModeIds = [];
  const seen = new Set();
  const addId = (value) => {
    const id = normalizeNonEmptyString(value);
    if (!id || seen.has(id)) return;
    seen.add(id);
    availableModeIds.push(id);
  };
  if (Array.isArray(rawModes.availableModes)) {
    for (const entry of rawModes.availableModes) {
      if (typeof entry === "string") addId(entry);
      else if (isPlainObject(entry)) addId(entry.id ?? entry.modeId);
    }
  }
  if (availableModeIds.length > 0 && currentModeId) addId(currentModeId);
  if (!currentModeId && availableModeIds.length === 0) return null;
  return { currentModeId, availableModeIds };
}

function normalizeLegacyModels(rawModels) {
  if (!isPlainObject(rawModels)) return null;
  const currentModelId = normalizeNonEmptyString(rawModels.currentModelId ?? rawModels.current_model_id);
  const availableModelIds = [];
  const seen = new Set();
  const addId = (value) => {
    const id = normalizeNonEmptyString(value);
    if (!id || seen.has(id)) return;
    seen.add(id);
    availableModelIds.push(id);
  };
  if (Array.isArray(rawModels.availableModels)) {
    for (const entry of rawModels.availableModels) {
      if (typeof entry === "string") addId(entry);
      else if (isPlainObject(entry)) addId(entry.modelId ?? entry.id ?? entry.value);
    }
  }
  if (availableModelIds.length > 0 && currentModelId) addId(currentModelId);
  if (!currentModelId && availableModelIds.length === 0) return null;
  return { currentModelId, availableModelIds };
}

export function createSessionConfigState() {
  return {
    configOptions: null,
    legacyModes: null,
    legacyModels: null,
    appliedMode: null,
    appliedModel: null
  };
}

export function resetSessionConfigState(state) {
  if (!state) return state;
  state.configOptions = null;
  state.legacyModes = null;
  state.legacyModels = null;
  state.appliedMode = null;
  state.appliedModel = null;
  return state;
}

export function applySessionConfigResponse(state, response) {
  if (!state || !isPlainObject(response)) return state;
  const configOptions = normalizeConfigOptions(response.configOptions ?? response.config_options);
  if (configOptions !== null) {
    state.configOptions = configOptions;
    // Keep legacyModes synchronized when a response refreshes configOptions without a modes block.
    if (!isPlainObject(response.modes) && state.legacyModes) {
      const modeOpt = findConfigOption(state, { category: "mode", id: "mode" });
      if (modeOpt?.currentValue) {
        state.legacyModes.currentModeId = modeOpt.currentValue;
        if (!state.legacyModes.availableModeIds.includes(modeOpt.currentValue)) {
          state.legacyModes.availableModeIds.unshift(modeOpt.currentValue);
        }
      }
    }
  }
  const legacyModes = normalizeLegacyModes(response.modes);
  if (legacyModes !== null) state.legacyModes = legacyModes;
  const legacyModels = normalizeLegacyModels(response.models);
  if (legacyModels !== null) state.legacyModels = legacyModels;
  return state;
}

export function applySessionConfigUpdate(state, normalizedEvent) {
  if (!state || !isPlainObject(normalizedEvent) || !isPlainObject(normalizedEvent.payload)) return state;
  if (normalizedEvent.type === "config_option_update") {
    const configOptions = normalizeConfigOptions(
      normalizedEvent.payload.configOptions ?? normalizedEvent.payload.config_options
    );
    if (configOptions !== null) {
      state.configOptions = configOptions;
      if (state.legacyModes) {
        const modeOpt = findConfigOption(state, { category: "mode", id: "mode" });
        if (modeOpt?.currentValue) state.legacyModes.currentModeId = modeOpt.currentValue;
      }
    }
  } else if (normalizedEvent.type === "current_mode_update") {
    const currentModeId = normalizeNonEmptyString(
      normalizedEvent.payload.currentModeId ?? normalizedEvent.payload.modeId ?? normalizedEvent.payload.current_mode_id
    );
    if (currentModeId) {
      const existing = state.legacyModes?.availableModeIds ?? [];
      const availableModeIds = existing.length > 0
        ? (existing.includes(currentModeId) ? [...existing] : [currentModeId, ...existing])
        : [];
      state.legacyModes = { currentModeId, availableModeIds };
      const modeOpt = findConfigOption(state, { category: "mode", id: "mode" });
      if (modeOpt) modeOpt.currentValue = currentModeId;
    }
  }
  return state;
}

export function findConfigOption(state, { category = null, id = null } = {}) {
  if (!state || !Array.isArray(state.configOptions)) return null;
  if (category) {
    const byCategory = state.configOptions.find((option) => option.category === category);
    if (byCategory) return byCategory;
  }
  if (id) {
    const byId = state.configOptions.find((option) => option.id === id);
    if (byId) return byId;
  }
  return null;
}

export function getModelConfigMeta(state) {
  const option = findConfigOption(state, { category: "model", id: "model" });
  if (option) {
    return {
      advertised: true,
      transport: "config_option",
      configId: option.id,
      currentModelId: option.currentValue,
      availableModelIds: option.values.length > 0 ? [...option.values] : null
    };
  }
  if (state?.legacyModels) {
    return {
      advertised: true,
      transport: "legacy_set_model",
      configId: null,
      currentModelId: state.legacyModels.currentModelId,
      availableModelIds: state.legacyModels.availableModelIds.length > 0
        ? [...state.legacyModels.availableModelIds]
        : null
    };
  }
  return {
    advertised: false,
    transport: "config_option",
    configId: "model",
    currentModelId: null,
    availableModelIds: null
  };
}

export function getModeConfigMeta(state) {
  const option = findConfigOption(state, { category: "mode", id: "mode" });
  const legacy = state?.legacyModes ?? null;
  const available = [];
  const seen = new Set();
  const add = (id) => {
    if (typeof id !== "string" || id.length === 0 || seen.has(id)) return;
    seen.add(id);
    available.push(id);
  };
  if (option) {
    for (const id of option.values) add(id);
  }
  if (legacy) {
    for (const id of legacy.availableModeIds) add(id);
  }
  const currentModeId = option?.currentValue ?? legacy?.currentModeId ?? null;
  const advertised = Boolean(legacy || option);
  return {
    advertised,
    configId: option?.id ?? null,
    currentModeId,
    availableModeIds: available.length > 0 ? available : null
  };
}

export function summarizeConfigOptions(state) {
  if (!state || !Array.isArray(state.configOptions)) return null;
  return state.configOptions.map((option) => ({
    id: option.id,
    category: option.category,
    current_value: option.currentValue,
    values: [...option.values]
  }));
}

function resolveGenericRequestedModel(requestedModel, modelMeta) {
  const trimmed = normalizeNonEmptyString(requestedModel);
  if (!trimmed) {
    return { ok: false, reason: "invalid_model", hint: "Model must be a non-empty string." };
  }
  const available = modelMeta?.availableModelIds;
  if (!modelMeta?.advertised || !Array.isArray(available) || available.length === 0) {
    return { ok: true, value: trimmed };
  }
  if (available.includes(trimmed)) {
    return { ok: true, value: trimmed };
  }
  const lower = trimmed.toLowerCase();
  const exactInsensitive = available.find((entry) => entry.toLowerCase() === lower);
  if (exactInsensitive) {
    return { ok: true, value: exactInsensitive };
  }
  return {
    ok: false,
    reason: "model_not_supported",
    hint: `Requested model "${trimmed}" is not advertised by this session.`
  };
}

function resolveOpenCodeRequestedModel(requestedModel, modelMeta) {
  const trimmed = normalizeNonEmptyString(requestedModel);
  if (!trimmed) {
    return { ok: false, reason: "invalid_model", hint: "Model must be a non-empty string." };
  }
  const available = modelMeta?.availableModelIds;
  if (!modelMeta?.advertised || !Array.isArray(available) || available.length === 0) {
    return { ok: true, value: trimmed };
  }
  if (available.includes(trimmed)) {
    return { ok: true, value: trimmed };
  }
  const lower = trimmed.toLowerCase();
  const exactInsensitive = available.find((entry) => entry.toLowerCase() === lower);
  if (exactInsensitive) {
    return { ok: true, value: exactInsensitive };
  }
  if (!trimmed.includes("/")) {
    const suffix = `/${lower}`;
    const matches = available.filter((entry) => entry.toLowerCase().endsWith(suffix));
    if (matches.length === 1) {
      return { ok: true, value: matches[0] };
    }
    if (matches.length > 1) {
      return {
        ok: false,
        reason: "ambiguous_model",
        matches,
        hint: `Model "${trimmed}" matches multiple OpenCode providers; specify provider/model explicitly.`
      };
    }
  }
  return {
    ok: false,
    reason: "model_not_supported",
    hint: `OpenCode model "${trimmed}" is not advertised; use a provider/model identifier offered by the session.`
  };
}

const ADAPTERS = Object.freeze({
  opencode: Object.freeze({
    id: "opencode",
    resolveRequestedModel: resolveOpenCodeRequestedModel
  }),
  "claude-agent-acp": Object.freeze({
    id: "claude-agent-acp",
    resolveRequestedModel: resolveGenericRequestedModel
  }),
  kimi: Object.freeze({
    id: "kimi",
    resolveRequestedModel: resolveGenericRequestedModel
  }),
  gemini: Object.freeze({
    id: "gemini",
    resolveRequestedModel: resolveGenericRequestedModel
  }),
  generic: Object.freeze({
    id: "generic",
    resolveRequestedModel: resolveGenericRequestedModel
  })
});

function matchBuiltinAdapterId(value) {
  const token = basenameToken(value);
  if (!token) return null;
  if (token === "opencode") return "opencode";
  if (token === "claude-agent-acp" || token === "claude-code-acp") return "claude-agent-acp";
  if (token === "kimi" || token === "kimi-cli") return "kimi";
  if (token === "gemini" || token === "gemini-cli") return "gemini";
  return null;
}

export function resolveAcpAgentAdapter({ agentId = null, profileId = null, command = null, resolvedPath = null, agentInfo = null } = {}) {
  for (const candidate of [agentId, profileId, command, resolvedPath, agentInfo?.name]) {
    const matched = matchBuiltinAdapterId(candidate);
    if (matched) return ADAPTERS[matched];
  }
  return ADAPTERS.generic;
}
