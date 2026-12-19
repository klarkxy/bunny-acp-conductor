import { ERROR_CODES, createError, isPlainObject } from "../errors.mjs";
import { createLogger, redactText } from "../log.mjs";
import { openStore } from "../store.mjs";
import { StoreError } from "../store/errors.mjs";
import {
  TURN_TERMINAL_PHASES,
  VALID_STOP_REASONS,
  computeRequestFingerprint,
  isTerminalTaskStatus,
  isTerminalTurnPhase
} from "../store/domain.mjs";
import { DEFAULT_SETTINGS, formatConfigErrors, loadConfigFile, prepareLaunchPlan, validateConfig } from "../profiles.mjs";
import { validateToolInput } from "../tools.mjs";
import { PermissionController } from "../permissions.mjs";
import { createDefaultProcessProbe, getProcessStartTimeAsync } from "../store/process-info.mjs";
import { FORCE_TERMINATE_CONFIRM_MS } from "../acp/process-tree.mjs";
import {
  ACP_PROTOCOL_VERSION,
  AcpConnection,
  AcpError,
  asAcpError,
  createProtocolAdapter
} from "../acp/index.mjs";
import {
  buildPromptSummary,
  buildTurnRequestRecord,
  computePromptDigest,
  normalizePrompt,
  validatePromptForCapabilities
} from "./prompt.mjs";
import { normalizeSessionUpdate, redactStructuredValue } from "./events.mjs";
import { assembleTurnResult, buildTranscriptItem, buildTranscriptPrompt } from "./results.mjs";

const STORE_FIELDS = ["dataDir", "env", "homedir", "now", "recoverOnOpen", "retention", "processProbe"];
const CANCEL_DIAGNOSTIC_STDERR_MAX_CHARS = 2048;

function readEnvValue(env, name, platform) {
  if (!env || typeof env !== "object") return undefined;
  if (Object.prototype.hasOwnProperty.call(env, name)) return env[name];
  if (platform === "win32") {
    const lower = name.toLowerCase();
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === lower) return env[key];
    }
  }
  return undefined;
}

function collectProfileSecrets(profile, env, platform) {
  const secrets = [];
  const add = (value) => {
    if (typeof value === "string" && value.length > 0) secrets.push(value);
  };
  if (Array.isArray(profile?.env_passthrough)) {
    for (const name of profile.env_passthrough) add(readEnvValue(env, name, platform));
  }
  return Array.from(new Set(secrets));
}

function mapToolError(error) {
  if (error instanceof StoreError) {
    if (Object.values(ERROR_CODES).includes(error.code)) {
      return createError(error.code, error.message, {
        retryable: error.retryable,
        details: isPlainObject(error.details) ? error.details : {}
      });
    }
    if (error.code === "store_validation_failed") {
      return createError(ERROR_CODES.INVALID_PARAMS, error.message, {
        retryable: false,
        details: isPlainObject(error.details) ? error.details : {}
      });
    }
    return createError(ERROR_CODES.INTERNAL_ERROR, error.message, {
      retryable: false,
      details: {
        store_code: error.code,
        ...(isPlainObject(error.details) ? error.details : {})
      }
    });
  }
  if (error instanceof AcpError) {
    return createError(error.code, error.message, {
      retryable: error.retryable,
      details: isPlainObject(error.details) ? error.details : {}
    });
  }
  if (isPlainObject(error) && typeof error.code === "string" && typeof error.message === "string") {
    return createError(error.code, error.message, {
      retryable: typeof error.retryable === "boolean" ? error.retryable : undefined,
      details: isPlainObject(error.details) ? error.details : {}
    });
  }
  return createError(ERROR_CODES.INTERNAL_ERROR, "Tool failed inside the conductor runtime.", {
    retryable: false,
    details: {}
  });
}

function errorObjectForStore(structured) {
  return {
    code: structured.code,
    message: structured.message,
    retryable: Boolean(structured.retryable),
    details: isPlainObject(structured.details) ? structured.details : {}
  };
}

export class ConductorRuntime {
  #options;
  #logger;
  #store = null;
  #opening = null;
  #connections = new Map();
  #closing = null;
  #closeRequested = false;
  #inFlight = new Set();
  #background = new Set();
  #waiters = new Map();
  #cancelJobs = new Map();
  #dispatchCancelFinalizations = new Map();
  #errorSnapshots = new WeakMap();
  #processProbe;

  constructor(options = {}) {
    this.#options = isPlainObject(options) ? options : {};
    this.#logger = this.#options.logger ?? createLogger();
    this.#processProbe = this.#options.processProbe ?? createDefaultProcessProbe();
  }

  get store() {
    return this.#store;
  }

  get handlers() {
    return {
      acp_create_task: (args) => this.handleCreateTask(args),
      acp_follow_up: (args) => this.handleFollowUp(args),
      acp_get_status: (args) => this.#runTool("acp_get_status", args, (value) => this.getStatus(value)),
      acp_list_events: (args) => this.#runTool("acp_list_events", args, (value) => this.listEvents(value)),
      acp_wait: (args) => this.#runTool("acp_wait", args, (value) => this.waitForTask(value)),
      acp_get_result: (args) => this.#runTool("acp_get_result", args, (value) => this.getResult(value)),
      acp_get_transcript: (args) => this.#runTool("acp_get_transcript", args, (value) => this.getTranscript(value)),
      acp_cancel_task: (args) => this.#runTool("acp_cancel_task", args, (value) => this.cancelTask(value))
    };
  }

  async open() {
    this.#assertAcceptingWork();
    const store = await this.#ensureStore();
    this.#assertAcceptingWork();
    const config = this.#loadConfig(store);
    await this.#applyConfigSettings(store, config);
    return store;
  }

  #runtimeClosingError() {
    return new AcpError(createError(
      ERROR_CODES.INTERNAL_ERROR,
      "Conductor runtime is closing and does not accept new work.",
      { retryable: false, details: { reason: "runtime_closing" } }
    ));
  }

  #assertAcceptingWork() {
    if (this.#closeRequested) throw this.#runtimeClosingError();
  }

  async #ensureStore() {
    this.#assertAcceptingWork();
    if (this.#store) return this.#store;
    if (!this.#opening) {
      this.#opening = (async () => {
        const openOptions = { logger: this.#logger };
        for (const key of STORE_FIELDS) {
          if (this.#options[key] !== undefined) openOptions[key] = this.#options[key];
        }
        openOptions.onChange = (taskId) => this.#notifyTaskChange(taskId);
        const store = await openStore(openOptions);
        await this.#backfillTerminalResults(store);
        this.#store = store;
        return store;
      })().catch((error) => {
        this.#opening = null;
        throw error;
      });
    }
    return this.#opening;
  }

  async close() {
    if (this.#closing) return this.#closing;
    this.#closeRequested = true;
    this.#wakeAllWaiters();
    for (const job of this.#cancelJobs.values()) {
      try {
        job.abort();
      } catch {
        // Cancellation job cleanup is best effort during shutdown.
      }
    }
    this.#closing = (async () => {
      const closeTrackedConnections = async () => {
        const entries = [...this.#connections.values()];
        await Promise.all(entries.map((entry) => this.#dropConnection(entry.taskId, entry)));
      };
      await closeTrackedConnections();
      await Promise.allSettled([...this.#inFlight]);
      await closeTrackedConnections();
      await Promise.allSettled([...this.#background]);
      await closeTrackedConnections();
      const store = this.#store;
      this.#store = null;
      this.#opening = null;
      if (store) {
        try {
          await store.close();
        } catch {
          // Store lock release is best effort during shutdown.
        }
      }
    })().finally(() => {
      this.#closing = null;
    });
    return this.#closing;
  }

  async handleCreateTask(rawArgs) {
    return this.#runTool("acp_create_task", rawArgs, (args) => this.createTask(args));
  }

  async handleFollowUp(rawArgs) {
    return this.#runTool("acp_follow_up", rawArgs, (args) => this.followUp(args));
  }

  async getStatus(args) {
    this.#assertAcceptingWork();
    const store = await this.#ensureStore();
    this.#assertAcceptingWork();
    const task = this.#requireTaskForRead(store, args);
    return { ok: true, ...this.#statusSummary(store, task) };
  }

  async listEvents(args) {
    this.#assertAcceptingWork();
    const store = await this.#ensureStore();
    this.#assertAcceptingWork();
    this.#requireTaskForRead(store, args);
    const page = await store.listEvents(args.task_id, {
      after_cursor: args.after_cursor ?? 0,
      limit: args.limit ?? 100
    });
    return { ok: true, ...page };
  }

  async waitForTask(args) {
    this.#assertAcceptingWork();
    const store = await this.#ensureStore();
    this.#assertAcceptingWork();
    const task = this.#requireTaskForRead(store, args);
    const timeoutMs = args.timeout_ms ?? 15000;
    const afterCursor = args.after_cursor !== undefined ? args.after_cursor : task.last_event_seq;
    const initialTurn = task.current_turn_id ? store.getTurn(task.current_turn_id) : null;
    const baseline = {
      status: task.status,
      current_turn_id: task.current_turn_id ?? null,
      turn_phase: initialTurn?.phase ?? null,
      prompt_delivered: task.prompt_delivered
    };
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (this.#closeRequested) throw this.#runtimeClosingError();
      const freshTask = store.getTask(args.task_id);
      if (!freshTask) {
        throw new AcpError(createError(
          ERROR_CODES.TASK_NOT_FOUND,
          `Conductor task ${args.task_id} was not found.`,
          { retryable: false, details: { task_id: args.task_id } }
        ));
      }
      const freshTurn = freshTask.current_turn_id ? store.getTurn(freshTask.current_turn_id) : null;
      const summary = this.#statusSummary(store, freshTask);
      const statusChanged =
        freshTask.status !== baseline.status ||
        (freshTask.current_turn_id ?? null) !== baseline.current_turn_id ||
        (freshTurn?.phase ?? null) !== baseline.turn_phase ||
        freshTask.prompt_delivered !== baseline.prompt_delivered;
      const hasNewEvents = (freshTask.last_event_seq ?? 0) > afterCursor;
      if (statusChanged || hasNewEvents) {
        return { ok: true, timed_out: false, changed: true, cursor: summary.last_event_seq, ...summary };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return { ok: true, timed_out: true, changed: false, cursor: summary.last_event_seq, ...summary };
      }
      await this.#awaitChange(args.task_id, remaining);
    }
  }

  async cancelTask(args) {
    this.#assertAcceptingWork();
    const store = await this.#ensureStore();
    this.#assertAcceptingWork();
    const task = this.#requireTaskForRead(store, args);
    const profile = this.#resolveProfileForCancel(store, task);
    const graceMs = Number.isInteger(profile?.cancel_grace_ms) ? profile.cancel_grace_ms : null;
    if (isTerminalTaskStatus(task.status)) {
      return this.#cancelPayload(task, { accepted: false, already_terminal: true, graceMs });
    }
    if (task.status === "cancelling") {
      this.#ensureCancelJob(store, task, profile, null);
      const fresh = store.getTask(task.task_id) ?? task;
      if (isTerminalTaskStatus(fresh.status)) {
        return this.#cancelPayload(fresh, { accepted: false, already_terminal: true, graceMs });
      }
      return this.#cancelPayload(fresh, { accepted: true, already_terminal: false, graceMs });
    }
    let acceptedTask;
    try {
      const transitioned = await store.transitionTask({
        task_id: task.task_id,
        to: "cancelling",
        patch: { cancel_requested_at: this.#nowIso() }
      });
      acceptedTask = transitioned.task;
    } catch (error) {
      const fresh = store.getTask(task.task_id);
      if (fresh && fresh.status === "cancelling") {
        this.#ensureCancelJob(store, fresh, profile, null);
        return this.#cancelPayload(fresh, { accepted: true, already_terminal: false, graceMs });
      }
      if (fresh && isTerminalTaskStatus(fresh.status)) {
        return this.#cancelPayload(fresh, { accepted: false, already_terminal: true, graceMs });
      }
      throw error;
    }
    const turnId = acceptedTask.current_turn_id ?? null;
    const secrets = collectProfileSecrets(profile, this.#env(), this.#platform());
    await this.#appendCancelRequestedEvent(store, acceptedTask, turnId, profile, args.reason, secrets);
    this.#logCancelLifecycle("task_cancel_requested", task.task_id, turnId, profile?.profile_id ?? task.agent_profile_id);
    const freshAccepted = store.getTask(task.task_id) ?? acceptedTask;
    this.#ensureCancelJob(store, freshAccepted, profile, args.reason);
    return this.#cancelPayload(freshAccepted, { accepted: true, already_terminal: false, graceMs });
  }

  #resolveProfileForCancel(store, task) {
    try {
      const config = this.#loadConfig(store);
      return config.profiles.find((entry) => entry.profile_id === task.agent_profile_id) ?? null;
    } catch {
      return null;
    }
  }

  #cancelPayload(task, { accepted, already_terminal, graceMs }) {
    return {
      ok: true,
      task_id: task.task_id,
      accepted,
      status: task.status,
      already_terminal,
      cancel_requested_at: task.cancel_requested_at ?? null,
      cancel_grace_ms: graceMs
    };
  }

  #ensureCancelJob(store, task, profile, reason) {
    const taskId = task.task_id;
    if (this.#closeRequested || this.#cancelJobs.has(taskId)) return;
    const turnId = task.current_turn_id ?? null;
    if (!turnId || !this.#store) return;
    const scope = {
      aborted: false,
      aborts: new Set(),
      onAbort(fn) {
        if (this.aborted) {
          fn();
          return () => {};
        }
        this.aborts.add(fn);
        return () => this.aborts.delete(fn);
      },
      abort() {
        if (this.aborted) return;
        this.aborted = true;
        const callbacks = [...this.aborts];
        this.aborts.clear();
        for (const fn of callbacks) {
          try {
            fn();
          } catch {
            // Abort callbacks must not throw.
          }
        }
      }
    };
    const run = this.#runCancelJob(taskId, turnId, profile, reason, scope)
      .catch((error) => this.#logCancelFailure(taskId, turnId, error))
      .finally(() => {
        this.#cancelJobs.delete(taskId);
      });
    this.#cancelJobs.set(taskId, { abort: () => scope.abort(), promise: run });
    const tracked = run.finally(() => {
      this.#background.delete(tracked);
    });
    this.#background.add(tracked);
  }

  #waitAbortable(scope, timeoutMs) {
    return new Promise((resolve) => {
      if (scope.aborted) {
        resolve("aborted");
        return;
      }
      let settled = false;
      let timer = null;
      let offAbort = null;
      const finish = (reason) => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        if (typeof offAbort === "function") offAbort();
        resolve(reason);
      };
      offAbort = scope.onAbort(() => finish("aborted"));
      timer = setTimeout(() => finish("timeout"), Math.max(0, timeoutMs));
    });
  }

  #awaitWatchOrGrace(scope, entry, graceMs) {
    return new Promise((resolve) => {
      if (scope.aborted) {
        resolve("aborted");
        return;
      }
      let settled = false;
      let timer = null;
      let offAbort = null;
      const finish = (reason) => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        if (typeof offAbort === "function") offAbort();
        resolve(reason);
      };
      offAbort = scope.onAbort(() => finish("aborted"));
      if (entry.turnWatchDone && typeof entry.turnWatchDone.then === "function") {
        entry.turnWatchDone.then(() => finish("settled"), () => finish("settled"));
      }
      timer = setTimeout(() => finish("grace"), Math.max(0, graceMs));
    });
  }

  #awaitEntryWatch(scope, entry) {
    if (!entry.turnWatchDone || typeof entry.turnWatchDone.then !== "function") return Promise.resolve();
    return new Promise((resolve) => {
      if (scope.aborted) {
        resolve();
        return;
      }
      let settled = false;
      let offAbort = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (typeof offAbort === "function") offAbort();
        resolve();
      };
      offAbort = scope.onAbort(() => finish());
      entry.turnWatchDone.then(finish, finish);
    });
  }

  async #runCancelJob(taskId, turnId, profile, reason, scope) {
    const store = this.#store;
    if (!store || scope.aborted) return;
    const turn = store.getTurn(turnId);
    if (!turn || isTerminalTurnPhase(turn.phase)) return;
    if (turn.phase === "prepared") {
      await this.#cancelPreparedTurn(store, taskId, turnId, profile, scope);
      return;
    }
    if (turn.phase === "dispatching") {
      await this.#cancelDispatchingTurn(store, taskId, turnId, profile, scope);
      return;
    }
    if (turn.phase === "dispatched") {
      await this.#cancelDispatchedTurn(store, taskId, turnId, profile, scope);
    }
  }

  async #cancelPreparedTurn(store, taskId, turnId, profile, scope) {
    const entry = this.#connections.get(taskId) ?? null;
    let termination = {
      confirmed: true,
      method: "none",
      pid: null,
      exit_code: null,
      signal: null,
      process_alive: false,
      taskkill_code: null,
      signal_sent: null,
      stderr_summary: null
    };
    if (entry && entry.connection) {
      entry.lateUpdates = true;
      entry.forceCancelling = true;
      const rawTermination = await entry.connection.terminate({ confirmTimeoutMs: FORCE_TERMINATE_CONFIRM_MS });
      termination = { ...rawTermination, stderr_summary: this.#stderrDiagnostic(entry.connection) };
    }
    if (scope.aborted) {
      if (entry) await this.#dropConnection(taskId, entry, { preserveProcessRecord: termination.confirmed === false });
      return;
    }
    const freshTurn = store.getTurn(turnId);
    if (!freshTurn || isTerminalTurnPhase(freshTurn.phase)) {
      if (entry) await this.#dropConnection(taskId, entry, { preserveProcessRecord: termination.confirmed === false });
      return;
    }
    if (freshTurn.phase === "dispatching") {
      return this.#cancelDispatchingTurn(store, taskId, turnId, profile, scope);
    }
    if (freshTurn.phase === "dispatched") {
      return this.#cancelDispatchedTurn(store, taskId, turnId, profile, scope);
    }
    if (freshTurn.phase !== "prepared") {
      if (entry) await this.#dropConnection(taskId, entry, { preserveProcessRecord: termination.confirmed === false });
      return;
    }
    const confirmed = termination.confirmed !== false;
    const outcome = confirmed ? "cancelled" : "unknown";
    const reason = confirmed ? "cancelled_before_dispatch" : "cancel_termination_unconfirmed";
    this.#logCancelLifecycle(confirmed ? "task_cancel_pre_dispatch" : "task_cancel_pre_dispatch_unconfirmed", taskId, turnId, profile?.profile_id ?? null);
    await this.#appendCancelDiagnostics(store, taskId, turnId, {
      outcome,
      forced_cancel: confirmed ? true : null,
      prompt_delivered: confirmed ? false : "unknown",
      reason,
      grace_ms: null,
      forced_termination: termination
    });
    try {
      const snapshot = this.#snapshotFromTermination(termination, entry);
      if (confirmed) {
        await this.#transitionToTerminal({
          store,
          taskId,
          turnId,
          to: "cancelled",
          patch: { forced_cancel: true, prompt_delivered: false, stop_reason: null, reason },
          entry,
          snapshot
        });
      } else {
        const error = createError(
          ERROR_CODES.PROCESS_EXITED,
          "Failed to confirm termination of the owned agent process tree before dispatch.",
          {
            retryable: false,
            details: { phase: "cancel", reason, retry_safe: false, forced_termination: termination }
          }
        );
        await this.#transitionToTerminal({
          store,
          taskId,
          turnId,
          to: "unknown",
          patch: { error, prompt_delivered: "unknown", reason },
          entry,
          snapshot,
          preserveActiveChild: true
        });
      }
    } catch (error) {
      this.#logFinalizeFailure(taskId, turnId, error);
    }
    if (entry) {
      await this.#dropConnection(taskId, entry, { preserveProcessRecord: !confirmed });
    }
  }

  async #cancelDispatchingTurn(store, taskId, turnId, profile, scope) {
    const initialEntry = this.#connections.get(taskId) ?? null;
    let deadline = initialEntry?.dispatchDeadline;
    if (!Number.isFinite(deadline)) {
      const turn = store.getTurn(turnId);
      const setupMs = Number.isInteger(profile?.setup_timeout_ms) ? profile.setup_timeout_ms : 30000;
      const started = Date.parse(turn?.dispatching_at ?? turn?.started_at ?? "");
      deadline = (Number.isFinite(started) ? started : Date.now()) + setupMs;
    }
    for (;;) {
      if (scope.aborted) return;
      const turn = store.getTurn(turnId);
      if (!turn || isTerminalTurnPhase(turn.phase)) return;
      if (turn.phase === "dispatched") {
        return this.#cancelDispatchedTurn(store, taskId, turnId, profile, scope);
      }
      if (turn.phase !== "dispatching") return;
      const now = Date.now();
      if (now >= deadline) {
        const timeoutMs = Number.isInteger(initialEntry?.setupTimeoutMs)
          ? initialEntry.setupTimeoutMs
          : (Number.isInteger(profile?.setup_timeout_ms) ? profile.setup_timeout_ms : null);
        const timeoutError = this.#timeoutError("prompt_dispatch", timeoutMs);
        const entry = this.#connections.get(taskId) ?? initialEntry;
        try {
          await this.#finalizeDispatchDeadline({
            store,
            taskId,
            turnId,
            structured: timeoutError,
            entry,
            profile
          });
        } catch (error) {
          this.#logFinalizeFailure(taskId, turnId, error);
        }
        if (entry) {
          await this.#dropConnection(taskId, entry);
        }
        return;
      }
      const wait = await this.#waitAbortable(scope, Math.min(100, Math.max(1, deadline - now)));
      if (wait === "aborted") return;
    }
  }

  async #finalizeDispatchDeadline({ store, taskId, turnId, structured, entry = null, snapshot = null, profile = null }) {
    const task = store.getTask(taskId);
    const turn = store.getTurn(turnId);
    if (turn && isTerminalTurnPhase(turn.phase)) {
      return { status: turn.phase, prompt_delivered: turn.prompt_delivered, result: store.readTurnResult(turnId) };
    }
    if (task && task.status === "cancelling" && turn && turn.phase === "dispatching") {
      return this.#finalizeDispatchingCancel({ store, taskId, turnId, structured, entry, snapshot, profile });
    }
    const patch = {
      error: errorObjectForStore(structured),
      prompt_delivered: "unknown",
      reason: "prompt_dispatch_unknown"
    };
    try {
      const transitioned = await this.#transitionToTerminal({
        store,
        taskId,
        turnId,
        to: "unknown",
        patch,
        entry,
        snapshot,
        preserveActiveChild: entry !== null
      });
      return {
        status: "unknown",
        prompt_delivered: "unknown",
        result: transitioned?.result ?? store.readTurnResult(turnId)
      };
    } catch (error) {
      this.#logFinalizeFailure(taskId, turnId, error);
      const latestTurn = store.getTurn(turnId);
      return {
        status: latestTurn?.phase ?? "unknown",
        prompt_delivered: latestTurn?.prompt_delivered ?? "unknown",
        result: store.readTurnResult(turnId)
      };
    }
  }

  async #finalizeDispatchingCancel({ store, taskId, turnId, structured, entry = null, snapshot = null, profile = null }) {
    const existing = this.#dispatchCancelFinalizations.get(taskId);
    if (existing) return existing;
    const run = this.#runDispatchingCancelFinalization({ store, taskId, turnId, structured, entry, snapshot, profile })
      .finally(() => {
        if (this.#dispatchCancelFinalizations.get(taskId) === run) {
          this.#dispatchCancelFinalizations.delete(taskId);
        }
      });
    this.#dispatchCancelFinalizations.set(taskId, run);
    return run;
  }

  async #runDispatchingCancelFinalization({ store, taskId, turnId, structured, entry, snapshot, profile }) {
    const task = store.getTask(taskId);
    const turn = store.getTurn(turnId);
    if (!task || !turn) {
      return { status: turn?.phase ?? null, prompt_delivered: turn?.prompt_delivered ?? null, result: null };
    }
    if (isTerminalTurnPhase(turn.phase)) {
      return { status: turn.phase, prompt_delivered: turn.prompt_delivered, result: store.readTurnResult(turnId) };
    }
    if (task.status !== "cancelling" || turn.phase !== "dispatching") {
      return { status: turn.phase, prompt_delivered: turn.prompt_delivered, result: store.readTurnResult(turnId) };
    }
    const effectiveEntry = entry ?? this.#connections.get(taskId) ?? null;
    let termination = null;
    if (effectiveEntry?.connection) {
      effectiveEntry.lateUpdates = true;
      effectiveEntry.forceCancelling = true;
      let rawTermination;
      try {
        rawTermination = await effectiveEntry.connection.terminate({ confirmTimeoutMs: FORCE_TERMINATE_CONFIRM_MS });
      } catch (error) {
        rawTermination = {
          confirmed: false,
          method: "terminate_error",
          pid: effectiveEntry.connection.pid ?? null,
          exit_code: null,
          signal: null,
          process_alive: true,
          taskkill_code: null,
          signal_sent: null,
          error_code: isPlainObject(error) && typeof error.code === "string" ? error.code : ERROR_CODES.INTERNAL_ERROR
        };
      }
      termination = { ...rawTermination, stderr_summary: this.#stderrDiagnostic(effectiveEntry.connection) };
      this.#logCancelLifecycle(
        "task_cancel_dispatch_timeout",
        taskId,
        turnId,
        profile?.profile_id ?? effectiveEntry.profileId ?? task.agent_profile_id ?? null
      );
    }
    await this.#appendCancelDiagnosticsOnce(store, taskId, turnId, {
      outcome: "unknown",
      forced_cancel: null,
      prompt_delivered: "unknown",
      reason: "prompt_dispatch_unknown",
      grace_ms: null,
      forced_termination: termination
    });
    const effectiveSnapshot = effectiveEntry
      ? this.#snapshotFromTermination(termination, effectiveEntry)
      : (termination ? this.#snapshotFromTermination(termination, null) : snapshot);
    try {
      const transitioned = await this.#transitionToTerminal({
        store,
        taskId,
        turnId,
        to: "unknown",
        patch: {
          error: errorObjectForStore(structured),
          prompt_delivered: "unknown",
          reason: "prompt_dispatch_unknown"
        },
        entry: effectiveEntry,
        snapshot: effectiveSnapshot,
        preserveActiveChild: effectiveEntry !== null
      });
      return {
        status: "unknown",
        prompt_delivered: "unknown",
        result: transitioned?.result ?? store.readTurnResult(turnId)
      };
    } catch (error) {
      this.#logFinalizeFailure(taskId, turnId, error);
      const latestTurn = store.getTurn(turnId);
      return {
        status: latestTurn?.phase ?? "unknown",
        prompt_delivered: latestTurn?.prompt_delivered ?? "unknown",
        result: store.readTurnResult(turnId)
      };
    }
  }

  async #cancelDispatchedTurn(store, taskId, turnId, profile, scope) {
    const turn = store.getTurn(turnId);
    if (!turn || isTerminalTurnPhase(turn.phase)) return;
    const entry = this.#connections.get(taskId) ?? null;
    const binding = store.getBinding(taskId);
    const sessionId = binding?.external_session_id ?? turn.external_session_id ?? null;
    const liveEntry = entry && entry.connection && entry.connection.alive && entry.connection.processAlive && entry.adapter && sessionId && entry.adapter.getSession(sessionId)
      ? entry
      : null;
    if (!liveEntry) {
      this.#logCancelLifecycle("task_cancel_connection_lost", taskId, turnId, profile?.profile_id ?? null);
      await this.#finalizeCancelUnknown(store, taskId, turnId, {
        code: ERROR_CODES.PROCESS_EXITED,
        message: "The external agent connection was lost while cancellation was pending.",
        retryable: false,
        details: { phase: "cancel", reason: "cancel_connection_lost", retry_safe: false, session_id: sessionId }
      }, { reason: "cancel_connection_lost", graceMs: null, termination: null, entry });
      if (entry) await this.#dropConnection(taskId, entry);
      return;
    }
    try {
      liveEntry.adapter.cancel(sessionId);
    } catch (error) {
      const acp = toAcpError(error);
      const details = isPlainObject(acp.details) ? acp.details : {};
      const errorObject = createError(
        acp.code,
        acp.message,
        {
          retryable: acp.retryable,
          details: { ...details, phase: "cancel", reason: "session_cancel_failed", retry_safe: false }
        }
      );
      this.#logCancelLifecycle("task_cancel_failed", taskId, turnId, profile?.profile_id ?? null, acp.code);
      await this.#finalizeCancelUnknown(store, taskId, turnId, errorObject, {
        reason: "session_cancel_failed",
        graceMs: null,
        termination: null,
        entry: liveEntry
      });
      await this.#dropConnection(taskId, liveEntry);
      return;
    }
    const graceMs = Number.isInteger(profile?.cancel_grace_ms) ? profile.cancel_grace_ms : 10000;
    const wait = await this.#awaitWatchOrGrace(scope, liveEntry, graceMs);
    if (wait === "aborted") return;
    if (wait === "settled") {
      const latest = store.getTurn(turnId);
      if (latest && isTerminalTurnPhase(latest.phase)) return;
      return;
    }
    const latestBeforeForce = store.getTurn(turnId);
    if (!latestBeforeForce || isTerminalTurnPhase(latestBeforeForce.phase)) return;
    if (scope.aborted) return;
    if (liveEntry.responseSettled === true && liveEntry.forceCancelling !== true) {
      await this.#awaitEntryWatch(scope, liveEntry);
      if (scope.aborted) return;
      const latestAfterResponse = store.getTurn(turnId);
      if (latestAfterResponse && isTerminalTurnPhase(latestAfterResponse.phase)) return;
    }
    liveEntry.forceCancelling = true;
    liveEntry.lateUpdates = true;
    const rawTermination = await liveEntry.connection.terminate({ confirmTimeoutMs: FORCE_TERMINATE_CONFIRM_MS });
    const termination = { ...rawTermination, stderr_summary: this.#stderrDiagnostic(liveEntry.connection) };
    if (termination.confirmed !== false) {
      this.#logCancelLifecycle("task_cancel_forced", taskId, turnId, profile?.profile_id ?? null);
      await this.#appendCancelDiagnostics(store, taskId, turnId, {
        outcome: "cancelled",
        forced_cancel: true,
        prompt_delivered: "unknown",
        reason: "cancel_grace_expired",
        grace_ms: graceMs,
        forced_termination: termination
      });
      try {
        await this.#transitionToTerminal({
          store,
          taskId,
          turnId,
          to: "cancelled",
          patch: {
            forced_cancel: true,
            prompt_delivered: "unknown",
            stop_reason: null,
            reason: "cancel_grace_expired"
          },
          entry: liveEntry,
          snapshot: this.#snapshotFromTermination(termination, liveEntry)
        });
      } catch (error) {
        this.#logFinalizeFailure(taskId, turnId, error);
      }
      await this.#dropConnection(taskId, liveEntry, { preserveProcessRecord: false });
    } else {
      this.#logCancelLifecycle("task_cancel_forced_unconfirmed", taskId, turnId, profile?.profile_id ?? null, ERROR_CODES.PROCESS_EXITED);
      const error = createError(
        ERROR_CODES.PROCESS_EXITED,
        "Failed to confirm termination of the owned agent process tree after the cancellation grace period.",
        {
          retryable: false,
          details: { phase: "cancel", reason: "forced_cancel_exit_unconfirmed", retry_safe: false, forced_termination: termination }
        }
      );
      await this.#appendCancelDiagnostics(store, taskId, turnId, {
        outcome: "unknown",
        forced_cancel: null,
        prompt_delivered: "unknown",
        reason: "forced_cancel_exit_unconfirmed",
        grace_ms: graceMs,
        forced_termination: termination
      });
      try {
        await this.#transitionToTerminal({
          store,
          taskId,
          turnId,
          to: "unknown",
          patch: { error, prompt_delivered: "unknown", reason: "forced_cancel_exit_unconfirmed" },
          entry: liveEntry,
          snapshot: this.#snapshotFromTermination(termination, liveEntry),
          preserveActiveChild: true
        });
      } catch (error) {
        this.#logFinalizeFailure(taskId, turnId, error);
      }
      await this.#dropConnection(taskId, liveEntry, { preserveProcessRecord: true });
    }
  }

  async #finalizeCancelUnknown(store, taskId, turnId, errorObject, { reason, graceMs, termination, entry = null, snapshot = null }) {
    const latest = store.getTurn(turnId);
    if (!latest || isTerminalTurnPhase(latest.phase)) return;
    await this.#appendCancelDiagnostics(store, taskId, turnId, {
      outcome: "unknown",
      forced_cancel: null,
      prompt_delivered: "unknown",
      reason,
      grace_ms: graceMs,
      forced_termination: termination
    });
    try {
      await this.#transitionToTerminal({
        store,
        taskId,
        turnId,
        to: "unknown",
        patch: {
          error: errorObject,
          prompt_delivered: "unknown",
          reason
        },
        entry,
        snapshot: snapshot ?? (entry ? this.#snapshotFromTermination(termination, entry) : null),
        preserveActiveChild: entry !== null
      });
    } catch (error) {
      this.#logFinalizeFailure(taskId, turnId, error);
    }
  }

  #normalizeCancelReason(reason, secrets) {
    if (typeof reason !== "string" || reason.trim() === "") return null;
    const redacted = redactText(reason, Array.isArray(secrets) ? secrets : [])
      .replace(/[\u0000-\u001f\u007f]+/g, " ")
      .trim();
    if (redacted === "") return null;
    return redacted.length > 256 ? redacted.slice(0, 256) : redacted;
  }

  async #appendCancelRequestedEvent(store, task, turnId, profile, reason, secrets) {
    try {
      await store.appendEvent({
        task_id: task.task_id,
        turn_id: turnId,
        type: "cancel_requested",
        payload: {
          task_id: task.task_id,
          turn_id: turnId,
          reason: this.#normalizeCancelReason(reason, secrets),
          cancel_grace_ms: Number.isInteger(profile?.cancel_grace_ms) ? profile.cancel_grace_ms : null,
          requested_at: task.cancel_requested_at ?? this.#nowIso()
        }
      });
    } catch (error) {
      this.#logEventAppendFailure(task.task_id, error);
    }
  }

  #stderrDiagnostic(connection) {
    if (!connection || typeof connection.stderrSummary !== "object" || !connection.stderrSummary) return null;
    const summary = connection.stderrSummary;
    const fullText = typeof summary.text === "string" ? summary.text : "";
    const text = fullText.length > CANCEL_DIAGNOSTIC_STDERR_MAX_CHARS
      ? fullText.slice(0, CANCEL_DIAGNOSTIC_STDERR_MAX_CHARS)
      : fullText;
    return {
      text,
      bytes: typeof summary.bytes === "number" ? summary.bytes : null,
      max_bytes: typeof summary.max_bytes === "number" ? summary.max_bytes : null,
      total_bytes: typeof summary.total_bytes === "number" ? summary.total_bytes : null,
      truncated: summary.truncated === true || text.length < fullText.length
    };
  }

  async #appendCancelDiagnostics(store, taskId, turnId, payload) {
    try {
      await store.appendEvent({
        task_id: taskId,
        turn_id: turnId,
        type: "cancel_diagnostics",
        payload: { task_id: taskId, turn_id: turnId, ...payload }
      });
    } catch (error) {
      this.#logEventAppendFailure(taskId, error);
    }
  }

  async #appendCancelDiagnosticsOnce(store, taskId, turnId, payload) {
    try {
      const exists = await store.taskHasEvent({
        task_id: taskId,
        type: "cancel_diagnostics",
        predicate: (existing) => isPlainObject(existing) && existing.turn_id === turnId && existing.reason === payload.reason
      });
      if (exists) return false;
    } catch {
      // Event lookup failure falls through to the bounded append path.
    }
    await this.#appendCancelDiagnostics(store, taskId, turnId, payload);
    return true;
  }

  #logCancelFailure(taskId, turnId, error) {
    if (typeof this.#logger?.warn !== "function") return;
    const code = isPlainObject(error) && typeof error.code === "string"
      ? error.code
      : (error instanceof Error && typeof error.code === "string" ? error.code : ERROR_CODES.INTERNAL_ERROR);
    this.#logger.warn("task_cancel_failed", { task_id: taskId, turn_id: turnId, error_code: code, count: 1 });
  }

  #readSettings(store) {
    try {
      const config = this.#loadConfig(store);
      return config.settings ?? DEFAULT_SETTINGS;
    } catch {
      return DEFAULT_SETTINGS;
    }
  }

  #secretsForTask(store, task) {
    try {
      const config = this.#loadConfig(store);
      const profile = config.profiles.find((entry) => entry.profile_id === task.agent_profile_id) ?? null;
      return profile ? collectProfileSecrets(profile, this.#env(), this.#platform()) : [];
    } catch {
      return [];
    }
  }

  #parseCursor(value) {
    const text = value === undefined || value === null ? "0" : String(value);
    if (!/^[0-9]+$/.test(text)) {
      throw new AcpError(createError(
        ERROR_CODES.INVALID_PARAMS,
        "cursor must be a decimal string.",
        { retryable: false, details: { reason: "invalid_cursor" } }
      ));
    }
    const parsed = Number(text);
    if (!Number.isSafeInteger(parsed)) {
      throw new AcpError(createError(
        ERROR_CODES.INVALID_PARAMS,
        "cursor is outside the supported integer range.",
        { retryable: false, details: { reason: "invalid_cursor" } }
      ));
    }
    return parsed;
  }

  async #readAllEvents(store, taskId) {
    const events = [];
    let after = 0;
    for (let pages = 0; pages < 1000; pages += 1) {
      const page = await store.listEvents(taskId, { after_cursor: after, limit: 500 });
      events.push(...page.events);
      if (!page.has_more || page.events.length === 0) break;
      if (page.next_cursor === after) break;
      after = page.next_cursor;
    }
    return events;
  }

  #connectionSnapshot(connection) {
    if (!connection) return null;
    let exitInfo = null;
    let stderr = null;
    try {
      exitInfo = connection.exitInfo ?? null;
    } catch {
      exitInfo = null;
    }
    try {
      stderr = connection.stderrSummary ?? null;
    } catch {
      stderr = null;
    }
    return {
      exit_code: Number.isInteger(exitInfo?.code) ? exitInfo.code : null,
      signal: typeof exitInfo?.signal === "string" ? exitInfo.signal : null,
      stderr_summary: stderr
    };
  }

  #snapshotFromTermination(termination, entry = null) {
    const base = entry ? this.#connectionSnapshot(entry.connection) : null;
    if (!isPlainObject(termination)) {
      return base ?? { exit_code: null, signal: null, stderr_summary: null };
    }
    return {
      exit_code: Number.isInteger(termination.exit_code) ? termination.exit_code : (base?.exit_code ?? null),
      signal: typeof termination.signal === "string" ? termination.signal : (base?.signal ?? null),
      stderr_summary: termination.stderr_summary ?? base?.stderr_summary ?? null
    };
  }

  async #waitPendingEventAppends(entry) {
    if (!entry || !entry.pendingEventAppends || entry.pendingEventAppends.size === 0) return;
    await Promise.allSettled([...entry.pendingEventAppends]);
  }

  #provisionalTerminalTurn(turn, to, patch, finalizedAt) {
    let promptDelivered = patch.prompt_delivered;
    if (to === "completed") promptDelivered = true;
    else if (to === "unknown") promptDelivered = "unknown";
    else if (promptDelivered === undefined) promptDelivered = turn.prompt_delivered;
    return {
      ...turn,
      phase: to,
      outcome: to,
      stop_reason: patch.stop_reason ?? null,
      prompt_delivered: promptDelivered,
      forced_cancel: patch.forced_cancel ?? null,
      reason: patch.reason ?? null,
      error: patch.error ?? null,
      finished_at: finalizedAt
    };
  }

  async #transitionToTerminal({ store, taskId, turnId, to, patch, entry = null, snapshot = null, secrets = null, preserveActiveChild = false }) {
    const task = store.getTask(taskId);
    const turn = store.getTurn(turnId);
    if (!task || !turn) {
      throw new AcpError(createError(
        ERROR_CODES.TASK_NOT_FOUND,
        "The task or turn for result finalization was not found.",
        { retryable: false, details: { task_id: taskId, turn_id: turnId } }
      ));
    }
    if (TURN_TERMINAL_PHASES.has(turn.phase)) {
      if (turn.phase !== to) {
        throw new AcpError(createError(
          ERROR_CODES.INTERNAL_ERROR,
          "The turn is already terminal with a different status.",
          { retryable: false, details: { task_id: taskId, turn_id: turnId, from: turn.phase, to } }
        ));
      }
      if (!preserveActiveChild) await this.#clearEntryActiveChild(store, taskId, entry);
      return this.#ensureResultForTurn(store, task, turn, { entry, snapshot, secrets });
    }
    const effectiveSecrets = secrets ?? entry?.secrets ?? this.#secretsForTask(store, task);
    const effectivePatch = isPlainObject(patch?.error)
      ? { ...patch, error: redactStructuredValue(patch.error, effectiveSecrets) }
      : patch;
    const finalizedAt = this.#nowIso();
    const provisionalTurn = this.#provisionalTerminalTurn(turn, to, effectivePatch, finalizedAt);
    await this.#waitPendingEventAppends(entry);
    const events = await this.#readAllEvents(store, taskId);
    const effectiveSnapshot = snapshot ?? (entry ? this.#connectionSnapshot(entry.connection) : null);
    const result = assembleTurnResult({
      task,
      turn: provisionalTurn,
      events,
      snapshot: effectiveSnapshot,
      secrets: effectiveSecrets,
      finalizedAt
    });
    const transitioned = await store.transitionTurn(
      { task_id: taskId, turn_id: turnId, to, patch: effectivePatch },
      preserveActiveChild ? { result, preserveActiveChild: true } : { result }
    );
    if (!preserveActiveChild) await this.#clearEntryActiveChild(store, taskId, entry);
    return transitioned;
  }

  #isResultCompatible(task, turn, result) {
    if (!result || typeof result !== "object") return false;
    if (result.task_id !== undefined && result.task_id !== task.task_id) return false;
    if (result.turn_id !== undefined && result.turn_id !== turn.turn_id) return false;
    if (result.status !== turn.phase) return false;
    if (result.prompt_delivered !== undefined && result.prompt_delivered !== turn.prompt_delivered) return false;
    if (result.forced_cancel !== undefined && (result.forced_cancel ?? null) !== (turn.forced_cancel ?? null)) return false;
    if (result.stop_reason !== undefined && (result.stop_reason ?? null) !== (turn.stop_reason ?? null)) return false;
    return true;
  }

  async #ensureResultForTurn(store, task, turn, { entry = null, snapshot = null, secrets = null } = {}) {
    const existing = store.readTurnResult(turn.turn_id);
    if (existing && this.#isResultCompatible(task, turn, existing)) return { task, turn, result: existing, persisted: true };
    if (!TURN_TERMINAL_PHASES.has(turn.phase)) return { task, turn, result: null, persisted: false };
    const finalizedAt = typeof turn.finished_at === "string" ? turn.finished_at : this.#nowIso();
    await this.#waitPendingEventAppends(entry);
    const events = await this.#readAllEvents(store, task.task_id);
    const effectiveSnapshot = snapshot ?? (entry ? this.#connectionSnapshot(entry.connection) : null);
    const effectiveSecrets = secrets ?? entry?.secrets ?? this.#secretsForTask(store, task);
    const result = assembleTurnResult({
      task,
      turn,
      events,
      snapshot: effectiveSnapshot,
      secrets: effectiveSecrets,
      finalizedAt
    });
    if (existing) {
      // A conflicting result file is preserved for inspection by recovery; never expose it as this turn's result.
      return { task, turn, result, persisted: false };
    }
    const stored = await store.ensureTurnResult({
      task_id: task.task_id,
      turn_id: turn.turn_id,
      result
    });
    return { task, turn, result: stored, persisted: true };
  }

  async #backfillTerminalResults(store) {
    for (const task of store.listTasks()) {
      const turns = store.listTurns(task.task_id);
      for (const turn of turns) {
        if (!TURN_TERMINAL_PHASES.has(turn.phase)) continue;
        try {
          await this.#ensureResultForTurn(store, task, turn);
        } catch (error) {
          if (typeof this.#logger?.warn === "function") {
            this.#logger.warn("turn_result_backfill_failed", {
              task_id: task.task_id,
              turn_id: turn.turn_id,
              error_code: isPlainObject(error) && typeof error.code === "string" ? error.code : ERROR_CODES.INTERNAL_ERROR,
              count: 1
            });
          }
        }
      }
    }
  }

  async getResult(args) {
    this.#assertAcceptingWork();
    const store = await this.#ensureStore();
    this.#assertAcceptingWork();
    const task = this.#requireTaskForRead(store, args);
    const settings = this.#readSettings(store);
    const maxAllowed = Math.min(settings.result_page_max_chars ?? DEFAULT_SETTINGS.result_page_max_chars, 60000);
    const defaultChars = Math.min(settings.result_page_default_chars ?? DEFAULT_SETTINGS.result_page_default_chars, maxAllowed);
    const maxChars = args.max_chars ?? defaultChars;
    if (!Number.isInteger(maxChars) || maxChars < 1 || maxChars > maxAllowed) {
      throw new AcpError(createError(
        ERROR_CODES.INVALID_PARAMS,
        "max_chars is outside the configured result page bound.",
        { retryable: false, details: { max_chars: maxChars, max_allowed: maxAllowed } }
      ));
    }
    const cursor = this.#parseCursor(args.cursor);
    let turn = null;
    if (args.turn_id !== undefined) {
      turn = store.getTurn(args.turn_id);
      if (!turn) {
        throw new AcpError(createError(
          ERROR_CODES.TASK_NOT_FOUND,
          "The requested turn was not found.",
          { retryable: false, details: { task_id: task.task_id, turn_id: args.turn_id } }
        ));
      }
      if (turn.task_id !== task.task_id) {
        throw new AcpError(createError(
          ERROR_CODES.TASK_MAPPING_MISMATCH,
          "The requested turn does not belong to the supplied conductor task.",
          { retryable: false, details: { task_id: task.task_id, turn_id: args.turn_id } }
        ));
      }
    } else {
      const turns = store.listTurns(task.task_id);
      for (let index = turns.length - 1; index >= 0; index -= 1) {
        if (TURN_TERMINAL_PHASES.has(turns[index].phase)) {
          turn = turns[index];
          break;
        }
      }
      if (!turn) turn = store.getTurn(task.current_turn_id);
    }
    if (!turn || !TURN_TERMINAL_PHASES.has(turn.phase)) {
      const current = turn ?? store.getTurn(task.current_turn_id);
      return {
        ok: true,
        final: false,
        task_id: task.task_id,
        turn_id: current?.turn_id ?? null,
        status: task.status,
        turn_phase: current?.phase ?? null,
        outcome: null,
        stop_reason: current?.stop_reason ?? null,
        output_text: "",
        output_chars: 0,
        output_truncated: false,
        tool_calls: [],
        tool_calls_truncated: false,
        usage: null,
        duration_ms: null,
        started_at: current?.started_at ?? null,
        finished_at: null,
        finalized_at: null,
        prompt_delivered: current?.prompt_delivered ?? task.prompt_delivered ?? null,
        forced_cancel: null,
        reason: current?.reason ?? null,
        cursor: String(cursor),
        next_cursor: String(cursor),
        has_more: false,
        diagnostics: null,
        error: null
      };
    }
    const ensured = await this.#ensureResultForTurn(store, task, turn);
    const result = ensured.result;
    if (!result) {
      throw new AcpError(createError(
        ERROR_CODES.RESULT_NOT_READY,
        "The turn result is not finalized.",
        { retryable: true, details: { task_id: task.task_id, turn_id: turn.turn_id } }
      ));
    }
    const output = typeof result.output_text === "string" ? result.output_text : "";
    const chars = Array.from(output);
    const start = Math.min(cursor, chars.length);
    const end = Math.min(start + maxChars, chars.length);
    return {
      ok: true,
      final: true,
      task_id: task.task_id,
      turn_id: turn.turn_id,
      status: result.status,
      outcome: result.outcome ?? result.status,
      stop_reason: result.stop_reason ?? null,
      output_text: chars.slice(start, end).join(""),
      output_chars: chars.length,
      output_truncated: result.output_truncated === true,
      tool_calls: Array.isArray(result.tool_calls) ? result.tool_calls : [],
      tool_calls_truncated: result.tool_calls_truncated === true,
      usage: result.usage ?? null,
      duration_ms: result.duration_ms ?? null,
      started_at: result.started_at ?? turn.started_at ?? null,
      finished_at: result.finished_at ?? turn.finished_at ?? null,
      finalized_at: result.finalized_at ?? null,
      prompt_delivered: result.prompt_delivered ?? turn.prompt_delivered,
      forced_cancel: result.forced_cancel ?? null,
      reason: result.reason ?? null,
      cursor: String(cursor),
      next_cursor: String(end),
      has_more: end < chars.length,
      diagnostics: result.diagnostics ?? null,
      error: result.error ?? null
    };
  }

  async getTranscript(args) {
    this.#assertAcceptingWork();
    const store = await this.#ensureStore();
    this.#assertAcceptingWork();
    const task = this.#requireTaskForRead(store, args);
    const settings = this.#readSettings(store);
    const maxLimit = Math.min(settings.transcript_page_max ?? DEFAULT_SETTINGS.transcript_page_max ?? 500, 500);
    const defaultLimit = Math.min(settings.transcript_page_default ?? DEFAULT_SETTINGS.transcript_page_default ?? 100, maxLimit);
    const limit = args.limit ?? defaultLimit;
    if (!Number.isInteger(limit) || limit < 1 || limit > maxLimit) {
      throw new AcpError(createError(
        ERROR_CODES.INVALID_PARAMS,
        "limit is outside the configured transcript page bound.",
        { retryable: false, details: { limit, max_allowed: maxLimit } }
      ));
    }
    const cursor = this.#parseCursor(args.cursor);
    let targetTurn = null;
    if (args.turn_id !== undefined) {
      targetTurn = store.getTurn(args.turn_id);
      if (!targetTurn) {
        throw new AcpError(createError(
          ERROR_CODES.TASK_NOT_FOUND,
          "The requested turn was not found.",
          { retryable: false, details: { task_id: task.task_id, turn_id: args.turn_id } }
        ));
      }
      if (targetTurn.task_id !== task.task_id) {
        throw new AcpError(createError(
          ERROR_CODES.TASK_MAPPING_MISMATCH,
          "The requested turn does not belong to the supplied conductor task.",
          { retryable: false, details: { task_id: task.task_id, turn_id: args.turn_id } }
        ));
      }
    }
    const secrets = this.#secretsForTask(store, task);
    let events = [];
    let hasMore = false;
    let meta = {
      earliest_cursor: task.earliest_available_seq ?? 1,
      trimmed_before: false,
      gap: false
    };
    if (!targetTurn) {
      const page = await store.listEvents(task.task_id, { after_cursor: cursor, limit });
      events = page.events;
      hasMore = page.has_more;
      meta = {
        earliest_cursor: page.earliest_cursor,
        trimmed_before: page.trimmed_before,
        gap: page.gap
      };
    } else {
      let scanAfter = cursor;
      let first = true;
      for (let pages = 0; pages < 1000; pages += 1) {
        const page = await store.listEvents(task.task_id, { after_cursor: scanAfter, limit: 500 });
        if (first) {
          meta = {
            earliest_cursor: page.earliest_cursor,
            trimmed_before: page.trimmed_before,
            gap: page.gap
          };
          first = false;
        }
        for (const event of page.events) {
          if (event.turn_id !== targetTurn.turn_id) continue;
          if (events.length < limit) events.push(event);
          else {
            hasMore = true;
            break;
          }
        }
        if (hasMore || !page.has_more || page.events.length === 0) break;
        if (page.next_cursor === scanAfter) break;
        scanAfter = page.next_cursor;
      }
    }
    const items = events.map((event) => buildTranscriptItem(event, { secrets }));
    const nextCursor = items.length > 0 ? items[items.length - 1].seq : cursor;
    let prompt = null;
    if (targetTurn) {
      try {
        prompt = buildTranscriptPrompt(store.readTurnRequest(targetTurn.turn_id), { secrets });
      } catch {
        prompt = null;
      }
    }
    return {
      ok: true,
      task_id: task.task_id,
      turn_id: targetTurn?.turn_id ?? null,
      items,
      prompt,
      cursor: String(cursor),
      next_cursor: String(nextCursor),
      has_more: hasMore,
      earliest_cursor: meta.earliest_cursor,
      trimmed_before: meta.trimmed_before,
      gap: meta.gap
    };
  }

  async #runTool(toolName, rawArgs, fn) {
    if (this.#closeRequested) {
      return { ok: false, error: mapToolError(this.#runtimeClosingError()) };
    }
    const validation = validateToolInput(toolName, rawArgs);
    if (!validation.ok) return { ok: false, error: validation.error };
    const work = Promise.resolve().then(() => fn(validation.value));
    this.#inFlight.add(work);
    try {
      return await work;
    } catch (error) {
      return { ok: false, error: mapToolError(error) };
    } finally {
      this.#inFlight.delete(work);
    }
  }

  #env() {
    return this.#options.env ?? process.env;
  }

  #platform() {
    return this.#options.platform ?? process.platform;
  }

  #nowIso() {
    return typeof this.#options.now === "function" ? this.#options.now() : new Date().toISOString();
  }

  #requireTaskForRead(store, args) {
    const task = store.getTask(args.task_id);
    if (!task) {
      throw new AcpError(createError(
        ERROR_CODES.TASK_NOT_FOUND,
        `Conductor task ${args.task_id} was not found.`,
        { retryable: false, details: { task_id: args.task_id } }
      ));
    }
    if (args.bunny_item_id !== undefined && task.bunny_item_id !== args.bunny_item_id) {
      throw new AcpError(createError(
        ERROR_CODES.TASK_MAPPING_MISMATCH,
        "The bunny_item_id does not match the persisted task mapping.",
        { retryable: false, details: { task_id: task.task_id } }
      ));
    }
    if (args.bunny_task_id !== undefined && task.bunny_task_id !== args.bunny_task_id) {
      throw new AcpError(createError(
        ERROR_CODES.TASK_MAPPING_MISMATCH,
        "The bunny_task_id does not match the persisted task mapping.",
        { retryable: false, details: { task_id: task.task_id } }
      ));
    }
    return task;
  }

  #statusSummary(store, task) {
    const current = task.current_turn_id ? store.getTurn(task.current_turn_id) : null;
    const binding = store.getBinding(task.task_id);
    const lastError = task.last_error && typeof task.last_error === "object"
      ? {
          code: task.last_error.code,
          message: task.last_error.message,
          retryable: task.last_error.retryable === true
        }
      : null;
    let blockingReason = null;
    if (task.status === "failed") blockingReason = lastError?.code ?? current?.reason ?? "failed";
    else if (task.status === "unknown") blockingReason = lastError?.code ?? current?.reason ?? "unknown";
    else if (task.status === "interrupted") blockingReason = lastError?.code ?? current?.reason ?? "interrupted";
    const currentTurn = current
      ? {
          turn_id: current.turn_id,
          seq: current.seq,
          phase: current.phase,
          stop_reason: current.stop_reason,
          prompt_delivered: current.prompt_delivered,
          outcome: current.outcome ?? null,
          forced_cancel: current.forced_cancel ?? null,
          reason: current.reason ?? null,
          started_at: current.started_at,
          finished_at: current.finished_at,
          error: current.error && typeof current.error === "object"
            ? {
                code: current.error.code,
                message: current.error.message,
                retryable: current.error.retryable === true
              }
            : null
        }
      : null;
    return {
      task_id: task.task_id,
      bunny_item_id: task.bunny_item_id,
      bunny_task_id: task.bunny_task_id,
      agent_profile_id: task.agent_profile_id,
      cwd: task.cwd,
      status: task.status,
      prompt_delivered: task.prompt_delivered,
      current_turn: currentTurn,
      external_session_id: binding?.external_session_id ?? current?.external_session_id ?? null,
      last_event_seq: task.last_event_seq ?? 0,
      earliest_cursor: task.earliest_available_seq ?? 1,
      last_event_at: task.last_event_at ?? null,
      last_error: lastError,
      blocking_reason: blockingReason,
      cancel_requested_at: task.cancel_requested_at ?? null,
      superseded_by_task_id: task.superseded_by_task_id ?? null,
      created_at: task.created_at,
      updated_at: task.updated_at
    };
  }

  #notifyTaskChange(taskId) {
    if (taskId === null || taskId === undefined) {
      for (const set of this.#waiters.values()) {
        for (const wake of [...set]) wake();
      }
      return;
    }
    const set = this.#waiters.get(taskId);
    if (!set) return;
    for (const wake of [...set]) wake();
  }

  #wakeAllWaiters() {
    this.#notifyTaskChange(null);
  }

  #awaitChange(taskId, timeoutMs) {
    if (timeoutMs <= 0) return Promise.resolve(false);
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const wake = () => finish(true);
      const finish = (changed) => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        const set = this.#waiters.get(taskId);
        if (set) {
          set.delete(wake);
          if (set.size === 0) this.#waiters.delete(taskId);
        }
        resolve(changed);
      };
      const set = this.#waiters.get(taskId) ?? new Set();
      set.add(wake);
      this.#waiters.set(taskId, set);
      timer = setTimeout(() => finish(false), timeoutMs);
    });
  }

  #loadConfig(store) {
    if (this.#options.config !== undefined) {
      const validation = validateConfig(this.#options.config);
      if (!validation.ok) {
        throw new AcpError(createError(
          ERROR_CODES.INVALID_PARAMS,
          `Agent profile configuration is invalid: ${formatConfigErrors(validation.errors)}`,
          { retryable: false, details: { reason: "config_invalid", errors: validation.errors } }
        ));
      }
      return validation.config;
    }
    const configPath = this.#options.configPath ?? store.paths.config;
    const loaded = loadConfigFile(configPath);
    if (!loaded.ok) {
      const missing = loaded.errors.some((entry) => /Cannot read config file/.test(entry.message));
      throw new AcpError(createError(
        ERROR_CODES.INVALID_PARAMS,
        `Agent profile configuration cannot be loaded: ${formatConfigErrors(loaded.errors)}`,
        { retryable: false, details: { reason: missing ? "config_missing" : "config_invalid", errors: loaded.errors } }
      ));
    }
    return loaded.config;
  }

  async #applyConfigSettings(store, config) {
    const desired = {
      max_event_bytes: config.settings.max_event_bytes,
      max_events_per_task: config.settings.max_events_per_task
    };
    const current = store.getRetentionPolicy();
    if (current.max_event_bytes === desired.max_event_bytes && current.max_events_per_task === desired.max_events_per_task) {
      return;
    }
    try {
      await store.setRetentionPolicy(desired);
    } catch (error) {
      throw new AcpError(createError(
        ERROR_CODES.INVALID_PARAMS,
        "Agent profile configuration settings are invalid for the store.",
        {
          retryable: false,
          details: {
            reason: "config_invalid",
            errors: [{ path: "$.settings", message: error instanceof Error ? error.message : "settings rejected by store" }]
          }
        }
      ));
    }
  }

  #findProfile(config, profileId) {
    const profile = config.profiles.find((entry) => entry.profile_id === profileId) ?? null;
    if (!profile) {
      throw new AcpError(createError(
        ERROR_CODES.PROFILE_NOT_FOUND,
        `Agent profile ${profileId} was not found in the configuration.`,
        { retryable: false, details: { agent_profile_id: profileId } }
      ));
    }
    return profile;
  }

  #prepareProfileLaunch(profile, cwd) {
    const launch = prepareLaunchPlan(profile, {
      cwd,
      env: this.#env(),
      platform: this.#platform()
    });
    if (!launch.ok) throw new AcpError(launch.error);
    return launch.plan;
  }

  async createTask(args) {
    const prompt = normalizePrompt(args.prompt);
    this.#assertAcceptingWork();
    const store = await this.#ensureStore();
    this.#assertAcceptingWork();
    const config = this.#loadConfig(store);
    await this.#applyConfigSettings(store, config);
    const profile = this.#findProfile(config, args.agent_profile_id);
    const plan = this.#prepareProfileLaunch(profile, args.cwd);
    const secrets = collectProfileSecrets(profile, this.#env(), this.#platform());
    const digest = computePromptDigest(prompt);
    const promptSummary = buildPromptSummary(prompt, { secrets });
    const requestFingerprint = computeRequestFingerprint({
      agent_profile_id: profile.profile_id,
      cwd: plan.cwd,
      prompt_sha256: digest.prompt_sha256
    });
    this.#assertAcceptingWork();
    const created = await store.createTask({
      bunny_item_id: args.bunny_item_id,
      bunny_task_id: args.bunny_task_id,
      agent_profile_id: profile.profile_id,
      cwd: plan.cwd,
      idempotency_key: args.idempotency_key,
      request_fingerprint: requestFingerprint,
      prompt_sha256: digest.prompt_sha256,
      prompt_bytes: digest.prompt_bytes,
      prompt_summary: promptSummary
    }, { maxConcurrentTurns: profile.max_concurrent_turns });
    if (created.reused) return this.#createReusedPayload(store, created);
    const { task, turn } = created;
    try {
      this.#assertAcceptingWork();
      await store.transitionTask({ task_id: task.task_id, to: "starting" });
    } catch (error) {
      const structured = error instanceof StoreError ? toAcpError(mapToolError(error)) : toAcpError(error);
      const converged = await this.#failPreparedTurn(store, task.task_id, turn.turn_id, structured);
      const latestTask = store.getTask(task.task_id);
      const latestTurn = store.getTurn(turn.turn_id);
      throw this.#withTurnDetails(structured, {
        task_id: task.task_id,
        turn_id: turn.turn_id,
        status: converged ? "failed" : (latestTask?.status ?? "created"),
        prompt_delivered: converged ? false : (latestTurn?.prompt_delivered ?? latestTask?.prompt_delivered ?? false)
      });
    }
    const dispatched = await this.#prepareAndDispatch({
      store,
      task,
      turn,
      profile,
      plan,
      prompt,
      digest,
      secrets,
      action: "create",
      binding: null
    });
    const payload = {
      ok: true,
      task_id: task.task_id,
      external_session_id: dispatched.external_session_id,
      turn_id: turn.turn_id,
      status: dispatched.task.status,
      prompt_delivered: dispatched.task.prompt_delivered,
      reused: false,
      reattempt: created.reattempt === true
    };
    if (created.previous_task_id) payload.previous_task_id = created.previous_task_id;
    return payload;
  }

  #createReusedPayload(store, created) {
    const { task, turn } = created;
    const binding = store.getBinding(task.task_id);
    return {
      ok: true,
      task_id: task.task_id,
      external_session_id: binding?.external_session_id ?? turn?.external_session_id ?? null,
      turn_id: turn?.turn_id ?? task.current_turn_id ?? null,
      status: task.status,
      prompt_delivered: task.prompt_delivered,
      reused: true,
      reattempt: false,
      previous_task_id: null
    };
  }

  async followUp(args) {
    const prompt = normalizePrompt(args.prompt);
    this.#assertAcceptingWork();
    const store = await this.#ensureStore();
    this.#assertAcceptingWork();
    const taskSnapshot = store.getTask(args.task_id);
    if (!taskSnapshot) {
      throw new AcpError(createError(
        ERROR_CODES.TASK_NOT_FOUND,
        `Conductor task ${args.task_id} was not found.`,
        { retryable: false, details: { task_id: args.task_id } }
      ));
    }
    const config = this.#loadConfig(store);
    await this.#applyConfigSettings(store, config);
    const profile = this.#findProfile(config, taskSnapshot.agent_profile_id);
    const secrets = collectProfileSecrets(profile, this.#env(), this.#platform());
    const digest = computePromptDigest(prompt);
    const promptSummary = buildPromptSummary(prompt, { secrets });
    this.#assertAcceptingWork();
    const followed = await store.followUp({
      task_id: args.task_id,
      idempotency_key: args.idempotency_key,
      prompt_sha256: digest.prompt_sha256,
      prompt_bytes: digest.prompt_bytes,
      prompt_summary: promptSummary,
      bunny_item_id: args.bunny_item_id,
      bunny_task_id: args.bunny_task_id
    }, { maxConcurrentTurns: profile.max_concurrent_turns });
    if (followed.reused) return this.#followUpReusedPayload(store, followed);
    const { task, turn } = followed;
    const binding = store.getBinding(task.task_id);
    let plan;
    try {
      this.#assertAcceptingWork();
      plan = this.#prepareProfileLaunch(profile, binding?.cwd ?? task.cwd);
    } catch (error) {
      const structured = toAcpError(error);
      const existingEntry = this.#connections.get(task.task_id);
      if (existingEntry) await this.#dropConnection(task.task_id, existingEntry);
      const preserveActiveChild = store.getTask(task.task_id)?.active_child != null;
      await this.#failPreparedTurn(store, task.task_id, turn.turn_id, structured, { preserveActiveChild });
      throw this.#withTurnDetails(structured, {
        task_id: task.task_id,
        turn_id: turn.turn_id,
        status: "failed",
        prompt_delivered: false
      });
    }
    const dispatched = await this.#prepareAndDispatch({
      store,
      task,
      turn,
      profile,
      plan,
      prompt,
      digest,
      secrets,
      action: "follow_up",
      binding
    });
    return {
      ok: true,
      task_id: task.task_id,
      external_session_id: dispatched.external_session_id,
      turn_id: turn.turn_id,
      status: dispatched.task.status,
      prompt_delivered: dispatched.task.prompt_delivered,
      reused: false
    };
  }

  #followUpReusedPayload(store, followed) {
    const { task, turn } = followed;
    const binding = store.getBinding(task.task_id);
    return {
      ok: true,
      task_id: task.task_id,
      external_session_id: binding?.external_session_id ?? turn?.external_session_id ?? null,
      turn_id: turn.turn_id,
      status: task.status,
      prompt_delivered: task.prompt_delivered,
      reused: true
    };
  }

  async #captureChildStartTime(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return null;
    const capture = typeof this.#options.processStartTimeAsync === "function"
      ? this.#options.processStartTimeAsync
      : getProcessStartTimeAsync;
    let startedAt = null;
    try {
      startedAt = await capture(pid, {
        platform: this.#platform(),
        timeoutMs: 1500
      });
    } catch {
      startedAt = null;
    }
    if (typeof startedAt !== "string" || !Number.isFinite(Date.parse(startedAt))) {
      try {
        const fallback = this.#processProbe.getStartTime(pid);
        startedAt = typeof fallback === "string" && Number.isFinite(Date.parse(fallback)) ? fallback : null;
      } catch {
        startedAt = null;
      }
    }
    return startedAt;
  }

  async #ensureEntryActiveChild(store, taskId, entry, { allowDropped = false } = {}) {
    if (!store || !entry) return;
    if (!allowDropped && entry.dropped) return;
    if (!entry.childInfo) {
      const pid = entry.connection?.pid;
      if (!Number.isInteger(pid) || pid <= 0) return;
      const startedAt = await this.#captureChildStartTime(pid);
      if (!allowDropped && entry.dropped) return;
      if (typeof startedAt !== "string" || !Number.isFinite(Date.parse(startedAt))) {
        throw new AcpError(createError(
          ERROR_CODES.SPAWN_FAILED,
          "Failed to capture the external agent process start time for crash recovery.",
          {
            retryable: false,
            details: {
              phase: "spawn",
              reason: "process_identity_unavailable",
              profile_id: entry.profileId ?? null
            }
          }
        ));
      }
      entry.childInfo = {
        pid,
        started_at: startedAt,
        command: entry.launchCommand ?? entry.profileId ?? "unknown"
      };
    }
    if (!allowDropped && entry.dropped) return;
    if (entry.activeChildRegistered === true) return;
    store.registerActiveChild(taskId, entry.childInfo);
    entry.activeChildRegistered = true;
  }

  async #clearEntryActiveChild(store, taskId, entry) {
    if (!entry) return;
    const wasRegistered = entry.activeChildRegistered === true;
    entry.activeChildRegistered = false;
    const pid = entry.childInfo?.pid ?? (Number.isInteger(entry.connection?.pid) ? entry.connection.pid : null);
    if (!store || !wasRegistered || !Number.isInteger(pid)) return;
    try {
      store.clearActiveChild(taskId, { pid });
    } catch (error) {
      this.#logActiveChildFailure(taskId, error);
    }
  }

  #logActiveChildFailure(taskId, error) {
    if (typeof this.#logger?.warn !== "function") return;
    const code = isPlainObject(error) && typeof error.code === "string"
      ? error.code
      : (error instanceof Error && typeof error.code === "string" ? error.code : ERROR_CODES.INTERNAL_ERROR);
    this.#logger.warn("active_child_update_failed", {
      task_id: taskId ?? null,
      error_code: code,
      count: 1
    });
  }

  #recordPremarkedToolCalls(taskId, entry, toolCallIds) {
    const store = this.#store;
    if (!store) return;
    const late = entry?.lateUpdates === true || entry?.responseSettled === true;
    let turnId = null;
    if (!late) {
      try {
        turnId = store.getTask(taskId)?.current_turn_id ?? null;
      } catch {
        turnId = null;
      }
    }
    for (const toolCallId of toolCallIds) {
      if (typeof toolCallId !== "string" || toolCallId.length === 0) continue;
      const task = Promise.resolve().then(() => store.appendEvent({
        task_id: taskId,
        turn_id: late ? null : turnId,
        type: "tool_call_update",
        payload: { toolCallId, status: "cancelled", premarked: true },
        late
      })).catch((error) => {
        this.#logEventAppendFailure(taskId, error);
        return null;
      }).finally(() => {
        entry?.pendingEventAppends?.delete(task);
        this.#background.delete(task);
      });
      entry?.pendingEventAppends?.add(task);
      this.#background.add(task);
    }
  }

  #liveEntry(taskId, sessionId) {
    const entry = this.#connections.get(taskId) ?? null;
    if (!entry) return null;
    if (!entry.connection.alive || !entry.adapter || !entry.adapter.getSession(sessionId)) {
      this.#connections.delete(taskId);
      if (entry.permissions) {
        try {
          entry.permissions.dispose();
        } catch {
          // Permission cleanup is best effort when the connection is already dead.
        }
      }
      void this.#closeConnectionQuietly(entry.connection);
      void this.#clearEntryActiveChild(entry.store ?? this.#store, taskId, entry);
      if (typeof entry.exitUnsubscribe === "function") {
        try {
          entry.exitUnsubscribe();
        } catch {
          // Listener cleanup is best effort.
        }
      }
      return null;
    }
    return entry;
  }

  async #launchEntry(taskId, profile, plan, setupTimeoutMs, deadline, store, secrets) {
    this.#assertAcceptingWork();
    let connection = null;
    let entry = null;
    let permissions;
    try {
      permissions = new PermissionController({
        profile,
        taskId,
        platform: this.#platform(),
        secrets,
        now: () => this.#nowIso(),
        logger: this.#logger,
        isKnownSession: (sessionId) => {
          try {
            return Boolean(entry && entry.adapter && entry.adapter.getSession(sessionId));
          } catch {
            return false;
          }
        },
        hasRecordedUnsupported: (method) => store.taskHasEvent({
          task_id: taskId,
          type: "unsupported_client_request",
          predicate: (payload) => isPlainObject(payload) && payload.method === method
        }),
        isConnectionAlive: () => Boolean(connection && connection.alive && connection.processAlive),
        resolveTurnId: () => {
          try {
            return store.getTask(taskId)?.current_turn_id ?? null;
          } catch {
            return null;
          }
        },
        auditSink: async (record) => {
          await store.appendEvent({
            task_id: record.task_id ?? taskId,
            turn_id: record.turn_id ?? null,
            type: record.type,
            payload: record.payload ?? {}
          });
        },
        reportIssue: (type, detail, options) => {
          if (connection) connection.reportProtocolIssue(type, detail, options);
        }
      });
    } catch (error) {
      throw toAcpError(error);
    }
    try {
      connection = new AcpConnection({
        profile,
        cwd: plan.cwd,
        env: this.#env(),
        platform: this.#platform(),
        logger: this.#logger,
        requestTimeoutMs: setupTimeoutMs,
        ...(this.#options.spawnImpl !== undefined ? { spawnImpl: this.#options.spawnImpl } : {}),
        ...(this.#options.stderrLimitBytes !== undefined ? { stderrLimitBytes: this.#options.stderrLimitBytes } : {})
      });
    } catch (error) {
      throw toAcpError(error);
    }
    entry = {
      taskId,
      profileId: profile.profile_id,
      connection,
      adapter: null,
      permissions,
      sessionId: null,
      exitUnsubscribe: null,
      secrets: Array.isArray(secrets) ? [...secrets] : [],
      lateUpdates: false,
      responseSettled: false,
      forceCancelling: false,
      cancelTurnId: null,
      activeTurnId: null,
      turnWatchDone: null,
      dispatchTurnId: null,
      dispatchDeadline: null,
      setupTimeoutMs: setupTimeoutMs,
      dropped: false,
      dropPromise: null,
      pendingEventAppends: new Set(),
      store,
      launchCommand: typeof plan?.command === "string" ? plan.command : null,
      childInfo: null,
      activeChildRegistered: false,
      activeChildCaptureMs: 0
    };
    this.#connections.set(taskId, entry);
    entry.exitUnsubscribe = connection.onExit(() => {
      if (this.#connections.get(taskId) === entry) this.#connections.delete(taskId);
      void this.#clearEntryActiveChild(entry.store ?? this.#store, taskId, entry);
      if (entry.permissions) {
        try {
          entry.permissions.dispose();
        } catch {
          // Permission cleanup must not throw from an exit listener.
        }
      }
    });
    let initializeDeadline = deadline;
    try {
      const captureStartedAt = Date.now();
      await this.#ensureEntryActiveChild(store, taskId, entry);
      entry.activeChildCaptureMs = Math.max(0, Date.now() - captureStartedAt);
      // Process-identity capture happens before initialize but must not consume the setup budget.
      initializeDeadline = deadline + entry.activeChildCaptureMs;
      entry.adapter = createProtocolAdapter(ACP_PROTOCOL_VERSION, connection, {
        initializeTimeoutMs: setupTimeoutMs,
        sessionSetupTimeoutMs: setupTimeoutMs,
        onAgentRequest: (method, params, context) => permissions.handleAgentRequest(method, params, context),
        onSessionUpdate: (sessionId, update, meta) => {
          permissions.observeSessionUpdate(sessionId, update, meta);
          this.#recordSessionUpdate(taskId, entry, {
            sessionId,
            update,
            replay: meta?.replay === true
          });
        },
        onSessionCancel: (sessionId) => {
          permissions.cancelSessionPermissions(sessionId, "session_cancel");
          const premarked = permissions.markUnfinishedToolCallsCancelled(sessionId);
          if (premarked.length > 0) {
            this.#recordPremarkedToolCalls(taskId, entry, premarked);
          }
        },
        onCancelRequest: (params) => permissions.cancelPendingByRequestId(params?.requestId, "cancel_request")
      });
      await this.#withinDeadline(() => entry.adapter.initialize(), initializeDeadline, "initialize", setupTimeoutMs);
    } catch (error) {
      const mapped = this.#mapPreparationError(error, "initialize");
      await this.#dropConnection(taskId, entry);
      const snapshot = this.#connectionSnapshot(entry.connection);
      if (snapshot) this.#errorSnapshots.set(mapped, snapshot);
      throw mapped;
    }
    return entry;
  }

  #mapPreparationError(error, phase) {
    const acp = toAcpError(error);
    const details = isPlainObject(acp.details) ? acp.details : {};
    if (phase === "session_new") {
      if (
        acp.code === ERROR_CODES.AUTH_REQUIRED ||
        acp.code === ERROR_CODES.REQUEST_TIMEOUT ||
        acp.code === ERROR_CODES.CWD_NOT_ALLOWED ||
        acp.code === ERROR_CODES.INVALID_PARAMS ||
        acp.code === ERROR_CODES.PROTOCOL_VERSION_UNSUPPORTED
      ) {
        return acp;
      }
      if (
        acp.code === ERROR_CODES.AGENT_ERROR ||
        acp.code === ERROR_CODES.PROTOCOL_ERROR ||
        acp.code === ERROR_CODES.PROCESS_EXITED ||
        acp.code === ERROR_CODES.SESSION_SETUP_FAILED
      ) {
        return new AcpError(createError(
          ERROR_CODES.SESSION_SETUP_FAILED,
          "Failed to establish the external ACP session.",
          {
            retryable: false,
            details: {
              phase: "session_new",
              cause_code: acp.code,
              jsonrpc_code: Number.isInteger(details.jsonrpc_code) ? details.jsonrpc_code : null,
              agent_message: typeof details.agent_message === "string" ? details.agent_message : null,
              reason: typeof details.reason === "string" ? details.reason : null
            }
          }
        ));
      }
      return acp;
    }
    if (phase === "session_resume" || phase === "session_load") {
      if (
        acp.code === ERROR_CODES.AUTH_REQUIRED ||
        acp.code === ERROR_CODES.REQUEST_TIMEOUT ||
        acp.code === ERROR_CODES.CWD_NOT_ALLOWED ||
        acp.code === ERROR_CODES.INVALID_PARAMS ||
        acp.code === ERROR_CODES.PROTOCOL_VERSION_UNSUPPORTED ||
        acp.code === ERROR_CODES.SESSION_UNRESUMABLE
      ) {
        return acp;
      }
      return new AcpError(createError(
        ERROR_CODES.SESSION_UNRESUMABLE,
        "Failed to restore the external session.",
        {
          retryable: false,
          details: {
            phase: typeof details.phase === "string" ? details.phase : phase,
            reason: "restore_failed",
            capability: typeof details.capability === "string" ? details.capability : null,
            cause_code: acp.code,
            jsonrpc_code: Number.isInteger(details.jsonrpc_code) ? details.jsonrpc_code : null,
            agent_message: typeof details.agent_message === "string" ? details.agent_message : null,
            session_id: typeof details.session_id === "string" ? details.session_id : null
          }
        }
      ));
    }
    return acp;
  }

  async #restoreSession(entry, sessionId, cwd, deadline, setupTimeoutMs) {
    const capabilities = entry.adapter.capabilities ?? {};
    const probed = {
      load_session: capabilities.loadSession === true,
      session_resume: capabilities.sessionCapabilities?.resume === true
    };
    try {
      return await this.#withinDeadline(
        () => entry.adapter.resumeSession(sessionId, cwd),
        deadline,
        "session_resume",
        setupTimeoutMs
      );
    } catch (error) {
      const phase = isPlainObject(error?.details) && (error.details.phase === "session_load" || error.details.phase === "session_resume")
        ? error.details.phase
        : "session_resume";
      const mapped = this.#mapPreparationError(error, phase);
      const mappedDetails = isPlainObject(mapped.details) ? mapped.details : {};
      throw new AcpError(createError(mapped.code, mapped.message, {
        retryable: mapped.retryable,
        details: {
          ...mappedDetails,
          phase: typeof mappedDetails.phase === "string" ? mappedDetails.phase : phase,
          capabilities: probed,
          session_id: typeof mappedDetails.session_id === "string" ? mappedDetails.session_id : sessionId
        }
      }));
    }
  }

  #assertPrepareStillActive(store, taskId, turnId) {
    const currentTask = store.getTask(taskId);
    const currentTurn = store.getTurn(turnId);
    if (!currentTask || currentTask.status !== "starting" || !currentTurn || currentTurn.phase !== "prepared") {
      throw this.#dispatchAbortedError(currentTask?.status ?? null, taskId, turnId);
    }
  }

  #dispatchAbortedError(status, taskId, turnId) {
    const cancelled = status === "cancelling" || status === "cancelled";
    return new AcpError(createError(
      ERROR_CODES.PROCESS_EXITED,
      cancelled
        ? "Task dispatch was aborted because the task was cancelled before dispatch completed."
        : "Task dispatch was aborted because the task is no longer dispatchable.",
      {
        retryable: false,
        details: {
          phase: "prompt_dispatch",
          reason: cancelled ? "task_cancelled" : "task_not_dispatchable",
          task_id: taskId,
          turn_id: turnId,
          status: status ?? null
        }
      }
    ));
  }

  async #prepareAndDispatch({ store, task, turn, profile, plan, prompt, digest, secrets, action, binding }) {
    const setupTimeoutMs = profile.setup_timeout_ms;
    let deadline = Date.now() + setupTimeoutMs;
    let entry = null;
    let sessionId = null;
    let phase = "initialize";
    try {
      this.#assertAcceptingWork();
      this.#assertPrepareStillActive(store, task.task_id, turn.turn_id);
      if (action === "follow_up") {
        sessionId = binding.external_session_id;
        entry = this.#liveEntry(task.task_id, sessionId);
        if (entry) {
          entry.responseSettled = false;
        } else {
          phase = "initialize";
          entry = await this.#launchEntry(task.task_id, profile, plan, setupTimeoutMs, deadline, store, secrets);
          deadline += entry.activeChildCaptureMs ?? 0;
          phase = "session_resume";
          this.#assertPrepareStillActive(store, task.task_id, turn.turn_id);
          entry.sessionId = sessionId;
          await this.#restoreSession(entry, sessionId, plan.cwd, deadline, setupTimeoutMs);
        }
        phase = "prompt_validate";
        this.#assertPrepareStillActive(store, task.task_id, turn.turn_id);
        validatePromptForCapabilities(prompt, entry.adapter.capabilities?.promptCapabilities);
      } else {
        phase = "initialize";
        entry = await this.#launchEntry(task.task_id, profile, plan, setupTimeoutMs, deadline, store, secrets);
        deadline += entry.activeChildCaptureMs ?? 0;
        phase = "prompt_validate";
        this.#assertPrepareStillActive(store, task.task_id, turn.turn_id);
        validatePromptForCapabilities(prompt, entry.adapter.capabilities?.promptCapabilities);
        phase = "session_new";
        const session = await this.#withinDeadline(
          () => entry.adapter.newSession(plan.cwd),
          deadline,
          "session_new",
          setupTimeoutMs
        );
        this.#assertPrepareStillActive(store, task.task_id, turn.turn_id);
        sessionId = session.sessionId;
        entry.sessionId = sessionId;
        const capabilities = entry.adapter.capabilities ?? {};
        await store.bindSession({
          task_id: task.task_id,
          external_session_id: sessionId,
          agent_profile_id: profile.profile_id,
          cwd: plan.cwd,
          protocol_version: 1,
          agent_info: entry.adapter.agentInfo ?? null,
          capabilities_snapshot: {
            load_session: capabilities.loadSession === true,
            session_resume: capabilities.sessionCapabilities?.resume === true,
            prompt_capabilities: capabilities.promptCapabilities ?? null
          }
        });
        entry.sessionId = sessionId;
      }
    } catch (error) {
      const structured = this.#mapPreparationError(error, phase);
      const trackedEntry = entry ?? this.#connections.get(task.task_id) ?? null;
      if (trackedEntry) await this.#dropConnection(task.task_id, trackedEntry);
      const snapshot = this.#errorSnapshots.get(error) ?? (trackedEntry ? this.#connectionSnapshot(trackedEntry.connection) : null);
      const preserveActiveChild = store.getTask(task.task_id)?.active_child != null;
      const converged = await this.#failPreparedTurn(store, task.task_id, turn.turn_id, structured, { entry: trackedEntry, snapshot, preserveActiveChild });
      const latestTask = store.getTask(task.task_id);
      const latestTurn = store.getTurn(turn.turn_id);
      throw this.#withTurnDetails(structured, {
        task_id: task.task_id,
        turn_id: turn.turn_id,
        status: latestTask?.status ?? (converged ? "failed" : "starting"),
        prompt_delivered: latestTurn?.prompt_delivered ?? latestTask?.prompt_delivered ?? false
      });
    }
    return this.#dispatchPrepared({
      store,
      task,
      turn,
      prompt,
      digest,
      secrets,
      entry,
      sessionId,
      deadline,
      setupTimeoutMs
    });
  }

  async #dispatchPrepared({ store, task, turn, prompt, digest, secrets, entry, sessionId, deadline, setupTimeoutMs }) {
    if (entry.permissions) entry.permissions.beginTurn(sessionId);
    try {
      this.#assertAcceptingWork();
      await this.#ensureEntryActiveChild(store, task.task_id, entry);
      const currentTask = store.getTask(task.task_id);
      const currentTurn = store.getTurn(turn.turn_id);
      if (!currentTask || currentTask.status !== "starting" || !currentTurn || currentTurn.phase !== "prepared") {
        throw this.#dispatchAbortedError(currentTask?.status ?? null, task.task_id, turn.turn_id);
      }
      if (Date.now() >= deadline) throw this.#timeoutError("prompt_dispatch", setupTimeoutMs);
      const requestRecord = buildTurnRequestRecord({
        task,
        turn,
        prompt,
        digest,
        secrets,
        external_session_id: sessionId,
        created_at: this.#nowIso()
      });
      await store.writeTurnRequest({
        task_id: task.task_id,
        turn_id: turn.turn_id,
        request: requestRecord
      });
    } catch (error) {
      const structured = error instanceof AcpError ? error : toAcpError(error);
      const snapshot = this.#connectionSnapshot(entry.connection);
      const converged = await this.#failPreparedTurn(store, task.task_id, turn.turn_id, structured, { entry, snapshot, preserveActiveChild: true });
      await this.#dropConnection(task.task_id, entry);
      const latestTask = store.getTask(task.task_id);
      const latestTurn = store.getTurn(turn.turn_id);
      throw this.#withTurnDetails(structured, {
        task_id: task.task_id,
        turn_id: turn.turn_id,
        status: latestTask?.status ?? (converged ? "failed" : "starting"),
        prompt_delivered: latestTurn?.prompt_delivered ?? latestTask?.prompt_delivered ?? false
      });
    }
    entry.responseSettled = false;
    entry.lateUpdates = false;
    entry.forceCancelling = false;
    entry.cancelTurnId = null;
    entry.dispatchTurnId = turn.turn_id;
    entry.dispatchDeadline = deadline;
    entry.setupTimeoutMs = setupTimeoutMs;
    let beforeWriteStarted = false;
    let beforeWriteSettled = null;
    const beforeWrite = ({ requestId }) => {
      beforeWriteStarted = true;
      beforeWriteSettled = (async () => {
        await store.transitionTurn({
          task_id: task.task_id,
          turn_id: turn.turn_id,
          to: "dispatching",
          patch: { jsonrpc_request_id: requestId }
        });
      })();
      return beforeWriteSettled;
    };
    let started;
    try {
      started = await this.#withinDeadline(
        () => entry.adapter.dispatchPrompt(sessionId, prompt, {
          beforeWrite,
          deadlineAt: deadline,
          onResponseSettled: () => {
            entry.responseSettled = true;
          }
        }),
        deadline,
        "prompt_dispatch",
        setupTimeoutMs
      );
    } catch (error) {
      const structured = error instanceof StoreError ? toAcpError(mapToolError(error)) : toAcpError(error);
      if (beforeWriteStarted && beforeWriteSettled) {
        try {
          await beforeWriteSettled;
        } catch {
          // The persisted turn phase below is the source of truth after a failed transition.
        }
      }
      entry.dispatchDeadline = null;
      entry.dispatchTurnId = null;
      const snapshot = this.#connectionSnapshot(entry.connection);
      const finalized = await this.#resolveDispatchFailure(store, task.task_id, turn.turn_id, structured, { entry, snapshot });
      await this.#dropConnection(task.task_id, entry);
      throw this.#withTurnDetails(structured, {
        task_id: task.task_id,
        turn_id: turn.turn_id,
        status: finalized.status,
        prompt_delivered: finalized.prompt_delivered
      });
    }
    if (Date.now() >= deadline) {
      const structured = this.#timeoutError("prompt_dispatch", setupTimeoutMs);
      entry.dispatchDeadline = null;
      entry.dispatchTurnId = null;
      const snapshot = this.#connectionSnapshot(entry.connection);
      await this.#finalizeDispatchUnknown(store, task.task_id, turn.turn_id, structured, { entry, snapshot });
      await this.#dropConnection(task.task_id, entry);
      throw this.#withTurnDetails(structured, {
        task_id: task.task_id,
        turn_id: turn.turn_id,
        status: "unknown",
        prompt_delivered: "unknown"
      });
    }
    let resolveWatch;
    entry.activeTurnId = turn.turn_id;
    entry.turnWatchDone = new Promise((resolve) => {
      resolveWatch = resolve;
    });
    entry.dispatchDeadline = null;
    entry.dispatchTurnId = null;
    let dispatched;
    try {
      dispatched = await store.transitionTurn({
        task_id: task.task_id,
        turn_id: turn.turn_id,
        to: "dispatched",
        patch: { jsonrpc_request_id: started.requestId }
      });
    } catch (error) {
      const structured = toAcpError(mapToolError(error));
      resolveWatch();
      const snapshot = this.#connectionSnapshot(entry.connection);
      await this.#finalizeDispatchUnknown(store, task.task_id, turn.turn_id, structured, { entry, snapshot });
      await this.#dropConnection(task.task_id, entry);
      throw this.#withTurnDetails(structured, {
        task_id: task.task_id,
        turn_id: turn.turn_id,
        status: "unknown",
        prompt_delivered: "unknown"
      });
    }
    this.#watchResponse(
      store,
      entry,
      task.task_id,
      turn.turn_id,
      started.requestId,
      started.response,
      entry.profileId,
      resolveWatch
    );
    return {
      task: dispatched.task,
      turn: dispatched.turn,
      external_session_id: sessionId
    };
  }

  async #resolveDispatchFailure(store, taskId, turnId, structured, { entry = null, snapshot = null } = {}) {
    let turn = null;
    try {
      turn = store.getTurn(turnId);
    } catch {
      turn = null;
    }
    if (turn && isTerminalTurnPhase(turn.phase)) {
      return { status: turn.phase, prompt_delivered: turn.prompt_delivered, result: store.readTurnResult(turnId) };
    }
    const errorObject = errorObjectForStore(structured);
    if (turn && turn.phase === "prepared") {
      try {
        await this.#transitionToTerminal({
          store,
          taskId,
          turnId,
          to: "failed",
          patch: { error: errorObject, prompt_delivered: false },
          entry,
          snapshot,
          preserveActiveChild: entry !== null
        });
      } catch (error) {
        this.#logFinalizeFailure(taskId, turnId, error);
      }
      return { status: "failed", prompt_delivered: false };
    }
    return this.#finalizeDispatchDeadline({ store, taskId, turnId, structured, entry, snapshot });
  }

  async #finalizeDispatchUnknown(store, taskId, turnId, structured, { entry = null, snapshot = null } = {}) {
    return this.#finalizeDispatchDeadline({ store, taskId, turnId, structured, entry, snapshot });
  }

  async #failPreparedTurn(store, taskId, turnId, structured, { entry = null, snapshot = null, preserveActiveChild = false } = {}) {
    try {
      await this.#transitionToTerminal({
        store,
        taskId,
        turnId,
        to: "failed",
        patch: { error: errorObjectForStore(structured), prompt_delivered: false },
        entry,
        snapshot,
        preserveActiveChild
      });
      return true;
    } catch (error) {
      this.#logFinalizeFailure(taskId, turnId, error);
      return false;
    }
  }

  #watchResponse(store, entry, taskId, turnId, requestId, response, profileId, onSettled = null) {
    const watchPromise = Promise.resolve(response).then(
      async (result) => {
        if (entry.forceCancelling === true) {
          this.#logForcedCancelResponseIgnored(taskId, turnId, profileId);
          return;
        }
        try {
          await this.#waitPendingEventAppends(entry);
          const snapshot = this.#connectionSnapshot(entry.connection);
          const stopReason = result.stop_reason;
          if (VALID_STOP_REASONS.includes(stopReason)) {
            await this.#transitionToTerminal({
              store,
              taskId,
              turnId,
              to: "completed",
              patch: { stop_reason: stopReason },
              entry,
              snapshot
            });
            return;
          }
          if (stopReason === "cancelled") {
            await this.#transitionToTerminal({
              store,
              taskId,
              turnId,
              to: "cancelled",
              patch: { forced_cancel: false, stop_reason: "cancelled", prompt_delivered: true },
              entry,
              snapshot
            });
            return;
          }
          const error = createError(
            ERROR_CODES.PROTOCOL_ERROR,
            "External agent returned an unsupported session/prompt stopReason.",
            {
              retryable: false,
              details: {
                phase: "turn_running",
                request_id: requestId,
                stop_reason: typeof stopReason === "string" ? stopReason.slice(0, 128) : null
              }
            }
          );
          await this.#transitionToTerminal({
            store,
            taskId,
            turnId,
            to: "failed",
            patch: { error, prompt_delivered: true, reason: "turn_running" },
            entry,
            snapshot,
            preserveActiveChild: entry !== null
          });
          await this.#dropConnection(taskId, entry);
        } catch (error) {
          this.#logFinalizeFailure(taskId, turnId, error);
        }
      },
      async (error) => {
        if (entry.forceCancelling === true) {
          this.#logForcedCancelResponseIgnored(taskId, turnId, profileId);
          return;
        }
        const acp = toAcpError(error);
        const details = isPlainObject(acp.details) ? acp.details : {};
        try {
          await this.#waitPendingEventAppends(entry);
          const snapshot = this.#connectionSnapshot(entry.connection);
          const confirmedCancel = details.jsonrpc_code === -32800;
          if (confirmedCancel) {
            await this.#transitionToTerminal({
              store,
              taskId,
              turnId,
              to: "cancelled",
              patch: { forced_cancel: false, stop_reason: "cancelled", prompt_delivered: true },
              entry,
              snapshot
            });
          } else if (Number.isInteger(details.jsonrpc_code)) {
            await this.#transitionToTerminal({
              store,
              taskId,
              turnId,
              to: "failed",
              patch: {
                error: acp.toJSON(),
                prompt_delivered: true,
                reason: typeof details.phase === "string" ? details.phase : "turn_running"
              },
              entry,
              snapshot,
              preserveActiveChild: entry !== null
            });
          } else {
            await this.#transitionToTerminal({
              store,
              taskId,
              turnId,
              to: "unknown",
              patch: {
                error: acp.toJSON(),
                prompt_delivered: "unknown",
                reason: "prompt_response_unknown"
              },
              entry,
              snapshot,
              preserveActiveChild: entry !== null
            });
          }
          if (!confirmedCancel) await this.#dropConnection(taskId, entry);
        } catch (finalizeError) {
          this.#logFinalizeFailure(taskId, turnId, finalizeError);
        }
      }
    ).catch((error) => {
      this.#logFinalizeFailure(taskId, turnId, error);
    }).finally(() => {
      this.#background.delete(watchPromise);
      if (typeof onSettled === "function") {
        try {
          onSettled();
        } catch {
          // Settlement notification is best effort.
        }
      }
    });
    this.#background.add(watchPromise);
    if (typeof this.#logger?.info === "function") {
      this.#logger.info("turn_dispatched", { task_id: taskId, turn_id: turnId, profile_id: profileId, count: 1 });
    }
  }

  #timeoutError(phase, timeoutMs) {
    return new AcpError(createError(
      ERROR_CODES.REQUEST_TIMEOUT,
      `Preparation exceeded setup_timeout_ms (${timeoutMs} ms) during ${phase}.`,
      { retryable: false, details: { phase, timeout_ms: timeoutMs } }
    ));
  }

  async #withinDeadline(factory, deadline, phase, timeoutMs) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw this.#timeoutError(phase, timeoutMs);
    const work = Promise.resolve().then(factory);
    work.catch(() => {});
    let timer = null;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => reject(this.#timeoutError(phase, timeoutMs)), remaining);
    });
    try {
      return await Promise.race([work, timeoutPromise]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  #withTurnDetails(structured, extra) {
    const acp = toAcpError(structured);
    return new AcpError(createError(acp.code, acp.message, {
      retryable: acp.retryable,
      details: {
        ...(isPlainObject(acp.details) ? acp.details : {}),
        ...extra
      }
    }));
  }

  #recordSessionUpdate(taskId, entry, sessionEvent) {
    if (!entry || !sessionEvent || typeof sessionEvent !== "object" || !sessionEvent.update) return;
    const replay = sessionEvent.replay === true;
    const normalized = normalizeSessionUpdate(sessionEvent.update, { secrets: entry.secrets ?? [] });
    const store = this.#store;
    if (!store) return;
    const late = entry.lateUpdates === true || entry.responseSettled === true;
    let turnId = null;
    if (!late) {
      try {
        turnId = store.getTask(taskId)?.current_turn_id ?? null;
      } catch {
        turnId = null;
      }
    }
    const task = Promise.resolve().then(() => store.appendEvent({
      task_id: taskId,
      turn_id: late ? null : turnId,
      type: normalized.type,
      payload: normalized.payload,
      replay,
      unknown: normalized.unknown,
      late
    })).catch((error) => {
      this.#logEventAppendFailure(taskId, error);
      return null;
    }).finally(() => {
      entry.pendingEventAppends?.delete(task);
      this.#background.delete(task);
    });
    entry.pendingEventAppends?.add(task);
    this.#background.add(task);
  }

  #logEventAppendFailure(taskId, error) {
    if (typeof this.#logger?.warn !== "function") return;
    const code = isPlainObject(error) && typeof error.code === "string"
      ? error.code
      : (error instanceof Error && typeof error.code === "string" ? error.code : ERROR_CODES.INTERNAL_ERROR);
    this.#logger.warn("turn_event_append_failed", { task_id: taskId, error_code: code, count: 1 });
  }

  async #closeConnectionQuietly(connection) {
    try {
      await connection.close({ gracefulMs: 0, killTimeoutMs: 500 });
    } catch {
      // Connection cleanup is best effort.
    }
  }

  #dropConnection(taskId, entry, options = {}) {
    if (!entry) return Promise.resolve(null);
    if (entry.dropPromise) return entry.dropPromise;
    entry.dropped = true;
    entry.dropPromise = (async () => {
      if (this.#connections.get(taskId) === entry) this.#connections.delete(taskId);
      if (entry.permissions) {
        try {
          entry.permissions.dispose();
        } catch {
          // Permission cleanup is best effort during connection teardown.
        }
      }
      if (typeof entry.exitUnsubscribe === "function") {
        try {
          entry.exitUnsubscribe();
        } catch {
          // Listener cleanup is best effort.
        }
      }
      let termination = null;
      try {
        if (entry.connection && typeof entry.connection.terminate === "function") {
          termination = await entry.connection.terminate({ confirmTimeoutMs: FORCE_TERMINATE_CONFIRM_MS });
        }
      } catch (error) {
        this.#logFinalizeFailure(taskId, entry.activeTurnId ?? null, error);
      }
      await this.#closeConnectionQuietly(entry.connection);
      const store = entry.store ?? this.#store;
      const pid = entry.connection?.pid;
      let aliveNow = false;
      if ((termination === null || termination.confirmed === false) && Number.isInteger(pid) && pid > 0) {
        try {
          aliveNow = this.#processProbe.isAlive(pid) === true;
        } catch {
          aliveNow = false;
        }
      }
      const keepRecord = options.preserveProcessRecord !== false && aliveNow;
      if (keepRecord) {
        try {
          await this.#ensureEntryActiveChild(store, taskId, entry, { allowDropped: true });
        } catch (error) {
          this.#logActiveChildFailure(taskId, error);
        }
      } else {
        await this.#clearEntryActiveChild(store, taskId, entry);
      }
      return termination;
    })();
    return entry.dropPromise;
  }

  #logCancelLifecycle(event, taskId, turnId, profileId, errorCode = null) {
    const logger = this.#logger;
    const warn = event.endsWith("_unconfirmed") || event.endsWith("_timeout") || event.endsWith("_failed") || event.endsWith("_lost");
    const level = warn ? "warn" : "info";
    if (!logger || typeof logger[level] !== "function") return;
    const fields = {
      task_id: taskId,
      turn_id: turnId,
      profile_id: profileId ?? null,
      count: 1
    };
    if (typeof errorCode === "string" && errorCode.length > 0) fields.error_code = errorCode;
    logger[level](event, fields);
  }

  #logForcedCancelResponseIgnored(taskId, turnId, profileId) {
    if (typeof this.#logger?.info !== "function") return;
    this.#logger.info("prompt_response_ignored_after_forced_cancel", {
      task_id: taskId,
      turn_id: turnId,
      profile_id: profileId ?? null,
      count: 1
    });
  }

  #logFinalizeFailure(taskId, turnId, error) {
    if (typeof this.#logger?.warn !== "function") return;
    const code = isPlainObject(error) && typeof error.code === "string"
      ? error.code
      : (error instanceof Error && typeof error.code === "string" ? error.code : ERROR_CODES.INTERNAL_ERROR);
    this.#logger.warn("turn_finalize_failed", { task_id: taskId, turn_id: turnId, error_code: code, count: 1 });
  }
}

function toAcpError(value) {
  if (value instanceof AcpError) return value;
  if (value instanceof StoreError) return new AcpError(mapToolError(value));
  return asAcpError(value);
}

export function createConductorRuntime(options = {}) {
  return new ConductorRuntime(options);
}
