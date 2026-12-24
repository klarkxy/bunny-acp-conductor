import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { createError, ERROR_CODES, isPlainObject } from "../errors.mjs";
import { createLogger, redactText } from "../log.mjs";
import { collectEnvSecrets, watchProcess } from "./process-diagnostics.mjs";
import { AcpError } from "../acp/errors.mjs";
import { terminateProcessTree } from "../acp/process-tree.mjs";
import { resolveCommandLaunch } from "../exec-resolve.mjs";
import { normalizePromptBlocks, flattenPromptBlocksToText } from "../conductor/prompt.mjs";
import {
  CODEX_CAPABILITIES,
  CODEX_ON_REQUEST_FALLBACK_DIAGNOSTIC,
  CODEX_SANDBOX_BY_PERMISSION_MODE
} from "./types.mjs";
import { CodexLines } from "./codex-lines.mjs";
import { CodexTurnState } from "./codex-turn.mjs";

const MAX_STDERR_CHARS = 8192;
const MAX_STDERR_SUMMARY_CHARS = 2048;
const CODEX_ACTIVITY_EVENTS = new Set([
  "thread.started",
  "turn.started",
  "turn.completed",
  "turn.failed",
  "error",
  "item.started",
  "item.updated",
  "item.completed"
]);
function driverError(code, message, details = {}) {
  return new AcpError(createError(code, message, { retryable: false, details }));
}

function clipChars(value, maxChars) {
  const text = String(value);
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars);
}

const CODEX_VALUE_OPTIONS = new Set([
  "-c", "--config",
  "-i", "--image",
  "-m", "--model",
  "-p", "--profile",
  "-s", "--sandbox",
  "-a", "--ask-for-approval",
  "-C", "--cd",
  "--add-dir",
  "-o", "--output-last-message",
  "--output-schema",
  "--color",
  "--enable", "--disable",
  "--local-provider",
  "resume"
]);

function isForbiddenCodexFlag(arg) {
  if (typeof arg !== "string") return false;
  if (arg === "--full-auto" || arg.startsWith("--full-auto=")) return true;
  if (arg === "-a" || arg.startsWith("-a=")) return true;
  return arg.length > 2 && arg.startsWith("-a") && !arg.startsWith("--");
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

function assertNoForbiddenCodexArgv(argv, phase) {
  let expectsValue = false;
  for (const token of argv) {
    if (typeof token !== "string") continue;
    if (expectsValue) {
      expectsValue = false;
      continue;
    }
    if (isForbiddenCodexFlag(token)) {
      throw driverError(ERROR_CODES.INVALID_PARAMS, "Forbidden codex exec flag.", {
        reason: "forbidden_flag",
        flag: token,
        phase
      });
    }
    if (CODEX_VALUE_OPTIONS.has(token)) expectsValue = true;
  }
}

function assertNoForbiddenCodexCommandLine(commandLine, phase) {
  assertNoForbiddenCodexArgv(tokenizeCommandLine(commandLine), phase);
}

function assertNoForbiddenCodexLaunchPlan(launchPlan) {
  if (!isPlainObject(launchPlan)) return;
  if (launchPlan.shimType === "cmd-wrapper") {
    const spawnArgs = Array.isArray(launchPlan.spawnArgs) ? launchPlan.spawnArgs : [];
    if (spawnArgs.length > 0) {
      assertNoForbiddenCodexArgv(spawnArgs.slice(0, -1), "launch_plan");
      const combined = spawnArgs[spawnArgs.length - 1];
      if (typeof combined === "string") assertNoForbiddenCodexCommandLine(combined, "launch_plan");
    } else if (Array.isArray(launchPlan.args)) {
      assertNoForbiddenCodexArgv(launchPlan.args, "launch_plan");
    }
  } else if (Array.isArray(launchPlan.spawnArgs)) {
    assertNoForbiddenCodexArgv(launchPlan.spawnArgs, "launch_plan");
  } else if (Array.isArray(launchPlan.args)) {
    assertNoForbiddenCodexArgv(launchPlan.args, "launch_plan");
  }
  if (typeof launchPlan.command === "string" && launchPlan.command.length > 0) {
    assertNoForbiddenCodexCommandLine(launchPlan.command, "launch_plan");
  }
}

function assertNoForbiddenCodexSpawnSpec(spawnSpec, launchPlan) {
  const spawnArgs = Array.isArray(spawnSpec.spawnArgs) ? spawnSpec.spawnArgs : [];
  if (isPlainObject(launchPlan) && launchPlan.shimType === "cmd-wrapper" && spawnArgs.length > 0) {
    assertNoForbiddenCodexArgv(spawnArgs.slice(0, -1), "spawn_args");
    const combined = spawnArgs[spawnArgs.length - 1];
    if (typeof combined === "string") assertNoForbiddenCodexCommandLine(combined, "spawn_args");
    return;
  }
  assertNoForbiddenCodexArgv(spawnArgs, "spawn_args");
}

function quoteCmdArgument(value) {
  let text = String(value);
  text = text.replace(/(\\*)"/g, (_, backslashes) => backslashes + backslashes + '""');
  text = text.replace(/(\\+)$/, "$1$1");
  return '"' + text + '"';
}

function stderrSummary(run, secrets = []) {
  if (!run.stderrBuffer) return "";
  return clipChars(redactText(run.stderrBuffer, secrets).trim(), MAX_STDERR_SUMMARY_CHARS);
}

function waitForExit(child, timeoutMs) {
  if (!child) return Promise.resolve(true);
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      child.off("exit", onExit);
      child.off("close", onExit);
      resolve(value);
    };
    const onExit = () => finish(true);
    child.once("exit", onExit);
    child.once("close", onExit);
    timer = setTimeout(() => finish(false), timeoutMs);
  });
}

function settleForRun(run, forced) {
  if (run.settled) return;
  run.settled = true;
  run.forcedCancel = forced === true;
  if (typeof run.emitUpdate === "function") {
    run.emitUpdate({ type: "end_turn", payload: { stopReason: "cancelled" }, unknown: false });
  }
  run.resolveResult({
    externalSessionId: run.turn.threadId,
    stopReason: "cancelled",
    ...(run.turn.completed ? { finalText: run.turn.finalText } : {}),
    usage: run.turn.usage,
    capabilities: CODEX_CAPABILITIES,
    diagnostics: {
      ...run.diagnostics,
      ...(run.forcedCancel ? { forced_cancel: true } : {})
    }
  });
}

function resolveCodexSpawn(launchPlan, codexArgs, { cwd, env, platform }) {
  if (!isPlainObject(launchPlan)) {
    throw driverError(ERROR_CODES.INVALID_PARAMS, "launchPlan must be an object with spawnCommand or command.", {
      field: "launchPlan"
    });
  }
  if (typeof launchPlan.spawnCommand === "string" && launchPlan.spawnCommand.length > 0) {
    const spawnOptions = isPlainObject(launchPlan.spawnOptions) ? { ...launchPlan.spawnOptions } : {};
    const baseArgs = Array.isArray(launchPlan.spawnArgs) ? [...launchPlan.spawnArgs] : [];
    if (launchPlan.shimType === "cmd-wrapper") {
      const lastIndex = baseArgs.length - 1;
      const last = lastIndex >= 0 ? baseArgs[lastIndex] : null;
      if (typeof last === "string" && last.startsWith('"') && last.endsWith('"')) {
        for (const arg of codexArgs) {
          if (/[\r\n]/.test(arg) || arg.includes("%") || arg.includes("!")) {
            throw driverError("invalid_command", "Codex arguments for a Windows .cmd wrapper must not contain CR, LF, % or !.", {
              phase: "spawn",
              reason: "unsafe_cmd_character",
              field: "codexArgs"
            });
          }
        }
        const quoted = codexArgs.map(quoteCmdArgument).join(" ");
        baseArgs[lastIndex] = `${last.slice(0, -1)} ${quoted}"`;
        return {
          spawnCommand: launchPlan.spawnCommand,
          spawnArgs: baseArgs,
          spawnOptions
        };
      }
    }
    return {
      spawnCommand: launchPlan.spawnCommand,
      spawnArgs: [...baseArgs, ...codexArgs],
      spawnOptions
    };
  }
  if (typeof launchPlan.command === "string" && launchPlan.command.length > 0) {
    const baseArgs = Array.isArray(launchPlan.args) ? launchPlan.args : [];
    const launch = resolveCommandLaunch({
      command: launchPlan.command,
      args: [...baseArgs, ...codexArgs],
      env,
      cwd,
      platform
    });
    return {
      spawnCommand: launch.spawnCommand,
      spawnArgs: [...launch.spawnArgs],
      spawnOptions: { ...launch.spawnOptions }
    };
  }
  throw driverError(ERROR_CODES.INVALID_PARAMS, "launchPlan must include a non-empty spawnCommand or command.", {
    field: "launchPlan"
  });
}

export class CodexDriver {
  constructor({ launchPlan, logger = createLogger(), requestTimeoutMs } = {}) {
    this._launchPlan = launchPlan;
    this._logger = logger;
    this._drainTimeoutMs = Number.isInteger(requestTimeoutMs) && requestTimeoutMs > 0 && requestTimeoutMs <= 2147483647
      ? requestTimeoutMs
      : 5000;
    this._activeRun = null;
    this._child = null;
    this._lastExitConfirmation = null;
    this._closePromise = null;
    this._closed = false;
  }

  get exitStatus() {
    return this._lastExitConfirmation;
  }

  hasActivePrompt() {
    const run = this._activeRun;
    return Boolean(run && !run.settled && !run.terminalOutcomeBeforeCancel && !this._closed);
  }

  hasTerminalOutcome() {
    return Boolean(this._activeRun?.terminalOutcomeBeforeCancel);
  }

  async runTurn(options = {}) {
    const diagnostics = { phase: "spawn", method: "codex exec", prompt_delivered: false };
    const context = { diagnostics, collectSummary: null };
    try {
      options.onProgress?.({ ...diagnostics });
      return await this._runTurn(options, context);
    } catch (error) {
      if (context.collectSummary) {
        const summaryInfo = await context.collectSummary();
        Object.assign(diagnostics, summaryInfo);
        if (error instanceof AcpError) {
          if (error.details.exit_code === undefined || error.details.exit_code === null) {
            error.details.exit_code = summaryInfo.exit_code;
          }
          if (error.details.signal === undefined || error.details.signal === null) {
            error.details.signal = summaryInfo.signal;
          }
          if (typeof error.details.stderr_summary !== "string" || error.details.stderr_summary.length === 0) {
            error.details.stderr_summary = summaryInfo.stderr_summary?.text ?? "";
          }
        }
      }
      error.diagnostics = diagnostics;
      throw error;
    }
  }

  async _runTurn({
    cwd,
    promptBlocks,
    externalSessionId = null,
    permissionMode = "workspace-write",
    model = null,
    mode = null,
    mcpServers,
    signal = null,
    onChildSpawned,
    onSessionId,
    onSessionUpdate,
    onProgress,
    onPermissionRequest
  }, context) {
    void mcpServers;
    void onPermissionRequest;
    if (this._closed) {
      throw driverError(ERROR_CODES.INVALID_PARAMS, "CodexDriver is closed and cannot run another turn.", {
        reason: "driver_closed"
      });
    }
    if (this._activeRun) {
      throw driverError(ERROR_CODES.INVALID_PARAMS, "CodexDriver already has an active turn.", {
        reason: "turn_in_progress"
      });
    }
    if (typeof cwd !== "string" || cwd.trim() === "") {
      throw driverError(ERROR_CODES.INVALID_PARAMS, "cwd must be a non-empty string.", {
        reason: "invalid_cwd"
      });
    }
    const normalizedMode = typeof permissionMode === "string" && permissionMode.length > 0
      ? permissionMode
      : "workspace-write";
    const sandboxMode = CODEX_SANDBOX_BY_PERMISSION_MODE[normalizedMode];
    if (typeof sandboxMode !== "string") {
      throw driverError(ERROR_CODES.INVALID_PARAMS, `Unsupported permissionMode "${normalizedMode}".`, {
        field: "permissionMode",
        allowed: Object.keys(CODEX_SANDBOX_BY_PERMISSION_MODE)
      });
    }
    const blocks = normalizePromptBlocks(promptBlocks, { image: false, embeddedContext: false });
    const promptText = flattenPromptBlocksToText(blocks);
    const { diagnostics } = context;
    if (normalizedMode === "on-request") {
      diagnostics.permission_mode_fallback = CODEX_ON_REQUEST_FALLBACK_DIAGNOSTIC;
    }
    if (typeof mode === "string" && mode.length > 0) {
      diagnostics.mode_ignored = true;
    }
    const resumed = typeof externalSessionId === "string" && externalSessionId.length > 0;
    this._lastExitConfirmation = null;
    if (signal?.aborted) {
      diagnostics.prompt_delivered = false;
      this._lastExitConfirmation = { exitConfirmed: true, exitCode: null, signal: null, forced: false, method: "pre_spawn" };
      if (typeof onSessionUpdate === "function") {
        try {
          onSessionUpdate({ type: "end_turn", payload: { stopReason: "cancelled" }, unknown: false });
        } catch {
          // Listener errors stay isolated.
        }
      }
      return {
        externalSessionId: resumed ? externalSessionId : null,
        stopReason: "cancelled",
        usage: null,
        capabilities: CODEX_CAPABILITIES,
        diagnostics: { ...diagnostics }
      };
    }
    const codexArgs = ["exec", "--json", "--skip-git-repo-check", "-C", cwd, "--sandbox", sandboxMode];
    if (typeof model === "string" && model.length > 0) codexArgs.push("-m", model);
    if (resumed) codexArgs.push("resume", externalSessionId);
    codexArgs.push("-");
    assertNoForbiddenCodexArgv(codexArgs, "codex_args");

    const env = isPlainObject(this._launchPlan?.env) ? this._launchPlan.env : process.env;
    const platform = process.platform;
    assertNoForbiddenCodexLaunchPlan(this._launchPlan);
    const spawnSpec = resolveCodexSpawn(this._launchPlan, codexArgs, { cwd, env, platform });
    assertNoForbiddenCodexSpawnSpec(spawnSpec, this._launchPlan);
    let child;
    try {
      child = spawn(spawnSpec.spawnCommand, spawnSpec.spawnArgs, {
        cwd: isPlainObject(this._launchPlan) && typeof this._launchPlan.cwd === "string" && this._launchPlan.cwd.length > 0
          ? this._launchPlan.cwd
          : cwd,
        env,
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        detached: platform !== "win32",
        ...spawnSpec.spawnOptions
      });
    } catch (error) {
      throw driverError(ERROR_CODES.SPAWN_FAILED, "Failed to start the Codex CLI process.", {
        phase: "spawn",
        reason: "spawn_threw",
        os_error: typeof error?.code === "string" ? error.code : null
      });
    }
    // Write observation adapted from acpx src/acp/observed-stream.ts (see ../acp/acpx-LICENSE.txt).
    const envSecrets = collectEnvSecrets(env);
    const watcher = watchProcess(child, { secrets: envSecrets });
    context.collectSummary = () => watcher.collectSummary();
    if (!child || !child.stdin || !child.stdout || !child.stderr) {
      try {
        if (child && typeof child.kill === "function") child.kill();
      } catch {
        // Invalid child handle cleanup is best effort.
      }
      throw driverError(ERROR_CODES.SPAWN_FAILED, "Failed to start the Codex CLI process.", {
        phase: "spawn",
        reason: "invalid_child_handles"
      });
    }

    const startedAt = new Date().toISOString();
    const run = {
      child,
      pid: Number.isInteger(child.pid) ? child.pid : null,
      diagnostics,
      settled: false,
      terminalOutcomeBeforeCancel: false,
      cancelRequested: Boolean(signal?.aborted),
      cancelPromise: null,
      forcedCancel: false,
      cancelReason: null,
      stderrBuffer: "",
      exitInfo: null,
      resolveResult: null,
      rejectResult: null
    };
    this._activeRun = run;
    this._child = child;
    const onExternalAbort = () => {
      if (run.terminalOutcomeBeforeCancel) return;
      run.cancelRequested = true;
      if (!run.cancelPromise && !run.settled) {
        void this.cancel({ reason: "signal_aborted", graceMs: 3000 });
      }
    };
    if (signal && typeof signal.addEventListener === "function") {
      if (signal.aborted) onExternalAbort();
      else signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const resultPromise = new Promise((resolve, reject) => {
      run.resolveResult = resolve;
      run.rejectResult = reject;
    });
    const emitUpdate = (event) => {
      if (typeof onSessionUpdate !== "function") return;
      try {
        onSessionUpdate(event);
      } catch (error) {
        if (this._logger && typeof this._logger.warn === "function") {
          this._logger.warn("driver_session_update_listener_error", {
            error_code: typeof error?.code === "string" ? error.code : null
          });
        }
      }
    };
    run.emitUpdate = emitUpdate;
    const settleReject = (error) => {
      if (run.settled) return;
      run.settled = true;
      run.rejectResult(error);
    };
    run.turn = new CodexTurnState(resumed ? externalSessionId : null, emitUpdate, (id) => {
      try {
        onSessionId?.(id);
      } catch (error) {
        this._logger?.warn?.("driver_session_id_listener_error", {
          error_code: typeof error?.code === "string" ? error.code : null
        });
      }
    }, envSecrets);
    diagnostics.warnings = run.turn.warnings;
    const lines = new CodexLines((line) => {
      if (run.settled || run.cancelRequested || diagnostics.phase !== "execute") return;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (!isPlainObject(event) || typeof event.type !== "string") return;
      if (CODEX_ACTIVITY_EVENTS.has(event.type)) {
        const confirmed = event.type === "turn.started" && diagnostics.prompt_delivered !== true;
        if (confirmed) diagnostics.prompt_delivered = true;
        try {
          onProgress?.(confirmed ? { activity: true, prompt_delivered: true } : { activity: true });
        } catch (error) {
          settleReject(error);
          return;
        }
      }
      run.turn.apply(event);
      if (run.turn.failure || run.turn.completed) {
        if (!run.cancelRequested) run.terminalOutcomeBeforeCancel = true;
        startDrainTimer();
      }
    });
    const stderrDecoder = new StringDecoder("utf8");
    const failStream = (reason, error) => {
      if (error?.name === "MessageTooLargeError") reason = "message_too_large";
      if (run.settled || run.cancelRequested) return;
      if (run.turn.failure || run.turn.completed) {
        diagnostics.stream_error ??= reason;
        return;
      }
      run.settled = true;
      const message = reason === "message_too_large" ? error.message : "Failed to read Codex output.";
      run.rejectResult(driverError(ERROR_CODES.AGENT_ERROR, message, {
        phase: "turn_running", reason, stderr_summary: stderrSummary(run, envSecrets)
      }));
      void this.close();
    };
    child.stdout.on("data", (chunk) => {
      if (run.settled || run.cancelRequested) return;
      try {
        lines.write(chunk);
      } catch (error) {
        failStream("invalid_stdout", error);
      }
    });
    child.stderr.on("data", (chunk) => {
      run.stderrBuffer = (run.stderrBuffer + stderrDecoder.write(chunk)).slice(-MAX_STDERR_CHARS);
    });
    child.stdin.on("error", () => {});
    const flushStdout = () => {
      if (run.settled || run.cancelRequested) return;
      try {
        lines.end();
      } catch (error) {
        failStream("invalid_stdout", error);
      }
    };
    child.stdout.once("end", flushStdout);
    child.stdout.on("error", () => failStream("stdout_error"));
    child.stderr.on("error", () => failStream("stderr_error"));
    child.once("error", (error) => {
      if (run.settled) return;
      const err = driverError(ERROR_CODES.SPAWN_FAILED, "Failed to start the Codex CLI process.", {
        phase: "spawn",
        reason: "spawn_error",
        os_error: typeof error?.code === "string" ? error.code : null
      });
      if (run.cancelRequested) return;
      run.settled = true;
      run.rejectResult(err);
    });
    let drainTimer;
    const startDrainTimer = () => {
      if (drainTimer || run.settled || (run.cancelRequested && !run.terminalOutcomeBeforeCancel)) return;
      drainTimer = setTimeout(() => {
        const { code = null, signal = null } = run.exitInfo ?? {};
        if (run.settled || (run.cancelRequested && !run.terminalOutcomeBeforeCancel)) return;
        run.stderrBuffer += stderrDecoder.end();
        flushStdout();
        if (run.settled || (run.cancelRequested && !run.terminalOutcomeBeforeCancel)) return;
        if (run.turn.failure || run.turn.completed) {
          if (run.exitInfo) diagnostics.drain_timeout = true;
          else diagnostics.exit_timeout = true;
          finishTurn(code, signal);
          if (!run.exitInfo) void this.close();
          return;
        }
        run.settled = true;
        run.rejectResult(driverError(ERROR_CODES.REQUEST_TIMEOUT, "Timed out draining Codex output after exit.", {
          phase: "turn_running",
          reason: "drain_timeout",
          drain_timeout: true,
          timeout_ms: this._drainTimeoutMs,
          exit_code: code,
          signal,
          stderr_summary: stderrSummary(run, envSecrets),
          warnings: run.turn.warnings
        }));
      }, this._drainTimeoutMs);
    };
    child.once("exit", (code, signal) => {
      run.exitInfo = { code, signal };
      startDrainTimer();
    });
    // Only close guarantees both pipes have drained, including inherited handles.
    child.once("close", (code, signal) => {
      if (run.settled || (run.cancelRequested && !run.terminalOutcomeBeforeCancel)) return;
      run.exitInfo = { code, signal };
      run.stderrBuffer += stderrDecoder.end();
      flushStdout();
      finishTurn(code, signal);
    });
    const finishTurn = (code, signal) => {
      if (run.settled || (run.cancelRequested && !run.terminalOutcomeBeforeCancel)) return;
      const summary = stderrSummary(run, envSecrets);
      const outcome = run.turn.finalize(code, signal, summary, run.stderrBuffer);
      if (run.settled || (run.cancelRequested && !run.terminalOutcomeBeforeCancel)) return;
      run.settled = true;
      if (outcome.stopReason === "end_turn") {
        emitUpdate({ type: "end_turn", payload: { stopReason: "end_turn" }, unknown: false });
        run.resolveResult({
          ...outcome,
          externalSessionId: run.turn.threadId,
          usage: run.turn.usage,
          capabilities: CODEX_CAPABILITIES,
          terminalBeforeCancel: run.terminalOutcomeBeforeCancel === true,
          diagnostics: { ...diagnostics, ...(code !== 0 || signal ? { exit_code: code, signal } : {}) }
        });
        return;
      }
      const { message, rawMessage, auth, processExit } = outcome;
      const errorCode = auth ? ERROR_CODES.AUTH_REQUIRED : processExit ? "agent_process_exited" : ERROR_CODES.AGENT_ERROR;
      emitUpdate({
        type: auth ? "auth_required" : "agent_error",
        payload: { message: auth ? message : (rawMessage ?? message) },
        unknown: false
      });
      const failureError = driverError(errorCode, message, {
        phase: "turn_running",
        reason: auth ? "auth_required" : processExit ? "process_exited" :
          run.turn.failure || run.turn.lastError ? "agent_error" : "exited_without_turn_completed",
        message,
        exit_code: code,
        signal,
        stderr_summary: summary,
        warnings: run.turn.warnings,
        ...(diagnostics.stream_error && { stream_error: diagnostics.stream_error }),
        ...(diagnostics.drain_timeout && { drain_timeout: true }),
        ...(diagnostics.exit_timeout && { exit_timeout: true })
      });
      if (run.terminalOutcomeBeforeCancel) failureError.terminalBeforeCancel = true;
      run.rejectResult(failureError);
    };

    if (typeof onChildSpawned === "function" && Number.isInteger(child.pid)) {
      try {
        onChildSpawned({
          pid: child.pid,
          startedAt,
          command: spawnSpec.spawnCommand
        });
      } catch (error) {
        if (this._logger && typeof this._logger.warn === "function") {
          this._logger.warn("driver_child_spawned_listener_error", {
            error_code: typeof error?.code === "string" ? error.code : null
          });
        }
      }
    }
    if (run.pid !== null && !run.cancelRequested && !signal?.aborted && !this._closed) {
      diagnostics.phase = "write";
      try {
        onProgress?.({ phase: "write", prompt_delivered: "unknown" });
        if (run.cancelRequested || signal?.aborted || this._closed || !child.stdin.writable) {
          onProgress?.({ prompt_delivered: false });
          if (!run.cancelRequested && !signal?.aborted && !this._closed) {
            settleReject(driverError("agent_process_exited", "Codex stdin closed before writing.", {
              phase: "write", reason: "stdin_closed"
            }));
          }
        } else {
          diagnostics.prompt_delivered = "unknown";
          child.stdin.end(promptText, "utf8");
          diagnostics.phase = "execute";
          onProgress?.({ phase: "execute" });
        }
      } catch (error) {
        if (diagnostics.phase === "write" && diagnostics.prompt_delivered === "unknown") {
          diagnostics.prompt_delivered = false;
          onProgress?.({ prompt_delivered: false });
        }
        settleReject(error);
      }
    }
    return resultPromise.finally(() => {
      if (signal && typeof signal.removeEventListener === "function") {
        try {
          signal.removeEventListener("abort", onExternalAbort);
        } catch {
          // Signal cleanup is best effort.
        }
      }
      clearTimeout(drainTimer);
      child.stdout.destroy();
      child.stderr.destroy();
      if (this._activeRun === run) this._activeRun = null;
    });
  }

  async cancel({ reason = null, graceMs = 3000 } = {}) {
    const run = this._activeRun;
    if (!run || run.settled || run.terminalOutcomeBeforeCancel) return { cancelled: false, forcedCancel: false };
    if (run.cancelPromise) return run.cancelPromise;
    run.cancelRequested = true;
    run.cancelReason = typeof reason === "string" ? reason : null;
    run.cancelPromise = (async () => {
      const child = run.child;
      const pid = run.pid;
      const platform = process.platform;
      if (child.exitCode !== null || child.signalCode !== null) {
        run.forcedCancel = false;
        this._lastExitConfirmation = {
          exitConfirmed: true,
          exitCode: child.exitCode,
          signal: child.signalCode,
          forced: false,
          method: "already_exited"
        };
        settleForRun(run, false);
        return { cancelled: true, forcedCancel: false };
      }
      try {
        if (platform !== "win32" && Number.isInteger(pid) && pid > 0) {
          try {
            process.kill(-pid, "SIGTERM");
          } catch {
            child.kill("SIGTERM");
          }
        } else {
          child.kill("SIGTERM");
        }
      } catch {
        // A failed gentle signal escalates to forced tree termination below.
      }
      const exited = await waitForExit(child, graceMs);
      if (exited) {
        run.forcedCancel = false;
        this._lastExitConfirmation = {
          exitConfirmed: true,
          exitCode: child.exitCode ?? run.exitInfo?.code ?? null,
          signal: child.signalCode ?? run.exitInfo?.signal ?? null,
          forced: false,
          method: "sigterm"
        };
        settleForRun(run, false);
        return { cancelled: true, forcedCancel: false };
      }
      run.forcedCancel = true;
      let termination = null;
      try {
        termination = await terminateProcessTree(pid, {
          platform,
          child,
          confirmTimeoutMs: 2000,
          processGroup: platform !== "win32",
          logger: this._logger
        });
      } catch {
        termination = null;
      }
      const confirmed = termination?.confirmed === true;
      run.termination = termination;
      this._lastExitConfirmation = {
        exitConfirmed: confirmed,
        exitCode: termination?.exit_code ?? child.exitCode ?? run.exitInfo?.code ?? null,
        signal: termination?.signal ?? child.signalCode ?? run.exitInfo?.signal ?? null,
        forced: true,
        method: termination?.method ?? (confirmed ? "terminate" : "unconfirmed")
      };
      if (confirmed) {
        settleForRun(run, true);
        return { cancelled: true, forcedCancel: true };
      }
      if (!run.settled) {
        run.settled = true;
        run.rejectResult(driverError(
          "agent_process_exited",
          "Codex process tree termination could not be confirmed.",
          {
            phase: "cancelling",
            reason: "termination_unconfirmed",
            exit_code: run.exitInfo?.code ?? null,
            signal: run.exitInfo?.signal ?? null
          }
        ));
      }
      return { cancelled: false, forcedCancel: true };
    })();
    return run.cancelPromise;
  }

  async close() {
    this._closed = true;
    if (this._closePromise) return this._closePromise;
    this._closePromise = this._performClose();
    return this._closePromise;
  }

  async _performClose() {
    const run = this._activeRun;
    const child = run?.child ?? this._child;
    const prior = this._lastExitConfirmation;
    if (!child) {
      this._lastExitConfirmation = prior ?? { exitConfirmed: true, exitCode: null, signal: null, forced: false, method: "not_spawned" };
      return this._lastExitConfirmation;
    }
    let termination = null;
    const alreadyExited = child.exitCode !== null || child.signalCode !== null;
    if (!alreadyExited) {
      try {
        child.stdin.end();
      } catch {
        // stdin is already closed when the process is exiting.
      }
      try {
        child.kill("SIGTERM");
      } catch {
        // Escalation below cleans up any remaining tree.
      }
      const exited = await waitForExit(child, 100);
      const pid = run?.pid ?? (Number.isInteger(child.pid) ? child.pid : null);
      if (!exited && Number.isInteger(pid)) {
        try {
          termination = await terminateProcessTree(pid, {
            platform: process.platform,
            child,
            confirmTimeoutMs: 500,
            processGroup: process.platform !== "win32",
            logger: this._logger
          });
        } catch {
          // Closing is idempotent and best effort once the turn is over.
        }
      }
    }
    const exitConfirmed = child.exitCode !== null || child.signalCode !== null || termination?.confirmed === true;
    if (!exitConfirmed) {
      for (const stream of [child.stdin, child.stdout, child.stderr]) {
        try {
          if (stream && !stream.destroyed) stream.destroy();
        } catch {
          // Best effort stream cleanup on unconfirmed surviving child.
        }
      }
      try {
        if (typeof child.unref === "function") child.unref();
      } catch {
        // Best effort unref on surviving handle.
      }
    }
    const forced = termination
      ? termination.confirmed === true
      : Boolean(run?.forcedCancel || prior?.forced);
    const method = termination
      ? (termination.method ?? (exitConfirmed ? "terminate" : "unconfirmed"))
      : (alreadyExited
        ? (prior?.method ?? "already_exited")
        : (exitConfirmed ? "exit" : "unconfirmed"));
    this._lastExitConfirmation = {
      exitConfirmed,
      exitCode: child.exitCode ?? termination?.exit_code ?? run?.exitInfo?.code ?? prior?.exitCode ?? null,
      signal: child.signalCode ?? termination?.signal ?? run?.exitInfo?.signal ?? prior?.signal ?? null,
      forced,
      method
    };
    if (run && !run.settled) {
      if (run.cancelRequested) settleForRun(run, run.forcedCancel);
      else {
        run.settled = true;
        run.rejectResult(driverError(
          "agent_process_exited",
          "Codex driver was closed before the turn completed.",
          {
            phase: "closing",
            reason: "driver_closed",
            exit_code: run.exitInfo?.code ?? null,
            signal: run.exitInfo?.signal ?? null
          }
        ));
      }
    }
    return this._lastExitConfirmation;
  }
}
