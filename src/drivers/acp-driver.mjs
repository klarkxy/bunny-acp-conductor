import { createError, ERROR_CODES, isPlainObject } from "../errors.mjs";
import { createLogger } from "../log.mjs";
import { AcpError, asAcpError } from "../acp/errors.mjs";
import { AcpConnection } from "../acp/connection.mjs";
import { buildInitializeParams, parseInitializeResult } from "../acp/protocol.mjs";
import { normalizeSessionUpdate } from "../conductor/events.mjs";
import { normalizePromptBlocks } from "../conductor/prompt.mjs";

function driverError(code, message, details = {}) {
  return new AcpError(createError(code, message, { retryable: false, details }));
}

function isMethodNotFound(error) {
  try {
    const acpError = asAcpError(error);
    return acpError.code === ERROR_CODES.AGENT_ERROR &&
      isPlainObject(acpError.details) &&
      acpError.details.jsonrpc_code === -32601;
  } catch {
    return false;
  }
}

function normalizePermissionOutcome(value) {
  if (!isPlainObject(value)) return { outcome: "cancelled" };
  if (isPlainObject(value.outcome)) {
    if (value.outcome.outcome === "cancelled") return { outcome: "cancelled" };
    if (
      value.outcome.outcome === "selected" &&
      typeof value.outcome.optionId === "string" &&
      value.outcome.optionId.length > 0
    ) {
      return { outcome: "selected", optionId: value.outcome.optionId };
    }
    return { outcome: "cancelled" };
  }
  if (value.outcome === "cancelled") return { outcome: "cancelled" };
  if (
    value.outcome === "selected" &&
    typeof value.optionId === "string" &&
    value.optionId.length > 0
  ) {
    return { outcome: "selected", optionId: value.optionId };
  }
  return { outcome: "cancelled" };
}

async function raceWithTimeout(promise, timeoutMs) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return null;
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      })
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

const DEFAULT_REPLAY_DRAIN_QUIET_MS = 250;
const DEFAULT_REPLAY_DRAIN_MAX_MS = 5000;
const MAX_PRE_SESSION_UPDATES = 256;

function normalizeNonNegativeMs(value, name) {
  if (value === undefined) return undefined;
  if (!Number.isFinite(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative number`);
  }
  return value;
}

export class AcpDriver {
  constructor({
    launchPlan,
    logger = createLogger(),
    requestTimeoutMs,
    replayDrainQuietMs,
    replayDrainMaxMs
  } = {}) {
    this._launchPlan = launchPlan;
    this._logger = logger;
    this._requestTimeoutMs = requestTimeoutMs;
    this._replayDrainQuietMs = normalizeNonNegativeMs(replayDrainQuietMs, "replayDrainQuietMs");
    this._replayDrainMaxMs = normalizeNonNegativeMs(replayDrainMaxMs, "replayDrainMaxMs");
    if (
      this._replayDrainQuietMs !== undefined &&
      this._replayDrainMaxMs !== undefined &&
      this._replayDrainQuietMs > this._replayDrainMaxMs
    ) {
      throw new TypeError("replayDrainQuietMs must not exceed replayDrainMaxMs");
    }
    this._connection = null;
    this._activeRun = null;
    this._lastExitConfirmation = null;
    this._closed = false;
  }

  get capabilities() {
    return this._capabilities ?? null;
  }

  get exitStatus() {
    return this._lastExitConfirmation;
  }

  hasActivePrompt() {
    return Boolean(
      this._activeRun &&
      !this._activeRun.settled &&
      !this._activeRun.terminalOutcomeBeforeCancel &&
      !this._closed
    );
  }

  hasTerminalOutcome() {
    return Boolean(this._activeRun?.terminalOutcomeBeforeCancel);
  }

  async runTurn({
    cwd,
    promptBlocks,
    externalSessionId = null,
    permissionMode = "workspace-write",
    model = null,
    mode = null,
    mcpServers,
    turnId = Symbol("turn"),
    signal = null,
    onProgress,
    onChildSpawned,
    onSessionId,
    onSessionUpdate,
    onPermissionRequest
  } = {}) {
    void permissionMode;
    if (this._closed) {
      throw driverError(ERROR_CODES.INVALID_PARAMS, "AcpDriver is closed and cannot run another turn.", {
        reason: "driver_closed"
      });
    }
    if (this._activeRun) {
      throw driverError(ERROR_CODES.INVALID_PARAMS, "AcpDriver already has an active turn.", {
        reason: "turn_in_progress"
      });
    }
    if (typeof cwd !== "string" || cwd.trim() === "") {
      throw driverError(ERROR_CODES.INVALID_PARAMS, "cwd must be a non-empty string.", {
        reason: "invalid_cwd"
      });
    }
    if (mcpServers !== undefined && mcpServers !== null && !Array.isArray(mcpServers)) {
      throw driverError(ERROR_CODES.INVALID_PARAMS, "mcpServers must be an array when provided.", {
        reason: "invalid_mcp_servers"
      });
    }
    const servers = Array.isArray(mcpServers) ? mcpServers : [];
    const diagnostics = {};
    let method = null;
    let lastPhase = null;
    let writeError;
    const progress = (phase, nextMethod, extra = {}) => {
      const change = { ...extra };
      if (phase !== lastPhase) change.phase = phase;
      if (nextMethod !== method) change.method = nextMethod;
      lastPhase = phase;
      method = nextMethod;
      onProgress?.(change);
    };
    const resumed = typeof externalSessionId === "string" && externalSessionId.length > 0;
    const emitUpdate = (event) => {
      if (typeof onSessionUpdate !== "function") return;
      try {
        onSessionUpdate({ replay: false, late: false, ...event });
      } catch (error) {
        if (this._logger && typeof this._logger.warn === "function") {
          this._logger.warn("driver_session_update_listener_error", {
            error_code: typeof error?.code === "string" ? error.code : null
          });
        }
      }
    };
    const emitSessionId = (sessionId) => {
      if (typeof onSessionId !== "function") return;
      try {
        onSessionId(sessionId);
      } catch (error) {
        if (this._logger && typeof this._logger.warn === "function") {
          this._logger.warn("driver_session_id_listener_error", {
            error_code: typeof error?.code === "string" ? error.code : null
          });
        }
      }
    };

    const run = {
      turnId,
      promptOwner: null,
      connection: null,
      sessionId: resumed ? externalSessionId : null,
      phase: "setup",
      promptDispatched: false,
      observedUpdates: 0,
      pendingSessionUpdates: [],
      onDrainingUpdate: null,
      wakeDrain: null,
      settled: false,
      terminalOutcomeBeforeCancel: false,
      cancelRequested: Boolean(signal?.aborted),
      cancelledBeforeWrite: false,
      cancelPromise: null,
      cancelOutcome: null,
      cancelFinished: false,
      permissionAbort: new AbortController(),
      pendingPermissions: new Set(),
      activeToolCalls: new Map(),
      emitUpdate,
      promptOutcome: null,
      promptSettledResolve: null,
      abortPermissions: null
    };
    const abortPermissions = (abortReason = new Error("Turn cancelled")) => {
      if (!run.permissionAbort.signal.aborted) {
        run.permissionAbort.abort(abortReason);
      }
      for (const pending of [...run.pendingPermissions]) {
        try {
          pending.cancel();
        } catch {
          // Pending permission cancellation is best effort.
        }
      }
    };
    run.abortPermissions = abortPermissions;
    run.promptSettled = new Promise((resolve) => {
      run.promptSettledResolve = resolve;
    });
    this._lastExitConfirmation = null;
    this._activeRun = run;

    let connection;
    const finishPrompt = () => {
      run.phase = "finished";
      abortPermissions(new Error("Turn finished"));
    };
    const completePrePromptCancel = () => {
      diagnostics.prompt_delivered = false;
      finishPrompt();
      run.activeToolCalls.clear();
      if (run.promptOutcome === null) {
        run.promptOutcome = { ok: true, result: { stopReason: "cancelled" } };
        run.promptSettledResolve(run.promptOutcome);
      }
      emitUpdate({
        type: "end_turn",
        payload: { stopReason: "cancelled" },
        unknown: false
      });
      return {
        externalSessionId: run.sessionId,
        stopReason: "cancelled",
        usage: null,
        capabilities: this._capabilities,
        diagnostics: {
          ...diagnostics,
          ...(run.cancelOutcome?.forcedCancel ? { forced_cancel: true } : {})
        }
      };
    };
    const onExternalAbort = () => {
      run.cancelRequested = true;
      abortPermissions(signal?.reason ?? new Error("Turn cancelled"));
      if (typeof run.wakeDrain === "function") {
        try {
          run.wakeDrain();
        } catch {
          // Waking an active drain wait is best effort.
        }
      }
      if (!run.cancelPromise && !run.settled) {
        void this.cancel({ reason: "signal_aborted", graceMs: 3000 });
      }
    };
    if (signal && typeof signal.addEventListener === "function" && !signal.aborted) {
      signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    try {
      progress("spawn", null, { prompt_delivered: false });
      if (run.cancelRequested || signal?.aborted) {
        this._lastExitConfirmation = {
          exitConfirmed: true,
          exitCode: null,
          signal: null,
          forced: false,
          method: "pre_spawn"
        };
        return completePrePromptCancel();
      }
      connection = new AcpConnection({
        launchPlan: this._launchPlan,
        cwd,
        env: isPlainObject(this._launchPlan?.env) ? this._launchPlan.env : process.env,
        platform: process.platform,
        logger: this._logger,
        ...(this._requestTimeoutMs !== undefined ? { requestTimeoutMs: this._requestTimeoutMs } : {}),
        onChildSpawned: (info) => {
          if (typeof onChildSpawned !== "function") return;
          try {
            onChildSpawned(info);
          } catch (error) {
            if (this._logger && typeof this._logger.warn === "function") {
              this._logger.warn("driver_child_spawned_listener_error", {
                error_code: typeof error?.code === "string" ? error.code : null
              });
            }
          }
        },
        onDiagnostic: (issue) => {
          if (this._logger && typeof this._logger.warn === "function") {
            this._logger.warn("driver_connection_diagnostic", {
              error_code: typeof issue?.type === "string" ? issue.type : null
            });
          }
        }
      });
      this._connection = connection;
      run.connection = connection;

      const ownsPrompt = (sessionId) => this._activeRun === run && !run.settled &&
        run.promptOwner !== null && run.promptOwner.sessionId === sessionId && run.promptOwner.turnId === run.turnId;
      // Each turn owns a fresh connection. ACP updates have no prompt id, so
      // classify them on receipt, before the next line can close the prompt.
      const ownsSession = (params) => {
        if (this._activeRun !== run || this._connection !== connection || this._closed) return false;
        if (run.sessionId && params?.sessionId === run.sessionId) return true;
        connection.reportProtocolIssue("unknown_session_update", "Unbound ACP session frame", {
          onceKey: "unknown_session_update"
        });
        return false;
      };
      const promptActive = () => run.phase === "prompt" && !run.forcedCancel && !this._closed;
      const canRequestPermission = () => promptActive() && !run.cancelRequested;

      const handleSessionUpdate = (params) => {
        if (!ownsSession(params)) return;
        run.observedUpdates += 1;
        if (run.phase === "draining" && typeof run.onDrainingUpdate === "function") {
          run.onDrainingUpdate();
        }
        const normalized = normalizeSessionUpdate(params.update);
        if (!promptActive()) {
          const replay = run.phase === "load";
          emitUpdate({ ...normalized, replay, late: !replay });
          return;
        }
        if (normalized.type === "tool_call" && isPlainObject(normalized.payload)) {
          const id = normalized.payload.toolCallId;
          if (typeof id === "string" && id.length > 0 && !["completed", "failed", "cancelled"].includes(normalized.payload.status)) {
            run.activeToolCalls.set(id, {});
          }
        } else if (normalized.type === "tool_call_update" && isPlainObject(normalized.payload)) {
          const id = normalized.payload.toolCallId;
          if (typeof id === "string" && ["completed", "failed", "cancelled"].includes(normalized.payload.status)) {
            run.activeToolCalls.delete(id);
          }
        }
        if (!normalized.unknown && ownsPrompt(params?.sessionId)) onProgress?.({ activity: true });
        emitUpdate(normalized);
      };

      const flushPendingSessionUpdates = () => {
        if (run.pendingSessionUpdates.length === 0) return;
        const queued = run.pendingSessionUpdates.splice(0);
        for (const bufferedParams of queued) {
          handleSessionUpdate(bufferedParams);
        }
      };

      connection.setNotificationHandler((method, params) => {
        if (method !== "session/update") return;
        if (!resumed && run.sessionId === null && run.phase === "session_new") {
          if (this._activeRun !== run || this._connection !== connection || this._closed) return;
          if (run.pendingSessionUpdates.length < MAX_PRE_SESSION_UPDATES) {
            run.pendingSessionUpdates.push(params);
          } else {
            connection.reportProtocolIssue("pre_session_update_overflow", "Too many session/update frames before session/new response", {
              onceKey: "pre_session_update_overflow"
            });
          }
          return;
        }
        handleSessionUpdate(params);
      });

      // Permission AbortSignal + late decision rejection adapted from openclaw/acpx@efc2088a
      // src/acp/client.ts (see ../acp/acpx-LICENSE.txt and ../../THIRD_PARTY_NOTICES.md).
      connection.setRequestHandler(async (method, params, context) => {
        if (method !== "session/request_permission") {
          return {
            error: {
              code: -32601,
              message: `Method not found: ${String(method).slice(0, 128)}`
            }
          };
        }
        const permissionSignal = run.permissionAbort.signal;
        if (
          !ownsSession(params) ||
          !canRequestPermission() ||
          permissionSignal.aborted ||
          signal?.aborted ||
          typeof onPermissionRequest !== "function"
        ) {
          context.respondResult({ outcome: { outcome: "cancelled" } });
          return;
        }
        let cancelPending = null;
        const pending = {
          cancel: () => {
            if (cancelPending) cancelPending();
          }
        };
        const cancelPromise = new Promise((resolve) => {
          cancelPending = () => resolve({ outcome: "cancelled" });
        });
        run.pendingPermissions.add(pending);
        try {
          const outcome = await Promise.race([
            Promise.resolve().then(() =>
              canRequestPermission() && !permissionSignal.aborted && !signal?.aborted
                ? onPermissionRequest(params, { signal: permissionSignal })
                : { outcome: "cancelled" }
            ),
            cancelPromise
          ]);
          if (!canRequestPermission() || permissionSignal.aborted || signal?.aborted) {
            return { result: { outcome: { outcome: "cancelled" } } };
          }
          return { result: { outcome: normalizePermissionOutcome(outcome) } };
        } catch (error) {
          if (
            !permissionSignal.aborted &&
            !signal?.aborted &&
            error?.name !== "AbortError" &&
            this._logger &&
            typeof this._logger.warn === "function"
          ) {
            this._logger.warn("driver_permission_handler_error", {
              error_code: typeof error?.code === "string" ? error.code : null
            });
          }
          return { result: { outcome: { outcome: "cancelled" } } };
        } finally {
          run.pendingPermissions.delete(pending);
        }
      });

      const drainPostLoadUpdates = () => {
        if (run.cancelRequested || connection.transport.closed || connection.exitInfo) {
          return Promise.resolve();
        }
        const defaultMaxMs = Number.isFinite(this._requestTimeoutMs) && this._requestTimeoutMs > 0
          ? Math.min(DEFAULT_REPLAY_DRAIN_MAX_MS, this._requestTimeoutMs)
          : DEFAULT_REPLAY_DRAIN_MAX_MS;
        const maxMs = this._replayDrainMaxMs !== undefined ? this._replayDrainMaxMs : defaultMaxMs;
        const quietMs = this._replayDrainQuietMs !== undefined ? this._replayDrainQuietMs : DEFAULT_REPLAY_DRAIN_QUIET_MS;
        if (maxMs <= 0 || quietMs <= 0) return Promise.resolve();
        const effectiveQuietMs = quietMs >= maxMs ? Math.max(1, Math.floor(maxMs / 2)) : quietMs;
        return new Promise((resolve, reject) => {
          let settled = false;
          let sawUpdate = false;
          let lastUpdateAt = 0;
          let quietTimer = null;
          let maxTimer = null;
          let unsubscribeExit = () => {};
          const finish = (error = null) => {
            if (settled) return;
            settled = true;
            if (quietTimer !== null) clearTimeout(quietTimer);
            if (maxTimer !== null) clearTimeout(maxTimer);
            run.onDrainingUpdate = null;
            run.wakeDrain = null;
            unsubscribeExit();
            if (error) reject(error);
            else resolve();
          };
          const scheduleQuiet = () => {
            if (quietTimer !== null) clearTimeout(quietTimer);
            quietTimer = setTimeout(() => finish(), effectiveQuietMs);
          };
          run.wakeDrain = () => finish();
          run.onDrainingUpdate = () => {
            sawUpdate = true;
            lastUpdateAt = Date.now();
            scheduleQuiet();
          };
          unsubscribeExit = connection.onExit(() => finish());
          scheduleQuiet();
          maxTimer = setTimeout(() => {
            if (sawUpdate && Date.now() - lastUpdateAt < effectiveQuietMs) {
              finish(driverError(ERROR_CODES.SESSION_SETUP_FAILED, "Session replay did not drain.", {
                phase: "session_load",
                reason: "replay_drain_timeout"
              }));
              return;
            }
            finish();
          }, maxMs);
        });
      };

      progress("initialize", "initialize");
      const initializeResult = await connection.request("initialize", buildInitializeParams(), {
        phase: "initialize",
        ...(this._requestTimeoutMs !== undefined ? { timeoutMs: this._requestTimeoutMs } : {})
      });
      const parsed = parseInitializeResult(initializeResult);
      if (!parsed.ok) throw asAcpError(parsed.error);
      const capabilities = parsed.value.agentCapabilities;
      this._capabilities = capabilities;
      if (run.cancelRequested) return completePrePromptCancel();

      const blocks = normalizePromptBlocks(promptBlocks, capabilities?.promptCapabilities ?? {});

      if (!resumed) {
        progress("session_new", "session/new");
        run.phase = "session_new";
        try {
          await connection.newSession({
            cwd, mcpServers: servers,
            onSyncResult: ({ ok, result }) => {
              run.phase = "setup";
              if (ok && isPlainObject(result) && typeof result.sessionId === "string" && result.sessionId.length > 0) {
                run.sessionId = result.sessionId;
                flushPendingSessionUpdates();
              } else {
                const dropped = run.pendingSessionUpdates.splice(0);
                if (dropped.length > 0) {
                  connection.reportProtocolIssue("unknown_session_update", "Unbound ACP session frame", {
                    onceKey: "unknown_session_update"
                  });
                }
              }
            }
          });
        } finally {
          if (run.phase === "session_new") run.phase = "setup";
          run.pendingSessionUpdates.length = 0;
        }
        if (!run.sessionId) {
          throw driverError(ERROR_CODES.PROTOCOL_ERROR, "External agent returned an invalid session/new result: sessionId must be a non-empty string.", {
            phase: "session_new",
            reason: "invalid_session_id"
          });
        }
        emitSessionId(run.sessionId);
        if (run.cancelRequested) return completePrePromptCancel();
      } else {
        run.phase = "load";
        try {
          progress("session_load", "session/load");
          await connection.loadSession({
            sessionId: externalSessionId, cwd, mcpServers: servers,
            onSyncResult: () => { run.phase = "draining"; }
          });
          // Delivery is synchronous. Debounce trailing post-load updates until
          // a bounded quiet interval elapses, waking immediately on cancel/exit.
          await drainPostLoadUpdates();
        } catch (error) {
          if (isMethodNotFound(error)) {
            throw driverError("session_resume_unsupported", `External agent does not support restoring session ${externalSessionId} through session/load.`, {
              phase: "session_load",
              session_id: externalSessionId,
              method: "session/load",
              reason: "method_not_found",
              jsonrpc_code: -32601,
              declared_load_session: capabilities?.loadSession === true
            });
          }
          throw asAcpError(error);
        } finally {
          run.phase = "setup";
        }
        if (run.cancelRequested) return completePrePromptCancel();
      }

      if (typeof mode === "string" && mode.length > 0) {
        if (run.cancelRequested) return completePrePromptCancel();
        try {
          progress("configure", "session/set_mode");
          await connection.setSessionMode({ sessionId: run.sessionId, mode });
        } catch (error) {
          if (run.cancelRequested) return completePrePromptCancel();
          if (isMethodNotFound(error)) {
            diagnostics.mode_not_supported = true;
          } else {
            const acpError = asAcpError(error);
            throw driverError(ERROR_CODES.SESSION_SETUP_FAILED, `Failed to apply session mode "${mode}" before prompting.`, {
              phase: "session_setup",
              method: "session/set_mode",
              session_id: run.sessionId,
              cause_code: acpError.code
            });
          }
        }
        if (run.cancelRequested) return completePrePromptCancel();
      }

      if (typeof model === "string" && model.length > 0) {
        if (run.cancelRequested) return completePrePromptCancel();
        try {
          progress("configure", "session/set_config_option");
          await connection.setSessionModel({ sessionId: run.sessionId, model });
        } catch (error) {
          if (run.cancelRequested) return completePrePromptCancel();
          if (isMethodNotFound(error)) {
            diagnostics.model_not_supported = true;
          } else {
            const acpError = asAcpError(error);
            throw driverError(ERROR_CODES.SESSION_SETUP_FAILED, `Failed to apply model "${model}" before prompting.`, {
              phase: "session_setup",
              method: "session/set_config_option",
              session_id: run.sessionId,
              cause_code: acpError.code
            });
          }
        }
        if (run.cancelRequested) return completePrePromptCancel();
      }

      if (run.cancelRequested) return completePrePromptCancel();
      if (connection.transport.closed) {
        throw driverError(ERROR_CODES.PROCESS_EXITED, "ACP connection closed before sending session/prompt.", {
          phase: "session_setup",
          reason: "connection_closed",
          exit_code: connection.exitInfo?.code ?? null,
          signal: connection.exitInfo?.signal ?? null
        });
      }
      run.activeToolCalls.clear();
      // Adapted from acpx observeAcpStream / promptRequestOwner, see ../acp/acpx-LICENSE.txt.
      const sessionId = run.sessionId;
      connection.startRequest("session/prompt", { sessionId, prompt: blocks }, {
        phase: "turn_running",
        timeoutMs: null,
        onSyncResult: finishPrompt,
        beforeWrite: ({ requestId, method: requestMethod }) => {
          if (run.cancelRequested || this._activeRun !== run) {
            run.cancelledBeforeWrite = true;
            throw driverError(ERROR_CODES.PROCESS_EXITED, "Prompt cancelled before write.", {
              reason: "cancelled_before_write"
            });
          }
          try {
            progress("write", requestMethod, { prompt_delivered: "unknown" });
          } catch (error) {
            if (error?.details?.reason === "cancelled_before_write") {
              run.cancelledBeforeWrite = true;
            } else {
              writeError = error;
            }
            throw error;
          }
          run.promptDispatched = true;
          run.phase = "prompt";
          run.promptOwner = { requestId, sessionId, turnId };
        }
      }).then(({ requestId, response }) => {
        if (!ownsPrompt(sessionId) || run.promptOwner.requestId !== requestId) {
          throw driverError(ERROR_CODES.PROTOCOL_ERROR, "Prompt request owner changed.");
        }
        progress("execute", "session/prompt");
        return response;
      }).then((result) => {
        if (run.promptOutcome === null) {
          if (!run.cancelRequested) run.terminalOutcomeBeforeCancel = true;
          run.promptOutcome = { ok: true, result };
          run.promptSettledResolve(run.promptOutcome);
        }
      }, (error) => {
        if (run.promptOutcome === null) {
          if (!run.cancelRequested) run.terminalOutcomeBeforeCancel = true;
          run.promptOutcome = { ok: false, error };
          run.promptSettledResolve(run.promptOutcome);
        }
      });

      const outcome = await run.promptSettled;
      if (!outcome.ok) {
        if (writeError) throw writeError;
        if (outcome.error?.details?.write_threw) {
          run.promptDispatched = false;
          run.phase = "setup";
          run.promptOwner = null;
          onProgress?.({ prompt_delivered: false });
        }
        if (run.cancelRequested && (run.cancelOutcome === null || run.cancelOutcome.cancelled === true)) {
          const forcedCancel = run.cancelOutcome ? run.cancelOutcome.forcedCancel === true : run.forcedCancel === true;
          emitUpdate({ type: "end_turn", payload: { stopReason: "cancelled" }, unknown: false });
          return {
            externalSessionId: run.sessionId,
            stopReason: "cancelled",
            usage: null,
            capabilities,
            diagnostics: {
              ...diagnostics,
              ...await connection.collectDiagnostics({ structured: true }),
              method,
              cause: "cancelled",
              ...(forcedCancel ? { forced_cancel: true } : {})
            }
          };
        }
        throw outcome.error;
      }

      const result = outcome.result;
      if (!isPlainObject(result) || typeof result.stopReason !== "string" || result.stopReason.length === 0) {
        throw driverError(ERROR_CODES.PROTOCOL_ERROR, "External agent returned an invalid session/prompt result: stopReason must be a non-empty string.", {
          phase: "turn_running",
          reason: "invalid_stop_reason"
        });
      }
      if (ownsPrompt(sessionId)) onProgress?.({ prompt_delivered: true, activity: true });
      emitUpdate({
        type: "end_turn",
        payload: { stopReason: result.stopReason },
        unknown: false
      });
      return {
        externalSessionId: run.sessionId,
        stopReason: result.stopReason,
        usage: isPlainObject(result.usage) ? result.usage : null,
        capabilities,
        terminalBeforeCancel: run.terminalOutcomeBeforeCancel === true,
        diagnostics: {
          ...diagnostics,
          ...(run.cancelOutcome?.forcedCancel ? { forced_cancel: true } : {})
        }
      };
    } catch (error) {
      if (!run.cancelRequested) run.terminalOutcomeBeforeCancel = true;
      const isWriteError = writeError !== undefined && error === writeError;
      const failure = asAcpError(error);
      if (failure.code === ERROR_CODES.SPAWN_FAILED && method !== null) progress("spawn", null);
      failure.diagnostics = {
        ...diagnostics,
        ...(connection ? await connection.collectDiagnostics({ structured: true }) : { exit_code: null, signal: null, stderr_summary: null }),
        method,
        cause: isWriteError ? "delivery_persist_failed" :
          failure.details?.cause_code ?? failure.details?.reason ?? failure.code
      };
      if (connection) {
        try {
          await connection.close({ gracefulMs: 0, killTimeoutMs: 500 });
        } catch {
          // The primary failure is reported to the caller.
        }
      }
      const finalError = !run.promptDispatched
        ? new AcpError(createError(failure.code, failure.message, {
          retryable: failure.retryable,
          details: isPlainObject(failure.details)
            ? { ...failure.details, prompt_delivered: false }
            : { prompt_delivered: false }
        }))
        : failure;
      finalError.diagnostics = failure.diagnostics;
      if (run.terminalOutcomeBeforeCancel) finalError.terminalBeforeCancel = true;
      if (run.promptOutcome === null) {
        run.promptOutcome = { ok: false, error: finalError };
        run.promptSettledResolve(run.promptOutcome);
      }
      throw finalError;
    } finally {
      if (signal && typeof signal.removeEventListener === "function") {
        try {
          signal.removeEventListener("abort", onExternalAbort);
        } catch {
          // Signal cleanup is best effort.
        }
      }
      finishPrompt();
      if (typeof run.wakeDrain === "function") {
        try {
          run.wakeDrain();
        } catch {
          // Drain cleanup is best effort.
        }
      }
      if (run.promptOutcome === null) {
        run.promptOutcome = { ok: false, error: null };
        run.promptSettledResolve(run.promptOutcome);
      }
      run.settled = true;
      if (this._activeRun === run) this._activeRun = null;
    }
  }

  // Memoized cancellation adapted from openclaw/acpx@efc2088a src/acp/client.ts:1859-1898.
  async cancel({ reason = null, graceMs = 3000 } = {}) {
    const run = this._activeRun;
    if (!run || run.settled || run.terminalOutcomeBeforeCancel) return { cancelled: false, forcedCancel: false };
    if (run.cancelPromise) return run.cancelPromise;
    run.cancelRequested = true;
    run.cancelReason = typeof reason === "string" ? reason : null;
    if (typeof run.abortPermissions === "function") {
      run.abortPermissions(new Error("Turn cancelled"));
    }
    if (typeof run.wakeDrain === "function") {
      try {
        run.wakeDrain();
      } catch {
        // Waking an active drain wait is best effort.
      }
    }
    if (!run.connection) {
      this._lastExitConfirmation = {
        exitConfirmed: true,
        exitCode: null,
        signal: null,
        forced: false,
        method: "pre_spawn"
      };
      run.cancelOutcome = { cancelled: true, forcedCancel: false };
      run.cancelFinished = true;
      return run.cancelOutcome;
    }
    run.cancelPromise = (async () => {
      const connection = run.connection;
      if (!run.promptDispatched) {
        const prePromptGraceMs = Math.min(graceMs, 50);
        const settledOutcome = prePromptGraceMs > 0
          ? await raceWithTimeout(run.promptSettled, prePromptGraceMs)
          : null;
        if (settledOutcome !== null && settledOutcome.ok) {
          const stopReason = isPlainObject(settledOutcome.result) ? settledOutcome.result.stopReason : null;
          if (stopReason === "cancelled") {
            run.cancelOutcome = { cancelled: true, forcedCancel: false };
            return run.cancelOutcome;
          }
        }
        try {
          await connection.close({ gracefulMs: 100, killTimeoutMs: 500 });
        } catch {
          // Process exit confirmation is checked below.
        }
        const confirmed = !connection.processAlive && connection.exitInfo?.kind !== "forced_close";
        this._lastExitConfirmation = {
          exitConfirmed: confirmed,
          exitCode: connection.exitInfo?.code ?? null,
          signal: connection.exitInfo?.signal ?? null,
          forced: false,
          method: confirmed ? (connection.exitInfo?.kind ?? "close") : "unconfirmed"
        };
        run.cancelOutcome = { cancelled: confirmed, forcedCancel: false };
        run.cancelFinished = true;
        return run.cancelOutcome;
      }
      if (run.sessionId) {
        for (const toolCallId of [...run.activeToolCalls.keys()]) {
          run.emitUpdate({
            type: "tool_call_update",
            payload: { toolCallId, status: "cancelled", premarked: true },
            unknown: false
          });
        }
        run.activeToolCalls.clear();
        try {
          connection.notify("session/cancel", { sessionId: run.sessionId });
        } catch {
          // A dead connection cannot receive session/cancel.
        }
      }
      const settledOutcome = await raceWithTimeout(run.promptSettled, graceMs);
      if (run.cancelledBeforeWrite) {
        try {
          await connection.close({ gracefulMs: 100, killTimeoutMs: 500 });
        } catch {
          // Best effort shutdown after confirmed pre-write cancellation.
        }
        const confirmed = !connection.processAlive && connection.exitInfo?.kind !== "forced_close";
        this._lastExitConfirmation = {
          exitConfirmed: confirmed,
          exitCode: connection.exitInfo?.code ?? null,
          signal: connection.exitInfo?.signal ?? null,
          forced: false,
          method: confirmed ? (connection.exitInfo?.kind ?? "close") : "unconfirmed"
        };
        run.cancelOutcome = { cancelled: confirmed, forcedCancel: false };
        run.cancelFinished = true;
        return run.cancelOutcome;
      }
      if (settledOutcome !== null && settledOutcome.ok) {
        const stopReason = isPlainObject(settledOutcome.result) ? settledOutcome.result.stopReason : null;
        if (stopReason === "cancelled") {
          run.cancelOutcome = { cancelled: true, forcedCancel: false };
          return run.cancelOutcome;
        }
      }
      run.forcedCancel = true;
      let termination = null;
      try {
        termination = await connection.terminate({ confirmTimeoutMs: 2000 });
      } catch {
        termination = null;
      }
      const confirmed = termination?.confirmed === true;
      this._lastExitConfirmation = {
        exitConfirmed: confirmed,
        exitCode: termination?.exit_code ?? connection.exitInfo?.code ?? null,
        signal: termination?.signal ?? connection.exitInfo?.signal ?? null,
        forced: true,
        method: termination?.method ?? (confirmed ? "terminate" : "unconfirmed")
      };
      run.cancelOutcome = { cancelled: confirmed, forcedCancel: true };
      try {
        await connection.close({ gracefulMs: 0, killTimeoutMs: 500 });
      } catch {
        // Cancellation still reports the termination outcome.
      }
      run.cancelFinished = true;
      return run.cancelOutcome;
    })();
    return run.cancelPromise;
  }

  async close() {
    this._closed = true;
    const connection = this._connection;
    if (!connection) {
      this._lastExitConfirmation = this._lastExitConfirmation ?? {
        exitConfirmed: true,
        exitCode: null,
        signal: null,
        forced: false,
        method: "not_spawned"
      };
      return this._lastExitConfirmation;
    }
    try {
      await connection.close({ gracefulMs: 100, killTimeoutMs: 500 });
    } catch {
      // Closing is idempotent and best effort once the turn is over.
    }
    const confirmed = !connection.processAlive && connection.exitInfo?.kind !== "forced_close";
    this._lastExitConfirmation = {
      exitConfirmed: confirmed,
      exitCode: connection.exitInfo?.code ?? null,
      signal: connection.exitInfo?.signal ?? null,
      forced: Boolean(this._activeRun?.forcedCancel || this._lastExitConfirmation?.forced),
      method: confirmed ? (connection.exitInfo?.kind ?? "exit") : "unconfirmed"
    };
    return this._lastExitConfirmation;
  }
}
