import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { createError, ERROR_CODES, isPlainObject } from "../errors.mjs";
import { createLogger } from "../log.mjs";
import { collectEnvSecrets, watchProcess } from "./process-diagnostics.mjs";
import { AcpError, sanitizeAgentText } from "../acp/errors.mjs";
import { terminateProcessTree } from "../acp/process-tree.mjs";
import { resolveCommandLaunch } from "../exec-resolve.mjs";
import { normalizePromptBlocks, flattenPromptBlocksToText } from "../conductor/prompt.mjs";
import {
  AUTH_FAILURE_PATTERN,
  CODEX_CAPABILITIES,
  CODEX_ON_REQUEST_FALLBACK_DIAGNOSTIC,
  CODEX_SANDBOX_BY_PERMISSION_MODE
} from "./types.mjs";

const MAX_TITLE_CHARS = 512;
const MAX_NOISE_CHARS = 2048;
const ITEM_KIND_BY_TYPE = Object.freeze({
  command_execution: "execute",
  file_change: "edit",
  mcp_tool_call: "other",
  web_search: "fetch"
});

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

function toolItemKind(item) {
  if (!isPlainObject(item) || typeof item.type !== "string") return null;
  return ITEM_KIND_BY_TYPE[item.type] ?? null;
}

function toolTitle(item) {
  if (!isPlainObject(item)) return "";
  if (item.type === "command_execution") {
    if (typeof item.command === "string") return clipChars(item.command, MAX_TITLE_CHARS);
    if (Array.isArray(item.command)) {
      return clipChars(item.command.filter((part) => typeof part === "string").join(" "), MAX_TITLE_CHARS);
    }
    return "command_execution";
  }
  if (item.type === "file_change") {
    const paths = [];
    if (typeof item.path === "string") paths.push(item.path);
    if (Array.isArray(item.paths)) {
      for (const entry of item.paths) if (typeof entry === "string") paths.push(entry);
    }
    if (Array.isArray(item.changes)) {
      for (const change of item.changes) {
        if (typeof change === "string") paths.push(change);
        else if (isPlainObject(change) && typeof change.path === "string") paths.push(change.path);
      }
    }
    return clipChars(paths.length > 0 ? paths.join(", ") : "file_change", MAX_TITLE_CHARS);
  }
  if (item.type === "mcp_tool_call") {
    const name = item.tool_name ?? item.name ?? item.tool;
    if (typeof name === "string" && name.length > 0) return clipChars(name, MAX_TITLE_CHARS);
    return "mcp_tool_call";
  }
  if (item.type === "web_search") {
    if (typeof item.query === "string" && item.query.length > 0) return clipChars(item.query, MAX_TITLE_CHARS);
    return "web_search";
  }
  return typeof item.type === "string" ? clipChars(item.type, MAX_TITLE_CHARS) : "";
}

function toolCallIdOf(item, run) {
  if (!isPlainObject(item)) return null;
  if (typeof item.id === "string" && item.id.length > 0) return item.id;
  if (typeof item.id === "number" || typeof item.id === "bigint") return String(item.id);
  run.syntheticToolIds += 1;
  return `codex-item-${run.syntheticToolIds}`;
}

function buildToolCallPayload(item, kind, toolCallId) {
  return {
    toolCallId,
    kind,
    status: "in_progress",
    title: toolTitle(item)
  };
}

function buildToolUpdatePayload(item, kind, toolCallId) {
  const payload = {
    toolCallId,
    kind,
    status: item.status === "failed" ? "failed" : "completed",
    title: toolTitle(item)
  };
  if (Object.prototype.hasOwnProperty.call(item, "exit_code")) {
    if (typeof item.exit_code === "number" || item.exit_code === null) payload.exit_code = item.exit_code;
  }
  if (typeof item.aggregated_output === "string") payload.aggregated_output = item.aggregated_output;
  if (Array.isArray(item.changes)) payload.changes = item.changes;
  return payload;
}

function extractUsage(rawUsage) {
  const source = isPlainObject(rawUsage) ? rawUsage : {};
  const usage = {};
  for (const key of ["input_tokens", "cached_input_tokens", "output_tokens"]) {
    usage[key] = typeof source[key] === "number" && Number.isFinite(source[key]) ? source[key] : 0;
  }
  return usage;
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
  run.stopReason = "cancelled";
  run.forcedCancel = forced === true;
  if (typeof run.emitUpdate === "function") {
    run.emitUpdate({ type: "end_turn", payload: { stopReason: "cancelled" }, unknown: false });
  }
  run.settled = true;
  run.resolveResult({
    externalSessionId: run.externalSessionId,
    stopReason: "cancelled",
    usage: run.usage,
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
    this._requestTimeoutMs = requestTimeoutMs;
    this._activeRun = null;
    this._child = null;
    this._closed = false;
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
          Object.assign(error.details, {
            exit_code: summaryInfo.exit_code,
            signal: summaryInfo.signal,
            stderr_summary: summaryInfo.stderr_summary?.text ?? null
          });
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
      startedAt,
      command: spawnSpec.spawnCommand,
      externalSessionId: resumed ? externalSessionId : null,
      diagnostics,
      usage: null,
      stopReason: null,
      turnCompleted: false,
      settled: false,
      finalized: false,
      cancelRequested: false,
      cancelPromise: null,
      forcedCancel: false,
      cancelReason: null,
      emittedLengths: new Map(),
      startedToolIds: new Set(),
      syntheticToolIds: 0,
      stdoutBuffer: "",
      stdoutFlushed: false,
      stdoutEnded: false,
      noiseBuffer: "",
      exitInfo: null,
      exitTimer: null,
      resolveResult: null,
      rejectResult: null
    };
    this._activeRun = run;
    this._child = child;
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
    const settleResolve = (value) => {
      if (run.settled) return;
      run.settled = true;
      run.resolveResult(value);
    };
    const settleReject = (error) => {
      if (run.settled) return;
      run.settled = true;
      run.rejectResult(error);
    };
    const emitTextDelta = (item, type) => {
      if (!isPlainObject(item) || typeof item.text !== "string") return;
      const idPart = typeof item.id === "string" && item.id.length > 0
        ? item.id
        : (item.id !== undefined && item.id !== null ? String(item.id) : "default");
      const key = `${type}:${idPart}`;
      const emittedLength = run.emittedLengths.get(key) ?? 0;
      if (item.text.length <= emittedLength) return;
      const delta = item.text.slice(emittedLength);
      if (delta.length === 0) return;
      run.emittedLengths.set(key, item.text.length);
      emitUpdate({
        type,
        payload: { content: { type: "text", text: delta } },
        unknown: false
      });
    };
    const handleFailureMessage = (message) => {
      if (run.settled || run.turnCompleted) return;
      const rawText = typeof message === "string" && message.trim().length > 0
        ? message.trim()
        : "Codex exec failed without an error message.";
      const safeText = sanitizeAgentText(rawText, { secrets: envSecrets }) ?? "Codex exec failed without an error message.";
      const auth = AUTH_FAILURE_PATTERN.test(rawText);
      const code = auth ? ERROR_CODES.AUTH_REQUIRED : ERROR_CODES.AGENT_ERROR;
      emitUpdate({
        type: auth ? "auth_required" : "agent_error",
        payload: { message: rawText },
        unknown: false
      });
      run.stopReason = null;
      const error = driverError(
        code,
        auth ? `Codex authentication required: ${safeText}` : `Codex agent error: ${safeText}`,
        {
          phase: "turn_running",
          reason: auth ? "auth_required" : "agent_error",
          message: safeText
        }
      );
      settleReject(error);
    };
    const handleItemStarted = (item) => {
      const kind = toolItemKind(item);
      if (kind === null) return;
      const toolCallId = toolCallIdOf(item, run);
      run.startedToolIds.add(toolCallId);
      emitUpdate({
        type: "tool_call",
        payload: buildToolCallPayload(item, kind, toolCallId),
        unknown: false
      });
    };
    const handleItemUpdated = (item) => {
      if (!isPlainObject(item) || typeof item.type !== "string") return;
      if (item.type === "agent_message") emitTextDelta(item, "agent_message_chunk");
      else if (item.type === "reasoning") emitTextDelta(item, "agent_thought_chunk");
    };
    const handleItemCompleted = (item) => {
      if (!isPlainObject(item) || typeof item.type !== "string") return;
      if (item.type === "agent_message") {
        emitTextDelta(item, "agent_message_chunk");
        return;
      }
      if (item.type === "reasoning") {
        emitTextDelta(item, "agent_thought_chunk");
        return;
      }
      const kind = toolItemKind(item);
      if (kind === null) return;
      const toolCallId = toolCallIdOf(item, run);
      if (!run.startedToolIds.has(toolCallId)) {
        emitUpdate({
          type: "tool_call",
          payload: buildToolCallPayload(item, kind, toolCallId),
          unknown: false
        });
        run.startedToolIds.add(toolCallId);
      }
      emitUpdate({
        type: "tool_call_update",
        payload: buildToolUpdatePayload(item, kind, toolCallId),
        unknown: false
      });
    };
    const handleParsedEvent = (event) => {
      if (!isPlainObject(event) || typeof event.type !== "string") return;
      if (run.settled || diagnostics.phase !== "execute") return;
      if (!["thread.started", "turn.started", "turn.completed", "turn.failed", "error",
        "item.started", "item.updated", "item.completed"].includes(event.type)) return;
      const confirmed = event.type === "turn.started" && diagnostics.prompt_delivered !== true;
      if (confirmed) diagnostics.prompt_delivered = true;
      try {
        onProgress?.(confirmed ? { activity: true, prompt_delivered: true } : { activity: true });
      } catch (error) {
        settleReject(error);
        return;
      }
      if (event.type === "thread.started") {
        if (typeof event.thread_id === "string" && event.thread_id.length > 0) {
          run.externalSessionId = event.thread_id;
          if (typeof onSessionId === "function") {
            try {
              onSessionId(event.thread_id);
            } catch (error) {
              if (this._logger && typeof this._logger.warn === "function") {
                this._logger.warn("driver_session_id_listener_error", {
                  error_code: typeof error?.code === "string" ? error.code : null
                });
              }
            }
          }
        }
        return;
      }
      if (event.type === "item.started") {
        handleItemStarted(event.item);
        return;
      }
      if (event.type === "item.updated") {
        handleItemUpdated(event.item);
        return;
      }
      if (event.type === "item.completed") {
        handleItemCompleted(event.item);
        return;
      }
      if (event.type === "turn.completed") {
        if (run.settled || run.turnCompleted) return;
        const usage = extractUsage(event.usage);
        run.usage = usage;
        emitUpdate({ type: "usage_update", payload: usage, unknown: false });
        run.turnCompleted = true;
        run.stopReason = "end_turn";
        emitUpdate({ type: "end_turn", payload: { stopReason: "end_turn" }, unknown: false });
        settleResolve({
          externalSessionId: run.externalSessionId,
          stopReason: "end_turn",
          usage,
          capabilities: CODEX_CAPABILITIES,
          diagnostics: { ...run.diagnostics }
        });
        return;
      }
      if (event.type === "turn.failed" || event.type === "error") {
        const message = isPlainObject(event.error) && typeof event.error.message === "string"
          ? event.error.message
          : (typeof event.message === "string" ? event.message : "");
        handleFailureMessage(message);
      }
    };
    const handleStdoutLine = (line) => {
      if (typeof line !== "string") return;
      const trimmed = line.trim();
      if (trimmed.length === 0) return;
      let event;
      try {
        event = JSON.parse(trimmed);
      } catch {
        run.noiseBuffer = clipChars(`${run.noiseBuffer}${trimmed}\n`, MAX_NOISE_CHARS);
        return;
      }
      handleParsedEvent(event);
    };
    const flushStdoutPartial = () => {
      if (run.stdoutFlushed) return;
      run.stdoutFlushed = true;
      if (run.stdoutBuffer.trim().length > 0) {
        const remaining = run.stdoutBuffer;
        run.stdoutBuffer = "";
        handleStdoutLine(remaining.replace(/\r$/, ""));
      }
    };
    const stdoutDecoder = new StringDecoder("utf8");
    const finalizeExit = (code, signal) => {
      if (run.finalized) return;
      run.finalized = true;
      if (run.exitTimer !== null) {
        clearTimeout(run.exitTimer);
        run.exitTimer = null;
      }
      if (!run.stdoutEnded) {
        run.stdoutEnded = true;
        run.stdoutBuffer += stdoutDecoder.end();
      }
      flushStdoutPartial();
      const exitCode = Number.isInteger(code) ? code : null;
      const exitSignal = typeof signal === "string" ? signal : null;
      run.exitInfo = { code: exitCode, signal: exitSignal };
      if (run.settled) return;
      if (run.cancelRequested) {
        settleForRun(run, run.forcedCancel);
        return;
      }
      if (exitCode !== null && exitCode !== 0) {
        settleReject(driverError(
          "agent_process_exited",
          `Codex process exited with code ${exitCode} before completing the turn.`,
          {
            phase: "turn_running",
            reason: "process_exited",
            exit_code: exitCode,
            signal: exitSignal
          }
        ));
        return;
      }
      settleReject(driverError(
        "agent_process_exited",
        "Codex process exited before completing the turn.",
        {
          phase: "turn_running",
          reason: exitCode === 0 ? "exited_without_turn_completed" : "process_exited",
          exit_code: exitCode,
          signal: exitSignal
        }
      ));
    };

    child.stdout.on("data", (chunk) => {
      run.stdoutBuffer += stdoutDecoder.write(chunk);
      let newlineIndex = run.stdoutBuffer.indexOf("\n");
      while (newlineIndex !== -1) {
        let line = run.stdoutBuffer.slice(0, newlineIndex);
        run.stdoutBuffer = run.stdoutBuffer.slice(newlineIndex + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        handleStdoutLine(line);
        newlineIndex = run.stdoutBuffer.indexOf("\n");
      }
    });
    child.stdout.on("end", () => {
      if (!run.stdoutEnded) {
        run.stdoutEnded = true;
        run.stdoutBuffer += stdoutDecoder.end();
      }
      if (run.stdoutBuffer.length > 0) {
        const remaining = run.stdoutBuffer;
        run.stdoutBuffer = "";
        handleStdoutLine(remaining.replace(/\r$/, ""));
      }
      run.stdoutFlushed = true;
    });
    child.stdin.on("error", () => {});
    child.stdout.on("error", () => {});
    child.once("error", (error) => {
      if (run.settled) return;
      const err = driverError(ERROR_CODES.SPAWN_FAILED, "Failed to start the Codex CLI process.", {
        phase: "spawn",
        reason: "spawn_error",
        os_error: typeof error?.code === "string" ? error.code : null
      });
      settleReject(err);
    });
    child.once("exit", (code, signal) => {
      run.exitInfo = {
        code: Number.isInteger(code) ? code : null,
        signal: typeof signal === "string" ? signal : null
      };
      if (run.exitTimer !== null) clearTimeout(run.exitTimer);
      run.exitTimer = setTimeout(() => finalizeExit(code, signal), 50);
    });
    child.once("close", (code, signal) => {
      finalizeExit(code, signal);
    });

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
    if (run.pid !== null && !run.cancelRequested && !this._closed) {
      diagnostics.phase = "write";
      try {
        onProgress?.({ phase: "write", prompt_delivered: "unknown" });
        if (run.cancelRequested || this._closed || !child.stdin.writable) {
          onProgress?.({ prompt_delivered: false });
          if (!run.cancelRequested && !this._closed) {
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
    return resultPromise;
  }

  async cancel({ reason = null, graceMs = 3000 } = {}) {
    const run = this._activeRun;
    if (!run || run.settled) return { cancelled: false, forcedCancel: false };
    if (run.cancelPromise) return run.cancelPromise;
    run.cancelRequested = true;
    run.cancelReason = typeof reason === "string" ? reason : null;
    run.cancelPromise = (async () => {
      const child = run.child;
      const pid = run.pid;
      const platform = process.platform;
      if (child.exitCode !== null || child.signalCode !== null) {
        run.forcedCancel = false;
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
    const run = this._activeRun;
    const child = run?.child ?? this._child;
    if (!child) return;
    if (child.exitCode === null && child.signalCode === null) {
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
      if (!exited && run && Number.isInteger(run.pid)) {
        try {
          await terminateProcessTree(run.pid, {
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
  }
}
