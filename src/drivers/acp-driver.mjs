import { createError, ERROR_CODES, isPlainObject } from "../errors.mjs";
import { createLogger } from "../log.mjs";
import { AcpError, asAcpError } from "../acp/errors.mjs";
import { AcpConnection } from "../acp/connection.mjs";
import { buildInitializeParams, parseInitializeResult } from "../acp/protocol.mjs";
import {
  adaptLaunchPlanForAcp,
  applySessionConfigResponse,
  applySessionConfigUpdate,
  createSessionConfigState,
  findConfigOption,
  getModeConfigMeta,
  getModelConfigMeta,
  isMethodNotFoundError,
  mapSessionRestoreError,
  planSessionRestore,
  resetSessionConfigState,
  resolveAcpAgentAdapter,
  shouldFallbackFromResumeToLoad,
  summarizeConfigOptions
} from "../acp/session-adapters.mjs";
import { normalizeSessionUpdate } from "../conductor/events.mjs";
import { normalizePromptBlocks } from "../conductor/prompt.mjs";

function driverError(code, message, details = {}) {
  return new AcpError(createError(code, message, { retryable: false, details }));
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
    replayDrainMaxMs,
    readVersionOutput
  } = {}) {
    this._launchPlan = launchPlan;
    this._logger = logger;
    this._requestTimeoutMs = requestTimeoutMs;
    this._replayDrainQuietMs = normalizeNonNegativeMs(replayDrainQuietMs, "replayDrainQuietMs");
    this._replayDrainMaxMs = normalizeNonNegativeMs(replayDrainMaxMs, "replayDrainMaxMs");
    this._readVersionOutput = typeof readVersionOutput === "function" ? readVersionOutput : null;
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
    this._sessionId = null;
    this._sessionConfig = null;
    this._sessionAdapter = null;
    this._sessionHealthy = false;
    this._childInfo = null;
    this._idleExitUnsub = null;
    this._onIdleDisconnect = null;
    this._closed = false;
  }

  get capabilities() {
    return this._capabilities ?? null;
  }

  get exitStatus() {
    return this._lastExitConfirmation;
  }

  get pid() {
    return this._connection?.pid ?? this._childInfo?.pid ?? null;
  }

  get childInfo() {
    return this._childInfo ? { ...this._childInfo } : null;
  }

  // Adapted from openclaw/acpx@efc2088a src/acp/client.ts:632-644 (hasReusableSession).
  hasReusableSession(expectedSessionId = null) {
    if (this._closed || this._activeRun !== null) return false;
    if (!this._sessionHealthy || !this._connection || !this._capabilities) return false;
    if (this._connection.transport.closed || !this._connection.processAlive) return false;
    if (typeof this._sessionId !== "string" || this._sessionId.length === 0) return false;
    if (expectedSessionId !== null && expectedSessionId !== this._sessionId) return false;
    return true;
  }

  leaveIdle() {
    this._onIdleDisconnect = null;
    if (typeof this._idleExitUnsub === "function") {
      try {
        this._idleExitUnsub();
      } catch {
        // Best effort unsubscribe from idle exit listener.
      }
      this._idleExitUnsub = null;
    }
  }

  enterIdle({ onDisconnect = null } = {}) {
    this.leaveIdle();
    if (!this._connection || this._closed) return;
    this._onIdleDisconnect = typeof onDisconnect === "function" ? onDisconnect : null;
    // Detach per-turn handlers while parked idle so unsolicited updates or permission
    // requests can never leak into a completed or subsequent turn, while still keeping
    // _sessionConfig synchronized on config_option_update / current_mode_update.
    this._connection.setNotificationHandler((notifyMethod, params) => {
      if (notifyMethod !== "session/update") return;
      if (!this._sessionId || params?.sessionId !== this._sessionId || !this._sessionConfig) return;
      const normalized = normalizeSessionUpdate(params.update);
      if (normalized.type === "config_option_update" || normalized.type === "current_mode_update") {
        applySessionConfigUpdate(this._sessionConfig, normalized);
      }
    });
    this._connection.setRequestHandler(async (method, _params, context) => {
      if (method === "session/request_permission") {
        context.respondResult({ outcome: { outcome: "cancelled" } });
        return;
      }
      return {
        error: {
          code: -32601,
          message: `Method not found: ${String(method).slice(0, 128)}`
        }
      };
    });
    const notifyDisconnect = () => {
      this._sessionHealthy = false;
      const cb = this._onIdleDisconnect;
      this.leaveIdle();
      if (typeof cb === "function") {
        try {
          cb();
        } catch {
          // Idle disconnect notification is best effort.
        }
      }
    };
    if (this._connection.exitInfo || this._connection.transport.closed || !this._connection.processAlive) {
      queueMicrotask(notifyDisconnect);
      return;
    }
    this._idleExitUnsub = this._connection.onExit(() => {
      notifyDisconnect();
    });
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
    agentId = null,
    mcpServers,
    reuseConnection = false,
    reusedChildProcessStartedAt = null,
    turnId = Symbol("turn"),
    signal = null,
    onProgress,
    onChildSpawned,
    onSessionId,
    onSessionUpdate,
    onPermissionRequest
  } = {}) {
    void permissionMode;
    this.leaveIdle();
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
      probeAbortController: new AbortController(),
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
    let sessionConfig = null;
    let capabilities = null;
    let adapter = null;
    let blocks = null;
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
    const throwIfClosedBeforePrompt = () => {
      if (this._closed) {
        throw driverError(ERROR_CODES.PROCESS_EXITED, "AcpDriver was closed before sending session/prompt.", {
          phase: "shutdown",
          reason: "driver_closed"
        });
      }
    };
    const onExternalAbort = () => {
      run.cancelRequested = true;
      try {
        run.probeAbortController?.abort();
      } catch {
        // Aborting version probe is best effort.
      }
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
      const ownsPrompt = (sessionId) => this._activeRun === run && !run.settled &&
        run.promptOwner !== null && run.promptOwner.sessionId === sessionId && run.promptOwner.turnId === run.turnId;
      // ACP updates have no prompt id, so classify them on receipt before the next
      // line can close the prompt and re-bind per turn when reusing a healthy connection.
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
        if (run.phase === "setup" || run.phase === "prompt") {
          applySessionConfigUpdate(sessionConfig, normalized);
        }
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

      const bindConnectionHandlers = (targetConn) => {
        targetConn.setNotificationHandler((notifyMethod, params) => {
          if (notifyMethod !== "session/update") return;
          if (!resumed && run.sessionId === null && run.phase === "session_new") {
            if (this._activeRun !== run || this._connection !== targetConn || this._closed) return;
            if (run.pendingSessionUpdates.length < MAX_PRE_SESSION_UPDATES) {
              run.pendingSessionUpdates.push(params);
            } else {
              targetConn.reportProtocolIssue("pre_session_update_overflow", "Too many session/update frames before session/new response", {
                onceKey: "pre_session_update_overflow"
              });
            }
            return;
          }
          handleSessionUpdate(params);
        });

        // Permission AbortSignal + late decision rejection adapted from openclaw/acpx@efc2088a
        // src/acp/client.ts (see ../acp/acpx-LICENSE.txt and ../../THIRD_PARTY_NOTICES.md).
        targetConn.setRequestHandler(async (reqMethod, params, context) => {
          if (reqMethod !== "session/request_permission") {
            return {
              error: {
                code: -32601,
                message: `Method not found: ${String(reqMethod).slice(0, 128)}`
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
      };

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

      const prepareColdSession = async () => {
        if (this._connection) {
          const stale = this._connection;
          this._connection = null;
          run.connection = null;
          try {
            await stale.close({ gracefulMs: 0, killTimeoutMs: 500 });
          } catch {
            // Best effort teardown of stale connection before cold start.
          }
        }
        this._sessionHealthy = false;
        const { launchPlan: effectiveLaunchPlan, adaptation } = await adaptLaunchPlanForAcp(this._launchPlan, {
          cwd,
          env: isPlainObject(this._launchPlan?.env) ? this._launchPlan.env : process.env,
          platform: process.platform,
          readVersionOutput: this._readVersionOutput,
          signal: run.probeAbortController.signal
        });
        if (adaptation) diagnostics.cli_adaptation = adaptation;
        if (run.cancelRequested || signal?.aborted) {
          this._lastExitConfirmation = {
            exitConfirmed: true,
            exitCode: null,
            signal: null,
            forced: false,
            method: "pre_spawn"
          };
          return { cancelled: true };
        }
        throwIfClosedBeforePrompt();

        sessionConfig = createSessionConfigState();
        connection = new AcpConnection({
          launchPlan: effectiveLaunchPlan,
          cwd,
          env: isPlainObject(effectiveLaunchPlan?.env) ? effectiveLaunchPlan.env : process.env,
          platform: process.platform,
          logger: this._logger,
          ...(this._requestTimeoutMs !== undefined ? { requestTimeoutMs: this._requestTimeoutMs } : {}),
          onChildSpawned: (info) => {
            this._childInfo = isPlainObject(info) ? { ...info } : null;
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
        bindConnectionHandlers(connection);

        progress("initialize", "initialize");
        const initializeResult = await connection.request("initialize", buildInitializeParams(), {
          phase: "initialize",
          ...(this._requestTimeoutMs !== undefined ? { timeoutMs: this._requestTimeoutMs } : {})
        });
        const parsed = parseInitializeResult(initializeResult);
        if (!parsed.ok) throw asAcpError(parsed.error);
        capabilities = parsed.value.agentCapabilities;
        const agentInfo = parsed.value.agentInfo;
        this._capabilities = capabilities;
        adapter = resolveAcpAgentAdapter({
          agentId,
          profileId: effectiveLaunchPlan?.profile_id ?? effectiveLaunchPlan?.profileId ?? null,
          command: effectiveLaunchPlan?.command ?? effectiveLaunchPlan?.spawnCommand ?? null,
          resolvedPath: effectiveLaunchPlan?.resolvedPath ?? effectiveLaunchPlan?.summary?.resolved_path ?? null,
          agentInfo
        });
        this._sessionAdapter = adapter;
        diagnostics.acp_adapter = adapter.id;
        if (run.cancelRequested) return { cancelled: true };
        throwIfClosedBeforePrompt();

        blocks = normalizePromptBlocks(promptBlocks, capabilities?.promptCapabilities ?? {});

        if (!resumed) {
          progress("session_new", "session/new");
          run.phase = "session_new";
          try {
            await connection.newSession({
              cwd, mcpServers: servers,
              onSyncResult: ({ ok, result }) => {
                if (ok) applySessionConfigResponse(sessionConfig, result);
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
          if (run.cancelRequested) return { cancelled: true };
          throwIfClosedBeforePrompt();
        } else {
          const restorePlan = planSessionRestore(capabilities);
          if (!restorePlan.primary) {
            progress("session_resume", "session/resume");
            throw driverError(
              "session_resume_unsupported",
              `External agent declares neither sessionCapabilities.resume nor loadSession for restoring session ${externalSessionId}.`,
              {
                phase: "session_resume",
                session_id: externalSessionId,
                reason: "capability_not_declared",
                declared_load_session: false,
                declared_session_resume: false
              }
            );
          }
          const runLoadRestore = async () => {
            resetSessionConfigState(sessionConfig);
            progress("session_load", "session/load");
            run.phase = "load";
            try {
              await connection.loadSession({
                sessionId: externalSessionId, cwd, mcpServers: servers,
                onSyncResult: ({ ok, result }) => {
                  if (ok) applySessionConfigResponse(sessionConfig, result);
                  run.phase = "draining";
                }
              });
              // Delivery is synchronous. Debounce trailing post-load updates until
              // a bounded quiet interval elapses, waking immediately on cancel/exit.
              await drainPostLoadUpdates();
              diagnostics.session_restore_method = "session/load";
            } catch (error) {
              throw mapSessionRestoreError(error, {
                method: "session/load",
                sessionId: externalSessionId,
                capabilities
              });
            } finally {
              run.phase = "setup";
            }
          };
          if (restorePlan.primary === "session/resume") {
            progress("session_resume", "session/resume");
            run.phase = "session_resume";
            try {
              await connection.resumeSession({
                sessionId: externalSessionId,
                cwd,
                mcpServers: servers,
                onSyncResult: ({ ok, result }) => {
                  if (ok) applySessionConfigResponse(sessionConfig, result);
                  run.phase = ok ? "setup" : "session_resume_failed";
                }
              });
              diagnostics.session_restore_method = "session/resume";
            } catch (error) {
              resetSessionConfigState(sessionConfig);
              if (shouldFallbackFromResumeToLoad(error, restorePlan)) {
                diagnostics.session_resume_fallback = "method_not_found";
                if (run.cancelRequested) return { cancelled: true };
                throwIfClosedBeforePrompt();
                await runLoadRestore();
              } else {
                throw mapSessionRestoreError(error, {
                  method: "session/resume",
                  sessionId: externalSessionId,
                  capabilities
                });
              }
            } finally {
              if (run.phase === "session_resume" || run.phase === "session_resume_failed") {
                run.phase = "setup";
              }
            }
          } else {
            await runLoadRestore();
          }
          if (run.cancelRequested) return { cancelled: true };
          throwIfClosedBeforePrompt();
        }
        return { cancelled: false };
      };

      const configureModeAndModel = async () => {

      if (typeof mode === "string" && mode.length > 0) {
        if (run.cancelRequested) return completePrePromptCancel();
        throwIfClosedBeforePrompt();
        const modeMeta = getModeConfigMeta(sessionConfig);
        if (modeMeta.advertised && modeMeta.currentModeId === mode) {
          sessionConfig.appliedMode = mode;
          diagnostics.applied_mode = mode;
        } else if (
          modeMeta.advertised &&
          Array.isArray(modeMeta.availableModeIds) &&
          !modeMeta.availableModeIds.includes(mode)
        ) {
          diagnostics.mode_not_supported = true;
          diagnostics.mode_warning = {
            reason: "mode_not_advertised",
            requested_mode: mode,
            current_mode: modeMeta.currentModeId,
            available_modes: modeMeta.availableModeIds
          };
        } else {
          let modeApplied = false;
          let modeResp = null;
          let modeMethod = "session/set_mode";
          try {
            progress("configure", "session/set_mode");
            modeResp = await connection.setSessionMode({ sessionId: run.sessionId, mode });
            modeApplied = true;
          } catch (error) {
            if (run.cancelRequested) return completePrePromptCancel();
            const acpError = asAcpError(error);
            if (acpError.code === ERROR_CODES.AUTH_REQUIRED) throw acpError;
            if (isMethodNotFoundError(acpError) && modeMeta.configId) {
              modeMethod = "session/set_config_option";
              try {
                progress("configure", "session/set_config_option");
                modeResp = await connection.setSessionConfigOption({
                  sessionId: run.sessionId,
                  configId: modeMeta.configId,
                  value: mode
                });
                modeApplied = true;
              } catch (fallbackError) {
                if (run.cancelRequested) return completePrePromptCancel();
                const fallbackAcpError = asAcpError(fallbackError);
                if (fallbackAcpError.code === ERROR_CODES.AUTH_REQUIRED) throw fallbackAcpError;
                if (isMethodNotFoundError(fallbackAcpError)) {
                  diagnostics.mode_not_supported = true;
                } else {
                  throw driverError(ERROR_CODES.SESSION_SETUP_FAILED, `Failed to apply session mode "${mode}" before prompting.`, {
                    phase: "session_setup",
                    method: modeMethod,
                    session_id: run.sessionId,
                    requested_mode: mode,
                    available_modes: modeMeta.availableModeIds,
                    cause_code: fallbackAcpError.code,
                    agent_message: fallbackAcpError.details?.agent_message ?? null
                  });
                }
              }
            } else if (isMethodNotFoundError(acpError)) {
              diagnostics.mode_not_supported = true;
            } else {
              throw driverError(ERROR_CODES.SESSION_SETUP_FAILED, `Failed to apply session mode "${mode}" before prompting.`, {
                phase: "session_setup",
                method: modeMethod,
                session_id: run.sessionId,
                requested_mode: mode,
                available_modes: modeMeta.availableModeIds,
                cause_code: acpError.code,
                agent_message: acpError.details?.agent_message ?? null
              });
            }
          }
          if (modeApplied) {
            const responseHasConfigOptions = isPlainObject(modeResp) && (
              Array.isArray(modeResp.configOptions) ||
              Array.isArray(modeResp.config_options)
            );
            const responseHasModesBlock = isPlainObject(modeResp) && isPlainObject(modeResp.modes);
            if (responseHasConfigOptions || responseHasModesBlock) {
              applySessionConfigResponse(sessionConfig, modeResp);
              if (responseHasConfigOptions) {
                diagnostics.config_options_refreshed = true;
              }
            }
            const responseHasModeState = responseHasModesBlock || (
              responseHasConfigOptions &&
              findConfigOption(sessionConfig, { category: "mode", id: "mode" }) !== null
            );
            if (modeMethod === "session/set_config_option") {
              const confirmedMode = getModeConfigMeta(sessionConfig).currentModeId;
              if (confirmedMode === mode) {
                sessionConfig.appliedMode = mode;
                diagnostics.applied_mode = mode;
              } else {
                diagnostics.mode_not_supported = true;
                diagnostics.mode_warning = {
                  reason: "mode_not_applied",
                  requested_mode: mode,
                  current_mode: confirmedMode,
                  available_modes: getModeConfigMeta(sessionConfig).availableModeIds
                };
              }
            } else if (responseHasModeState) {
              const confirmedMode = getModeConfigMeta(sessionConfig).currentModeId;
              if (confirmedMode === mode) {
                sessionConfig.appliedMode = mode;
                diagnostics.applied_mode = mode;
              } else {
                diagnostics.mode_not_supported = true;
                diagnostics.mode_warning = {
                  reason: "mode_not_applied",
                  requested_mode: mode,
                  current_mode: confirmedMode,
                  available_modes: getModeConfigMeta(sessionConfig).availableModeIds
                };
              }
            } else {
              sessionConfig.appliedMode = mode;
              if (sessionConfig.legacyModes) sessionConfig.legacyModes.currentModeId = mode;
              const modeOpt = findConfigOption(sessionConfig, { category: "mode", id: "mode" });
              if (modeOpt) modeOpt.currentValue = mode;
              diagnostics.applied_mode = mode;
            }
          }
        }
        if (run.cancelRequested) return completePrePromptCancel();
        throwIfClosedBeforePrompt();
      }

      if (typeof model === "string" && model.length > 0) {
        if (run.cancelRequested) return completePrePromptCancel();
        throwIfClosedBeforePrompt();
        const modelMeta = getModelConfigMeta(sessionConfig);
        const resolution = adapter.resolveRequestedModel(model, modelMeta);
        const primaryMethod = modelMeta.transport === "legacy_set_model"
          ? "session/set_model"
          : "session/set_config_option";
        if (!resolution.ok) {
          progress("configure", primaryMethod);
          throw driverError(
            ERROR_CODES.SESSION_SETUP_FAILED,
            resolution.hint ?? `Model "${model}" is not supported by this session.`,
            {
              phase: "session_setup",
              method: primaryMethod,
              session_id: run.sessionId,
              reason: resolution.reason,
              requested_model: model,
              current_model: modelMeta.currentModelId,
              available_models: modelMeta.availableModelIds,
              ...(Array.isArray(resolution.matches) ? { matching_models: resolution.matches } : {}),
              hint: resolution.hint ?? null
            }
          );
        }
        const resolvedModel = resolution.value;
        if (modelMeta.advertised && modelMeta.currentModelId === resolvedModel) {
          sessionConfig.appliedModel = resolvedModel;
          diagnostics.applied_model = resolvedModel;
        } else {
          let modelApplied = false;
          let modelResp = null;
          let usedMethod = primaryMethod;
          try {
            progress("configure", usedMethod);
            if (modelMeta.transport === "legacy_set_model") {
              modelResp = await connection.setSessionModel({
                sessionId: run.sessionId,
                model: resolvedModel,
                legacy: true
              });
            } else {
              modelResp = await connection.setSessionConfigOption({
                sessionId: run.sessionId,
                configId: modelMeta.configId,
                value: resolvedModel
              });
            }
            modelApplied = true;
          } catch (error) {
            if (run.cancelRequested) return completePrePromptCancel();
            const acpError = asAcpError(error);
            if (acpError.code === ERROR_CODES.AUTH_REQUIRED) throw acpError;
            if (
              isMethodNotFoundError(acpError) &&
              modelMeta.transport === "config_option" &&
              (sessionConfig.legacyModels !== null || (resumed && !modelMeta.advertised))
            ) {
              usedMethod = "session/set_model";
              try {
                progress("configure", usedMethod);
                modelResp = await connection.setSessionModel({
                  sessionId: run.sessionId,
                  model: resolvedModel,
                  legacy: true
                });
                modelApplied = true;
              } catch (fallbackError) {
                if (run.cancelRequested) return completePrePromptCancel();
                const fallbackAcpError = asAcpError(fallbackError);
                if (fallbackAcpError.code === ERROR_CODES.AUTH_REQUIRED) throw fallbackAcpError;
                if (isMethodNotFoundError(fallbackAcpError)) {
                  diagnostics.model_not_supported = true;
                } else {
                  throw driverError(ERROR_CODES.SESSION_SETUP_FAILED, `Failed to apply model "${model}" before prompting.`, {
                    phase: "session_setup",
                    method: usedMethod,
                    session_id: run.sessionId,
                    requested_model: model,
                    resolved_model: resolvedModel,
                    available_models: modelMeta.availableModelIds,
                    cause_code: fallbackAcpError.code,
                    agent_message: fallbackAcpError.details?.agent_message ?? null
                  });
                }
              }
            } else if (isMethodNotFoundError(acpError)) {
              diagnostics.model_not_supported = true;
            } else {
              throw driverError(ERROR_CODES.SESSION_SETUP_FAILED, `Failed to apply model "${model}" before prompting.`, {
                phase: "session_setup",
                method: usedMethod,
                session_id: run.sessionId,
                requested_model: model,
                resolved_model: resolvedModel,
                available_models: modelMeta.availableModelIds,
                cause_code: acpError.code,
                agent_message: acpError.details?.agent_message ?? null
              });
            }
          }
          if (modelApplied) {
            const responseHasConfig = isPlainObject(modelResp) && (
              Array.isArray(modelResp.configOptions) ||
              Array.isArray(modelResp.config_options) ||
              isPlainObject(modelResp.models)
            );
            if (responseHasConfig) {
              applySessionConfigResponse(sessionConfig, modelResp);
              if (Array.isArray(modelResp.configOptions) || Array.isArray(modelResp.config_options)) {
                diagnostics.config_options_refreshed = true;
              }
            }
            if (usedMethod === "session/set_model") {
              sessionConfig.appliedModel = resolvedModel;
              diagnostics.applied_model = resolvedModel;
            } else {
              // Check merged sessionConfig so either response configOptions OR a preceding
              // config_option_update notification counts as confirmation.
              const refreshedMeta = getModelConfigMeta(sessionConfig);
              if (refreshedMeta.advertised && refreshedMeta.currentModelId === resolvedModel) {
                sessionConfig.appliedModel = resolvedModel;
                diagnostics.applied_model = resolvedModel;
              } else if (responseHasConfig || modelMeta.advertised) {
                throw driverError(
                  ERROR_CODES.SESSION_SETUP_FAILED,
                  `External agent confirmed model "${refreshedMeta.currentModelId ?? "none"}" instead of requested "${resolvedModel}".`,
                  {
                    phase: "session_setup",
                    method: usedMethod,
                    session_id: run.sessionId,
                    reason: "model_not_applied",
                    requested_model: model,
                    resolved_model: resolvedModel,
                    applied_model: refreshedMeta.currentModelId ?? modelMeta.currentModelId,
                    available_models: refreshedMeta.availableModelIds ?? modelMeta.availableModelIds
                  }
                );
              }
            }
          }
        }
        if (run.cancelRequested) return completePrePromptCancel();
        throwIfClosedBeforePrompt();
      }

      };

      const canAttemptReuse = Boolean(
        reuseConnection === true &&
        resumed &&
        !this._closed &&
        this._sessionHealthy &&
        this._connection &&
        !this._connection.transport.closed &&
        this._connection.processAlive &&
        this._capabilities &&
        this._sessionId === externalSessionId
      );

      let reusedActive = false;
      if (canAttemptReuse) {
        connection = this._connection;
        run.connection = connection;
        capabilities = this._capabilities;
        sessionConfig = this._sessionConfig ?? createSessionConfigState();
        adapter = this._sessionAdapter ?? resolveAcpAgentAdapter({
          agentId,
          profileId: this._launchPlan?.profile_id ?? this._launchPlan?.profileId ?? null,
          command: this._launchPlan?.command ?? this._launchPlan?.spawnCommand ?? null,
          resolvedPath: this._launchPlan?.resolvedPath ?? this._launchPlan?.summary?.resolved_path ?? null
        });
        this._sessionHealthy = false;
        run.phase = "setup";
        diagnostics.acp_adapter = adapter.id;
        diagnostics.connection_reused = true;
        diagnostics.session_restore_method = "reused";
        if (Number.isInteger(connection.pid)) diagnostics.reused_pid = connection.pid;
        if (typeof onChildSpawned === "function" && this._childInfo) {
          try {
            onChildSpawned({
              ...this._childInfo,
              startedAt: new Date().toISOString(),
              ...(reusedChildProcessStartedAt ? { processStartedAt: reusedChildProcessStartedAt } : {}),
              reused: true
            });
          } catch (error) {
            if (this._logger && typeof this._logger.warn === "function") {
              this._logger.warn("driver_child_spawned_listener_error", {
                error_code: typeof error?.code === "string" ? error.code : null
              });
            }
          }
        }
        bindConnectionHandlers(connection);
        blocks = normalizePromptBlocks(promptBlocks, capabilities?.promptCapabilities ?? {});
        reusedActive = true;
        try {
          const configCancel = await configureModeAndModel();
          if (configCancel) return configCancel;
          if (connection.transport.closed || !connection.processAlive) {
            throw driverError(ERROR_CODES.PROCESS_EXITED, "Reused ACP connection closed before sending session/prompt.", {
              phase: "session_setup",
              reason: "reused_connection_closed",
              exit_code: connection.exitInfo?.code ?? null,
              signal: connection.exitInfo?.signal ?? null
            });
          }
        } catch (reuseError) {
          const acpReuseError = asAcpError(reuseError);
          const brokenBeforePrompt = !run.promptDispatched &&
            !run.cancelRequested &&
            !this._closed &&
            (
              connection.transport.closed ||
              !connection.processAlive ||
              acpReuseError.code === ERROR_CODES.PROCESS_EXITED ||
              acpReuseError.details?.cause_code === ERROR_CODES.PROCESS_EXITED
            );
          if (!brokenBeforePrompt) throw reuseError;
          // Safe pre-write fallback: connection died before prompt write; discard dead
          // connection and fall back to #53 capability-based cold session restore.
          reusedActive = false;
          try {
            await connection.close({ gracefulMs: 0, killTimeoutMs: 500 });
          } catch {
            // Best effort teardown of dead reused connection.
          }
          this._connection = null;
          run.connection = null;
          this._sessionId = null;
          this._sessionConfig = null;
          this._childInfo = null;
          delete diagnostics.reused_pid;
          delete diagnostics.mode_not_supported;
          delete diagnostics.mode_warning;
          delete diagnostics.applied_mode;
          delete diagnostics.applied_model;
          delete diagnostics.model_not_supported;
          delete diagnostics.config_options;
          delete diagnostics.config_options_refreshed;
          diagnostics.connection_reused = false;
          diagnostics.reuse_fallback = "reused_connection_unhealthy";
        }
      } else if (reuseConnection === true) {
        diagnostics.connection_reused = false;
        diagnostics.reuse_fallback = "reused_connection_unhealthy";
      }

      if (!reusedActive) {
        const cold = await prepareColdSession();
        if (cold.cancelled) return completePrePromptCancel();
        const configCancel = await configureModeAndModel();
        if (configCancel) return configCancel;
      }

      const configSummary = summarizeConfigOptions(sessionConfig);
      if (configSummary !== null) diagnostics.config_options = configSummary;

      if (run.cancelRequested) return completePrePromptCancel();
      throwIfClosedBeforePrompt();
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
          if (this._closed) {
            throw driverError(ERROR_CODES.PROCESS_EXITED, "ACP driver closed before sending session/prompt.", {
              phase: "session_setup",
              reason: "driver_closed",
              prompt_delivered: false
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
      if (
        !run.cancelRequested &&
        !this._closed &&
        result.stopReason !== "cancelled" &&
        !connection.transport.closed &&
        connection.processAlive
      ) {
        this._sessionId = run.sessionId;
        this._sessionConfig = sessionConfig;
        this._sessionAdapter = adapter;
        this._sessionHealthy = true;
      } else {
        this._sessionHealthy = false;
      }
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
      this._sessionHealthy = false;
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
        const confirmed = !connection.processAlive && connection.exitInfo?.kind !== "forced_close";
        this._lastExitConfirmation = {
          exitConfirmed: confirmed,
          exitCode: connection.exitInfo?.code ?? null,
          signal: connection.exitInfo?.signal ?? null,
          forced: Boolean(run.forcedCancel || this._lastExitConfirmation?.forced),
          method: confirmed ? (connection.exitInfo?.kind ?? "exit") : "unconfirmed"
        };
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
    this._sessionHealthy = false;
    run.cancelRequested = true;
    run.cancelReason = typeof reason === "string" ? reason : null;
    try {
      run.probeAbortController?.abort();
    } catch {
      // Aborting version probe is best effort.
    }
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
    run.cancelPromise = (async () => {
      if (!run.connection) {
        const preSpawnGraceMs = Math.min(Math.max(graceMs, 200), 2000);
        const settledOutcome = await raceWithTimeout(run.promptSettled, preSpawnGraceMs);
        if (settledOutcome !== null) {
          const stopReason = settledOutcome.ok && isPlainObject(settledOutcome.result)
            ? settledOutcome.result.stopReason
            : null;
          const cancelled = stopReason === "cancelled";
          if (cancelled) {
            this._lastExitConfirmation = {
              exitConfirmed: true,
              exitCode: null,
              signal: null,
              forced: false,
              method: "pre_spawn"
            };
          }
          run.cancelOutcome = { cancelled, forcedCancel: false };
          run.cancelFinished = true;
          return run.cancelOutcome;
        }
        if (!run.connection) {
          run.cancelOutcome = { cancelled: false, forcedCancel: false };
          run.cancelFinished = true;
          return run.cancelOutcome;
        }
      }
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
    this._sessionHealthy = false;
    this.leaveIdle();
    if (this._activeRun) {
      // Abort pre-connection probes and drain waits without marking cancelRequested,
      // so host shutdown rejects the turn rather than reporting a cancelled success.
      try {
        this._activeRun.probeAbortController?.abort();
      } catch {
        // Best effort abort of any pre-connection probe.
      }
      if (typeof this._activeRun.abortPermissions === "function") {
        this._activeRun.abortPermissions(new Error("Driver closed"));
      }
      if (typeof this._activeRun.wakeDrain === "function") {
        try {
          this._activeRun.wakeDrain();
        } catch {
          // Best effort wake of any drain wait.
        }
      }
    }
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
