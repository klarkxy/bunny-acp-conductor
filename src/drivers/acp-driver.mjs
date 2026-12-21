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

export class AcpDriver {
  constructor({ launchPlan, logger = createLogger(), requestTimeoutMs } = {}) {
    this._launchPlan = launchPlan;
    this._logger = logger;
    this._requestTimeoutMs = requestTimeoutMs;
    this._connection = null;
    this._activeRun = null;
    this._closed = false;
  }

  get capabilities() {
    return this._capabilities ?? null;
  }

  async runTurn({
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
      connection: null,
      sessionId: resumed ? externalSessionId : null,
      phase: "setup",
      observedUpdates: 0,
      settled: false,
      cancelRequested: false,
      cancelPromise: null,
      cancelOutcome: null,
      cancelFinished: false,
      pendingPermissions: new Set(),
      activeToolCalls: new Map(),
      emitUpdate,
      promptOutcome: null,
      promptSettledResolve: null
    };
    run.promptSettled = new Promise((resolve) => {
      run.promptSettledResolve = resolve;
    });
    this._activeRun = run;

    let connection;
    const finishPrompt = () => {
      run.phase = "finished";
      for (const pending of run.pendingPermissions) pending.cancel();
    };
    try {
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

      connection.setNotificationHandler((method, params) => {
        if (method !== "session/update" || !ownsSession(params)) return;
        run.observedUpdates += 1;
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
        emitUpdate(normalized);
      });

      connection.setRequestHandler(async (method, params, context) => {
        if (method !== "session/request_permission") {
          return {
            error: {
              code: -32601,
              message: `Method not found: ${String(method).slice(0, 128)}`
            }
          };
        }
        if (!ownsSession(params) || !canRequestPermission() || typeof onPermissionRequest !== "function") {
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
            Promise.resolve().then(() => canRequestPermission() ? onPermissionRequest(params) : { outcome: "cancelled" }),
            cancelPromise
          ]);
          if (!canRequestPermission()) return { result: { outcome: { outcome: "cancelled" } } };
          return { result: { outcome: normalizePermissionOutcome(outcome) } };
        } catch (error) {
          if (this._logger && typeof this._logger.warn === "function") {
            this._logger.warn("driver_permission_handler_error", {
              error_code: typeof error?.code === "string" ? error.code : null
            });
          }
          return { result: { outcome: { outcome: "cancelled" } } };
        } finally {
          run.pendingPermissions.delete(pending);
        }
      });

      const initializeResult = await connection.request("initialize", buildInitializeParams(), {
        phase: "initialize",
        ...(this._requestTimeoutMs !== undefined ? { timeoutMs: this._requestTimeoutMs } : {})
      });
      const parsed = parseInitializeResult(initializeResult);
      if (!parsed.ok) throw asAcpError(parsed.error);
      const capabilities = parsed.value.agentCapabilities;
      this._capabilities = capabilities;

      const blocks = normalizePromptBlocks(promptBlocks, capabilities?.promptCapabilities ?? {});

      if (!resumed) {
        await connection.newSession({
          cwd, mcpServers: servers,
          onSyncResult: ({ ok, result }) => {
            if (ok && isPlainObject(result) && typeof result.sessionId === "string" && result.sessionId.length > 0) {
              run.sessionId = result.sessionId;
            }
          }
        });
        if (!run.sessionId) {
          throw driverError(ERROR_CODES.PROTOCOL_ERROR, "External agent returned an invalid session/new result: sessionId must be a non-empty string.", {
            phase: "session_new",
            reason: "invalid_session_id"
          });
        }
        emitSessionId(run.sessionId);
      } else {
        run.phase = "load";
        try {
          await connection.loadSession({
            sessionId: externalSessionId, cwd, mcpServers: servers,
            onSyncResult: () => { run.phase = "draining"; }
          });
          // Delivery is synchronous. Wait for a quiet interval after the last
          // observed update, bounded even if the agent keeps replaying history.
          const deadline = Date.now() + 5000;
          while (!run.cancelRequested) {
            const observed = run.observedUpdates;
            await new Promise((resolve) => setTimeout(resolve, 80));
            if (observed === run.observedUpdates) break;
            if (Date.now() >= deadline) {
              throw driverError(ERROR_CODES.SESSION_SETUP_FAILED, "Session replay did not drain.", {
                phase: "session_load", reason: "replay_drain_timeout"
              });
            }
          }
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
      }

      if (typeof mode === "string" && mode.length > 0) {
        try {
          await connection.setSessionMode({ sessionId: run.sessionId, mode });
        } catch (error) {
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
      }

      if (typeof model === "string" && model.length > 0) {
        try {
          await connection.setSessionModel({ sessionId: run.sessionId, model });
        } catch (error) {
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
      }

      run.activeToolCalls.clear();
      if (run.cancelRequested) diagnostics.prompt_delivered = false;
      run.phase = run.cancelRequested ? "finished" : "prompt";
      const prompt = run.cancelRequested
        ? Promise.resolve({ stopReason: "cancelled" })
        : connection.request(
          "session/prompt",
          { sessionId: run.sessionId, prompt: blocks },
          { phase: "turn_running", timeoutMs: null, onSyncResult: finishPrompt }
        );
      prompt.then((result) => {
        if (run.promptOutcome === null) {
          run.promptOutcome = { ok: true, result };
          run.promptSettledResolve(run.promptOutcome);
        }
      }, (error) => {
        if (run.promptOutcome === null) {
          run.promptOutcome = { ok: false, error };
          run.promptSettledResolve(run.promptOutcome);
        }
      });

      const outcome = await run.promptSettled;
      if (!outcome.ok) {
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
              ...(forcedCancel ? { forced_cancel: true } : {})
            }
          };
        }
        throw asAcpError(outcome.error);
      }

      const result = outcome.result;
      if (!isPlainObject(result) || typeof result.stopReason !== "string" || result.stopReason.length === 0) {
        throw driverError(ERROR_CODES.PROTOCOL_ERROR, "External agent returned an invalid session/prompt result: stopReason must be a non-empty string.", {
          phase: "turn_running",
          reason: "invalid_stop_reason"
        });
      }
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
        diagnostics: {
          ...diagnostics,
          ...(run.cancelOutcome?.forcedCancel ? { forced_cancel: true } : {})
        }
      };
    } catch (error) {
      if (connection) {
        try {
          await connection.close({ gracefulMs: 0, killTimeoutMs: 500 });
        } catch {
          // The primary failure is reported to the caller.
        }
      }
      throw asAcpError(error);
    } finally {
      finishPrompt();
      run.settled = true;
      if (this._activeRun === run) this._activeRun = null;
    }
  }

  async cancel({ reason = null, graceMs = 3000 } = {}) {
    const run = this._activeRun;
    if (!run || !run.connection) return { cancelled: false, forcedCancel: false };
    if (run.cancelPromise) return run.cancelPromise;
    run.cancelRequested = true;
    run.cancelReason = typeof reason === "string" ? reason : null;
    run.cancelPromise = (async () => {
      const connection = run.connection;
      for (const pending of [...run.pendingPermissions]) {
        try {
          pending.cancel();
        } catch {
          // Pending permission cancellation is best effort.
        }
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
    if (!connection) return;
    try {
      await connection.close({ gracefulMs: 100, killTimeoutMs: 500 });
    } catch {
      // Closing is idempotent and best effort once the turn is over.
    }
  }
}
