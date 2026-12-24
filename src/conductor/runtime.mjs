import { DEFAULT_ACP_IDLE_UNLOAD_MS, DEFAULT_MAX_IDLE_ACP_CONNECTIONS } from "../limits.mjs";
import { AcpIdleSessionPool, computeMcpServersSignature } from "../acp/session-pool.mjs";
import { DispatchReservations, dispatchIdentity } from "./reservation.mjs";
import { TurnController } from "./turn-controller.mjs";
import {
  TurnWatchdog,
  DEFAULT_STALL_TIMEOUT_MS,
  DEFAULT_TURN_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  isValidTimeoutMs,
  normalizeClock
} from "./turn-watchdog.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { ERROR_CODES, createError, invalidParams, isPlainObject } from "../errors.mjs";
import { TaskStore, TERMINAL_LIFECYCLE_STATES, ACTIVE_LIFECYCLE_STATES, toTaskSummary, phaseFromState } from "../task-store.mjs";
import { discoverAgents } from "../discovery.mjs";
import { resolveAgentLaunchPlan } from '../launch-plan.mjs';
import { cachedAgent, cachedAvailableIds, registeredCustomAgent } from '../discovery.mjs';
import { loadOptionalProfilesConfig } from "../profiles.mjs";
import { createAgentDriver } from "../drivers/index.mjs";
import { collectEnvSecrets } from "../drivers/process-diagnostics.mjs";
import { resolveDataDir } from "../paths.mjs";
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
import { PermissionController, PermissionCoordinator } from "../permissions.mjs";
import {
  createDefaultProcessProbe,
  getProcessStartTime,
  getProcessStartTimeAsync,
  isValidProcessStartTime
} from "../store/process-info.mjs";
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
  normalizePromptBlocks,
  flattenPromptBlocksToText,
  validatePromptForCapabilities
} from "./prompt.mjs";
import { normalizeSessionUpdate, redactStructuredValue } from "./events.mjs";
import { assembleTurnResult, buildTranscriptItem, buildTranscriptPrompt, extractEventText, summarizeToolCalls } from "./results.mjs";
import { TOOL_BY_NAME } from "../tool-schemas.mjs";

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
    if (result.forced_cancel !== undefined) {
      const expectedForced = turn.phase === "cancelled"
        ? (turn.forced_cancel ?? null)
        : (turn.forced_cancel === true ? true : null);
      const actualForced = turn.phase === "cancelled"
        ? (result.forced_cancel ?? null)
        : (result.forced_cancel === true ? true : null);
      if (actualForced !== expectedForced) return false;
    }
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
      finalText: task.driver === "codex" ? (typeof turn.output_text === "string" ? turn.output_text : "") : undefined,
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
    const legacyCompat = !TOOL_BY_NAME.has(toolName);
    let validation;
    if (legacyCompat) {
      if (!isPlainObject(rawArgs)) {
        return { ok: false, error: invalidParams(`Arguments for ${toolName} must be a JSON object.`, [{ path: "$", message: "must be an object" }]) };
      }
      validation = { ok: true, value: rawArgs };
    } else {
      validation = validateToolInput(toolName, rawArgs);
    }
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
        started_at: this.#nowIso(),
        process_started_at: startedAt,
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
          const exit = acp.code === ERROR_CODES.PROCESS_EXITED
            ? await entry.connection?.collectDiagnostics?.()
            : null;
          const snapshot = this.#connectionSnapshot(entry.connection);
          if (exit && snapshot) {
            snapshot.exit_code ??= exit.exit_code;
            snapshot.signal ??= exit.signal;
          }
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
      const keepRecord = options.preserveProcessRecord !== false && termination?.confirmed !== true &&
        Number.isInteger(pid) && pid > 0 && !childExited(this.#processProbe, pid);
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

function childExited(probe, pid) {
  try {
    return probe.isAlive(pid) === false;
  } catch {
    return false;
  }
}

function v2Error(code, message, { retryable = false, details = {} } = {}) {
  return createError(code, message, {
    retryable: typeof retryable === "boolean" ? retryable : false,
    details: isPlainObject(details) ? details : {}
  });
}

function v2PlainError(value) {
  if (isPlainObject(value) && typeof value.code === "string" && typeof value.message === "string") {
    return {
      code: value.code,
      message: value.message,
      retryable: value.retryable === true,
      details: isPlainObject(value.details) ? value.details : {}
    };
  }
  if (value instanceof Error && typeof value.code === "string" && typeof value.message === "string") {
    return {
      code: value.code,
      message: value.message,
      retryable: value.retryable === true,
      details: isPlainObject(value.details) ? value.details : {}
    };
  }
  if (value instanceof Error) {
    return { code: ERROR_CODES.INTERNAL_ERROR, message: value.message, retryable: false, details: {} };
  }
  return {
    code: ERROR_CODES.INTERNAL_ERROR,
    message: "Tool failed inside the conductor runtime.",
    retryable: false,
    details: {}
  };
}

function progressFields(diagnostics) {
  return {
    phase: diagnostics?.phase ?? null,
    last_activity_at: diagnostics?.last_activity_at ?? null,
    silent_for_ms: diagnostics?.silent_for_ms ?? null,
    elapsed_ms: diagnostics?.elapsed_ms ?? null
  };
}

function deliveryEvidence(run) {
  if (run.turn.prompt_delivered !== true) return null;
  return run.driverName === "codex" ? "turn.started" : "session/prompt.result";
}

function liveProgress(run) {
  if (run.watchdog) {
    const snap = run.watchdog.getSnapshot();
    return {
      phase: run.waitingSince !== null ? "waiting_permission" : run.phase,
      last_activity_at: run.lastActivity,
      silent_for_ms: snap.silentForMs,
      elapsed_ms: snap.elapsedMs
    };
  }
  const now = run.clock ? run.clock.now() : performance.now();
  const elapsed = Math.max(0, Math.floor(now - run.started));
  return {
    phase: run.waitingSince !== null ? "waiting_permission" : run.phase,
    last_activity_at: run.lastActivity,
    silent_for_ms: run.silentSince === null ? null : Math.max(0, Math.floor((run.waitingSince ?? now) - run.silentSince)),
    elapsed_ms: elapsed
  };
}

function v2NewId(prefix) {
  return prefix + "_" + randomUUID();
}

function v2DeriveAgentId(command) {
  const base = path.basename(String(command).replace(/\\/g, "/"));
  const dot = base.lastIndexOf(".");
  const stem = (dot > 0 ? base.slice(0, dot) : base).toLowerCase();
  let cleaned = stem.replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z]+/, "").replace(/[-._]+$/g, "");
  if (cleaned === "") cleaned = "agent";
  if (cleaned.length > 64) cleaned = cleaned.slice(0, 64).replace(/[-._]+$/g, "");
  if (!/^[a-z][a-z0-9._-]{0,63}$/.test(cleaned)) {
    cleaned = ("agent-" + cleaned).replace(/[^a-z0-9._-]+/g, "-").slice(0, 64).replace(/[-._]+$/g, "");
    if (!/^[a-z][a-z0-9._-]{0,63}$/.test(cleaned)) cleaned = "agent";
  }
  return cleaned;
}

function v2NormalizeOptional(value) {
  if (value === undefined || value === null || value === "") return null;
  return typeof value === "string" ? value : null;
}

function v2ValidateCwd(rawCwd) {
  const input = rawCwd === undefined || rawCwd === null ? process.cwd() : rawCwd;
  if (typeof input !== "string" || input.trim() === "" || input.includes("\0")) {
    throw v2Error("invalid_cwd", "cwd must be a non-empty path string.", {
      retryable: false,
      details: { reason: "invalid_cwd", cwd: typeof input === "string" ? input.slice(0, 512) : null }
    });
  }
  let resolved;
  try {
    resolved = fs.realpathSync.native(path.resolve(input));
  } catch (error) {
    throw v2Error("invalid_cwd", "cwd does not exist or cannot be resolved.", {
      retryable: false,
      details: { reason: error && error.code === "ENOENT" ? "cwd_not_found" : "cwd_unresolvable", cwd: input.slice(0, 512) }
    });
  }
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw v2Error("invalid_cwd", "cwd cannot be accessed.", {
      retryable: false,
      details: { reason: "cwd_unreadable", cwd: resolved.slice(0, 512) }
    });
  }
  if (!stat.isDirectory()) {
    throw v2Error("invalid_cwd", "cwd is not a directory.", {
      retryable: false,
      details: { reason: "cwd_not_directory", cwd: resolved.slice(0, 512) }
    });
  }
  try {
    fs.accessSync(resolved, fs.constants.R_OK);
  } catch {
    throw v2Error("invalid_cwd", "cwd is not readable.", {
      retryable: false,
      details: { reason: "cwd_unreadable", cwd: resolved.slice(0, 512) }
    });
  }
  return resolved;
}

function v2SamePath(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const left = path.resolve(a);
  const right = path.resolve(b);
  if (process.platform === "win32" || process.platform === "darwin") {
    return left.toLowerCase() === right.toLowerCase();
  }
  return left === right;
}

function v2PublicAgentSnapshot(agent) {
  if (!isPlainObject(agent)) return null;
  const authStatus = ["ready", "auth_required", "unknown"].includes(agent.auth_status) ? agent.auth_status : "unknown";
  const source = ["builtin", "config", "custom"].includes(agent.source) ? agent.source : "builtin";
  return {
    id: typeof agent.id === "string" ? agent.id : "",
    name: typeof agent.name === "string" ? agent.name : "",
    driver: typeof agent.driver === "string" ? agent.driver : "acp",
    command: typeof agent.command === "string" ? agent.command : "",
    args: Array.isArray(agent.args) ? agent.args.map(String) : [],
    resolved_path: typeof agent.resolved_path === "string" ? agent.resolved_path : null,
    installed: agent.installed === true,
    available: agent.available === true,
    reason: agent.reason === null || agent.reason === undefined ? null : String(agent.reason),
    ...(typeof agent.probe_level === "string" ? { probe_level: agent.probe_level } : {}),
    ...(isPlainObject(agent.readiness) ? { readiness: agent.readiness } : {}),
    ...(agent.failure_phase !== undefined ? { failure_phase: typeof agent.failure_phase === "string" ? agent.failure_phase : null } : {}),
    ...(agent.skipped === true ? { skipped: true } : {}),
    version: typeof agent.version === "string" ? agent.version : null,
    capabilities: isPlainObject(agent.capabilities) ? agent.capabilities : null,
    auth_status: authStatus,
    auth_methods: Array.isArray(agent.auth_methods) ? agent.auth_methods.map(String) : [],
    source,
    ...(typeof agent.shim_type === "string" ? { shim_type: agent.shim_type } : {}),
    ...(typeof agent.signature === "string" ? { signature: agent.signature } : {}),
    launch: agent.launch ?? null,
    ...(isPlainObject(agent.session_preflight) ? { session_preflight: agent.session_preflight } : {}),
    error_message: typeof agent.error_message === "string" ? agent.error_message : null,
    ...(typeof agent.error_code === "string" ? { error_code: agent.error_code } : {})
  };
}

function v2TerminalPhase(state) {
  return TERMINAL_LIFECYCLE_STATES.has(state);
}

function v2ValidatePermissionMode(mode) {
  const effective = mode === undefined ? "workspace-write" : mode;
  if (typeof effective !== "string" || !["readonly", "workspace-write", "full-auto", "on-request"].includes(effective)) {
    throw v2Error(ERROR_CODES.INVALID_PARAMS, "Invalid arguments for acp_dispatch.", {
      retryable: false,
      details: { errors: [{ path: "$.permission_mode", message: "must be one of readonly, workspace-write, full-auto, on-request" }] }
    });
  }
  return effective;
}

function v2TaskForcedCancel(record) {
  if (record.reopened_for_force_resume === true) return false;
  const turns = Array.isArray(record.turns) ? record.turns : [];
  const latest = turns.length > 0 ? turns[turns.length - 1] : null;
  if (record.forced_cancel === true) return true;
  if (latest && latest.forced_cancel === true) return true;
  if (latest && isPlainObject(latest.diagnostics) && latest.diagnostics.forced_cancel === true) return true;
  return false;
}

class ConductorCoreV2 {
  #options;
  #logger;
  #clock;
  #store = null;
  #opening = null;
  #closing = null;
  #closeRequested = false;
  #inFlight = new Set();
  #background = new Set();
  #closeWaiters = new Set();
  #activeRuns = new Map();
  #uncommittedFinals = new Map();
  #reservations = new DispatchReservations();
  #coordinator = new PermissionCoordinator();
  #idlePool;
  #resolvedDataDir = null;

  constructor(options = {}) {
    this.#options = isPlainObject(options) ? options : {};
    this.#logger = this.#options.logger ?? createLogger();
    this.#clock = normalizeClock(this.#options.clock);
    const maxIdleConnections = Number.isInteger(this.#options.maxIdleAcpConnections) && this.#options.maxIdleAcpConnections >= 0
      ? this.#options.maxIdleAcpConnections
      : DEFAULT_MAX_IDLE_ACP_CONNECTIONS;
    this.#idlePool = new AcpIdleSessionPool({
      maxIdleConnections,
      clock: this.#clock,
      logger: this.#logger,
      onUnload: ({ taskId, reason, exitConfirmed }) => {
        if (this.#activeRuns.has(taskId) || this.#idlePool.has(taskId)) return;
        if (exitConfirmed !== true) {
          this.#logger?.warn?.("v2_idle_unload_unconfirmed", {
            task_id: taskId,
            reason: reason ?? null,
            count: 1
          });
          return;
        }
        const activeStore = this.#store;
        if (!activeStore?.isOpen) return;
        try {
          activeStore.releaseIdleOwner(taskId);
        } catch (error) {
          this.#logger?.warn?.("v2_idle_owner_release_failed", {
            task_id: taskId,
            error_code: v2PlainError(error).code,
            count: 1
          });
        }
      }
    });
  }

  get coordinator() {
    return this.#coordinator;
  }

  get idlePool() {
    return this.#idlePool;
  }

  #env() {
    return isPlainObject(this.#options.env) ? this.#options.env : process.env;
  }

  #platform() {
    return typeof this.#options.platform === "string" && this.#options.platform.length > 0
      ? this.#options.platform
      : process.platform;
  }

  #nowIso() {
    if (typeof this.#options.now === "function") {
      const value = this.#options.now();
      if (typeof value === "string" && Number.isFinite(Date.parse(value))) return value;
      if (value instanceof Date && Number.isFinite(value.getTime())) return value.toISOString();
    }
    return new Date().toISOString();
  }

  #dataDir() {
    if (this.#resolvedDataDir !== null) return this.#resolvedDataDir;
    const option = this.#options.dataDir;
    this.#resolvedDataDir = typeof option === "string" && option.trim() !== ""
      ? path.resolve(option)
      : resolveDataDir({ env: this.#env(), homedir: this.#options.homedir });
    return this.#resolvedDataDir;
  }

  #configPath() {
    const option = this.#options.configPath;
    if (typeof option === "string" && option.trim() !== "") return path.resolve(option);
    return path.join(this.#dataDir(), "config.json");
  }

  #assertOpen() {
    if (this.#closeRequested) {
      throw v2Error(ERROR_CODES.INTERNAL_ERROR, "Conductor runtime is closing and does not accept new work.", {
        retryable: false,
        details: { reason: "runtime_closing" }
      });
    }
  }

  #mapError(error) {
    if (error instanceof StoreError) {
      const code = error.code === "store_validation_failed" ? ERROR_CODES.INVALID_PARAMS : (typeof error.code === "string" && error.code.length > 0 ? error.code : ERROR_CODES.INTERNAL_ERROR);
      return createError(code, typeof error.message === "string" && error.message.length > 0 ? error.message : "Store operation failed.", {
        retryable: typeof error.retryable === "boolean" ? error.retryable : false,
        details: isPlainObject(error.details) ? error.details : {}
      });
    }
    const plain = v2PlainError(error);
    return createError(plain.code, plain.message, {
      retryable: plain.retryable,
      details: plain.details
    });
  }

  async #ensureStore() {
    this.#assertOpen();
    if (this.#store) return this.#store;
    if (!this.#opening) {
      this.#opening = (async () => {
        const storeOptions = {
          dataDir: this.#dataDir(),
          env: this.#env(),
          homedir: this.#options.homedir,
          logger: this.#logger,
          requireDeliveryEvidence: true,
          recoverOnOpen: this.#options.recoverOnOpen !== false
        };
        if (typeof this.#options.now === "function") storeOptions.now = () => this.#nowIso();
        if (this.#options.processProbe) storeOptions.processProbe = this.#options.processProbe;
        if (this.#options.stderr) storeOptions.stderr = this.#options.stderr;
        const store = new TaskStore(storeOptions);
        await store.open();
        if (this.#closeRequested) {
          try {
            await store.close();
          } catch {
            // Closing is best effort when the runtime closed during open.
          }
          throw v2Error(ERROR_CODES.INTERNAL_ERROR, "Conductor runtime is closing and does not accept new work.", {
            retryable: false,
            details: { reason: "runtime_closing" }
          });
        }
        this.#store = store;
        return store;
      })().catch((error) => {
        this.#opening = null;
        throw error;
      });
    }
    return this.#opening;
  }

  async open() {
    return this.#ensureStore();
  }

  async close() {
    if (this.#closing) return this.#closing;
    this.#closeRequested = true;
    for (const wake of [...this.#closeWaiters]) {
      try {
        wake();
      } catch {
        // Close notification is best effort.
      }
    }
    this.#closeWaiters.clear();
    const closeBudgetMs = Number.isFinite(this.#options.closeTimeoutMs) && this.#options.closeTimeoutMs > 0
      ? this.#options.closeTimeoutMs
      : 1500;
    const deadline = Date.now() + closeBudgetMs;
    const raceBounded = (promise, capMs) => {
      const remaining = Math.max(0, Math.min(capMs, deadline - Date.now()));
      if (remaining === 0) return Promise.resolve(null);
      return new Promise((resolve) => {
        let done = false;
        const finish = (value = null) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve(value);
        };
        const timer = setTimeout(() => finish(null), remaining);
        Promise.resolve(promise).then(finish, () => finish(null));
      });
    };
    this.#reservations.clear(v2Error(ERROR_CODES.INTERNAL_ERROR, "Conductor runtime is closing.", {
      details: { reason: "runtime_closing" }
    }));
    for (const run of this.#activeRuns.values()) {
      run.closing = true;
      this.#cancelRun(run, { reason: "runtime_closed", graceMs: 100, persistCancelling: false });
    }
    this.#closing = (async () => {
      const runs = [...this.#activeRuns.values()];
      await Promise.allSettled(runs.map(async (run) => {
        if (run.cancelPromise) {
          await raceBounded(run.cancelPromise, 300);
        }
        if (run.driver) {
          await raceBounded(run.driver.close(), 600);
        }
        if (!run.finalized && !run.finalizePromise) {
          this.#trackBackground(this.#finalizeRun(run, {
            ok: false,
            error: v2Error(ERROR_CODES.PROCESS_EXITED, "Conductor runtime closed before the turn completed.", {
              details: { phase: liveProgress(run).phase, reason: "runtime_closed" }
            })
          }));
        }
      }));
      const remaining = Math.max(0, deadline - Date.now());
      if (remaining > 0) {
        await raceBounded(
          Promise.allSettled([
            this.#idlePool.closeAll({ timeoutMs: Math.max(250, remaining) }),
            ...this.#background,
            ...this.#inFlight,
            ...runs.map((run) => (run.finalized ? Promise.resolve() : run.settlePromise))
          ]),
          remaining
        );
      } else {
        await this.#idlePool.closeAll({ timeoutMs: 250 }).catch(() => {});
      }
      for (const run of runs) {
        this.#wakeRun(run);
        try {
          this.#coordinator.cancelTaskRequests(run.taskId);
        } catch {
          // Permission cleanup is best effort.
        }
      }
      const store = this.#store;
      if (store && this.#uncommittedFinals.size > 0) {
        for (const [taskId, pendingRecord] of [...this.#uncommittedFinals]) {
          try {
            store.persistRecord(pendingRecord);
            this.#uncommittedFinals.delete(taskId);
          } catch {
            // Best effort final flush before closing the store.
          }
        }
      }
      this.#store = null;
      this.#opening = null;
      if (store) {
        try {
          await store.close();
        } catch {
          // Store close is best effort during shutdown.
        }
      }
    })().finally(() => {
      this.#closing = null;
    });
    return this.#closing;
  }

  #trackBackground(promise) {
    const tracked = Promise.resolve(promise)
      .catch((error) => {
        if (typeof this.#logger?.warn === "function") {
          this.#logger.warn("v2_background_task_failed", { error_code: v2PlainError(error).code, count: 1 });
        }
      })
      .finally(() => {
        this.#background.delete(tracked);
      });
    this.#background.add(tracked);
    return tracked;
  }

  #persist(record, { retainOwner = false } = {}) {
    record.updated_at = this.#nowIso();
    record.status = record.lifecycle_state;
    const latest = Array.isArray(record.turns) && record.turns.length > 0 ? record.turns[record.turns.length - 1] : null;
    record.latest_turn_id = latest ? latest.turn_id : record.latest_turn_id ?? null;
    record.current_turn_id = record.active_turn_id ?? record.latest_turn_id;
    record.agent_profile_id = record.profile_id ?? record.agent_id ?? record.agent_profile_id ?? null;
    const run = this.#activeRuns.get(record.task_id);
    if (run && !run.finalizing && latest === run.turn) {
      latest.diagnostics = {
        ...liveProgress(run), method: run.method, prompt_delivered: latest.prompt_delivered,
        delivery_evidence: deliveryEvidence(run)
      };
    }
    this.#store.persistRecord(record, { retainOwner });
    this.#uncommittedFinals.delete(record.task_id);
    // Keep the mutable run separate from the last successfully committed state.
    const turns = record.turns.slice();
    if (latest) turns[turns.length - 1] = { ...latest };
    this.#store.putRecord({ ...record, turns });
  }

  #wakeRun(run) {
    if (!run || !run.waiters || run.waiters.size === 0) return;
    for (const wake of [...run.waiters]) {
      try {
        wake();
      } catch {
        // Waiter notification must not break runtime progress.
      }
    }
  }

  #awaitRunSignal(run, timeoutMs) {
    if (!(timeoutMs > 0)) return Promise.resolve("timeout");
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = (reason) => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        run.waiters.delete(wake);
        resolve(reason);
      };
      const wake = () => finish("changed");
      run.waiters.add(wake);
      timer = setTimeout(() => finish("timeout"), timeoutMs);
      if (this.#closeRequested) finish("closed");
    });
  }

  #latestTurn(record) {
    if (!record || !Array.isArray(record.turns) || record.turns.length === 0) return null;
    if (typeof record.latest_turn_id === "string") {
      const matched = record.turns.find((turn) => turn && turn.turn_id === record.latest_turn_id);
      if (matched) return matched;
    }
    return record.turns[record.turns.length - 1];
  }

  #pendingSignature(taskId) {
    return this.#coordinator.listPending(taskId).map((item) => String(item.request_id)).join("|");
  }

  #lastTurnSummary(record) {
    const turn = this.#latestTurn(record);
    if (!turn) return null;
    return {
      turn_id: turn.turn_id,
      turn_index: Number.isInteger(turn.turn_index) ? turn.turn_index : null,
      state: turn.state ?? turn.phase ?? null,
      stop_reason: turn.stop_reason ?? null,
      error: turn.error ?? null,
      diagnostics: turn.diagnostics ?? null,
      forced_cancel: turn.forced_cancel === true,
      started_at: turn.started_at ?? null,
      completed_at: turn.completed_at ?? turn.finished_at ?? null
    };
  }

  #parseResultCursor(value) {
    const text = value === undefined || value === null ? "0" : String(value);
    if (!/^[0-9]+$/.test(text)) {
      throw v2Error(ERROR_CODES.INVALID_PARAMS, "result_cursor must be a decimal string.", {
        retryable: false,
        details: { reason: "invalid_cursor", cursor: text.slice(0, 64) }
      });
    }
    const parsed = Number(text);
    if (!Number.isSafeInteger(parsed)) {
      throw v2Error(ERROR_CODES.INVALID_PARAMS, "result_cursor is outside the supported integer range.", {
        retryable: false,
        details: { reason: "invalid_cursor", cursor: text.slice(0, 64) }
      });
    }
    return parsed;
  }

  #terminalInline(record, turn, maxChars) {
    const output = typeof turn?.output_text === "string" ? turn.output_text : "";
    const chars = Array.from(output);
    const limit = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : 32000;
    const truncated = chars.length > limit;
    return {
      stop_reason: turn?.stop_reason ?? null,
      output_text: truncated ? chars.slice(0, limit).join("") : output,
      truncated,
      next_result_cursor: truncated ? String(limit) : null,
      tool_calls_summary: Array.isArray(turn?.tool_calls_summary) ? turn.tool_calls_summary : [],
      usage: turn?.usage ?? null,
      diagnostics: turn?.diagnostics ?? null,
      error: turn?.error ?? null
    };
  }

  #readOutcome(record) {
    const local = this.#uncommittedFinals.get(record.task_id);
    return local && local.latest_turn_id === record.latest_turn_id ? structuredClone(local) : record;
  }

  #ownerKey(owner) {
    if (!owner || typeof owner !== "object") return "";
    return `${owner.instance_id ?? ""}|${owner.pid ?? ""}|${owner.process_started_at ?? ""}`;
  }

  #readTaskSnapshot(store, taskId) {
    const stored = store.getRecord(taskId);
    if (!stored) return null;
    const local = this.#uncommittedFinals.get(taskId);
    if (local && local.latest_turn_id === stored.latest_turn_id) {
      return { record: structuredClone(local), source: "local" };
    }
    if (this.#activeRuns.has(taskId)) {
      return { record: stored, source: "local" };
    }
    return { record: stored, source: "disk" };
  }

  #snapshotSourceFor(record, { turnId = null, fromUncommitted = false } = {}) {
    if (!record) return "local";
    const current = turnId === null || turnId === record.latest_turn_id;
    if (!current) return "disk";
    if (fromUncommitted) return "local";
    const local = this.#uncommittedFinals.get(record.task_id);
    if (local && local.latest_turn_id === record.latest_turn_id) return "local";
    const run = this.#activeRuns.get(record.task_id);
    if (run && (turnId === null || run.turnId === turnId)) return "local";
    return "disk";
  }

  #raceClose(promise) {
    if (this.#closeRequested) {
      Promise.resolve(promise).catch(() => {});
      return Promise.resolve({ closed: true, value: undefined });
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const onClose = () => {
        if (settled) return;
        settled = true;
        this.#closeWaiters.delete(onClose);
        resolve({ closed: true, value: undefined });
      };
      this.#closeWaiters.add(onClose);
      Promise.resolve(promise).then(
        (value) => {
          if (settled) return;
          settled = true;
          this.#closeWaiters.delete(onClose);
          resolve({ closed: false, value });
        },
        (error) => {
          if (settled) return;
          settled = true;
          this.#closeWaiters.delete(onClose);
          reject(error);
        }
      );
    });
  }

  #sleepInspect(ms) {
    if (!(ms > 0) || this.#closeRequested) return Promise.resolve("closed");
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = (reason) => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        this.#closeWaiters.delete(onClose);
        resolve(reason);
      };
      const onClose = () => finish("closed");
      this.#closeWaiters.add(onClose);
      timer = setTimeout(() => finish("timeout"), ms);
    });
  }

  #buildDispatchSnapshot(record, turn, maxChars, keyed) {
    const uncommitted = this.#uncommittedFinals.get(record.task_id);
    const fromUncommitted = Boolean(uncommitted && uncommitted.latest_turn_id === record.latest_turn_id);
    if (fromUncommitted) record = structuredClone(uncommitted);
    turn = (turn?.turn_id ? record.turns.find((item) => item.turn_id === turn.turn_id) : null) ?? this.#latestTurn(record);
    const current = turn.turn_id === record.latest_turn_id;
    const state = current ? record.lifecycle_state : turn.state;
    const pending = current ? this.#coordinator.listPending(record.task_id) : [];
    const base = {
      ok: true,
      task_id: record.task_id,
      turn_id: turn.turn_id,
      external_session_id: turn.external_session_id ?? (current ? record.external_session_id : null),
      state,
      ...this.#progressSnapshot(record, turn),
      snapshot_source: this.#snapshotSourceFor(record, { turnId: turn.turn_id, fromUncommitted }),
      cwd: record.cwd,
      cwd_source: record.launch?.cwd_source ?? 'stored',
      ...(record.launch?.cwd_source === 'service' ? { cwd_hint: 'Pass cwd explicitly to run in your project workspace.' } : {}),
      launch: record.launch?.summary,
      pending_permissions: pending,
      next_cursor: record.last_event_seq ?? 0
    };
    if (v2TerminalPhase(state)) {
      const result = this.#terminalInline(record, turn, maxChars);
      if (keyed && result.truncated) result.next_result_cursor = turn.turn_id + ":" + result.next_result_cursor;
      return { ...base, ...result };
    }
    const run = this.#activeRuns.get(record.task_id);
    return {
      ...base,
      partial_output_text: run ? run.outputChunks.join("") : ""
    };
  }

  #makeRecord({ taskId, turnId, resolved, driverName, cwd, permissionMode, model, mode, metadata, resumeSessionId, prompt, now }) {
    const turn = {
      turn_id: turnId,
      task_id: taskId,
      turn_index: 1,
      seq: 1,
      prompt,
      state: "starting",
      phase: "prepared",
      outcome: "starting",
      stop_reason: null,
      prompt_delivered: false,
      error: null,
      completed_at: null,
      finished_at: null,
      forced_cancel: false,
      reason: null,
      external_session_id: resumeSessionId,
      idempotency_key: null,
      jsonrpc_request_id: null,
      prompt_sha256: null,
      prompt_bytes: null,
      prompt_summary: null,
      started_at: now,
      dispatching_at: null,
      dispatched_at: null,
      output_text: "",
      tool_calls_summary: [],
      usage: null,
      diagnostics: { phase: "spawn", prompt_delivered: false, elapsed_ms: 0, silent_for_ms: null, last_activity_at: null }
    };
    return {
      schema_version: 2,
      task_id: taskId,
      agent_id: resolved.agent_id,
      profile_id: resolved.profile_id,
      driver: driverName,
      launch: resolved.launchDef,
      cwd,
      external_session_id: resumeSessionId,
      lifecycle_state: "starting",
      permission_mode: permissionMode,
      model,
      mode,
      forced_cancel: false,
      metadata: {
        bunny_item_id: metadata.bunny_item_id ?? null,
        bunny_task_id: metadata.bunny_task_id ?? null
      },
      active_child: null,
      active_turn_id: turnId,
      latest_turn_id: turnId,
      last_error: null,
      created_at: now,
      updated_at: now,
      turns: [turn],
      status: "starting",
      current_turn_id: turnId,
      agent_profile_id: resolved.profile_id,
      prompt_delivered: false,
      last_event_seq: 0,
      earliest_available_seq: 1,
      last_event_at: null,
      cancel_requested_at: null,
      superseded_by_task_id: null,
      idempotency_key: null,
      request_fingerprint: null,
      reopened_for_force_resume: false
    };
  }

  #validatePromptForDriver(prompt, driverName) {
    if (driverName === "codex") {
      let blocks;
      try {
        blocks = normalizePromptBlocks(prompt, { image: false, embeddedContext: false });
        flattenPromptBlocksToText(blocks);
      } catch (error) {
        throw error;
      }
      return;
    }
    try {
      normalizePromptBlocks(prompt, { image: true, embeddedContext: true });
    } catch (error) {
      throw error;
    }
  }

  async #resolveNewAgent(args, cwd) {
    if (args.command !== undefined) {
      const driverName = args.driver ?? "acp";
      if (!["acp", "codex"].includes(driverName)) {
        throw v2Error("unsupported_driver", 'Unsupported agent driver "' + String(driverName) + '"; expected "acp" or "codex".', {
          retryable: false,
          details: { driver: driverName, supported: ["acp", "codex"] }
        });
      }
      const argList = Array.isArray(args.args) ? [...args.args] : [];
      const agentId = typeof args.agent_id === "string" && args.agent_id.length > 0
        ? args.agent_id
        : v2DeriveAgentId(args.command);
      return this.#planAgent({ command: args.command, args: argList, source: 'direct' }, agentId, driverName, cwd, args.cwd);
    }
    const agentId = typeof args.agent_id === "string" && args.agent_id.length > 0 ? args.agent_id : null;
    const dataDir = this.#dataDir();
    const configPath = this.#configPath();
    let loadedConfig;
    try {
      loadedConfig = loadOptionalProfilesConfig({ configPath, env: this.#env(), homedir: this.#options.homedir });
    } catch (error) {
      throw error;
    }
    if (agentId !== null && loadedConfig.profiles && Object.prototype.hasOwnProperty.call(loadedConfig.profiles, agentId)) {
      const profile = loadedConfig.profiles[agentId];
      const driverName = args.driver ?? profile.driver ?? "acp";
      if (!["acp", "codex"].includes(driverName)) {
        throw v2Error("unsupported_driver", 'Unsupported agent driver "' + String(driverName) + '"; expected "acp" or "codex".', {
          retryable: false,
          details: { driver: driverName, supported: ["acp", "codex"] }
        });
      }
      return this.#planAgent({ ...profile, source: 'config' }, agentId, driverName, cwd, args.cwd);
    }
    const discoveryOptions = {
      dataDir,
      configPath,
      refresh: false,
      customAgent: null,
      agentId,
      env: this.#env(),
      platform: this.#platform()
    };
    if (Number.isFinite(this.#options.probeTimeoutMs)) discoveryOptions.probeTimeoutMs = this.#options.probeTimeoutMs;
    if (Number.isFinite(this.#options.cacheTtlMs)) discoveryOptions.cacheTtlMs = this.#options.cacheTtlMs;
    const discovered = await discoverAgents(discoveryOptions);
    const availableIds = Array.isArray(discovered.available_ids) ? [...discovered.available_ids] : [];
    if (agentId === null) {
      throw v2Error("agent_not_available", "No agent_id or command was provided for a new task.", {
        retryable: false,
        details: { agent_id: null, available_ids: availableIds }
      });
    }
    const agent = Array.isArray(discovered.agents) ? discovered.agents.find((entry) => entry && entry.id === agentId) ?? null : null;
    if (agent?.source === 'config') {
      throw v2Error('agent_not_available', 'Cached profile is missing. Refresh discovery.', { retryable: false });
    }
    if (!agent || agent.available !== true) {
      const machineAvailableIds = cachedAvailableIds(dataDir, {
        configPath,
        env: this.#env(),
        platform: this.#platform(),
        ...(Number.isFinite(this.#options.cacheTtlMs) ? { cacheTtlMs: this.#options.cacheTtlMs } : {})
      });
      throw v2Error("agent_not_available", "Agent " + agentId + " is not available on this machine.", {
        retryable: false,
        details: {
          agent_id: agentId,
          available_ids: machineAvailableIds.length > 0 ? machineAvailableIds : availableIds,
          reason: agent ? (agent.reason ?? "probe_failed") : "not_found",
          ...(typeof agent?.probe_level === "string" ? { probe_level: agent.probe_level } : {}),
          ...(isPlainObject(agent?.readiness) ? { readiness: agent.readiness } : {}),
          ...(typeof agent?.failure_phase === "string" ? { failure_phase: agent.failure_phase } : {}),
          ...(typeof agent?.error_code === "string" ? { error_code: agent.error_code } : {}),
          ...(typeof agent?.error_message === "string" ? { error_message: agent.error_message } : {})
        }
      });
    }
    const driverName = args.driver ?? agent.driver ?? "acp";
    if (!["acp", "codex"].includes(driverName)) {
      throw v2Error("unsupported_driver", 'Unsupported agent driver "' + String(driverName) + '"; expected "acp" or "codex".', {
        retryable: false,
        details: { driver: driverName, supported: ["acp", "codex"] }
      });
    }
    return this.#planAgent(agent, agentId, driverName, cwd, args.cwd);
  }

  #planAgent(spec, id, driver, cwd, rawCwd) {
    const direct = spec.source === 'direct';
    const args = Array.isArray(spec.args) ? [...spec.args] : [];
    const plan = resolveAgentLaunchPlan({ ...spec, args }, {
      cwd, base: direct ? cwd : process.cwd(), env: this.#env(), platform: this.#platform()
    });
    const previous = direct ? null : cachedAgent(this.#dataDir(), id);
    if (previous?.signature && previous.signature !== plan.signature) {
      plan.summary.changed_since_probe = true;
    }
    return {
      agent_id: id, profile_id: id, driver, launchPlan: plan,
      launchDef: { command: spec.command, args, source: spec.source, driver: spec.driver,
        signature: plan.signature, summary: plan.summary, cwd_source: rawCwd == null ? 'service' : 'explicit' }
    };
  }

  #resolveStoredLaunch(record, cwd) {
    const saved = record.launch;
    const id = record.profile_id ?? record.agent_id;
    const unavailable = reason => v2Error('agent_not_available', 'Cannot restore original launch. ' + reason, {
      retryable: false, details: { task_id: record.task_id, reason }
    });
    if (!saved?.command) throw unavailable('Missing command.');
    let spec = saved;
    if (saved.source === 'config') {
      const config = loadOptionalProfilesConfig({ configPath: this.#configPath(), env: this.#env(), homedir: this.#options.homedir });
      spec = config.profiles && Object.prototype.hasOwnProperty.call(config.profiles, id)
        ? config.profiles[id]
        : undefined;
    } else if (saved.source === 'custom') {
      spec = registeredCustomAgent(this.#dataDir(), id);
      if (!spec || spec.source !== 'custom') throw unavailable('Custom registration missing.');
      if (spec.invalid) throw unavailable('Custom registration is invalid or no longer supported.');
    }
    if (!spec) throw unavailable('Profile missing.');
    let plan;
    const resolvedCwd = v2ValidateCwd(cwd);
    try {
      plan = resolveAgentLaunchPlan({ ...spec, source: saved.source ?? 'legacy' }, {
        cwd: resolvedCwd, base: !saved.source || saved.source === 'direct' ? resolvedCwd : process.cwd(),
        env: this.#env(), platform: this.#platform()
      });
    } catch (error) {
      if (error?.code === 'invalid_params') {
        throw unavailable('Launch options are no longer valid.');
      }
      if (error?.code === 'executable_not_found' || error?.code === 'invalid_command') {
        throw unavailable('Executable not found or invalid.');
      }
      throw error;
    }
    if (saved.signature && saved.signature !== plan.signature) throw unavailable('Launch configuration or target changed.');
    return plan;
  }

  #resolveTurnTimeouts() {
    const loaded = loadOptionalProfilesConfig({
      configPath: this.#configPath(),
      env: this.#env(),
      homedir: this.#options.homedir
    });
    const settings = isPlainObject(loaded?.settings) ? loaded.settings : DEFAULT_SETTINGS;
    let stallTimeoutMs = isValidTimeoutMs(settings.stall_timeout_ms)
      ? settings.stall_timeout_ms
      : DEFAULT_STALL_TIMEOUT_MS;
    let turnTimeoutMs = isValidTimeoutMs(settings.turn_timeout_ms)
      ? settings.turn_timeout_ms
      : DEFAULT_TURN_TIMEOUT_MS;
    let acpIdleUnloadMs = isValidTimeoutMs(settings.acp_idle_unload_ms)
      ? settings.acp_idle_unload_ms
      : DEFAULT_ACP_IDLE_UNLOAD_MS;
    if (this.#options.stallTimeoutMs !== undefined) {
      if (!isValidTimeoutMs(this.#options.stallTimeoutMs)) {
        throw v2Error("config_invalid", `Invalid stallTimeoutMs: must be an integer between 0 and ${MAX_TIMEOUT_MS}.`, {
          retryable: false,
          details: { reason: "config_invalid", errors: [{ path: "$.settings.stall_timeout_ms", message: `must be an integer between 0 and ${MAX_TIMEOUT_MS}` }] }
        });
      }
      stallTimeoutMs = this.#options.stallTimeoutMs;
    }
    if (this.#options.turnTimeoutMs !== undefined) {
      if (!isValidTimeoutMs(this.#options.turnTimeoutMs)) {
        throw v2Error("config_invalid", `Invalid turnTimeoutMs: must be an integer between 0 and ${MAX_TIMEOUT_MS}.`, {
          retryable: false,
          details: { reason: "config_invalid", errors: [{ path: "$.settings.turn_timeout_ms", message: `must be an integer between 0 and ${MAX_TIMEOUT_MS}` }] }
        });
      }
      turnTimeoutMs = this.#options.turnTimeoutMs;
    }
    if (this.#options.acpIdleUnloadMs !== undefined) {
      if (!isValidTimeoutMs(this.#options.acpIdleUnloadMs)) {
        throw v2Error("config_invalid", `Invalid acpIdleUnloadMs: must be an integer between 0 and ${MAX_TIMEOUT_MS}.`, {
          retryable: false,
          details: { reason: "config_invalid", errors: [{ path: "$.settings.acp_idle_unload_ms", message: `must be an integer between 0 and ${MAX_TIMEOUT_MS}` }] }
        });
      }
      acpIdleUnloadMs = this.#options.acpIdleUnloadMs;
    }
    return { stallTimeoutMs, turnTimeoutMs, acpIdleUnloadMs };
  }

  #createRun({
    started,
    record,
    turn,
    driverName,
    launchPlan,
    promptRaw,
    mcpServers,
    externalSessionId,
    stallTimeoutMs = DEFAULT_STALL_TIMEOUT_MS,
    turnTimeoutMs = DEFAULT_TURN_TIMEOUT_MS,
    acpIdleUnloadMs = DEFAULT_ACP_IDLE_UNLOAD_MS,
    reuseFallback = null,
    requestedModel = record.model ?? null,
    requestedMode = record.mode ?? null,
    modelSpecified = false,
    modeSpecified = false
  }) {
    const turnController = new TurnController();
    const signal = turnController.beginTurn();
    const run = {
      instanceId: Symbol("run"),
      clock: this.#clock,
      turnController,
      signal,
      watchdog: null,
      stallTimeoutMs,
      turnTimeoutMs,
      acpIdleUnloadMs,
      reuseFallback,
      timeoutReason: null,
      started,
      phase: "spawn",
      method: null,
      silentSince: null,
      waitingSince: null,
      lastActivity: null,
      taskId: record.task_id,
      turnId: turn.turn_id,
      driverName,
      driver: null,
      record,
      turn,
      promptRaw,
      promptBlocks: promptRaw,
      launchPlan,
      mcpServers,
      requestedModel,
      requestedMode,
      modelSpecified,
      modeSpecified,
      previousModel: record.model ?? null,
      previousMode: record.mode ?? null,
      state: record.lifecycle_state,
      cancelRequested: false,
      cancelling: false,
      cancelReason: null,
      cancelPromise: null,
      cancelOutcome: null,
      closing: false,
      finalizing: false,
      finalized: false,
      finalizePromise: null,
      connectionAlive: true,
      sessionId: externalSessionId ?? record.external_session_id ?? null,
      outputChunks: [],
      events: [],
      deferredEvents: [],
      waiters: new Set(),
      permissionSeq: 0,
      permissions: null,
      childIdentityPromise: null,
      capturedChildStartTime: null,
      settlePromise: null,
      resolveSettle: null
    };
    run.settlePromise = new Promise((resolve) => {
      run.resolveSettle = resolve;
    });
    run.watchdog = new TurnWatchdog({
      stallTimeoutMs,
      turnTimeoutMs,
      clock: this.#clock,
      startedAt: started,
      onTimeout: (info) => this.#onTurnTimeout(run, info)
    });
    run.watchdog.start();
    this.#activeRuns.set(run.taskId, run);
    return run;
  }

  #onTurnTimeout(run, info) {
    if (!run || run.finalized || run.finalizing || run.finalizePromise || run.cancelRequested || run.closing || run.timeoutReason) {
      return;
    }
    if (typeof run.driver?.hasTerminalOutcome === "function" && run.driver.hasTerminalOutcome()) {
      return;
    }
    run.timeoutReason = info;
    if (typeof this.#logger?.warn === "function") {
      this.#logger.warn("v2_turn_timeout", {
        task_id: run.taskId,
        turn_id: run.turnId,
        reason: info.code,
        silent_for_ms: info.silentForMs,
        elapsed_ms: info.elapsedMs,
        count: 1
      });
    }
    try {
      this.#store?.appendEvent({
        task_id: run.taskId,
        turn_id: run.turnId,
        type: "turn_timeout",
        payload: {
          code: info.code,
          reason: info.reason,
          limit_ms: info.limitMs,
          stall_timeout_ms: run.stallTimeoutMs,
          turn_timeout_ms: run.turnTimeoutMs,
          silent_for_ms: info.silentForMs,
          elapsed_ms: info.elapsedMs
        }
      });
    } catch {
      // Timeout diagnostic event persistence is best effort.
    }
    // Shield real cancellation & cleanup from timer exit, matching Agent-Bridge registry.py:1180-1195.
    this.#trackBackground(this.#cancelRun(run, {
      reason: info.code,
      graceMs: 3000,
      persistCancelling: true
    }));
  }

  #progressSnapshot(record, turn = null) {
    const run = this.#activeRuns.get(record.task_id);
    if (run && (!turn || run.turnId === turn.turn_id)) return liveProgress(run);
    const target = turn ?? record.turns.at(-1);
    const diagnostics = target?.diagnostics;
    return progressFields(diagnostics);
  }

  #onProgress(run, { phase, method, prompt_delivered: delivery, activity }) {
    const beforeWrite = delivery === "unknown" && run.turn.prompt_delivered === false;
    if (beforeWrite && (run.cancelRequested || run.closing || run.finalizing || run.finalized)) {
      throw v2Error(ERROR_CODES.INTERNAL_ERROR, "Turn stopped before prompt write.", {
        details: { reason: "cancelled_before_write", phase: phase ?? "write" }
      });
    }
    if (run.finalizing || run.finalized) return;
    const now = this.#clock.now();
    if (phase) run.phase = phase;
    if (method !== undefined) run.method = method;
    if (phase === "execute") {
      if (run.silentSince === null) run.silentSince = now;
      run.watchdog?.enterExecution();
    }
    if (activity) {
      run.lastActivity = this.#nowIso();
      if (run.silentSince !== null && run.waitingSince === null) run.silentSince = now;
      run.watchdog?.recordActivity();
    }
    if (delivery === undefined || run.turn.prompt_delivered === true || delivery === run.turn.prompt_delivered) return;
    run.turn.prompt_delivered = delivery;
    try {
      this.#persist(run.record);
    } catch (error) {
      if (beforeWrite) {
        run.turn.prompt_delivered = false;
        run.turn.diagnostics.prompt_delivered = false;
        throw v2Error(ERROR_CODES.TASK_PERSIST_FAILED, "Cannot persist prompt delivery before write.", {
          details: { reason: "delivery_persist_failed", phase: "write" }
        });
      }
      run.deliveryPersistError = v2PlainError(error).code;
    }
  }

  #setLiveState(run, state) {
    if (!run || run.finalized) return;
    const record = run.record;
    const turn = run.turn;
    if (record.lifecycle_state === state && turn.state === state) return;
    record.lifecycle_state = state;
    turn.state = state;
    turn.outcome = state;
    turn.phase = phaseFromState(state);
    this.#persist(record);
    run.state = state;
    this.#wakeRun(run);
  }

  #onPermissionState(run, kind) {
    if (!run || run.finalized || run.finalizing || run.closing || run.cancelRequested || run.cancelling) return;
    const state = run.record.lifecycle_state;
    if (state === "cancelling" || v2TerminalPhase(state)) return;
    const pending = this.#coordinator.listPending(run.taskId);
    if (kind === "waiting_permission") {
      run.waitingSince ??= this.#clock.now();
      run.watchdog?.syncPendingApprovals(Math.max(1, pending.length));
      this.#setLiveState(run, "waiting_permission");
      return;
    }
    if (kind === "running") {
      run.watchdog?.syncPendingApprovals(pending.length);
      if (pending.length > 0) return;
      if (state === "waiting_permission") {
        if (run.silentSince !== null && run.waitingSince !== null) run.silentSince += this.#clock.now() - run.waitingSince;
        run.waitingSince = null;
        this.#setLiveState(run, "running");
      }
    }
  }

  #onPermissionAudit(run, event) {
    if (!run || run.finalized) return;
    try {
      this.#store.appendEvent({
        task_id: run.taskId,
        turn_id: event?.turn_id ?? run.turnId,
        type: typeof event?.type === "string" ? event.type : "permission_decision",
        payload: isPlainObject(event?.payload) ? event.payload : {}
      });
    } catch {
      // Permission audit persistence is best effort in the in-memory buffer.
    }
    this.#wakeRun(run);
  }

  #onDriverUpdate(run, event) {
    if (!run || this.#activeRuns.get(run.taskId) !== run || !isPlainObject(event) || typeof event.type !== "string") return;
    const payload = isPlainObject(event.payload) ? event.payload : {};
    const replay = event.replay === true;
    const late = event.late === true || run.finalized === true || run.finalizing === true;
    const entry = {
      type: event.type,
      payload,
      turn_id: late ? null : run.turnId,
      replay,
      late,
      unknown: event.unknown === true
    };
    if (!replay && !late) {
      if ((event.type === "tool_call" || event.type === "tool_call_update") && run.permissions) {
        const sessionId = run.sessionId ?? run.record.external_session_id ?? "";
        if (typeof sessionId === "string" && sessionId.length > 0) {
          try {
            run.permissions.observeSessionUpdate(sessionId, { sessionUpdate: event.type, ...payload }, { replay });
          } catch {
            // Cache observation is best effort.
          }
        }
      }
      run.events.push(entry);
      if (event.type === "agent_message_chunk" && run.driverName !== "codex") {
        const text = extractEventText(payload);
        if (typeof text === "string" && text.length > 0) run.outputChunks.push(text);
      }
      if (event.type === "end_turn") {
        // Buffer the end_turn event until finalization so waiters observe the terminal state and event together.
        run.deferredEvents.push(entry);
        return;
      }
    }
    try {
      this.#store.appendEvent({ task_id: run.taskId, ...entry });
    } catch {
      // Streaming events are best effort in the in-memory buffer.
    }
    this.#wakeRun(run);
  }

  #onDriverChildSpawned(run, info) {
    if (!run || run.finalizing || this.#activeRuns.get(run.taskId) !== run || !isPlainObject(info)) return;
    const pid = Number.isInteger(info.pid) && info.pid > 0 ? info.pid : null;
    if (pid === null) return;
    const startedAt = typeof info.startedAt === "string" && Number.isFinite(Date.parse(info.startedAt))
      ? info.startedAt
      : this.#nowIso();
    const command = typeof info.command === "string" && info.command.length > 0 ? info.command : run.driverName;
    const knownProcessStartedAt = isValidProcessStartTime(info.processStartedAt) ? info.processStartedAt : null;
    const child = { pid, started_at: startedAt, process_started_at: knownProcessStartedAt, command };
    run.record.active_child = child;
    const wasStarting = run.record.lifecycle_state === "starting";
    if (wasStarting) {
      run.record.lifecycle_state = "running";
      run.turn.state = "running";
      run.turn.phase = phaseFromState("running");
      run.turn.outcome = "running";
    }
    try {
      this.#persist(run.record);
    } catch (error) {
      if (typeof this.#logger?.warn === "function") {
        this.#logger.warn("v2_active_child_persist_failed", { task_id: run.taskId, error_code: v2PlainError(error).code, count: 1 });
      }
    }
    run.state = run.record.lifecycle_state;
    this.#wakeRun(run);
    if (knownProcessStartedAt) {
      run.capturedChildStartTime = { pid, started_at: startedAt, process_started_at: knownProcessStartedAt };
    } else {
      run.childIdentityPromise = this.#trackBackground(this.#captureChildIdentity(run, child));
    }
  }

  async #raceStartTime(promise, timeoutMs) {
    let timer = null;
    try {
      return await Promise.race([
        Promise.resolve(promise),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(null), timeoutMs);
        })
      ]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  async #queryChildStartTime(pid, { timeoutMs = 4000 } = {}) {
    if (this.#closeRequested) return { startedAt: null, error: null };
    const capture = this.#options.processStartTimeAsync ?? getProcessStartTimeAsync;
    let lastError = null;
    try {
      const startedAt = await this.#raceStartTime(
        capture(pid, { platform: this.#platform(), timeoutMs }),
        timeoutMs
      );
      if (isValidProcessStartTime(startedAt)) return { startedAt, error: null };
    } catch (error) {
      lastError = error;
    }
    if (this.#closeRequested) return { startedAt: null, error: lastError };
    const probeGetStart = this.#options.processProbe?.getStartTime;
    if (typeof probeGetStart === "function" && probeGetStart !== getProcessStartTime) {
      try {
        const fallback = await this.#raceStartTime(probeGetStart(pid), timeoutMs);
        if (isValidProcessStartTime(fallback)) return { startedAt: fallback, error: null };
      } catch (error) {
        lastError = error;
      }
    }
    return { startedAt: null, error: lastError };
  }

  #applyCapturedChildIdentity(run, child, startedAt) {
    if (!isValidProcessStartTime(startedAt)) return;
    run.capturedChildStartTime = { pid: child.pid, started_at: child.started_at, process_started_at: startedAt };
    if (run.finalizing && !run.finalized && run.record.active_child === child) {
      run.record.active_child = { ...child, process_started_at: startedAt };
      return;
    }
    if (this.#activeRuns.get(run.taskId) === run && !run.finalizing && !run.finalized &&
        run.record.active_turn_id === run.turnId && run.record.active_child === child) {
      run.record.active_child = { ...child, process_started_at: startedAt };
      try {
        this.#persist(run.record);
      } catch (error) {
        this.#logger?.warn?.("v2_child_identity_failed", {
          task_id: run.taskId,
          error_code: v2PlainError(error).code,
          count: 1
        });
      }
      return;
    }
    const uncommitted = this.#uncommittedFinals.get(run.taskId);
    if (uncommitted && uncommitted.latest_turn_id === run.turnId) {
      if (uncommitted.active_child &&
          uncommitted.active_child.pid === child.pid &&
          uncommitted.active_child.started_at === child.started_at &&
          !uncommitted.active_child.process_started_at) {
        uncommitted.active_child = { ...uncommitted.active_child, process_started_at: startedAt };
      }
      return;
    }
    if (run.finalized && this.#store?.isOpen) {
      // Cache OS start time on any retained idle entry for this PID.
      this.#idlePool.updateChildProcessStartedAt(run.taskId, child.pid, startedAt);
      const latest = this.#store.getRecord(run.taskId);
      if (latest?.latest_turn_id === run.turnId &&
          latest.active_child &&
          latest.active_child.pid === child.pid &&
          latest.active_child.started_at === child.started_at &&
          !latest.active_child.process_started_at) {
        const draft = structuredClone(latest);
        draft.active_child = { ...draft.active_child, process_started_at: startedAt };
        try {
          this.#persist(draft);
        } catch (error) {
          this.#logger?.warn?.("v2_child_identity_failed", {
            task_id: run.taskId,
            error_code: v2PlainError(error).code,
            count: 1
          });
        }
      } else if (
        latest?.latest_turn_id === run.turnId &&
        !this.#activeRuns.has(run.taskId) &&
        this.#idlePool.has(run.taskId) &&
        latest.idle_child &&
        latest.idle_child.pid === child.pid &&
        latest.idle_child.started_at === child.started_at &&
        !latest.idle_child.process_started_at
      ) {
        const draft = structuredClone(latest);
        draft.idle_child = { ...draft.idle_child, process_started_at: startedAt };
        try {
          this.#persist(draft, { retainOwner: true });
        } catch (error) {
          this.#logger?.warn?.("v2_child_identity_failed", {
            task_id: run.taskId,
            error_code: v2PlainError(error).code,
            count: 1
          });
        }
      }
    }
  }

  async #captureChildIdentity(run, child) {
    const probe = this.#options.processProbe ?? createDefaultProcessProbe();
    const timeoutMs = Number.isFinite(probe.timeoutMs) && probe.timeoutMs > 0 ? probe.timeoutMs : 4000;
    const retryDelayMs = Number.isFinite(this.#options.childIdentityRetryDelayMs)
      ? Math.max(0, this.#options.childIdentityRetryDelayMs)
      : 200;
    let startedAt = null;
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (this.#closeRequested || childExited(probe, child.pid)) return null;
      const result = await this.#queryChildStartTime(child.pid, { timeoutMs });
      if (result.startedAt) {
        startedAt = result.startedAt;
        break;
      }
      lastError = result.error;
      if (attempt === 0 && !this.#closeRequested && !childExited(probe, child.pid)) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, retryDelayMs);
          if (typeof timer.unref === "function") timer.unref();
        });
      }
    }
    if (!startedAt) {
      if (!this.#closeRequested && !childExited(probe, child.pid)) {
        this.#logger?.warn?.("v2_child_identity_failed", {
          task_id: run.taskId,
          error_code: lastError ? v2PlainError(lastError).code : "start_time_unavailable",
          count: 1
        });
      }
      return null;
    }
    this.#applyCapturedChildIdentity(run, child, startedAt);
    return startedAt;
  }

  #onDriverSessionId(run, sessionId) {
    if (!run || run.finalizing || this.#activeRuns.get(run.taskId) !== run || typeof sessionId !== "string" || sessionId.length === 0) return;
    run.sessionId = sessionId;
    run.record.external_session_id = sessionId;
    run.turn.external_session_id = sessionId;
    try {
      this.#persist(run.record);
    } catch (error) {
      if (typeof this.#logger?.warn === "function") {
        this.#logger.warn("v2_session_persist_failed", { task_id: run.taskId, error_code: v2PlainError(error).code, count: 1 });
      }
    }
    this.#wakeRun(run);
  }

  #onPermissionRequest(run, params, driverContext = null) {
    return new Promise((resolve) => {
      const signal = driverContext?.signal ?? run?.signal ?? null;
      if (!run || !run.permissions || run.cancelRequested || run.closing || run.finalizing || run.finalized || signal?.aborted) {
        resolve({ outcome: { outcome: "cancelled" } });
        return;
      }
      run.permissionSeq += 1;
      const requestId = "perm_" + run.permissionSeq;
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      const context = {
        requestId,
        signal,
        respondResult: (value) => finish(value)
      };
      Promise.resolve()
        .then(() => run.permissions.handleAgentRequest("session/request_permission", params, context))
        .then(() => finish({ outcome: { outcome: "cancelled" } }), () => finish({ outcome: { outcome: "cancelled" } }));
    });
  }

  #cancelRun(run, { reason = null, graceMs = 3000, persistCancelling = true } = {}) {
    if (!run || run.finalized) return run?.finalizePromise ?? Promise.resolve(null);
    if (run.finalizePromise && !run.cancelRequested) return run.finalizePromise;
    if (run.cancelPromise) return run.cancelPromise;
    run.watchdog?.dispose();
    run.cancelRequested = true;
    run.cancelling = true;
    if (run.cancelReason === null && reason !== null) run.cancelReason = reason;
    if (persistCancelling && !run.closing) {
      try {
        this.#setLiveState(run, "cancelling");
      } catch {
        // Best effort persisting cancelling state; proceed with immediate teardown.
      }
    }
    try {
      this.#coordinator.cancelTaskRequests(run.taskId);
    } catch {
      // Pending permission cleanup is best effort.
    }
    try {
      if (run.permissions && typeof run.sessionId === "string" && run.sessionId.length > 0) {
        run.permissions.cancelSessionPermissions(run.sessionId, "task_cancelled");
      }
    } catch {
      // Session permission cleanup is best effort.
    }
    try {
      run.permissions?.dispose();
    } catch {
      // Permission disposal is best effort.
    }
    run.cancelGraceMs = graceMs;
    this.#wakeRun(run);
    run.cancelPromise = Promise.resolve()
      .then(() => run.turnController.requestCancel())
      .then(() => {
        if (run.driverCancelPromise) return run.driverCancelPromise;
        if (run.driver && !run.finalized && !run.finalizing) {
          run.driverCancelPromise = Promise.resolve()
            .then(() => run.driver.cancel({ reason: run.cancelReason, graceMs: run.cancelGraceMs ?? graceMs }))
            .catch((error) => ({ cancelled: false, forcedCancel: true, error: v2PlainError(error) }));
          return run.driverCancelPromise;
        }
        return { cancelled: true, forcedCancel: false };
      })
      .catch((error) => ({ cancelled: false, forcedCancel: true, error: v2PlainError(error) }));
    return run.cancelPromise;
  }

  #startDriver(run, { reusedEntry = null } = {}) {
    if (run.cancelRequested || run.closing || run.signal?.aborted) {
      if (reusedEntry?.driver) {
        this.#trackBackground(reusedEntry.driver.close().catch(() => {}));
      }
      this.#trackBackground(this.#finalizeRun(run, {
        ok: true,
        result: {
          externalSessionId: run.sessionId ?? null,
          stopReason: "cancelled",
          usage: null,
          diagnostics: { phase: "spawn", prompt_delivered: false }
        }
      }));
      return;
    }
    let driver;
    const reuseConnection = Boolean(reusedEntry?.driver);
    try {
      driver = reuseConnection
        ? reusedEntry.driver
        : createAgentDriver({
            driver: run.driverName,
            launchPlan: run.launchPlan,
            logger: this.#logger,
            ...(this.#options.requestTimeoutMs !== undefined ? { requestTimeoutMs: this.#options.requestTimeoutMs } : {})
          });
    } catch (error) {
      this.#trackBackground(this.#finalizeRun(run, { ok: false, error }));
      return;
    }
    run.driver = driver;
    run.turnController.setActiveController({
      hasActivePrompt: () => typeof driver.hasActivePrompt === "function" ? driver.hasActivePrompt() : Boolean(run.driver && !run.finalized),
      requestCancelActivePrompt: () => {
        if (!run.driverCancelPromise) {
          try {
            run.driverCancelPromise = Promise.resolve(
              driver.cancel({ reason: run.cancelReason, graceMs: run.cancelGraceMs ?? 3000 })
            ).catch((error) => ({ cancelled: false, forcedCancel: true, error: v2PlainError(error) }));
          } catch (error) {
            run.driverCancelPromise = Promise.resolve({ cancelled: false, forcedCancel: true, error: v2PlainError(error) });
          }
        }
        return run.driverCancelPromise.then((outcome) => outcome?.cancelled === true);
      }
    });
    try {
      run.permissions = new PermissionController({
        taskId: run.taskId,
        cwd: run.record.cwd,
        permission_mode: run.record.permission_mode,
        coordinator: this.#coordinator,
        platform: this.#platform(),
        now: () => this.#nowIso(),
        logger: this.#logger,
        secrets: [],
        resolveTurnId: () => run.turnId,
        onPermissionStateChange: (kind) => this.#onPermissionState(run, kind),
        auditSink: async (event) => {
          this.#onPermissionAudit(run, event);
        },
        isConnectionAlive: () => run.connectionAlive !== false && !run.finalizing && !run.finalized && !run.cancelRequested,
        beforeRespond: () => Promise.resolve()
      });
    } catch (error) {
      this.#trackBackground(this.#finalizeRun(run, { ok: false, error }));
      return;
    }
    let driverPromise;
    try {
      driverPromise = driver.runTurn({
        turnId: run.turnId,
        signal: run.signal,
        cwd: run.record.cwd,
        promptBlocks: run.promptBlocks,
        externalSessionId: run.sessionId ?? null,
        permissionMode: run.record.permission_mode ?? "workspace-write",
        model: run.requestedModel ?? null,
        mode: run.requestedMode ?? null,
        agentId: run.record.agent_id ?? null,
        mcpServers: run.mcpServers,
        ...(reuseConnection ? {
          reuseConnection: true,
          reusedChildProcessStartedAt: reusedEntry.childProcessStartedAt ?? null
        } : {}),
        onProgress: (progress) => this.#onProgress(run, progress),
        onChildSpawned: (info) => this.#onDriverChildSpawned(run, info),
        onSessionId: (id) => this.#onDriverSessionId(run, id),
        onSessionUpdate: (event) => this.#onDriverUpdate(run, event),
        onPermissionRequest: (params, ctx) => this.#onPermissionRequest(run, params, ctx)
      });
    } catch (error) {
      this.#trackBackground(this.#finalizeRun(run, { ok: false, error }));
      return;
    }
    if (run.cancelRequested || run.turnController.hasPendingCancel) {
      void run.turnController.applyPendingCancel();
    }
    Promise.resolve(driverPromise).then(
      (result) => this.#trackBackground(this.#finalizeRun(run, { ok: true, result })),
      (error) => this.#trackBackground(this.#finalizeRun(run, { ok: false, error }))
    );
  }

  #snapshotFromError(errorPlain, driverDiagnostics = null) {
    const details = isPlainObject(errorPlain?.details) ? errorPlain.details : null;
    const diag = isPlainObject(driverDiagnostics) ? driverDiagnostics : null;
    if (!details && !diag) return null;
    return {
      exit_code: Number.isInteger(diag?.exit_code)
        ? diag.exit_code
        : (Number.isInteger(details?.exit_code) ? details.exit_code : null),
      signal: typeof diag?.signal === "string"
        ? diag.signal
        : (typeof details?.signal === "string" ? details.signal : null),
      stderr_summary: diag?.stderr_summary ?? details?.stderr_summary ?? null
    };
  }

  // Adapted from openclaw/acpx@efc2088a src/runtime/engine/manager.ts:2039-2064 (finalizeRuntimeTurn).
  #finalizeRun(run, outcome) {
    if (!run) return Promise.resolve();
    if (run.finalizePromise) return run.finalizePromise;
    if (run.finalized) return Promise.resolve();
    const cancelWon = run.cancelRequested === true || run.closing === true;
    run.finalizing = true;
    run.finalizePromise = this.#performFinalizeRun(run, outcome, { cancelWon });
    return run.finalizePromise;
  }

  async #performFinalizeRun(run, outcome, { cancelWon }) {
    const businessPhase = liveProgress(run).phase;
    const diagSecrets = collectEnvSecrets(run.launchPlan?.env);
    let computedTerminalState = "failed";
    run.phase = "finalize";
    try {
      run.watchdog?.dispose();
      run.turnController?.clearActiveController();
      run.turnController?.endTurn();
      if (cancelWon && run.cancelPromise) {
        try {
          if (run.closing || this.#closeRequested) {
            let cancelTimer = null;
            try {
              run.cancelOutcome = await Promise.race([
                run.cancelPromise,
                new Promise((resolve) => {
                  cancelTimer = setTimeout(() => resolve(null), 250);
                  if (typeof cancelTimer.unref === "function") cancelTimer.unref();
                })
              ]);
            } finally {
              if (cancelTimer !== null) clearTimeout(cancelTimer);
            }
          } else {
            run.cancelOutcome = await run.cancelPromise;
          }
        } catch {
          run.cancelOutcome = null;
        }
      }
      try {
        run.permissions?.dispose();
      } catch {
        // Permission cleanup is best effort during finalization.
      }
      try {
        this.#coordinator.cancelTaskRequests(run.taskId);
      } catch {
        // Coordinator cleanup is best effort during finalization.
      }
      const ok = outcome.ok === true;
      const driverResult = ok ? outcome.result : null;
      const terminalBeforeCancel = ok
        ? driverResult?.terminalBeforeCancel === true
        : outcome.error?.terminalBeforeCancel === true;
      const effectiveCancelWon = cancelWon && !terminalBeforeCancel;
      const timedOutPreview = run.timeoutReason !== null && !terminalBeforeCancel;
      const retainCandidate = Boolean(
        run.driverName === "acp" &&
        run.acpIdleUnloadMs > 0 &&
        this.#idlePool.maxIdleConnections > 0 &&
        !this.#closeRequested &&
        !run.closing &&
        ok &&
        !effectiveCancelWon &&
        !timedOutPreview &&
        typeof run.sessionId === "string" &&
        run.sessionId.length > 0 &&
        run.driver &&
        typeof run.driver.hasReusableSession === "function" &&
        run.driver.hasReusableSession(run.sessionId) === true
      );

      let retainedDriver = false;
      let closeOutcome = null;
      if (retainCandidate) {
        retainedDriver = true;
      } else {
        try {
          if (run.driver) {
            if (run.closing || this.#closeRequested) {
              let closeTimer = null;
              try {
                closeOutcome = await Promise.race([
                  run.driver.close(),
                  new Promise((resolve) => {
                    closeTimer = setTimeout(() => resolve({ exitConfirmed: false }), 500);
                  })
                ]);
              } finally {
                if (closeTimer !== null) clearTimeout(closeTimer);
              }
            } else {
              closeOutcome = await run.driver.close();
            }
          }
        } catch {
          closeOutcome = { exitConfirmed: false };
        }
      }
      run.connectionAlive = false;
      const driverExitStatus = closeOutcome ?? run.driver?.exitStatus ?? null;
      const probe = this.#options.processProbe ?? createDefaultProcessProbe();
      let child = run.record.active_child;
      const hadSpawnedChild = child !== null;
      const retainedChildStartTime = retainedDriver
        ? (run.capturedChildStartTime?.pid === child?.pid ? run.capturedChildStartTime.process_started_at : child?.process_started_at ?? null)
        : null;
      const retainedChildInfo = retainedDriver && child
        ? {
            pid: child.pid,
            started_at: child.started_at,
            process_started_at: retainedChildStartTime ?? child.process_started_at ?? null,
            command: child.command
          }
        : null;
      const driverConfirmedExit = driverExitStatus?.exitConfirmed === true &&
        !(effectiveCancelWon && run.cancelOutcome && run.cancelOutcome.cancelled === false);
      if (retainedDriver) {
        // ADR 0003 §4: idle connections are tracked separately from active_child so
        // terminal tasks are never mistaken for in-progress runs, while idle_child
        // preserves PID/start-time identity on disk for SIGKILL crash recovery.
        run.record.active_child = null;
        run.record.idle_child = retainedChildInfo;
        child = null;
      } else {
        run.record.idle_child = null;
        if (child && (childExited(probe, child.pid) || (!this.#options.processProbe && driverConfirmedExit))) {
          run.record.active_child = null;
          child = null;
        } else if (child && !child.process_started_at) {
        let captured = run.capturedChildStartTime?.pid === child.pid &&
          run.capturedChildStartTime?.started_at === child.started_at
          ? run.capturedChildStartTime.process_started_at
          : null;
        if (!this.#closeRequested) {
          const waitMs = Number.isFinite(probe.timeoutMs) && probe.timeoutMs > 0
            ? Math.max(1, Math.min(Math.floor(probe.timeoutMs / 2), 1500))
            : 1500;
          if (!captured && run.childIdentityPromise) {
            let waitTimer = null;
            try {
              captured = await Promise.race([
                run.childIdentityPromise.catch(() => null),
                new Promise((resolve) => {
                  waitTimer = setTimeout(() => resolve(null), waitMs);
                })
              ]);
            } finally {
              if (waitTimer !== null) clearTimeout(waitTimer);
            }
          }
          if (!captured && !childExited(probe, child.pid)) {
            const retry = await this.#queryChildStartTime(child.pid, { timeoutMs: waitMs });
            captured = retry.startedAt;
          }
          if (!captured &&
              run.capturedChildStartTime?.pid === child.pid &&
              run.capturedChildStartTime?.started_at === child.started_at) {
            captured = run.capturedChildStartTime.process_started_at;
          }
        }
        if (childExited(probe, child.pid) || (!this.#options.processProbe && driverConfirmedExit)) {
          run.record.active_child = null;
          child = null;
        } else if (isValidProcessStartTime(captured)) {
          run.record.active_child = { ...child, process_started_at: captured };
          child = run.record.active_child;
        }
      }
      }
      const exitUnconfirmed = hadSpawnedChild && child !== null && (
        driverExitStatus?.exitConfirmed === false ||
        (effectiveCancelWon && run.cancelOutcome && run.cancelOutcome.cancelled === false)
      );
      const timedOut = run.timeoutReason !== null && !terminalBeforeCancel;
      let terminalState;
      if (timedOut) {
        terminalState = exitUnconfirmed ? "unknown" : "failed";
      } else if (effectiveCancelWon) {
        if (exitUnconfirmed) {
          terminalState = "unknown";
        } else if (ok) {
          terminalState = "cancelled";
        } else if (run.cancelOutcome && run.cancelOutcome.cancelled === true) {
          terminalState = "cancelled";
        } else if (driverExitStatus?.exitConfirmed === true && !run.cancelOutcome) {
          terminalState = "cancelled";
        } else {
          terminalState = "unknown";
        }
      } else {
        if (!ok && exitUnconfirmed) {
          terminalState = "unknown";
        } else {
          terminalState = ok ? "completed" : "failed";
        }
      }
      const forced = (terminalState === "cancelled" || timedOut) && !exitUnconfirmed && (
        run.cancelOutcome?.forcedCancel === true ||
        driverExitStatus?.forced === true ||
        run.driver?.exitStatus?.forced === true ||
        (isPlainObject(driverResult?.diagnostics) && driverResult.diagnostics.forced_cancel === true)
      );
      let errorPlain = null;
      if (timedOut) {
        const timeoutInfo = run.timeoutReason;
        const timeoutMessage = timeoutInfo.code === "stalled"
          ? `Agent produced no valid activity for ${timeoutInfo.limitMs}ms (stall_timeout_ms).`
          : `Turn exceeded total duration limit of ${timeoutInfo.limitMs}ms (turn_timeout_ms).`;
        errorPlain = v2Error(timeoutInfo.code, timeoutMessage, {
          retryable: false,
          details: {
            phase: businessPhase,
            reason: timeoutInfo.code,
            stall_timeout_ms: run.stallTimeoutMs,
            turn_timeout_ms: run.turnTimeoutMs,
            silent_for_ms: timeoutInfo.silentForMs,
            elapsed_ms: timeoutInfo.elapsedMs,
            ...(exitUnconfirmed ? { exit_unconfirmed: true } : {})
          }
        });
      } else if (!ok) {
        errorPlain = redactStructuredValue(v2PlainError(outcome.error), diagSecrets);
        if (errorPlain.details.phase !== businessPhase) {
          errorPlain.details.phase = businessPhase;
        }
        if (run.method) errorPlain.details.method = run.method;
        if (errorPlain.code === "process_exited") errorPlain.code = "agent_process_exited";
        if (terminalState === "cancelled" && effectiveCancelWon && (
          errorPlain.details?.reason === "cancelled_before_write" ||
          errorPlain.details?.reason === "connection_closed" ||
          errorPlain.details?.cause_code === "process_exited" ||
          run.turn.prompt_delivered === false ||
          errorPlain.code === "agent_process_exited" ||
          (run.closing && errorPlain.details?.reason === "runtime_closed")
        )) {
          errorPlain = null;
        } else if (
          !effectiveCancelWon &&
          run.turn.prompt_delivered !== false &&
          (errorPlain.code === "agent_process_exited" ||
            (errorPlain.code === "protocol_error" && errorPlain.details?.jsonrpc_code == null))
        ) {
          terminalState = "unknown";
        }
      } else if (terminalState === "unknown") {
        errorPlain = v2Error(ERROR_CODES.PROCESS_EXITED, "The external agent process exited without a confirmed result.", {
          retryable: false,
          details: { phase: "cancel", reason: "termination_unconfirmed" }
        });
      }
      computedTerminalState = terminalState;
      const finishedAt = this.#nowIso();
      const turn = run.turn;
      let stopReason = null;
      if (timedOut) {
        stopReason = run.timeoutReason.code;
      } else if (terminalState === "completed") {
        stopReason = typeof driverResult?.stopReason === "string" && driverResult.stopReason.length > 0
          ? driverResult.stopReason
          : "end_turn";
      } else if (terminalState === "cancelled") {
        stopReason = "cancelled";
      }
      const promptDelivered = turn.prompt_delivered;
      let reason = null;
      if (timedOut) reason = run.timeoutReason.code;
      else if (terminalState === "cancelled") reason = run.cancelReason ? "cancel_requested" : "cancelled";
      else if (terminalState === "unknown") reason = effectiveCancelWon ? "cancel_termination_unconfirmed" : "prompt_response_unknown";
      else if (terminalState === "failed") reason = isPlainObject(errorPlain?.details) && typeof errorPlain.details.phase === "string"
        ? errorPlain.details.phase
        : "turn_running";
      const forcedPersist = (terminalState === "cancelled" || timedOut) && !exitUnconfirmed ? forced : false;
      const provisional = {
        ...turn,
        phase: terminalState,
        state: terminalState,
        stop_reason: stopReason,
        prompt_delivered: promptDelivered,
        forced_cancel: forcedPersist,
        reason,
        error: errorPlain,
        finished_at: finishedAt
      };
      for (const deferred of run.deferredEvents) {
        try {
          this.#store.appendEvent({
            task_id: run.taskId,
            turn_id: run.turnId,
            type: deferred.type,
            payload: deferred.payload,
            unknown: deferred.unknown === true,
            replay: false,
            late: false
          });
        } catch {
          // Deferred terminal events are best effort in the in-memory buffer.
        }
      }
      const driverDiagnostics = driverResult?.diagnostics ?? outcome.error?.diagnostics;
      const assembled = assembleTurnResult({
        task: run.record,
        turn: provisional,
        finalText: run.driverName === "codex" ? driverResult?.finalText ?? "" : undefined,
        events: run.events,
        snapshot: this.#snapshotFromError(errorPlain, driverDiagnostics),
        secrets: diagSecrets,
        finalizedAt: finishedAt
      });
      const errorDetailsDiagnostics = {};
      if (!ok && isPlainObject(errorPlain?.details)) {
        for (const key of ["warnings", "stream_error", "drain_timeout", "exit_timeout"]) {
          if (errorPlain.details[key] !== undefined) errorDetailsDiagnostics[key] = errorPlain.details[key];
        }
      }
      const { stderr_summary: _driverStderr, ...restDriverDiagnostics } = redactStructuredValue(driverDiagnostics ?? {}, diagSecrets);
      const diagnostics = {
        ...assembled.diagnostics,
        ...errorDetailsDiagnostics,
        ...restDriverDiagnostics,
        ...liveProgress(run),
        phase: businessPhase,
        delivery_evidence: deliveryEvidence(run),
        method: run.method ?? errorPlain?.details?.method ?? null,
        cause: timedOut ? run.timeoutReason.code : (driverDiagnostics?.cause ?? errorPlain?.details?.reason ?? errorPlain?.code ?? null),
        prompt_delivered: promptDelivered,
        retry_safe: promptDelivered === false
      };
      if (timedOut) {
        diagnostics.timeout_reason = run.timeoutReason.code;
        diagnostics.stall_timeout_ms = run.stallTimeoutMs;
        diagnostics.turn_timeout_ms = run.turnTimeoutMs;
        diagnostics.silent_for_ms = run.timeoutReason.silentForMs;
        diagnostics.elapsed_ms = run.timeoutReason.elapsedMs;
      }
      if (run.deliveryPersistError) diagnostics.delivery_persist_error = run.deliveryPersistError;
      if (run.cancelReason && (terminalState === "cancelled" || timedOut)) diagnostics.cancel_reason = run.cancelReason;
      if (run.reuseFallback && diagnostics.connection_reused === undefined) {
        diagnostics.connection_reused = false;
        diagnostics.reuse_fallback = run.reuseFallback;
      }
      if (retainedDriver) {
        diagnostics.connection_retained = true;
        diagnostics.acp_idle_unload_ms = run.acpIdleUnloadMs;
      }
      diagnostics.forced_cancel = forcedPersist;
      const usage = assembled.usage ?? (ok && isPlainObject(driverResult?.usage) ? driverResult.usage : null);
      turn.state = terminalState;
      turn.phase = terminalState;
      turn.outcome = terminalState;
      turn.stop_reason = stopReason;
      turn.output_text = assembled.output_text;
      turn.tool_calls_summary = Array.isArray(assembled.tool_calls) ? assembled.tool_calls : [];
      turn.usage = usage;
      turn.error = errorPlain ?? (assembled.error ?? null);
      turn.diagnostics = diagnostics;
      turn.forced_cancel = forcedPersist;
      turn.prompt_delivered = promptDelivered;
      turn.reason = reason;
      turn.external_session_id = run.sessionId ?? run.record.external_session_id ?? null;
      turn.completed_at = finishedAt;
      turn.finished_at = finishedAt;
      const record = run.record;
      record.lifecycle_state = terminalState;
      record.forced_cancel = forcedPersist;
      record.active_turn_id = null;
      record.latest_turn_id = run.turnId;
      record.last_error = errorPlain ?? null;
      record.cancel_requested_at = null;
      if (run.driverName === "acp") {
        const acpDriverDiagnostics = isPlainObject(driverDiagnostics) ? driverDiagnostics : {};
        if (terminalState === "completed") {
          if (acpDriverDiagnostics.model_not_supported === true) {
            record.model = run.previousModel ?? null;
          } else if (typeof acpDriverDiagnostics.applied_model === "string") {
            record.model = acpDriverDiagnostics.applied_model;
          } else if (run.requestedModel !== null) {
            record.model = run.requestedModel;
          } else if (run.modelSpecified) {
            record.model = null;
          }
          if (acpDriverDiagnostics.mode_not_supported === true) {
            record.mode = run.previousMode ?? null;
          } else if (typeof acpDriverDiagnostics.applied_mode === "string") {
            record.mode = acpDriverDiagnostics.applied_mode;
          } else if (run.requestedMode !== null) {
            record.mode = run.requestedMode;
          } else if (run.modeSpecified) {
            record.mode = null;
          }
        } else {
          record.model = run.previousModel ?? null;
          record.mode = run.previousMode ?? null;
        }
      }
      const shouldRetainAfterPersist = retainedDriver &&
        !this.#closeRequested &&
        !run.closing &&
        terminalState === "completed" &&
        run.driver?.hasReusableSession?.(run.sessionId) === true;
      if (retainedDriver && !shouldRetainAfterPersist) {
        run.record.idle_child = null;
        delete diagnostics.connection_retained;
        delete diagnostics.acp_idle_unload_ms;
        try {
          await run.driver?.close();
        } catch {
          // Best effort cleanup if driver became unhealthy before persist.
        }
      }
      try {
        this.#persist(record, { retainOwner: shouldRetainAfterPersist });
      } catch (persistError) {
        if (shouldRetainAfterPersist && run.driver) {
          try {
            await run.driver.close();
          } catch {
            // Avoid leaking an idle child process when final persistence fails.
          }
        }
        throw persistError;
      }
      if (this.#activeRuns.get(run.taskId) === run) this.#activeRuns.delete(run.taskId);
      if (shouldRetainAfterPersist) {
        const retainedEntry = this.#idlePool.retain({
          taskId: run.taskId,
          driver: run.driver,
          ownerInstanceId: this.#store.ownerInstanceId,
          externalSessionId: run.sessionId,
          cwd: run.record.cwd,
          launchSignature: run.launchPlan?.signature ?? "",
          permissionMode: run.record.permission_mode ?? "workspace-write",
          mcpServersSignature: computeMcpServersSignature(run.mcpServers),
          idleUnloadMs: run.acpIdleUnloadMs,
          childInfo: {
            ...(run.driver.childInfo ?? {}),
            ...(retainedChildStartTime ? { processStartedAt: retainedChildStartTime } : {})
          }
        });
        if (!retainedEntry) {
          try {
            this.#store.releaseIdleOwner(run.taskId);
          } catch {
            // Best effort release if pool closed concurrently.
          }
        }
      }
      try {
        this.#store.retainTerminalEvents(run.taskId);
      } catch {
        // Terminal event retention is best effort.
      }
      run.finalized = true;
      this.#wakeRun(run);
    } catch (error) {
      if (typeof this.#logger?.warn === "function") {
        this.#logger.warn("v2_turn_finalize_failed", {
          task_id: run.taskId,
          turn_id: run.turnId,
          error_code: v2PlainError(error).code,
          count: 1
        });
      }
      try {
        const failure = v2Error(ERROR_CODES.TASK_PERSIST_FAILED, "Failed to finalize the turn record.", {
          details: { phase: "finalize", reason: "finalization_failed", cause: v2PlainError(error).code,
            original_error: run.turn.error ?? null }
        });
        run.turn.error = run.record.last_error = failure;
        run.turn.stop_reason = null;
        run.turn.finished_at = run.turn.completed_at = this.#nowIso();
        run.turn.diagnostics = {
          ...run.turn.diagnostics, ...liveProgress(run), phase: "finalize", method: run.method,
          error_code: failure.code, error_message: failure.message, error_class: failure.code,
          reason: failure.details.reason, prompt_delivered: run.turn.prompt_delivered,
          delivery_evidence: deliveryEvidence(run),
          retry_safe: run.turn.prompt_delivered === false
        };
        const fallbackState = computedTerminalState === "unknown" ? "unknown" : "failed";
        run.record.lifecycle_state = fallbackState;
        run.record.active_turn_id = null;
        run.record.latest_turn_id = run.turnId;
        run.turn.state = fallbackState;
        run.turn.phase = fallbackState;
        run.turn.outcome = fallbackState;
        run.turn.forced_cancel = null;
        run.turn.output_text = typeof run.turn.output_text === "string" ? run.turn.output_text : "";
        this.#persist(run.record);
      } catch (fallbackError) {
        run.turn.diagnostics.persistence_failed = true;
        this.#uncommittedFinals.set(run.taskId, structuredClone(run.record));
        this.#logger?.warn?.("v2_terminal_persist_failed", {
          task_id: run.taskId, error_code: v2PlainError(fallbackError).code, count: 1
        });
      }
      if (this.#activeRuns.get(run.taskId) === run) this.#activeRuns.delete(run.taskId);
      run.finalized = true;
      this.#wakeRun(run);
    } finally {
      run.watchdog?.dispose();
      run.finalizing = false;
      if (typeof run.resolveSettle === "function") run.resolveSettle();
    }
  }

  async #waitForDispatchProgress(run, waitMs) {
    const deadline = Date.now() + waitMs;
    for (;;) {
      if (this.#closeRequested) break;
      const record = this.#store.getRecord(run.taskId) ?? run.record;
      const state = record.lifecycle_state;
      if (v2TerminalPhase(state) || state === "waiting_permission") break;
      if (run.finalized) break;
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const signal = await this.#awaitRunSignal(run, remaining);
      if (signal === "closed") break;
    }
  }

  async #waitForRespondProgress(taskId, baselineState, waitMs) {
    const deadline = Date.now() + waitMs;
    for (;;) {
      if (this.#closeRequested) break;
      const record = this.#store.getRecord(taskId);
      if (!record) break;
      const state = record.lifecycle_state;
      const pending = this.#coordinator.listPending(taskId);
      if (v2TerminalPhase(state) || pending.length > 0 || state !== baselineState) break;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return true;
      const run = this.#activeRuns.get(taskId);
      if (!run) break;
      const signal = await this.#awaitRunSignal(run, remaining);
      if (signal === "timeout") return true;
      if (signal === "closed") break;
    }
    return false;
  }

  async #runV2Tool(toolName, rawArgs, fn) {
    if (this.#closeRequested) {
      return {
        ok: false,
        error: this.#mapError(v2Error(ERROR_CODES.INTERNAL_ERROR, "Conductor runtime is closing and does not accept new work.", {
          retryable: false,
          details: { reason: "runtime_closing" }
        }))
      };
    }
    const validation = validateToolInput(toolName, rawArgs);
    if (!validation.ok) return { ok: false, error: validation.error };
    const execution = (async () => {
      try {
        return await fn(validation.value);
      } catch (error) {
        return { ok: false, error: this.#mapError(error) };
      }
    })();
    this.#inFlight.add(execution);
    execution.finally(() => this.#inFlight.delete(execution));
    return execution;
  }

  handleDiscoverAgents(rawArgs) {
    return this.#runV2Tool("acp_discover_agents", rawArgs, (args) => this.#discoverAgents(args));
  }

  handleDispatch(rawArgs) {
    return this.#runV2Tool("acp_dispatch", rawArgs, (args) => this.#dispatch(args));
  }

  handleInspect(rawArgs) {
    return this.#runV2Tool("acp_inspect", rawArgs, (args) => this.#inspect(args));
  }

  handleRespondPermission(rawArgs) {
    return this.#runV2Tool("acp_respond_permission", rawArgs, (args) => this.#respondPermission(args));
  }

  handleCancel(rawArgs) {
    return this.#runV2Tool("acp_cancel", rawArgs, (args) => this.#cancel(args));
  }

  async #discoverAgents(args) {
    this.#assertOpen();
    const sessionPreflight = args.session_preflight === true;
    const preflightCwd = sessionPreflight ? v2ValidateCwd(args.cwd) : null;
    const discoveryOptions = {
      dataDir: this.#dataDir(),
      configPath: this.#configPath(),
      refresh: args.refresh === true,
      customAgent: args.custom_agent ?? null,
      agentId: args.agent_id ?? null,
      sessionPreflight,
      cwd: preflightCwd,
      env: this.#env(),
      platform: this.#platform()
    };
    if (Number.isFinite(this.#options.probeTimeoutMs)) discoveryOptions.probeTimeoutMs = this.#options.probeTimeoutMs;
    if (Number.isFinite(this.#options.cacheTtlMs)) discoveryOptions.cacheTtlMs = this.#options.cacheTtlMs;
    const result = await discoverAgents(discoveryOptions);
    const agents = Array.isArray(result.agents) ? result.agents.map(v2PublicAgentSnapshot).filter(Boolean) : [];
    if (sessionPreflight && args.agent_id && agents.length === 0) {
      const machineAvailableIds = cachedAvailableIds(this.#dataDir(), {
        configPath: this.#configPath(),
        env: this.#env(),
        platform: this.#platform(),
        ...(Number.isFinite(this.#options.cacheTtlMs) ? { cacheTtlMs: this.#options.cacheTtlMs } : {})
      });
      throw v2Error("agent_not_available", "Agent " + args.agent_id + " is not registered or known.", {
        retryable: false,
        details: {
          agent_id: args.agent_id,
          available_ids: machineAvailableIds,
          reason: "not_found"
        }
      });
    }
    return {
      ok: true,
      discovered_at: result.discovered_at,
      from_cache: result.from_cache === true,
      available_ids: Array.isArray(result.available_ids) ? [...result.available_ids] : [],
      agents
    };
  }

  async #dispatch(args) {
    this.#assertOpen();
    const start = async accept => {
      const store = await this.#ensureStore();
      this.#assertOpen();
      return args.task_id === undefined
        ? this.#newDispatch(args, accept)
        : this.#followUpDispatch(args, store, accept);
    };
    const identity = args.metadata?.idempotency_key
      ? await this.#reservations.reserve(dispatchIdentity(args), start, () =>
          v2Error("idempotency_conflict", "This key is bound to a different dispatch request."))
      : await start();
    const { taskId, turnId } = identity;
    const store = this.#store;
    if (!store) this.#assertOpen();
    const run = this.#activeRuns.get(taskId);
    const waitMs = args.wait_ms ?? 25000;
    if (run?.turnId === turnId && waitMs > 0) await this.#waitForDispatchProgress(run, waitMs);
    const record = store.requireRecord(taskId);
    const turn = record.turns.find(item => item.turn_id === turnId);
    return this.#buildDispatchSnapshot(record, turn, args.max_chars ?? 32000, args.metadata?.idempotency_key);
  }

  async #newDispatch(args, accept) {
    const prompt = args.prompt;
    const metadata = isPlainObject(args.metadata) ? args.metadata : {};
    const bunnyItem = metadata.bunny_item_id ?? null;
    const bunnyTask = metadata.bunny_task_id ?? null;
    const permissionMode = v2ValidatePermissionMode(args.permission_mode);
    const cwd = v2ValidateCwd(args.cwd);
    const model = v2NormalizeOptional(args.model);
    const mode = v2NormalizeOptional(args.mode);
    const resumeSessionId = typeof args.resume_session_id === "string" && args.resume_session_id.length > 0
      ? args.resume_session_id
      : null;
    if (args.driver !== undefined && !["acp", "codex"].includes(args.driver)) {
      throw v2Error("unsupported_driver", 'Unsupported agent driver "' + String(args.driver) + '"; expected "acp" or "codex".', {
        retryable: false,
        details: { driver: args.driver, supported: ["acp", "codex"] }
      });
    }
    const timeouts = this.#resolveTurnTimeouts();
    const resolved = await this.#resolveNewAgent(args, cwd);
    this.#assertOpen();
    const driverName = args.driver ?? resolved.driver;
    this.#validatePromptForDriver(prompt, driverName);
    const started = this.#clock.now();
    const now = this.#nowIso();
    const taskId = v2NewId("task");
    const turnId = v2NewId("turn");
    const record = this.#makeRecord({
      taskId,
      turnId,
      resolved,
      driverName,
      cwd,
      permissionMode,
      model: driverName === "acp" ? null : model,
      mode: driverName === "acp" ? null : mode,
      metadata: { bunny_item_id: bunnyItem, bunny_task_id: bunnyTask },
      resumeSessionId,
      prompt,
      now
    });
    const turn = record.turns[0];
    this.#persist(record);
    const identity = { taskId, turnId };
    accept?.(identity);
    const run = this.#createRun({
      started,
      record,
      turn,
      driverName,
      launchPlan: resolved.launchPlan,
      promptRaw: prompt,
      mcpServers: args.mcp_servers,
      externalSessionId: resumeSessionId,
      stallTimeoutMs: timeouts.stallTimeoutMs,
      turnTimeoutMs: timeouts.turnTimeoutMs,
      acpIdleUnloadMs: timeouts.acpIdleUnloadMs,
      requestedModel: model,
      requestedMode: mode,
      modelSpecified: Object.prototype.hasOwnProperty.call(args, "model"),
      modeSpecified: Object.prototype.hasOwnProperty.call(args, "mode")
    });
    this.#startDriver(run);
    return identity;
  }

  async #followUpDispatch(args, store, accept) {
    const taskId = args.task_id;
    let stored = store.getRecord(taskId);
    if (!stored) {
      throw v2Error(ERROR_CODES.TASK_NOT_FOUND, "Conductor task " + taskId + " was not found.", {
        retryable: false,
        details: { task_id: taskId }
      });
    }
    if (stored.owner && !store.isOwnedBySelf(stored) && (
      args.force_resume === true ||
      (TERMINAL_LIFECYCLE_STATES.has(stored.lifecycle_state) && !stored.active_child)
    )) {
      await store.recoverTask(taskId);
      this.#assertOpen();
      stored = store.getRecord(taskId, { refresh: true }) ?? stored;
    }
    store.assertOwnership(stored);
    let record = this.#readOutcome(stored);
    const state = record.lifecycle_state;
    if (ACTIVE_LIFECYCLE_STATES.has(state)) {
      throw v2Error("task_busy", "Task " + taskId + " already has an active turn.", {
        retryable: true,
        details: {
          task_id: taskId,
          turn_id: record.active_turn_id ?? this.#latestTurn(record)?.turn_id ?? null,
          pending_permissions: this.#coordinator.listPending(taskId)
        }
      });
    }
    if (record.active_child) {
      record = await store.releaseExitedChild(record);
      this.#uncommittedFinals.delete(taskId);
      this.#assertOpen();
    }
    if (args.cwd !== undefined) {
      const resolvedCwd = v2ValidateCwd(args.cwd);
      if (!v2SamePath(resolvedCwd, record.cwd)) {
        throw v2Error(ERROR_CODES.INVALID_PARAMS, "Invalid arguments for acp_dispatch.", {
          retryable: false,
          details: { errors: [{ path: "$.cwd", message: "must match the task cwd" }] }
        });
      }
    }
    const externalSessionId = typeof record.external_session_id === "string" && record.external_session_id.length > 0
      ? record.external_session_id
      : null;
    const forcedCancel = v2TaskForcedCancel(record);
    if (state === "interrupted" || state === "unknown" || forcedCancel) {
      if (args.force_resume !== true) {
        throw v2Error(
          "task_resume_confirmation_required",
          "Task " + taskId + " requires force_resume: true to reuse its external session after " + (forcedCancel ? "a forced cancel" : state) + ".",
          {
            retryable: false,
            details: {
              task_id: taskId,
              external_session_id: externalSessionId,
              lifecycle_state: state,
              forced_cancel: forcedCancel,
              last_turn_summary: this.#lastTurnSummary(record)
            }
          }
        );
      }
      if (externalSessionId === null) {
        throw v2Error("external_session_id_missing", "Task " + taskId + " has no external_session_id to resume.", {
          retryable: false,
          details: { task_id: taskId }
        });
      }
    } else if (externalSessionId === null) {
      throw v2Error("external_session_id_missing", "Task " + taskId + " has no external_session_id to resume.", {
        retryable: false,
        details: { task_id: taskId }
      });
    }
    const metadataInput = isPlainObject(args.metadata) ? args.metadata : null;
    const metadata = {
      bunny_item_id: record.metadata?.bunny_item_id ?? null,
      bunny_task_id: record.metadata?.bunny_task_id ?? null
    };
    if (metadataInput) {
      if (Object.prototype.hasOwnProperty.call(metadataInput, "bunny_item_id")) {
        metadata.bunny_item_id = metadataInput.bunny_item_id ?? null;
      }
      if (Object.prototype.hasOwnProperty.call(metadataInput, "bunny_task_id")) {
        metadata.bunny_task_id = metadataInput.bunny_task_id ?? null;
      }
    }
    const permissionMode = args.permission_mode !== undefined
      ? v2ValidatePermissionMode(args.permission_mode)
      : (typeof record.permission_mode === "string" ? record.permission_mode : "workspace-write");
    const model = Object.prototype.hasOwnProperty.call(args, "model")
      ? v2NormalizeOptional(args.model)
      : (record.model ?? null);
    const mode = Object.prototype.hasOwnProperty.call(args, "mode")
      ? v2NormalizeOptional(args.mode)
      : (record.mode ?? null);
    const prompt = args.prompt;
    const driverName = record.driver ?? "acp";
    if (!["acp", "codex"].includes(driverName)) {
      throw v2Error("unsupported_driver", 'Unsupported agent driver "' + String(driverName) + '"; expected "acp" or "codex".', {
        retryable: false,
        details: { driver: driverName, supported: ["acp", "codex"] }
      });
    }
    this.#validatePromptForDriver(prompt, driverName);
    const timeouts = this.#resolveTurnTimeouts();
    const launchPlan = this.#resolveStoredLaunch(record, record.cwd);
    const acquired = await this.#idlePool.acquireForDispatch(taskId, {
      idleUnloadMs: timeouts.acpIdleUnloadMs,
      driverName,
      ownerInstanceId: store.ownerInstanceId,
      taskId,
      externalSessionId,
      cwd: launchPlan.cwd,
      platform: this.#platform(),
      launchSignature: launchPlan.signature,
      permissionMode,
      mcpServersSignature: computeMcpServersSignature(args.mcp_servers)
    });
    try {
      this.#assertOpen();
      const refreshedStored = store.getRecord(taskId, { refresh: true });
      if (refreshedStored) {
        store.assertOwnership(refreshedStored);
        record = this.#readOutcome(refreshedStored);
        if (ACTIVE_LIFECYCLE_STATES.has(record.lifecycle_state)) {
          throw v2Error("task_busy", "Task " + taskId + " already has an active turn.", {
            retryable: true,
            details: {
              task_id: taskId,
              turn_id: record.active_turn_id ?? this.#latestTurn(record)?.turn_id ?? null,
              pending_permissions: this.#coordinator.listPending(taskId)
            }
          });
        }
      }
      const started = this.#clock.now();
      const draft = structuredClone(record);
      draft.cwd = launchPlan.cwd;
      if (!draft.launch || typeof draft.launch !== "object") {
        draft.launch = { command: "", args: [] };
      }
      draft.launch.summary = launchPlan.summary;
      const now = this.#nowIso();
      let turnIndex = 1;
      for (const existingTurn of Array.isArray(draft.turns) ? draft.turns : []) {
        if (Number.isInteger(existingTurn?.turn_index) && existingTurn.turn_index >= turnIndex) {
          turnIndex = existingTurn.turn_index + 1;
        }
      }
      const turnId = v2NewId("turn");
      const turn = {
        turn_id: turnId,
        task_id: taskId,
        turn_index: turnIndex,
        seq: turnIndex,
        prompt,
        state: "starting",
        phase: "prepared",
        outcome: "starting",
        stop_reason: null,
        prompt_delivered: false,
        error: null,
        completed_at: null,
        finished_at: null,
        forced_cancel: false,
        reason: null,
        external_session_id: externalSessionId,
        idempotency_key: null,
        jsonrpc_request_id: null,
        prompt_sha256: null,
        prompt_bytes: null,
        prompt_summary: null,
        started_at: now,
        dispatching_at: null,
        dispatched_at: null,
        output_text: "",
        tool_calls_summary: [],
        usage: null,
        diagnostics: { phase: "spawn", prompt_delivered: false, elapsed_ms: 0, silent_for_ms: null, last_activity_at: null }
      };
      if (!Array.isArray(draft.turns)) draft.turns = [];
      draft.turns.push(turn);
      draft.lifecycle_state = "starting";
      draft.permission_mode = permissionMode;
      if (driverName !== "acp") {
        draft.model = model;
        draft.mode = mode;
      }
      draft.metadata = metadata;
      draft.forced_cancel = false;
      draft.active_turn_id = turnId;
      draft.latest_turn_id = turnId;
      draft.idle_child = null;
      draft.last_error = null;
      draft.status = "starting";
      draft.current_turn_id = turnId;
      draft.reopened_for_force_resume = false;
      this.#persist(draft);
      record = draft;
      const identity = { taskId, turnId };
      accept?.(identity);
      const run = this.#createRun({
        started,
        record,
        turn,
        driverName,
        launchPlan,
        promptRaw: prompt,
        mcpServers: args.mcp_servers,
        externalSessionId,
        stallTimeoutMs: timeouts.stallTimeoutMs,
        turnTimeoutMs: timeouts.turnTimeoutMs,
        acpIdleUnloadMs: timeouts.acpIdleUnloadMs,
        reuseFallback: acquired.status === "rebuilt" ? acquired.reason : null,
        requestedModel: model,
        requestedMode: mode,
        modelSpecified: Object.prototype.hasOwnProperty.call(args, "model"),
        modeSpecified: Object.prototype.hasOwnProperty.call(args, "mode")
      });
      this.#startDriver(run, { reusedEntry: acquired.status === "reused" ? acquired.entry : null });
      return identity;
    } catch (error) {
      if (acquired.status === "reused" && acquired.entry?.driver) {
        try {
          await acquired.entry.driver.close();
        } catch {
          // Best effort cleanup if follow-up failed before starting the turn.
        }
      }
      if (acquired.status === "reused" || acquired.status === "rebuilt") {
        try {
          this.#store?.releaseIdleOwner(taskId);
        } catch {
          // Best effort release if follow-up failed before persisting the new turn.
        }
      }
      throw error;
    }
  }

  #parseInspectResultCursor(record, rawCursor) {
    const raw = rawCursor ?? "0";
    const separator = raw.indexOf(":");
    const prefix = raw.slice(0, separator + 1);
    const cursor = this.#parseResultCursor(raw.slice(separator + 1));
    const turnId = prefix ? raw.slice(0, separator) : null;
    if (turnId !== null && !(Array.isArray(record.turns) && record.turns.some((item) => item.turn_id === turnId))) {
      throw v2Error(ERROR_CODES.INVALID_PARAMS, "Result cursor does not belong to this task.", {
        retryable: false,
        details: { reason: "invalid_cursor" }
      });
    }
    return { prefix, cursor, turnId };
  }

  #buildInspectResult(record, args, parsed = this.#parseInspectResultCursor(record, args.result_cursor)) {
    const { prefix, cursor, turnId } = parsed;
    const maxChars = args.max_chars ?? 32000;
    const turn = turnId
      ? record.turns.find((item) => item.turn_id === turnId)
      : this.#latestTurn(record);
    if (turnId !== null && !turn) {
      throw v2Error(ERROR_CODES.INVALID_PARAMS, "Result cursor does not belong to this task.", {
        retryable: false,
        details: { reason: "invalid_cursor" }
      });
    }
    const state = turnId !== null && turn.turn_id !== record.latest_turn_id ? turn.state : record.lifecycle_state;
    const terminal = v2TerminalPhase(state);
    let text = "";
    let toolCallsSummary = [];
    let usage = null;
    let diagnostics = null;
    let error = null;
    let stopReason = null;
    if (terminal) {
      text = typeof turn?.output_text === "string" ? turn.output_text : "";
      toolCallsSummary = Array.isArray(turn?.tool_calls_summary) ? turn.tool_calls_summary : [];
      usage = turn?.usage ?? null;
      diagnostics = turn?.diagnostics ?? null;
      error = turn?.error ?? null;
      stopReason = turn?.stop_reason ?? null;
    } else {
      const run = this.#activeRuns.get(record.task_id);
      if (run) {
        text = run.outputChunks.join("");
        toolCallsSummary = summarizeToolCalls(run.events, run.turnId).tool_calls;
      }
    }
    const chars = Array.from(text);
    const start = Math.min(cursor, chars.length);
    const end = Math.min(start + maxChars, chars.length);
    return {
      final: terminal,
      turn_id: turn?.turn_id ?? null,
      state,
      stop_reason: stopReason,
      output_text: chars.slice(start, end).join(""),
      result_cursor: prefix + cursor,
      next_result_cursor: prefix + end,
      has_more: end < chars.length,
      truncated: end < chars.length,
      tool_calls_summary: toolCallsSummary,
      usage,
      diagnostics,
      error
    };
  }

  #buildInspectDetail(record, args, timedOut, parsedResultCursor, snapshotSource = this.#snapshotSourceFor(record), store = this.#store) {
    const pending = snapshotSource === "local" ? this.#coordinator.listPending(record.task_id) : [];
    const response = {
      ok: true,
      timed_out: timedOut === true,
      task: { ...toTaskSummary(record), ...this.#progressSnapshot(record), snapshot_source: snapshotSource },
      pending_permissions: pending
    };
    if (args.include_events === true) {
      const afterCursor = args.after_cursor ?? 0;
      const limit = args.limit ?? 20;
      const page = store
        ? store.listEventsForRecord(record, { after_cursor: afterCursor, limit })
        : { events: [], next_cursor: afterCursor, has_more: false };
      response.events = {
        events: page.events.map((event) => ({
          cursor: event.seq,
          turn_id: event.turn_id ?? null,
          seq: event.seq,
          kind: event.type,
          replay: event.replay === true,
          late: event.late === true,
          payload: event.payload ?? {},
          created_at: event.ts
        })),
        next_cursor: page.next_cursor,
        has_more: page.has_more === true
      };
    }
    if (args.include_result !== false) {
      response.result = this.#buildInspectResult(record, args, parsedResultCursor);
    }
    return response;
  }

  // Adapted from openclaw/acpx src/session/watch.ts runningOwner @ efc2088abc49b0cb4fb867b4df9707b5ce90f72e.
  async #inspect(args) {
    this.#assertOpen();
    const store = await this.#ensureStore();
    if (args.task_id === undefined || args.list_history === true) {
      const tasks = store.listTasks({ limit: args.limit ?? 20 }).map((task) => {
        const outcome = this.#readOutcome(task);
        const fromUncommitted = outcome !== task;
        const summary = fromUncommitted ? toTaskSummary(outcome) : task;
        return {
          ...summary,
          ...this.#progressSnapshot(outcome),
          snapshot_source: this.#snapshotSourceFor(outcome, { fromUncommitted })
        };
      });
      return { ok: true, tasks };
    }
    const taskId = args.task_id;
    let snapshot = this.#readTaskSnapshot(store, taskId);
    if (!snapshot) {
      throw v2Error(ERROR_CODES.TASK_NOT_FOUND, "Conductor task " + taskId + " was not found.", {
        retryable: false,
        details: { task_id: taskId }
      });
    }
    let { record, source } = snapshot;
    const parsedResultCursor = args.include_result !== false || args.result_cursor !== undefined
      ? this.#parseInspectResultCursor(record, args.result_cursor)
      : undefined;
    const waitMs = args.wait_ms ?? 0;
    if (waitMs <= 0 || v2TerminalPhase(record.lifecycle_state) ||
        (source === "local" && record.lifecycle_state === "waiting_permission")) {
      return this.#buildInspectDetail(record, args, false, parsedResultCursor, source, store);
    }
    const baseline = {
      revision: record.revision ?? 0,
      state: record.lifecycle_state,
      latestTurnId: record.latest_turn_id ?? null,
      activeTurnId: record.active_turn_id ?? null,
      ownerKey: this.#ownerKey(record.owner),
      cursor: record.last_event_seq ?? 0,
      pending: source === "local" ? this.#pendingSignature(taskId) : ""
    };
    const isChanged = (current, currentSource) => {
      const state = current.lifecycle_state;
      if (v2TerminalPhase(state)) return true;
      if (currentSource === "local" && state === "waiting_permission") return true;
      if (state !== baseline.state) return true;
      if ((current.latest_turn_id ?? null) !== baseline.latestTurnId) return true;
      if ((current.active_turn_id ?? null) !== baseline.activeTurnId) return true;
      if (this.#ownerKey(current.owner) !== baseline.ownerKey) return true;
      if (currentSource === "local") {
        if ((current.last_event_seq ?? 0) !== baseline.cursor) return true;
        if (this.#pendingSignature(taskId) !== baseline.pending) return true;
      }
      return false;
    };
    const deadline = Date.now() + waitMs;
    let timedOut = false;
    let backoffMs = Math.min(25, Math.max(5, Math.floor(waitMs / 4)));
    let lastOwnerProbeAt = 0;
    let externalAttempt = 0;
    for (;;) {
      if (this.#closeRequested) break;
      snapshot = this.#readTaskSnapshot(store, taskId);
      if (!snapshot) break;
      record = snapshot.record;
      source = snapshot.source;
      if (isChanged(record, source)) break;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        timedOut = true;
        break;
      }
      const run = this.#activeRuns.get(taskId);
      if (run) {
        const signal = await this.#awaitRunSignal(run, remaining);
        if (signal === "closed") break;
        if (signal === "timeout") {
          timedOut = true;
          break;
        }
        continue;
      }
      const nowMs = Date.now();
      if (externalAttempt > 0 && record.owner?.instance_id && nowMs - lastOwnerProbeAt >= 250) {
        const beforeRevision = record.revision ?? 0;
        const beforeOwnerKey = this.#ownerKey(record.owner);
        const probeOutcome = await this.#raceClose(
          store.observeOwner(record.owner, { timeoutMs: Math.min(remaining, 1500) })
        );
        if (probeOutcome.closed || this.#closeRequested) break;
        const ownerState = probeOutcome.value;
        lastOwnerProbeAt = Date.now();
        const afterSnapshot = this.#readTaskSnapshot(store, taskId);
        if (afterSnapshot) {
          record = afterSnapshot.record;
          source = afterSnapshot.source;
        }
        if ((record.revision ?? 0) !== beforeRevision || this.#ownerKey(record.owner) !== beforeOwnerKey) {
          if (isChanged(record, source)) break;
          if (ownerState === "gone") lastOwnerProbeAt = 0;
          continue;
        }
        if (ownerState === "gone") break;
        if (Date.now() >= deadline) {
          timedOut = true;
          break;
        }
      }
      externalAttempt += 1;
      const sleepMs = Math.min(backoffMs, Math.max(1, deadline - Date.now()));
      backoffMs = Math.min(backoffMs * 2, 250);
      const signal = await this.#sleepInspect(sleepMs);
      if (signal === "closed") break;
    }
    if (!this.#closeRequested) {
      const finalSnapshot = this.#readTaskSnapshot(store, taskId);
      if (finalSnapshot) {
        record = finalSnapshot.record;
        source = finalSnapshot.source;
      }
    }
    if (timedOut && isChanged(record, source)) timedOut = false;
    return this.#buildInspectDetail(record, args, timedOut, parsedResultCursor, source, store);
  }

  async #respondPermission(args) {
    this.#assertOpen();
    const store = await this.#ensureStore();
    let record = store.getRecord(args.task_id);
    if (record) store.assertOwnership(record);
    try {
      this.#coordinator.respond({
        taskId: args.task_id,
        requestId: args.request_id,
        decision: args.decision
      });
    } catch (error) {
      if (error && error.code === "permission_request_not_found") {
        throw v2Error("permission_request_not_found", "No pending permission request matches the supplied task_id and request_id.", {
          retryable: false,
          details: { task_id: args.task_id, request_id: args.request_id }
        });
      }
      throw error;
    }
    record = store.getRecord(args.task_id) ?? record;
    const baselineState = record?.lifecycle_state ?? null;
    const waitMs = args.wait_ms ?? 25000;
    let timedOut = false;
    if (waitMs > 0 && record && !v2TerminalPhase(baselineState) && this.#coordinator.listPending(args.task_id).length === 0) {
      timedOut = await this.#waitForRespondProgress(args.task_id, baselineState, waitMs);
    }
    record = store.getRecord(args.task_id) ?? record;
    if (!record) {
      return {
        ok: true,
        task_id: args.task_id,
        request_id: args.request_id,
        applied: true,
        state: "running",
        snapshot_source: "local",
        timed_out: timedOut,
        pending_permissions: [],
        next_cursor: 0,
        partial_output_text: ""
      };
    }
    const uncommitted = this.#uncommittedFinals.get(record.task_id);
    const fromUncommitted = Boolean(uncommitted && uncommitted.latest_turn_id === record.latest_turn_id);
    if (fromUncommitted) record = structuredClone(uncommitted);
    const state = record.lifecycle_state;
    const pending = this.#coordinator.listPending(args.task_id);
    const base = {
      ok: true,
      task_id: args.task_id,
      request_id: args.request_id,
      applied: true,
      ...this.#progressSnapshot(record),
      state,
      snapshot_source: this.#snapshotSourceFor(record, { fromUncommitted }),
      timed_out: timedOut,
      pending_permissions: pending,
      next_cursor: record.last_event_seq ?? 0
    };
    if (v2TerminalPhase(state)) {
      return { ...base, ...this.#terminalInline(record, this.#latestTurn(record), 32000) };
    }
    const run = this.#activeRuns.get(args.task_id);
    return {
      ...base,
      partial_output_text: run ? run.outputChunks.join("") : ""
    };
  }

  async #cancel(args) {
    this.#assertOpen();
    const store = await this.#ensureStore();
    const taskId = args.task_id;
    const stored = store.requireRecord(taskId);
    store.assertOwnership(stored);
    const record = this.#readOutcome(stored);
    const state = record.lifecycle_state;
    if (v2TerminalPhase(state)) {
      return { ok: true, task_id: taskId, accepted: false, already_terminal: true, state };
    }
    const run = this.#activeRuns.get(taskId);
    if (!run || run.finalized) {
      const latest = this.#readOutcome(store.getRecord(taskId) ?? stored);
      if (v2TerminalPhase(latest.lifecycle_state)) {
        return { ok: true, task_id: taskId, accepted: false, already_terminal: true, state: latest.lifecycle_state };
      }
      throw v2Error("task_owner_unknown", "No local run matches this active task.", {
        details: { task_id: taskId, reason: "identity_unknown" }
      });
    }
    if (run.finalizePromise && !run.cancelRequested) {
      await run.finalizePromise;
      const latest = this.#readOutcome(store.getRecord(taskId) ?? run.record);
      return { ok: true, task_id: taskId, accepted: false, already_terminal: true, state: latest.lifecycle_state };
    }
    if (state === "cancelling" || run.cancelling || run.cancelRequested) {
      return { ok: true, task_id: taskId, accepted: true, already_terminal: false, state: "cancelling" };
    }
    const reason = typeof args.reason === "string" && args.reason.trim().length > 0
      ? redactText(args.reason, []).replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 256)
      : null;
    this.#cancelRun(run, { reason, graceMs: 3000, persistCancelling: true });
    return { ok: true, task_id: taskId, accepted: true, already_terminal: false, state: "cancelling" };
  }
}

export function createConductorRuntime(options = {}) {
  const legacy = new ConductorRuntime(options);
  const core = new ConductorCoreV2(options);
  return {
    get store() {
      return legacy.store;
    },
    get handlers() {
      return {
        ...legacy.handlers,
        acp_discover_agents: (args) => core.handleDiscoverAgents(args),
        acp_dispatch: (args) => core.handleDispatch(args),
        acp_inspect: (args) => core.handleInspect(args),
        acp_respond_permission: (args) => core.handleRespondPermission(args),
        acp_cancel: (args) => core.handleCancel(args)
      };
    },
    open: () => legacy.open(),
    close: async () => {
      await Promise.allSettled([legacy.close(), core.close()]);
    }
  };
}
