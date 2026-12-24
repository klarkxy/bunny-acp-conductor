import { collectEnvSecrets, redactStderrTail, watchProcess } from "../drivers/process-diagnostics.mjs";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Buffer } from "node:buffer";
import { ERROR_CODES, createError, isPlainObject } from "../errors.mjs";
import { createLogger, redactText } from "../log.mjs";
import { prepareLaunchPlan } from "../profiles.mjs";
import { AcpError, asAcpError } from "./errors.mjs";
import {
  DEFAULT_MAX_LINE_BYTES,
  DEFAULT_REQUEST_TIMEOUT_MS,
  JsonRpcTransport,
  validateTransportOptions
} from "./jsonrpc.mjs";
import { ByteTailBuffer, truncateTextBytes } from "./text.mjs";
import { FORCE_TERMINATE_CONFIRM_MS, killProcessTreeSync, terminateProcessTree } from "./process-tree.mjs";

const DEFAULT_STDERR_LIMIT_BYTES = 16384;
const DEFAULT_GRACEFUL_SHUTDOWN_MS = 2000;
const DEFAULT_KILL_TIMEOUT_MS = 1000;
const DEFAULT_EXIT_STREAM_DRAIN_MS = 1000;

const ownedChildren = new Map();
let exitHookInstalled = false;

function installExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", () => {
    for (const [child, meta] of ownedChildren) {
      if (child.exitCode === null && child.signalCode === null) {
        killProcessTreeSync(meta.pid, {
          platform: meta.platform,
          child,
          timeoutMs: 2000
        });
      }
    }
  });
}

export function getTrackedProcessCount() {
  return ownedChildren.size;
}

function readEnvValue(env, name, platform) {
  if (!isPlainObject(env)) return undefined;
  if (Object.prototype.hasOwnProperty.call(env, name)) return env[name];
  if (platform === "win32") {
    const lower = name.toLowerCase();
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === lower) return env[key];
    }
  }
  return undefined;
}

function normalizeLaunchPlan(launchPlan, { cwd, env, platform }) {
  const fail = (message, details) => new AcpError(createError(
    ERROR_CODES.SPAWN_FAILED,
    message,
    { retryable: false, details: { phase: "spawn", ...details } }
  ));
  if (!isPlainObject(launchPlan)) {
    throw fail("Invalid launch plan.", { reason: "invalid_launch_plan" });
  }
  const command = typeof launchPlan.spawnCommand === "string" && launchPlan.spawnCommand.length > 0
    ? launchPlan.spawnCommand
    : (typeof launchPlan.command === "string" && launchPlan.command.length > 0 ? launchPlan.command : null);
  if (command === null || command.includes("\0") || /[\r\n]/.test(command)) {
    throw fail("Invalid launch plan command.", { reason: "invalid_launch_command" });
  }
  const argsSource = Array.isArray(launchPlan.spawnArgs)
    ? launchPlan.spawnArgs
    : (Array.isArray(launchPlan.args) ? launchPlan.args : []);
  if (argsSource.some((arg) => typeof arg !== "string" || arg.includes("\0"))) {
    throw fail("Invalid launch plan arguments.", { reason: "invalid_launch_args" });
  }
  const launchCwd = typeof launchPlan.cwd === "string" && launchPlan.cwd.length > 0
    ? launchPlan.cwd
    : (typeof cwd === "string" && cwd.length > 0 ? cwd : process.cwd());
  const launchEnv = isPlainObject(launchPlan.env) ? launchPlan.env : (isPlainObject(env) ? env : process.env);
  const profileId = typeof launchPlan.profile_id === "string" && launchPlan.profile_id.length > 0
    ? launchPlan.profile_id
    : (typeof launchPlan.profileId === "string" && launchPlan.profileId.length > 0 ? launchPlan.profileId : "external-agent");
  return {
    profile_id: profileId,
    command,
    args: [...argsSource],
    cwd: path.resolve(launchCwd),
    env: launchEnv,
    shell: false,
    spawnOptions: isPlainObject(launchPlan.spawnOptions) ? { ...launchPlan.spawnOptions } : {},
    resolvedPath: typeof launchPlan.resolvedPath === "string" ? launchPlan.resolvedPath : command,
    shimType: typeof launchPlan.shimType === "string" ? launchPlan.shimType : "native",
    platform
  };
}

function collectSecrets(profile, env, platform, extraSecrets) {
  const collected = [];
  const add = (value) => {
    if (typeof value === "string" && value.length > 0) collected.push(value);
  };
  if (Array.isArray(extraSecrets)) {
    for (const value of extraSecrets) add(value);
  }
  if (Array.isArray(profile?.env_passthrough)) {
    for (const name of profile.env_passthrough) {
      add(readEnvValue(env, name, platform));
    }
  }
  return Array.from(new Set(collected));
}

export class AcpConnection {
  constructor({
    profile,
    cwd,
    env = process.env,
    platform = process.platform,
    logger = createLogger(),
    secrets = [],
    requestTimeoutMs,
    maxLineBytes,
    stderrLimitBytes = DEFAULT_STDERR_LIMIT_BYTES,
    gracefulShutdownMs = DEFAULT_GRACEFUL_SHUTDOWN_MS,
    killTimeoutMs = DEFAULT_KILL_TIMEOUT_MS,
    exitStreamDrainMs = DEFAULT_EXIT_STREAM_DRAIN_MS,
    spawnImpl = spawn,
    launchPlan = null,
    onChildSpawned = null,
    onDiagnostic = null
  } = {}) {
    const normalizedRequestTimeoutMs = requestTimeoutMs === undefined ? DEFAULT_REQUEST_TIMEOUT_MS : requestTimeoutMs;
    const normalizedMaxLineBytes = maxLineBytes === undefined ? DEFAULT_MAX_LINE_BYTES : maxLineBytes;
    validateTransportOptions({ requestTimeoutMs: normalizedRequestTimeoutMs, maxLineBytes: normalizedMaxLineBytes });
    if (!Number.isFinite(exitStreamDrainMs) || exitStreamDrainMs < 0) {
      throw new TypeError("exitStreamDrainMs must be a non-negative number");
    }

    let plan;
    if (launchPlan !== null && launchPlan !== undefined) {
      plan = normalizeLaunchPlan(launchPlan, { cwd, env, platform });
      this.profileId = plan.profile_id;
      this._logger = logger;
      this._launchProfile = null;
      this._launchEnv = plan.env;
      this._launchPlatform = platform;
      this._secrets = collectEnvSecrets(plan.env, collectSecrets(null, plan.env, platform, secrets));
    } else {
      const planResult = prepareLaunchPlan(profile, { cwd, env, platform });
      if (!planResult.ok) throw asAcpError(planResult.error);
      plan = planResult.plan;
      this.profileId = plan.profile_id;
      this._logger = logger;
      this._launchProfile = isPlainObject(profile)
        ? {
          ...profile,
          allowed_cwd_roots: Array.isArray(profile.allowed_cwd_roots)
            ? [...profile.allowed_cwd_roots]
            : profile.allowed_cwd_roots
        }
        : profile;
      this._launchEnv = env;
      this._launchPlatform = platform;
      this._secrets = collectSecrets(profile, env, platform, secrets);
    }
    this._stderrTail = new ByteTailBuffer(stderrLimitBytes);
    this._gracefulShutdownMs = gracefulShutdownMs;
    this._killTimeoutMs = killTimeoutMs;
    this._exitStreamDrainMs = exitStreamDrainMs;
    this._state = "spawning";
    this._spawned = false;
    this._exitInfo = null;
    this._pendingExit = null;
    this._exitConvergePromise = null;
    this._exitListeners = new Set();
    this._diagnosticListeners = new Set();
    this._closePromise = null;
    this._processGroup = platform !== "win32";
    this._forceTerminating = false;
    this._terminationPromise = null;
    if (typeof onDiagnostic === "function") this._diagnosticListeners.add(onDiagnostic);

    let child;
    try {
      const planSpawnOptions = isPlainObject(plan.spawnOptions) ? plan.spawnOptions : {};
      child = spawnImpl(plan.command, plan.args, {
        cwd: plan.cwd,
        env: plan.env,
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        detached: platform !== "win32",
        ...planSpawnOptions
      });
    } catch (error) {
      throw new AcpError(createError(
        ERROR_CODES.SPAWN_FAILED,
        "Failed to start the external ACP agent process.",
        {
          retryable: false,
          details: {
            phase: "spawn",
            reason: "spawn_threw",
            profile_id: plan.profile_id,
            os_error: typeof error?.code === "string" ? error.code : null
          }
        }
      ));
    }
    if (!child || !child.stdin || !child.stdout || !child.stderr) {
      try {
        if (child && typeof child.kill === "function") child.kill();
      } catch {
        // Ignore cleanup failure for an invalid child handle.
      }
      throw new AcpError(createError(
        ERROR_CODES.SPAWN_FAILED,
        "Failed to start the external ACP agent process.",
        {
          retryable: false,
          details: { phase: "spawn", reason: "invalid_child_handles", profile_id: plan.profile_id }
        }
      ));
    }

    this._stderrSecrets = collectEnvSecrets(plan.env, this._secrets);
    this._processWatcher = watchProcess(child, { tail: this._stderrTail, secrets: this._stderrSecrets });
    this._child = child;
    this.pid = Number.isInteger(child.pid) ? child.pid : null;
    ownedChildren.set(child, { pid: this.pid, platform });
    installExitHook();
    if (typeof onChildSpawned === "function" && Number.isInteger(this.pid)) {
      try {
        onChildSpawned({ pid: this.pid, startedAt: new Date().toISOString(), command: plan.command });
      } catch {
        // Spawn notification is advisory to the driver.
      }
    }

    try {
      this._transport = new JsonRpcTransport({
        input: child.stdout,
        output: child.stdin,
        requestTimeoutMs: normalizedRequestTimeoutMs,
        maxLineBytes: normalizedMaxLineBytes,
        secrets: this._secrets,
        profileId: plan.profile_id,
        logger,
        onProtocolIssue: (issue) => this._emitDiagnostic(issue),
        onClose: (error) => this._handleStreamClosed(error)
      });

      child.stdout.on("error", () => {});
      child.stdin.on("error", () => {});

      child.once("spawn", () => {
        this._spawned = true;
        if (this._state === "spawning") this._state = "open";
      });
      child.once("error", (error) => {
        this._handleChildError(error);
      });
      child.once("exit", (code, signal) => {
        this._handleChildExit(code, signal);
      });
    } catch (error) {
      ownedChildren.delete(child);
      try {
        if (typeof child.kill === "function") child.kill();
      } catch {
        // Best effort cleanup when transport construction fails after spawn.
      }
      for (const stream of [child.stdin, child.stdout, child.stderr]) {
        try {
          if (stream && typeof stream.destroy === "function") stream.destroy();
        } catch {
          // Stream cleanup is best effort.
        }
      }
      throw error;
    }
  }

  get state() {
    return this._state;
  }

  get exitInfo() {
    return this._exitInfo;
  }

  get alive() {
    return this._state === "open" || this._state === "spawning";
  }

  get processAlive() {
    if (!this._child) return false;
    if (this._child.exitCode !== null || this._child.signalCode !== null) return false;
    if (!Number.isInteger(this.pid) || this.pid <= 0) return false;
    if (process.platform === "linux") {
      try {
        const stat = fs.readFileSync(`/proc/${this.pid}/stat`, "utf8");
        const closeParen = stat.lastIndexOf(")");
        const state = closeParen >= 0 ? stat.slice(closeParen + 2, closeParen + 3) : "";
        if (state === "Z" || state === "X" || state === "x") return false;
      } catch (error) {
        if (error && error.code === "ENOENT") return false;
      }
    }
    try {
      process.kill(this.pid, 0);
      return true;
    } catch (error) {
      return error && error.code === "EPERM";
    }
  }

  get transport() {
    return this._transport;
  }

  get stderrSummary() {
    const effectiveLimit = this._stderrTail.maxBytes;
    const redacted = redactStderrTail(this._stderrTail, this._stderrSecrets ?? this._secrets);
    const text = truncateTextBytes(redacted, effectiveLimit);
    return {
      text,
      bytes: Buffer.byteLength(text, "utf8"),
      max_bytes: effectiveLimit,
      retained_bytes: this._stderrTail.retainedBytes,
      total_bytes: this._stderrTail.totalBytes,
      truncated: this._stderrTail.truncated
    };
  }

  onDiagnostic(listener) {
    if (typeof listener !== "function") throw new TypeError("diagnostic listener must be a function");
    this._diagnosticListeners.add(listener);
    return () => this._diagnosticListeners.delete(listener);
  }

  _emitDiagnostic(issue) {
    for (const listener of [...this._diagnosticListeners]) {
      try {
        listener(issue);
      } catch {
        // Diagnostics must never break the ACP connection.
      }
    }
  }

  reportProtocolIssue(type, detail, options) {
    return this._transport.reportProtocolIssue(type, detail, options);
  }

  resolveSessionCwd(cwd) {
    if (!this._launchProfile) {
      if (typeof cwd !== "string" || cwd.trim() === "") {
        throw new AcpError(createError(
          ERROR_CODES.CWD_NOT_ALLOWED,
          "Working directory is required.",
          { retryable: false, details: { phase: "session_setup", reason: "cwd_missing" } }
        ));
      }
      const resolved = path.resolve(cwd);
      try {
        if (!fs.statSync(resolved).isDirectory()) throw new Error("not_directory");
        return resolved;
      } catch {
        throw new AcpError(createError(
          ERROR_CODES.CWD_NOT_ALLOWED,
          "Working directory does not exist or is not a directory.",
          { retryable: false, details: { phase: "session_setup", reason: "cwd_unavailable", cwd } }
        ));
      }
    }
    const result = prepareLaunchPlan(this._launchProfile, {
      cwd,
      env: this._launchEnv,
      platform: this._launchPlatform
    });
    if (!result.ok) throw asAcpError(result.error);
    return result.plan.cwd;
  }

  setNotificationHandler(handler) {
    this._transport.setNotificationHandler(handler);
  }

  setRequestHandler(handler) {
    this._transport.setRequestHandler(handler);
  }

  request(method, params, options) {
    return this._transport.request(method, params, options);
  }

  startRequest(method, params, options) {
    return this._transport.startRequest(method, params, options);
  }

  notify(method, params) {
    this._transport.notify(method, params);
  }

  respondResult(id, result) {
    this._transport.respondResult(id, result);
  }

  respondError(id, code, message, data) {
    this._transport.respondError(id, code, message, data);
  }

  async newSession(cwdOrOptions = {}, optionsArg = {}) {
    const opts = isPlainObject(cwdOrOptions)
      ? cwdOrOptions
      : { ...(isPlainObject(optionsArg) ? optionsArg : {}), cwd: cwdOrOptions };
    const mcpServers = opts.mcpServers === undefined || opts.mcpServers === null ? [] : opts.mcpServers;
    if (!Array.isArray(mcpServers)) {
      throw new AcpError(createError(ERROR_CODES.INVALID_PARAMS, "mcpServers must be an array.", {
        retryable: false,
        details: { phase: "session_new", reason: "invalid_mcp_servers" }
      }));
    }
    const sessionCwd = this.resolveSessionCwd(opts.cwd);
    return this.request(
      "session/new",
      { cwd: sessionCwd, mcpServers },
      { phase: "session_new", onSyncResult: opts.onSyncResult, ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}) }
    );
  }

  async loadSession(sessionIdOrOptions, cwdArg, optionsArg = {}) {
    const opts = typeof sessionIdOrOptions === "string"
      ? { sessionId: sessionIdOrOptions, cwd: cwdArg, ...(isPlainObject(optionsArg) ? optionsArg : {}) }
      : (isPlainObject(sessionIdOrOptions) ? sessionIdOrOptions : {});
    if (typeof opts.sessionId !== "string" || opts.sessionId.length === 0) {
      throw new AcpError(createError(ERROR_CODES.INVALID_PARAMS, "sessionId must be a non-empty string.", {
        retryable: false,
        details: { phase: "session_load", reason: "invalid_session_id" }
      }));
    }
    const mcpServers = opts.mcpServers === undefined || opts.mcpServers === null ? [] : opts.mcpServers;
    if (!Array.isArray(mcpServers)) {
      throw new AcpError(createError(ERROR_CODES.INVALID_PARAMS, "mcpServers must be an array.", {
        retryable: false,
        details: { phase: "session_load", reason: "invalid_mcp_servers" }
      }));
    }
    const sessionCwd = this.resolveSessionCwd(opts.cwd);
    return this.request(
      "session/load",
      { sessionId: opts.sessionId, cwd: sessionCwd, mcpServers },
      { phase: "session_load", onSyncResult: opts.onSyncResult, ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}) }
    );
  }

  async resumeSession(sessionIdOrOptions, cwdArg, optionsArg = {}) {
    const opts = typeof sessionIdOrOptions === "string"
      ? { sessionId: sessionIdOrOptions, cwd: cwdArg, ...(isPlainObject(optionsArg) ? optionsArg : {}) }
      : (isPlainObject(sessionIdOrOptions) ? sessionIdOrOptions : {});
    if (typeof opts.sessionId !== "string" || opts.sessionId.length === 0) {
      throw new AcpError(createError(ERROR_CODES.INVALID_PARAMS, "sessionId must be a non-empty string.", {
        retryable: false,
        details: { phase: "session_resume", reason: "invalid_session_id" }
      }));
    }
    const mcpServers = opts.mcpServers === undefined || opts.mcpServers === null ? [] : opts.mcpServers;
    if (!Array.isArray(mcpServers)) {
      throw new AcpError(createError(ERROR_CODES.INVALID_PARAMS, "mcpServers must be an array.", {
        retryable: false,
        details: { phase: "session_resume", reason: "invalid_mcp_servers" }
      }));
    }
    const sessionCwd = this.resolveSessionCwd(opts.cwd);
    return this.request(
      "session/resume",
      { sessionId: opts.sessionId, cwd: sessionCwd, mcpServers },
      { phase: "session_resume", onSyncResult: opts.onSyncResult, ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}) }
    );
  }

  async setSessionConfigOption(sessionIdOrOptions, configIdArg, valueArg) {
    const opts = typeof sessionIdOrOptions === "string"
      ? { sessionId: sessionIdOrOptions, configId: configIdArg, value: valueArg }
      : (isPlainObject(sessionIdOrOptions) ? sessionIdOrOptions : {});
    const configId = opts.configId;
    const value = opts.value;
    if (
      typeof opts.sessionId !== "string" || opts.sessionId.length === 0 ||
      typeof configId !== "string" || configId.length === 0 ||
      typeof value !== "string" || value.length === 0
    ) {
      throw new AcpError(createError(ERROR_CODES.INVALID_PARAMS, "sessionId, configId and value must be non-empty strings.", {
        retryable: false,
        details: { phase: "session_setup", reason: "invalid_config_option_request" }
      }));
    }
    return this.request(
      "session/set_config_option",
      { sessionId: opts.sessionId, configId, value },
      { phase: "session_setup", ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}) }
    );
  }

  async setSessionMode(sessionIdOrOptions, modeArg) {
    const opts = typeof sessionIdOrOptions === "string"
      ? { sessionId: sessionIdOrOptions, mode: modeArg }
      : (isPlainObject(sessionIdOrOptions) ? sessionIdOrOptions : {});
    const mode = opts.mode !== undefined ? opts.mode : opts.modeId;
    if (typeof opts.sessionId !== "string" || opts.sessionId.length === 0 || typeof mode !== "string" || mode.length === 0) {
      throw new AcpError(createError(ERROR_CODES.INVALID_PARAMS, "sessionId and mode must be non-empty strings.", {
        retryable: false,
        details: { phase: "session_setup", reason: "invalid_mode_request" }
      }));
    }
    return this.request(
      "session/set_mode",
      { sessionId: opts.sessionId, modeId: mode },
      { phase: "session_setup", ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}) }
    );
  }

  async setSessionModel(sessionIdOrOptions, modelArg) {
    const opts = typeof sessionIdOrOptions === "string"
      ? { sessionId: sessionIdOrOptions, model: modelArg }
      : (isPlainObject(sessionIdOrOptions) ? sessionIdOrOptions : {});
    const model = opts.model !== undefined ? opts.model : (opts.modelId !== undefined ? opts.modelId : opts.value);
    if (typeof opts.sessionId !== "string" || opts.sessionId.length === 0 || typeof model !== "string" || model.length === 0) {
      throw new AcpError(createError(ERROR_CODES.INVALID_PARAMS, "sessionId and model must be non-empty strings.", {
        retryable: false,
        details: { phase: "session_setup", reason: "invalid_model_request" }
      }));
    }
    if (opts.legacy === true) {
      return this.request(
        "session/set_model",
        { sessionId: opts.sessionId, modelId: model },
        { phase: "session_setup", ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}) }
      );
    }
    const configId = typeof opts.configId === "string" && opts.configId.length > 0 ? opts.configId : "model";
    return this.setSessionConfigOption({
      sessionId: opts.sessionId,
      configId,
      value: model,
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {})
    });
  }

  onExit(listener) {
    if (typeof listener !== "function") throw new TypeError("exit listener must be a function");
    if (this._exitInfo) {
      listener(this._exitInfo);
      return () => {};
    }
    this._exitListeners.add(listener);
    return () => this._exitListeners.delete(listener);
  }

  collectDiagnostics({ structured = false } = {}) {
    if (!this._processWatcher) {
      return Promise.resolve({ exit_code: null, signal: null, stderr_summary: null });
    }
    return structured ? this._processWatcher.collectSummary() : this._processWatcher.collect();
  }

  async _handleStreamClosed(error) {
    if (error?.details?.reason === "stdout_closed") {
      try {
        await this.collectDiagnostics();
      } catch {
        // Diagnostics collection is best effort; proceed with process teardown.
      }
    }
    // stdout ended or an oversized line was read: tear down the owned process tree.
    if (this._state === "closed" || this._state === "exiting" || this._pendingExit || this._closePromise || this._forceTerminating) return;
    try {
      if (this._child.exitCode === null && this._child.signalCode === null) {
        killProcessTreeSync(this.pid, {
          platform: this._launchPlatform,
          child: this._child,
          timeoutMs: 2000
        });
      }
    } catch {
      // Best effort; the exit event finalizes state.
    }
  }

  _handleChildError(error) {
    if (this._exitInfo) return;
    const osError = typeof error?.code === "string" ? error.code : null;
    if (!this._spawned) {
      this._finalizeExit({
        kind: "spawn_failed",
        code: null,
        signal: null,
        errorCode: ERROR_CODES.SPAWN_FAILED,
        message: "Failed to start the external ACP agent process.",
        reason: "spawn_error",
        os_error: osError
      });
      return;
    }
    this._finalizeExit({
      kind: "process_error",
      code: null,
      signal: null,
      errorCode: ERROR_CODES.PROCESS_EXITED,
      message: "External ACP agent process emitted an error event.",
      reason: "process_error",
      os_error: osError
    });
  }

  _handleChildExit(code, signal) {
    if (this._exitInfo || this._pendingExit) return;
    const descriptor = {
      kind: "exit",
      code: Number.isInteger(code) ? code : null,
      signal: typeof signal === "string" ? signal : null,
      errorCode: ERROR_CODES.PROCESS_EXITED,
      message: `External ACP agent process exited (code ${code ?? "null"}, signal ${signal ?? "null"}).`,
      reason: "process_exited"
    };
    this._pendingExit = descriptor;
    if (this._state !== "closed") this._state = "exiting";
    this._exitConvergePromise = this._waitForStreamsToSettle().then(() => {
      if (!this._exitInfo) this._finalizeExit(descriptor);
    });
  }

  _waitForStreamsToSettle() {
    const streams = [this._child.stdout, this._child.stderr].filter(Boolean);
    const isSettled = (stream) => stream.destroyed || stream.readableEnded === true || stream.closed === true;
    return new Promise((resolve) => {
      let remaining = 0;
      let finished = false;
      let timer = null;
      const cleanups = [];
      const finish = () => {
        if (finished) return;
        finished = true;
        if (timer !== null) clearTimeout(timer);
        for (const cleanup of cleanups) cleanup();
        resolve();
      };
      for (const stream of streams) {
        if (isSettled(stream)) continue;
        remaining += 1;
        let done = false;
        const onSettled = () => {
          if (done) return;
          done = true;
          remaining -= 1;
          if (remaining <= 0) finish();
        };
        stream.once("end", onSettled);
        stream.once("close", onSettled);
        stream.once("error", onSettled);
        cleanups.push(() => {
          stream.off("end", onSettled);
          stream.off("close", onSettled);
          stream.off("error", onSettled);
        });
      }
      if (remaining <= 0) {
        finish();
        return;
      }
      timer = setTimeout(finish, this._exitStreamDrainMs);
    });
  }

  _finalizeExit({ kind, code, signal, errorCode, message, reason, os_error = null }) {
    if (this._exitInfo) return;
    this._pendingExit = null;
    const info = Object.freeze({
      kind,
      code: code ?? null,
      signal: signal ?? null,
      spawned: this._spawned,
      reason
    });
    this._exitInfo = info;
    this._state = "closed";
    ownedChildren.delete(this._child);
    const error = new AcpError(createError(errorCode, message, {
      retryable: false,
      details: {
        phase: kind === "spawn_failed" ? "spawn" : "process",
        reason,
        profile_id: this.profileId,
        exit_code: info.code,
        signal: info.signal,
        os_error
      }
    }));
    this._transport.close(error);
    for (const stream of [this._child.stdin, this._child.stdout, this._child.stderr]) {
      try {
        if (stream && !stream.destroyed) stream.destroy();
      } catch {
        // Stream cleanup is best effort after process exit.
      }
    }
    if (this._logger && typeof this._logger.info === "function") {
      this._logger.info("acp_process_exited", {
        profile_id: this.profileId,
        count: 1,
        error_code: errorCode
      });
    }
    const listeners = [...this._exitListeners];
    this._exitListeners.clear();
    for (const listener of listeners) {
      try {
        listener(info);
      } catch {
        // Listener failures stay isolated from process lifecycle handling.
      }
    }
  }

  _waitForExit(timeoutMs) {
    if (this._exitInfo) return Promise.resolve(true);
    return new Promise((resolve) => {
      let settled = false;
      let unsubscribe = () => {};
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        unsubscribe();
        resolve(Boolean(this._exitInfo));
      }, Math.max(0, timeoutMs));
      unsubscribe = this.onExit(() => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  terminate({ confirmTimeoutMs = FORCE_TERMINATE_CONFIRM_MS } = {}) {
    if (this._terminationPromise) return this._terminationPromise;
    this._terminationPromise = this._performTerminate(confirmTimeoutMs);
    return this._terminationPromise;
  }

  async _performTerminate(confirmTimeoutMs) {
    this._forceTerminating = true;
    if (this._exitInfo) {
      return {
        confirmed: true,
        method: "already_exited",
        pid: this.pid,
        exit_code: this._exitInfo.code,
        signal: this._exitInfo.signal,
        process_alive: false,
        taskkill_code: null,
        signal_sent: null
      };
    }
    if (this._state !== "closed") this._state = "closing";
    const result = await terminateProcessTree(this.pid, {
      platform: this._launchPlatform,
      child: this._child,
      confirmTimeoutMs,
      processGroup: this._processGroup,
      logger: this._logger
    });
    if (result.confirmed && !this._exitInfo) await this._waitForExit(200);
    return result;
  }

  close({ gracefulMs = this._gracefulShutdownMs, killTimeoutMs = this._killTimeoutMs } = {}) {
    if (this._closePromise) return this._closePromise;
    this._closePromise = this._performClose(gracefulMs, killTimeoutMs);
    return this._closePromise;
  }

  async _performClose(gracefulMs, killTimeoutMs) {
    if (this._state !== "closed") this._state = "closing";
    if (!this._transport.closed) {
      this._transport.close(new AcpError(createError(
        ERROR_CODES.PROCESS_EXITED,
        "ACP connection was closed by the client.",
        {
          retryable: false,
          details: { phase: "shutdown", reason: "connection_closed", profile_id: this.profileId }
        }
      )));
    }
    if (this._exitInfo) return;
    const child = this._child;
    try {
      if (child.stdin && !child.stdin.destroyed) child.stdin.end();
    } catch {
      // Ignore stdin end errors; escalate to kill below.
    }
    if (gracefulMs > 0 && await this._waitForExit(gracefulMs)) return;
    if (this._exitInfo) return;
    const termination = await this.terminate({ confirmTimeoutMs: Math.max(250, killTimeoutMs > 0 ? killTimeoutMs : 250) });
    if (this._exitInfo) return;
    if (termination.confirmed && await this._waitForExit(500)) return;
    if (this._exitInfo) return;
    if (await this._waitForExit(250)) return;
    if (this._pendingExit && this._exitConvergePromise) {
      await this._exitConvergePromise;
    }
    if (this._exitInfo) return;
    // Unref surviving unconfirmed child handles so host EOF shutdown can still exit.
    try {
      if (child && typeof child.unref === "function") child.unref();
    } catch {
      // Best effort unref on surviving handle.
    }
    this._finalizeExit({
      kind: "forced_close",
      code: null,
      signal: null,
      errorCode: ERROR_CODES.PROCESS_EXITED,
      message: "ACP connection closed before process exit could be confirmed.",
      reason: "forced_close"
    });
  }
}

export function launchAcpConnection(options = {}) {
  return new AcpConnection(options);
}
