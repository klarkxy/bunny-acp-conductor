import { randomUUID } from "node:crypto";
import { withTaskLock } from "./store/lock-file.mjs";
import fs from "node:fs";
import path from "node:path";
import { ERROR_CODES, isPlainObject } from "./errors.mjs";
import { STORE_ERROR_CODES, StoreError, validationError } from "./store/errors.mjs";
import { getDataPaths, TASK_ID_PATTERN } from "./paths.mjs";
import {
  createDefaultProcessProbe,
  isValidProcessStartTime,
  observeProcessIncarnation,
  ownProcessStartTime,
  ownProcessStartTimeAsync
} from "./store/process-info.mjs";
import {
  FORCE_TERMINATE_CONFIRM_MS,
  terminateProcessTree
} from "./acp/process-tree.mjs";

export const TASK_SCHEMA_VERSION = 2;
export const TERMINAL_LIFECYCLE_STATES = new Set([
  "completed",
  "cancelled",
  "failed",
  "interrupted",
  "unknown"
]);
export const ACTIVE_LIFECYCLE_STATES = new Set([
  "starting",
  "running",
  "waiting_permission",
  "cancelling"
]);
export const TERMINAL_TURN_STATES = TERMINAL_LIFECYCLE_STATES;
export const MAX_TERMINAL_EVENT_BUFFER = 500;
export const DEFAULT_MAX_EVENTS_PER_TASK = 20000;
export const DEFAULT_MAX_EVENT_BYTES = 65536;
export const DEFAULT_RETENTION_POLICY = Object.freeze({
  max_events_per_task: DEFAULT_MAX_EVENTS_PER_TASK,
  max_event_bytes: DEFAULT_MAX_EVENT_BYTES,
  superseded_task_retention_ms: null,
  result_retention_ms: null
});

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const EVENT_TYPES_WITH_TEXT = new Set(["agent_message_chunk"]);

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function nowIso() {
  return new Date().toISOString();
}

export function stateFromPhase(phase) {
  if (phase === "prepared") return "starting";
  if (phase === "dispatching" || phase === "dispatched") return "running";
  return phase;
}

export function phaseFromState(state) {
  if (state === "starting") return "prepared";
  if (state === "running" || state === "waiting_permission" || state === "cancelling") return "dispatched";
  return state;
}

function normalizeLaunch(launch) {
  if (!isPlainObject(launch)) return { command: "", args: [] };
  return {
    ...(['direct', 'builtin', 'custom', 'config'].includes(launch.source) ? {
      source: launch.source,
      driver: launch.driver,
      signature: launch.signature,
      cwd_source: launch.cwd_source
    } : {}),
    ...(isPlainObject(launch.summary) ? { summary: launch.summary } : {}),
    command: typeof launch.command === "string" ? launch.command : "",
    args: Array.isArray(launch.args) ? launch.args.map((arg) => String(arg)) : []
  };
}

export function normalizeActiveChild(raw) {
  if (!isPlainObject(raw)) return null;
  if (!Number.isInteger(raw.pid) || raw.pid <= 0) return null;
  if (typeof raw.started_at !== "string" || !Number.isFinite(Date.parse(raw.started_at))) return null;
  if (typeof raw.command !== "string" || raw.command.length === 0) return null;
  return {
    pid: raw.pid,
    started_at: raw.started_at,
    process_started_at: raw.process_started_at ?? null,
    command: raw.command
  };
}

function normalizeOptionalText(value) {
  if (value === undefined || value === null) return null;
  return typeof value === "string" && value.length > 0 ? value : null;
}

function normalizeError(value) {
  if (isPlainObject(value)) return clone(value);
  return value === undefined ? null : clone(value);
}

function deriveHydratedPromptDelivered(state, forcedCancel, diagnostics) {
  if (diagnostics && [false, true, "unknown"].includes(diagnostics.prompt_delivered)) {
    return diagnostics.prompt_delivered;
  }
  if (state === "completed") return true;
  if (state === "cancelled") return forcedCancel === true ? "unknown" : true;
  if (state === "failed") return true;
  if (state === "interrupted" || state === "unknown") return "unknown";
  return false;
}

function deriveHydratedReason(state, diagnostics) {
  if (diagnostics && typeof diagnostics.reason === "string" && diagnostics.reason.length > 0) {
    return diagnostics.reason;
  }
  if (state === "interrupted" && diagnostics?.interrupted_reason === "host_restarted") {
    return "conductor_restarted_while_running";
  }
  if (diagnostics && typeof diagnostics.interrupted_reason === "string") {
    return diagnostics.interrupted_reason;
  }
  return null;
}

function hydrateTurn(raw, index, taskId, externalSessionId, requireDeliveryEvidence) {
  const state = typeof raw.state === "string" ? raw.state : "starting";
  const phase = phaseFromState(state);
  let diagnostics = isPlainObject(raw.diagnostics) ? clone(raw.diagnostics) : null;
  const forcedCancelFlag = raw.forced_cancel === true;
  // Legacy tools freeze their own results. The five-tool runtime used to infer delivery from state.
  if (requireDeliveryEvidence) {
    if (diagnostics) {
      if (diagnostics.prompt_delivered !== false &&
          !(diagnostics.prompt_delivered === true && ["turn.started", "session/prompt.result"].includes(diagnostics.delivery_evidence))) {
        diagnostics.prompt_delivered = "unknown";
      }
      diagnostics.retry_safe = diagnostics.prompt_delivered === false;
      if (!Object.prototype.hasOwnProperty.call(diagnostics, "phase")) diagnostics.phase = null;
      if (!Object.prototype.hasOwnProperty.call(diagnostics, "last_activity_at")) diagnostics.last_activity_at = null;
      if (!Object.prototype.hasOwnProperty.call(diagnostics, "silent_for_ms")) diagnostics.silent_for_ms = null;
      if (!Object.prototype.hasOwnProperty.call(diagnostics, "elapsed_ms")) diagnostics.elapsed_ms = null;
    } else {
      diagnostics = {
        phase: null,
        last_activity_at: null,
        silent_for_ms: null,
        elapsed_ms: null,
        prompt_delivered: "unknown",
        retry_safe: false
      };
    }
  }
  const promptDelivered = requireDeliveryEvidence ? diagnostics?.prompt_delivered ?? "unknown"
    : deriveHydratedPromptDelivered(state, forcedCancelFlag, diagnostics);
  const turnIndex = Number.isInteger(raw.turn_index) ? raw.turn_index : index + 1;
  return {
    turn_id: raw.turn_id,
    task_id: taskId,
    turn_index: turnIndex,
    seq: turnIndex,
    prompt: raw.prompt === undefined ? null : clone(raw.prompt),
    state,
    phase,
    outcome: state,
    stop_reason: raw.stop_reason ?? null,
    prompt_delivered: promptDelivered,
    error: normalizeError(raw.error),
    completed_at: raw.completed_at ?? null,
    finished_at: raw.completed_at ?? null,
    forced_cancel: forcedCancelFlag ? true : (phase === "cancelled" ? false : null),
    reason: deriveHydratedReason(state, diagnostics),
    external_session_id: externalSessionId,
    idempotency_key: null,
    jsonrpc_request_id: null,
    prompt_sha256: null,
    prompt_bytes: null,
    prompt_summary: null,
    started_at: raw.started_at ?? null,
    dispatching_at: null,
    dispatched_at: null,
    output_text: typeof raw.output_text === "string" ? raw.output_text : "",
    tool_calls_summary: Array.isArray(raw.tool_calls_summary) ? clone(raw.tool_calls_summary) : [],
    usage: raw.usage ?? null,
    diagnostics
  };
}

function deriveTaskForcedCancel(record) {
  if (record.reopened_for_force_resume === true) return false;
  const turns = Array.isArray(record.turns) ? record.turns : [];
  const latest = turns.length > 0 ? turns[turns.length - 1] : null;
  if (!latest) return record.forced_cancel === true;
  if (latest.forced_cancel === true) return true;
  if (isPlainObject(latest.diagnostics) && latest.diagnostics.forced_cancel === true) return true;
  return false;
}

function lifecycleForRecord(record) {
  if (typeof record.lifecycle_state === "string" && TERMINAL_LIFECYCLE_STATES.has(record.lifecycle_state)) {
    return record.lifecycle_state;
  }
  if (typeof record.lifecycle_state === "string" && ACTIVE_LIFECYCLE_STATES.has(record.lifecycle_state)) {
    return record.lifecycle_state;
  }
  const status = record.status ?? record.lifecycle_state ?? "starting";
  if (status === "created") return "starting";
  if (TERMINAL_LIFECYCLE_STATES.has(status) || ACTIVE_LIFECYCLE_STATES.has(status)) return status;
  return "starting";
}

function activeTurnIdForRecord(record) {
  const turns = Array.isArray(record.turns) ? record.turns : [];
  const currentId = record.current_turn_id ?? record.active_turn_id ?? null;
  const current = currentId ? turns.find((turn) => turn.turn_id === currentId) : null;
  if (current) {
    const state = current.state ?? stateFromPhase(current.phase);
    if (!TERMINAL_LIFECYCLE_STATES.has(state)) return current.turn_id;
    return null;
  }
  const latest = turns.length > 0 ? turns[turns.length - 1] : null;
  if (latest) {
    const state = latest.state ?? stateFromPhase(latest.phase);
    if (!TERMINAL_LIFECYCLE_STATES.has(state)) return latest.turn_id;
  }
  return null;
}

function toTaskTurnDocument(turn) {
  const state = turn.state ?? stateFromPhase(turn.phase);
  return {
    turn_id: turn.turn_id,
    turn_index: Number.isInteger(turn.turn_index) ? turn.turn_index : turn.seq,
    prompt: turn.prompt === undefined ? null : clone(turn.prompt),
    state,
    stop_reason: turn.stop_reason ?? null,
    output_text: typeof turn.output_text === "string" ? turn.output_text : "",
    tool_calls_summary: Array.isArray(turn.tool_calls_summary) ? clone(turn.tool_calls_summary) : [],
    usage: turn.usage ?? null,
    error: normalizeError(turn.error),
    diagnostics: turn.diagnostics === undefined || turn.diagnostics === null ? null : clone(turn.diagnostics),
    forced_cancel: turn.forced_cancel === true,
    started_at: turn.started_at ?? null,
    completed_at: turn.completed_at ?? turn.finished_at ?? null
  };
}

export function toTaskDocument(record) {
  const turns = Array.isArray(record.turns) ? record.turns : [];
  const latest = turns.length > 0 ? turns[turns.length - 1] : null;
  return {
    schema_version: TASK_SCHEMA_VERSION,
    task_id: record.task_id,
    revision: record.revision ?? 0,
    owner: record.owner ?? null,
    ...(record.recovery_owner ? { recovery_owner: record.recovery_owner } : {}),
    agent_id: record.agent_id ?? record.agent_profile_id ?? record.profile_id ?? null,
    profile_id: record.profile_id ?? record.agent_id ?? record.agent_profile_id ?? null,
    driver: record.driver ?? "acp",
    launch: normalizeLaunch(record.launch),
    cwd: record.cwd ?? null,
    external_session_id: normalizeOptionalText(record.external_session_id),
    lifecycle_state: lifecycleForRecord(record),
    permission_mode: record.permission_mode ?? "workspace-write",
    model: record.model ?? null,
    mode: record.mode ?? null,
    forced_cancel: deriveTaskForcedCancel(record),
    metadata: {
      bunny_item_id: record.metadata?.bunny_item_id ?? null,
      bunny_task_id: record.metadata?.bunny_task_id ?? null
    },
    active_child: record.active_child ? {
      pid: record.active_child.pid,
      started_at: record.active_child.started_at,
      process_started_at: record.active_child.process_started_at ?? null,
      command: record.active_child.command
    } : null,
    ...(record.idle_child ? {
      idle_child: {
        pid: record.idle_child.pid,
        started_at: record.idle_child.started_at,
        process_started_at: record.idle_child.process_started_at ?? null,
        command: record.idle_child.command
      }
    } : {}),
    active_turn_id: activeTurnIdForRecord(record),
    latest_turn_id: latest?.turn_id ?? null,
    last_error: record.last_error ? clone(record.last_error) : null,
    created_at: record.created_at ?? null,
    updated_at: record.updated_at ?? null,
    turns: turns.map(toTaskTurnDocument)
  };
}

export function toTaskSummary(record) {
  const doc = toTaskDocument(record);
  return {
    task_id: doc.task_id,
    agent_id: doc.agent_id,
    profile_id: doc.profile_id,
    driver: doc.driver,
    launch: doc.launch,
    cwd: doc.cwd,
    external_session_id: doc.external_session_id,
    state: doc.lifecycle_state,
    permission_mode: doc.permission_mode,
    model: doc.model,
    mode: doc.mode,
    metadata: doc.metadata,
    active_child: doc.active_child,
    active_turn_id: doc.active_turn_id,
    latest_turn_id: doc.latest_turn_id,
    forced_cancel: doc.forced_cancel,
    last_error: doc.last_error,
    created_at: doc.created_at,
    updated_at: doc.updated_at,
    turns: doc.turns.map((turn) => ({
      turn_id: turn.turn_id,
      turn_index: turn.turn_index,
      state: turn.state,
      stop_reason: turn.stop_reason,
      error: turn.error,
      diagnostics: turn.diagnostics,
      forced_cancel: turn.forced_cancel,
      started_at: turn.started_at,
      completed_at: turn.completed_at
    }))
  };
}

export function writeJsonAtomic(filePath, data) {
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  try {
    fs.writeFileSync(tmpPath, serialized, { encoding: "utf8" });
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Temporary cleanup is best effort.
    }
    throw new StoreError(
      STORE_ERROR_CODES.IO,
      `Failed to persist ${path.basename(filePath)}: ${error.message}`,
      { retryable: false, details: { file: path.basename(filePath), cause: error?.code ?? null } }
    );
  }
}

function extractEventText(payload) {
  if (!isPlainObject(payload)) return null;
  if (isPlainObject(payload.content) && payload.content.type === "text" && typeof payload.content.text === "string") {
    return payload.content.text;
  }
  if (Array.isArray(payload.content)) {
    const parts = [];
    for (const block of payload.content) {
      if (isPlainObject(block) && block.type === "text" && typeof block.text === "string") parts.push(block.text);
    }
    if (parts.length > 0) return parts.join("");
  }
  if (typeof payload.text === "string") return payload.text;
  return null;
}

function toV1Event(entry) {
  return {
    seq: entry.seq,
    ts: entry.created_at,
    turn_id: entry.turn_id,
    type: entry.kind,
    payload: clone(entry.payload),
    replay: entry.replay === true,
    late: entry.late === true,
    truncated: entry.truncated === true,
    unknown: entry.unknown === true
  };
}

// Adapted from acpx matchesQueueOwner / runningOwner and Agent-Bridge
// _stamp_owner / _foreign_live. See THIRD_PARTY_NOTICES for pinned revisions.
function versionOf(doc) {
  return {
    revision: doc.revision ?? 0,
    owner: clone(doc.owner ?? null),
    recovery_owner: clone(doc.recovery_owner ?? null),
    committed: {
      task_id: doc.task_id,
      turn_id: doc.latest_turn_id ?? null,
      active_turn_id: doc.active_turn_id ?? null,
      state: doc.lifecycle_state,
      child: clone(doc.active_child ?? null)
    }
  };
}

function sameOwner(a, b) {
  return a?.instance_id === b?.instance_id && a?.pid === b?.pid &&
    a?.process_started_at === b?.process_started_at;
}

function matchesTask(current, expected) {
  if (!current) return !expected.committed && expected.revision === undefined;
  const saved = expected.committed;
  return saved?.task_id === current.task_id && (current.revision ?? 0) === expected.revision &&
    sameOwner(current.owner, expected.owner) && sameOwner(current.recovery_owner, expected.recovery_owner) &&
    saved.turn_id === (current.latest_turn_id ?? null) && saved.active_turn_id === (current.active_turn_id ?? null) &&
    saved.state === current.lifecycle_state && JSON.stringify(saved.child) === JSON.stringify(current.active_child ?? null);
}

function ownershipError(reason) {
  const code = reason === "identity_unknown" ? "task_owner_unknown" : "task_owner_conflict";
  const messages = {
    foreign_owner: "Task is owned by another conductor instance; inspect read-only or operate from the owning instance.",
    stale_revision: "Task state changed on disk; re-read the latest snapshot before retrying.",
    lock_busy: "Task lock or recovery claim is busy; retry shortly.",
    identity_unknown: "Task ownership or child process exit could not be verified; inspect read-only and verify offline before resuming."
  };
  return new StoreError(code, messages[reason] ?? "Task ownership could not be acquired.", {
    retryable: reason !== "identity_unknown",
    details: { reason }
  });
}

const MAX_CLOSED_LOCAL_INSTANCES = 1024;
const closedLocalInstances = new Set();

function recordClosedLocalInstance(instanceId) {
  if (typeof instanceId !== "string" || instanceId.length === 0) return;
  if (closedLocalInstances.size >= MAX_CLOSED_LOCAL_INSTANCES) {
    const oldest = closedLocalInstances.values().next().value;
    if (oldest !== undefined) closedLocalInstances.delete(oldest);
  }
  closedLocalInstances.add(instanceId);
}

const OWN_START_SYNC_COOLDOWN_MS = 5000;

export class TaskStore {
  #owner;
  #wroteOwnership = false;
  #lastOwnStartSyncFailureAt = 0;
  #unknown = new Map();
  #recoveringTasks = new Set();
  #paths;
  #now;
  #logger;
  #probe;
  #stderr;
  #recoverOnOpen;
  #requireDeliveryEvidence;
  #tasks = new Map();
  #turnIndex = new Map();
  #eventMeta = new Map();
  #taskLocalMeta = new Map();
  #turnLocalMeta = new Map();
  #activeEventsByTask = new Map();
  #activeRuntimeByTask = new Map();
  #createIdempotency = new Map();
  #turnIdempotency = new Map();
  #opened = false;

  constructor({
    dataDir = null,
    paths = null,
    now = nowIso,
    logger = null,
    processProbe = null,
    stderr = process.stderr,
    requireDeliveryEvidence = false,
    recoverOnOpen = true
  } = {}) {
    this.#paths = paths ?? getDataPaths(dataDir);
    this.#now = typeof now === "function" ? now : nowIso;
    this.#logger = logger;
    this.#probe = processProbe ?? createDefaultProcessProbe();
    const hasCustomOwnStart = typeof this.#probe?.ownStartTime === "function" &&
      this.#probe.ownStartTime !== ownProcessStartTime;
    this.#owner = {
      instance_id: randomUUID(),
      pid: process.pid,
      process_started_at: hasCustomOwnStart ? this.#readOwnStartTime() : null
    };
    this.#stderr = stderr && typeof stderr.write === "function" ? stderr : process.stderr;
    this.#requireDeliveryEvidence = requireDeliveryEvidence;
    this.#recoverOnOpen = recoverOnOpen !== false;
  }

  #hasCustomOwnStart() {
    return typeof this.#probe?.ownStartTime === "function" &&
      this.#probe.ownStartTime !== ownProcessStartTime;
  }

  #readOwnStartTime() {
    let value = null;
    if (this.#hasCustomOwnStart()) {
      try {
        value = this.#probe.ownStartTime();
      } catch {
        value = null;
      }
      return isValidProcessStartTime(value) ? value : null;
    }
    const nowMs = Date.now();
    if (this.#lastOwnStartSyncFailureAt > 0 && nowMs - this.#lastOwnStartSyncFailureAt < OWN_START_SYNC_COOLDOWN_MS) {
      return null;
    }
    value = ownProcessStartTime();
    if (isValidProcessStartTime(value)) {
      this.#lastOwnStartSyncFailureAt = 0;
      return value;
    }
    this.#lastOwnStartSyncFailureAt = nowMs;
    return null;
  }

  #ensureOwnerIdentity() {
    if (isValidProcessStartTime(this.#owner.process_started_at)) return true;
    const startTime = this.#readOwnStartTime();
    if (startTime) {
      this.#owner = { ...this.#owner, process_started_at: startTime };
      return true;
    }
    return false;
  }

  async #ensureOwnerIdentityAsync() {
    if (isValidProcessStartTime(this.#owner.process_started_at)) return true;
    if (this.#hasCustomOwnStart()) return this.#ensureOwnerIdentity();
    const startTime = await ownProcessStartTimeAsync();
    if (isValidProcessStartTime(startTime)) {
      this.#lastOwnStartSyncFailureAt = 0;
      this.#owner = { ...this.#owner, process_started_at: startTime };
      return true;
    }
    return false;
  }

  async #observeOwner(owner, { timeoutMs } = {}) {
    if (!owner?.instance_id) return "unknown";
    if (owner.pid === process.pid && closedLocalInstances.has(owner.instance_id)) return "gone";
    const probe = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? { ...this.#probe, timeoutMs: Math.min(this.#probe.timeoutMs ?? timeoutMs, timeoutMs) }
      : this.#probe;
    return observeProcessIncarnation(owner, probe);
  }

  async observeOwner(owner, options = {}) {
    return this.#observeOwner(owner, options);
  }

  isOwnedBySelf(record) {
    return Boolean(record?.owner && sameOwner(record.owner, this.#owner) && !record.recovery_owner);
  }

  #isEventBufferApplicable(record) {
    if (!record) return false;
    if (this.isOwnedBySelf(record)) return true;
    if (record.owner || record.recovery_owner) return false;
    const meta = this.#eventMeta.get(record.task_id);
    if (!meta) return false;
    return meta.latest_turn_id === (record.latest_turn_id ?? null);
  }

  #captureLocalMeta(record) {
    if (!record || typeof record.task_id !== "string") return;
    const existing = this.#taskLocalMeta.get(record.task_id);
    const next = {
      latest_turn_id: record.latest_turn_id ?? null,
      reopened_for_force_resume: record.reopened_for_force_resume === true,
      superseded_by_task_id: record.superseded_by_task_id ?? existing?.superseded_by_task_id ?? null,
      superseded_updated_at: record.superseded_by_task_id
        ? (record.updated_at ?? existing?.superseded_updated_at ?? null)
        : (existing?.superseded_updated_at ?? null),
      cancel_requested_at: record.cancel_requested_at ?? null,
      idempotency_key: record.idempotency_key ?? existing?.idempotency_key ?? null,
      request_fingerprint: record.request_fingerprint ?? existing?.request_fingerprint ?? null
    };
    if (next.reopened_for_force_resume || next.superseded_by_task_id || next.cancel_requested_at ||
        next.idempotency_key || next.request_fingerprint) {
      this.#taskLocalMeta.set(record.task_id, next);
    } else {
      this.#taskLocalMeta.delete(record.task_id);
    }
    for (const turn of record.turns ?? []) {
      if (!turn || typeof turn.turn_id !== "string") continue;
      const existingTurn = this.#turnLocalMeta.get(turn.turn_id);
      this.#turnLocalMeta.set(turn.turn_id, {
        prompt_sha256: turn.prompt_sha256 ?? existingTurn?.prompt_sha256 ?? null,
        prompt_bytes: turn.prompt_bytes ?? existingTurn?.prompt_bytes ?? null,
        prompt_summary: turn.prompt_summary ?? existingTurn?.prompt_summary ?? null,
        idempotency_key: turn.idempotency_key ?? existingTurn?.idempotency_key ?? null,
        jsonrpc_request_id: turn.jsonrpc_request_id ?? existingTurn?.jsonrpc_request_id ?? null,
        dispatching_at: turn.dispatching_at ?? existingTurn?.dispatching_at ?? null,
        dispatched_at: turn.dispatched_at ?? existingTurn?.dispatched_at ?? null,
        result: turn.result ? clone(turn.result) : (existingTurn?.result ?? null),
        prompt_delivered: turn.prompt_delivered !== undefined ? turn.prompt_delivered : existingTurn?.prompt_delivered,
        outcome: turn.outcome ?? existingTurn?.outcome ?? null,
        reason: turn.reason ?? existingTurn?.reason ?? null
      });
    }
  }

  #applyLocalMeta(record) {
    if (!record) return record;
    if (this.#isEventBufferApplicable(record)) {
      const meta = this.#eventMeta.get(record.task_id);
      if (meta) {
        if (meta.last_event_seq > (record.last_event_seq ?? 0)) {
          record.last_event_seq = meta.last_event_seq;
          record.last_event_at = meta.last_event_at;
          record.earliest_available_seq = meta.earliest_available_seq;
        } else if (meta.earliest_available_seq > (record.earliest_available_seq ?? 1)) {
          record.earliest_available_seq = meta.earliest_available_seq;
        }
      }
    }
    const local = this.#taskLocalMeta.get(record.task_id);
    if (local) {
      if (local.reopened_for_force_resume &&
          !record.owner &&
          !record.recovery_owner &&
          !record.active_child &&
          TERMINAL_LIFECYCLE_STATES.has(lifecycleForRecord(record))) {
        record.reopened_for_force_resume = true;
      }
      if (local.superseded_by_task_id && !record.superseded_by_task_id) {
        record.superseded_by_task_id = local.superseded_by_task_id;
        if (local.superseded_updated_at && String(local.superseded_updated_at).localeCompare(String(record.updated_at ?? "")) > 0) {
          record.updated_at = local.superseded_updated_at;
        }
      }
      if (local.cancel_requested_at && !record.cancel_requested_at &&
          local.latest_turn_id === (record.latest_turn_id ?? null) &&
          (!record.owner || this.isOwnedBySelf(record))) {
        record.cancel_requested_at = local.cancel_requested_at;
      }
      if (local.idempotency_key && !record.idempotency_key) {
        record.idempotency_key = local.idempotency_key;
      }
      if (local.request_fingerprint && !record.request_fingerprint) {
        record.request_fingerprint = local.request_fingerprint;
      }
    }
    for (const turn of record.turns ?? []) {
      if (!turn || typeof turn.turn_id !== "string") continue;
      const turnMeta = this.#turnLocalMeta.get(turn.turn_id);
      if (!turnMeta) continue;
      if (turn.prompt_sha256 === null && turnMeta.prompt_sha256 !== null) turn.prompt_sha256 = turnMeta.prompt_sha256;
      if (turn.prompt_bytes === null && turnMeta.prompt_bytes !== null) turn.prompt_bytes = turnMeta.prompt_bytes;
      if (turn.prompt_summary === null && turnMeta.prompt_summary !== null) turn.prompt_summary = turnMeta.prompt_summary;
      if (turn.idempotency_key === null && turnMeta.idempotency_key !== null) turn.idempotency_key = turnMeta.idempotency_key;
      if (turn.jsonrpc_request_id === null && turnMeta.jsonrpc_request_id !== null) turn.jsonrpc_request_id = turnMeta.jsonrpc_request_id;
      if (turn.dispatching_at === null && turnMeta.dispatching_at !== null) turn.dispatching_at = turnMeta.dispatching_at;
      if (turn.dispatched_at === null && turnMeta.dispatched_at !== null) turn.dispatched_at = turnMeta.dispatched_at;
      if (!turn.result && turnMeta.result) turn.result = clone(turnMeta.result);
      if (!this.#requireDeliveryEvidence && turnMeta.prompt_delivered !== undefined &&
          !(isPlainObject(turn.diagnostics) && Object.prototype.hasOwnProperty.call(turn.diagnostics, "prompt_delivered"))) {
        turn.prompt_delivered = turnMeta.prompt_delivered;
      }
      if (!turn.outcome && turnMeta.outcome) turn.outcome = turnMeta.outcome;
      if (!turn.reason && turnMeta.reason) turn.reason = turnMeta.reason;
    }
    const latest = record.turns?.length > 0 ? record.turns[record.turns.length - 1] : null;
    if (latest) record.prompt_delivered = latest.prompt_delivered;
    return record;
  }

  #isReleasedTerminalDocument(raw) {
    return Boolean(
      raw &&
      !raw.owner &&
      !raw.recovery_owner &&
      !raw.active_child &&
      TERMINAL_LIFECYCLE_STATES.has(raw.lifecycle_state)
    );
  }

  #reconcileUnknown(taskId) {
    const snapshot = this.#unknown.get(taskId);
    if (!snapshot) return null;
    const raw = this.#readTaskDocument(taskId);
    if (!raw) {
      this.#unknown.delete(taskId);
      this.#tasks.delete(taskId);
      return null;
    }
    if (this.#isReleasedTerminalDocument(raw) ||
        (raw.owner && !sameOwner(raw.owner, snapshot.owner))) {
      this.#unknown.delete(taskId);
      const hydrated = this.#applyLocalMeta(this.#hydrateRecord(raw));
      if (this.isOwnedBySelf(hydrated)) return this.#cacheRecord(hydrated);
      this.#tasks.delete(taskId);
      return hydrated;
    }
    if (!matchesTask(raw, snapshot)) {
      this.#unknown.set(taskId, versionOf(raw));
      if (this.#tasks.has(taskId)) {
        const hydrated = this.#applyLocalMeta(this.#hydrateRecord(raw));
        if (this.isOwnedBySelf(hydrated)) this.#cacheRecord(hydrated);
        else this.#tasks.delete(taskId);
      }
    }
    return null;
  }

  get paths() {
    return this.#paths;
  }

  get isOpen() {
    return this.#opened;
  }

  get ownerInstanceId() {
    return this.#owner.instance_id;
  }

  get activeEventsByTask() {
    return this.#activeEventsByTask;
  }

  get activeRuntimeByTask() {
    return this.#activeRuntimeByTask;
  }

  async open({ recover = this.#recoverOnOpen } = {}) {
    fs.mkdirSync(this.#paths.tasksDir, { recursive: true });
    closedLocalInstances.delete(this.#owner.instance_id);
    await this.#ensureOwnerIdentityAsync();
    this.#opened = true;
    if (recover !== false) {
      return this.recoverInterruptedTasks();
    }
    return { changed: false, recovered: [] };
  }

  async close() {
    if (this.#wroteOwnership) recordClosedLocalInstance(this.#owner.instance_id);
    this.#opened = false;
    this.#unknown.clear();
    this.#recoveringTasks.clear();
    this.#tasks.clear();
    this.#turnIndex.clear();
    this.#eventMeta.clear();
    this.#taskLocalMeta.clear();
    this.#turnLocalMeta.clear();
    this.#activeEventsByTask.clear();
    this.#activeRuntimeByTask.clear();
    this.#createIdempotency.clear();
    this.#turnIdempotency.clear();
  }

  #warnCorrupt(fileName, error) {
    const message = error && typeof error.message === "string" ? error.message : "invalid task record";
    const line = `[bunny-acp-conductor] skipping corrupt task file ${fileName}: ${message}\n`;
    try {
      this.#stderr.write(line);
    } catch {
      // stderr warnings are best effort.
    }
    if (this.#logger && typeof this.#logger.warn === "function") {
      try {
        this.#logger.warn("task_file_corrupt", { file: fileName, count: 1 });
      } catch {
        // Logger failures must not stop startup.
      }
    }
  }

  #readTaskDocument(taskId) {
    let file;
    try {
      file = this.#paths.taskFile(taskId);
    } catch {
      return null;
    }
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (error) {
      if (error && error.code === "ENOENT") return null;
      throw new StoreError(
        STORE_ERROR_CODES.IO,
        `Unable to read task file for ${taskId}: ${error.message}`,
        { retryable: false, details: { task_id: taskId } }
      );
    }
    let raw;
    try {
      raw = JSON.parse(text);
    } catch (error) {
      this.#warnCorrupt(path.basename(file), error);
      return null;
    }
    if (
      !isPlainObject(raw) ||
      raw.schema_version !== TASK_SCHEMA_VERSION ||
      raw.task_id !== taskId ||
      !Array.isArray(raw.turns)
    ) {
      this.#warnCorrupt(path.basename(file), new Error("task file does not match the v2 task record structure"));
      return null;
    }
    return raw;
  }

  #hydrateRecord(raw) {
    const externalSessionId = normalizeOptionalText(raw.external_session_id);
    const turns = raw.turns
      .filter((turn) => isPlainObject(turn) && typeof turn.turn_id === "string")
      .map((turn, index) => hydrateTurn(turn, index, raw.task_id, externalSessionId, this.#requireDeliveryEvidence));
    const latest = turns.length > 0 ? turns[turns.length - 1] : null;
    const lifecycle = typeof raw.lifecycle_state === "string" && (
      TERMINAL_LIFECYCLE_STATES.has(raw.lifecycle_state) || ACTIVE_LIFECYCLE_STATES.has(raw.lifecycle_state)
    ) ? raw.lifecycle_state : "starting";
    const metadata = {
      bunny_item_id: raw.metadata?.bunny_item_id ?? null,
      bunny_task_id: raw.metadata?.bunny_task_id ?? null
    };
    const activeChild = normalizeActiveChild(raw.active_child);
    const idleChild = normalizeActiveChild(raw.idle_child);
    const record = {
      schema_version: TASK_SCHEMA_VERSION,
      task_id: raw.task_id,
      ...versionOf(raw),
      agent_id: raw.agent_id ?? raw.profile_id ?? null,
      profile_id: raw.profile_id ?? raw.agent_id ?? null,
      driver: raw.driver ?? "acp",
      launch: normalizeLaunch(raw.launch),
      cwd: raw.cwd ?? null,
      external_session_id: externalSessionId,
      lifecycle_state: lifecycle,
      permission_mode: typeof raw.permission_mode === "string" ? raw.permission_mode : "workspace-write",
      model: raw.model ?? null,
      mode: raw.mode ?? null,
      forced_cancel: raw.forced_cancel === true,
      metadata,
      active_child: activeChild,
      idle_child: idleChild,
      active_turn_id: raw.active_turn_id ?? null,
      latest_turn_id: raw.latest_turn_id ?? latest?.turn_id ?? null,
      last_error: isPlainObject(raw.last_error) ? clone(raw.last_error) : null,
      created_at: raw.created_at ?? null,
      updated_at: raw.updated_at ?? null,
      turns,
      // v1 runtime-compatible view (not persisted)
      agent_profile_id: raw.agent_id ?? raw.profile_id ?? null,
      status: lifecycle,
      current_turn_id: raw.latest_turn_id ?? raw.active_turn_id ?? latest?.turn_id ?? null,
      prompt_delivered: latest ? latest.prompt_delivered : false,
      last_event_seq: 0,
      earliest_available_seq: 1,
      last_event_at: null,
      cancel_requested_at: null,
      superseded_by_task_id: null,
      idempotency_key: null,
      request_fingerprint: null,
      reopened_for_force_resume: false
    };
    return record;
  }

  #cacheRecord(record) {
    this.#captureLocalMeta(record);
    this.#applyLocalMeta(record);
    const cached = this.#tasks.get(record.task_id);
    if (cached && cached.last_event_seq > (record.last_event_seq ?? 0) && this.#isEventBufferApplicable(record)) {
      record.last_event_seq = cached.last_event_seq;
      record.last_event_at = cached.last_event_at;
      record.earliest_available_seq = cached.earliest_available_seq;
    }
    for (const turn of record.turns ?? []) {
      if (turn && typeof turn.turn_id === "string") this.#turnIndex.set(turn.turn_id, record.task_id);
    }
    if (this.isOwnedBySelf(record) || !record.committed) {
      this.#tasks.set(record.task_id, record);
    } else {
      this.#tasks.delete(record.task_id);
    }
    return record;
  }

  // Adapted from Fei-Craft/Agent-Bridge src/agent_bridge/registry.py
  // _task_from_disk / _require_task @ 50f154f21fb7df37aaf65dfa0883a8b771e91911.
  getRecord(taskId, { refresh = false } = {}) {
    if (typeof taskId !== "string" || !TASK_ID_PATTERN.test(taskId)) return null;
    if (this.#unknown.has(taskId)) {
      const refreshed = this.#reconcileUnknown(taskId);
      if (refreshed) return refreshed;
    }
    const cached = this.#tasks.get(taskId);
    if (cached && !refresh && this.isOwnedBySelf(cached)) return cached;
    const raw = this.#readTaskDocument(taskId);
    if (!raw) {
      const exists = fs.existsSync(this.#paths.taskFile(taskId));
      if (cached && !cached.committed && !exists) return cached;
      if (cached && !exists) this.#tasks.delete(taskId);
      return null;
    }
    const fresh = this.#applyLocalMeta(this.#hydrateRecord(raw));
    if (this.isOwnedBySelf(fresh)) return this.#cacheRecord(fresh);
    if (cached) this.#tasks.delete(taskId);
    return fresh;
  }

  requireRecord(taskId) {
    const record = this.getRecord(taskId);
    if (!record) {
      throw new StoreError(ERROR_CODES.TASK_NOT_FOUND, `Conductor task ${taskId} was not found.`, {
        retryable: false,
        details: { task_id: taskId }
      });
    }
    return record;
  }

  putRecord(record) {
    return this.#cacheRecord(record);
  }

  assertOwnership(record) {
    if (this.#unknown.has(record.task_id)) {
      const refreshed = this.#reconcileUnknown(record.task_id);
      if (this.#unknown.has(record.task_id)) throw ownershipError("identity_unknown");
      if (refreshed) record = refreshed;
    }
    if (record.recovery_owner) {
      throw ownershipError("lock_busy");
    }
    if (record.owner && !sameOwner(record.owner, this.#owner)) {
      throw ownershipError("foreign_owner");
    }
    if (!record.owner && record.committed &&
        (record.committed.child || !TERMINAL_LIFECYCLE_STATES.has(record.committed.state))) {
      throw ownershipError("identity_unknown");
    }
  }

  #locked(record, callback) {
    const file = this.#paths.taskFile(record.task_id);
    return withTaskLock(file, this.#owner, () => {
      const current = this.#readTaskDocument(record.task_id);
      if ((!current && fs.existsSync(file)) || !matchesTask(current, record)) throw ownershipError("stale_revision");
      return callback(file, current);
    });
  }

  #commit(file, document, record) {
    document.revision ??= 0;
    if (!Number.isSafeInteger(document.revision) || document.revision < 0 || document.revision === Number.MAX_SAFE_INTEGER) {
      throw ownershipError("stale_revision");
    }
    document.revision++;
    writeJsonAtomic(file, document);
    Object.assign(record, versionOf(document));
    return document;
  }

  persistRecord(record, { retainOwner = false } = {}) {
    const needsOwner = retainOwner || !(TERMINAL_LIFECYCLE_STATES.has(lifecycleForRecord(record)) && !record.active_child);
    if (needsOwner && !this.#ensureOwnerIdentity()) throw ownershipError("identity_unknown");
    return this.#locked(record, (file) => {
      this.assertOwnership(record);
      const document = toTaskDocument(record);
      const docNeedsOwner = retainOwner || !(TERMINAL_LIFECYCLE_STATES.has(document.lifecycle_state) && !document.active_child);
      if (docNeedsOwner && !this.#ensureOwnerIdentity()) throw ownershipError("identity_unknown");
      document.owner = docNeedsOwner ? { ...this.#owner } : null;
      if (docNeedsOwner) this.#wroteOwnership = true;
      return this.#commit(file, document, record);
    });
  }

  releaseIdleOwner(taskId) {
    if (!this.#opened || typeof taskId !== "string" || !TASK_ID_PATTERN.test(taskId)) return false;
    const file = this.#paths.taskFile(taskId);
    return withTaskLock(file, this.#owner, () => {
      const current = this.#readTaskDocument(taskId);
      if (!current || !sameOwner(current.owner, this.#owner)) return false;
      if (!TERMINAL_LIFECYCLE_STATES.has(current.lifecycle_state) || current.active_child != null || current.active_turn_id != null) {
        return false;
      }
      current.owner = null;
      delete current.idle_child;
      delete current.recovery_owner;
      current.revision ??= 0;
      if (!Number.isSafeInteger(current.revision) || current.revision < 0 || current.revision === Number.MAX_SAFE_INTEGER) {
        throw ownershipError("stale_revision");
      }
      current.revision++;
      writeJsonAtomic(file, current);
      this.#tasks.delete(taskId);
      return true;
    });
  }

  findTurnRecord(turnId) {
    if (typeof turnId !== "string" || turnId.length === 0) return null;
    const indexedTaskId = this.#turnIndex.get(turnId);
    if (indexedTaskId) {
      const record = this.getRecord(indexedTaskId);
      const turn = record?.turns?.find((entry) => entry.turn_id === turnId) ?? null;
      if (record && turn) return { record, turn };
    }
    let names = [];
    try {
      names = fs.readdirSync(this.#paths.tasksDir).filter((name) => name.endsWith(".json"));
    } catch {
      return null;
    }
    for (const name of names) {
      const taskId = name.slice(0, -".json".length);
      if (!TASK_ID_PATTERN.test(taskId)) continue;
      const record = this.getRecord(taskId);
      if (!record) continue;
      const turn = record.turns.find((entry) => entry.turn_id === turnId);
      if (turn) return { record, turn };
    }
    return null;
  }

  #readDiskRecords() {
    let names = [];
    try {
      names = fs.readdirSync(this.#paths.tasksDir).filter((name) => name.endsWith(".json"));
    } catch (error) {
      if (error && error.code === "ENOENT") return [];
      throw new StoreError(STORE_ERROR_CODES.IO, `Unable to scan task directory: ${error.message}`, {
        retryable: false,
        details: { directory: "tasks" }
      });
    }
    const records = [];
    for (const name of names) {
      const taskId = name.slice(0, -".json".length);
      if (!TASK_ID_PATTERN.test(taskId)) continue;
      if (this.#unknown.has(taskId)) this.#reconcileUnknown(taskId);
      const cached = this.#tasks.get(taskId);
      if (cached && this.isOwnedBySelf(cached)) {
        records.push(cached);
        continue;
      }
      const raw = this.#readTaskDocument(taskId);
      if (!raw) continue;
      const fresh = this.#applyLocalMeta(this.#hydrateRecord(raw));
      if (cached && !this.isOwnedBySelf(cached)) this.#tasks.delete(taskId);
      records.push(fresh);
    }
    return records;
  }

  listTasks({ limit = 50, state = null, cwd = null } = {}) {
    const max = Number.isInteger(limit) && limit >= 0 ? limit : 50;
    const summaries = [];
    for (const record of this.#readDiskRecords()) {
      const lifecycle = lifecycleForRecord(record);
      if (state !== null && state !== undefined && lifecycle !== state) continue;
      if (cwd !== null && cwd !== undefined && record.cwd !== cwd) continue;
      summaries.push(toTaskSummary(record));
    }
    summaries.sort((a, b) => {
      const updated = String(b.updated_at ?? "").localeCompare(String(a.updated_at ?? ""));
      if (updated !== 0) return updated;
      return String(b.created_at ?? "").localeCompare(String(a.created_at ?? ""));
    });
    return summaries.slice(0, max);
  }

  findTaskIdBySession(externalSessionId) {
    if (typeof externalSessionId !== "string" || externalSessionId.length === 0) return null;
    for (const record of this.#readDiskRecords()) {
      if (record.external_session_id === externalSessionId) return record.task_id;
    }
    return null;
  }

  findInFlightTurnBySession(externalSessionId, { excludeTaskId = null } = {}) {
    if (typeof externalSessionId !== "string" || externalSessionId.length === 0) return null;
    for (const record of this.#readDiskRecords()) {
      if (excludeTaskId !== null && record.task_id === excludeTaskId) continue;
      if (record.external_session_id !== externalSessionId) continue;
      for (const turn of record.turns) {
        const state = turn.state ?? stateFromPhase(turn.phase);
        if (!TERMINAL_LIFECYCLE_STATES.has(state)) {
          return { task_id: record.task_id, turn_id: turn.turn_id, phase: turn.phase };
        }
      }
    }
    return null;
  }

  countInFlightTurns(profileId) {
    let count = 0;
    for (const record of this.#readDiskRecords()) {
      if ((record.agent_id ?? record.agent_profile_id) !== profileId && record.profile_id !== profileId) continue;
      for (const turn of record.turns) {
        const state = turn.state ?? stateFromPhase(turn.phase);
        if (!TERMINAL_LIFECYCLE_STATES.has(state)) count += 1;
      }
    }
    return count;
  }

  registerActiveChild(taskId, child) {
    const record = this.requireRecord(taskId);
    if (!isPlainObject(child)) {
      throw validationError([{ path: "$.child", message: "must be an object" }], "Active child input is invalid.");
    }
    const errors = [];
    if (!Number.isInteger(child.pid) || child.pid <= 0) {
      errors.push({ path: "$.child.pid", message: "must be a positive integer" });
    }
    if (typeof child.started_at !== "string" || !Number.isFinite(Date.parse(child.started_at))) {
      errors.push({ path: "$.child.started_at", message: "must be an ISO-8601 timestamp" });
    }
    if (typeof child.command !== "string" || child.command.length === 0) {
      errors.push({ path: "$.child.command", message: "must be a non-empty string" });
    }
    if (errors.length > 0) throw validationError(errors, "Active child input is invalid.");
    const draft = structuredClone(record);
    draft.active_child = {
      pid: child.pid,
      started_at: child.started_at,
      process_started_at: child.process_started_at ?? null,
      command: child.command
    };
    draft.updated_at = this.#now();
    // Persist first; the cached runtime record changes only after the atomic write succeeds.
    this.persistRecord(draft);
    this.putRecord(draft);
    return clone(draft.active_child);
  }

  clearActiveChild(taskId, { pid = null } = {}) {
    const record = this.requireRecord(taskId);
    if (record.active_child === null || record.active_child === undefined) return null;
    if (Number.isInteger(pid) && record.active_child.pid !== pid) return null;
    const draft = structuredClone(record);
    draft.active_child = null;
    draft.updated_at = this.#now();
    this.persistRecord(draft);
    this.putRecord(draft);
    return null;
  }

  appendEvent({
    task_id,
    turn_id = null,
    type,
    payload = {},
    replay = false,
    late = false,
    unknown = false,
    maxEventBytes = DEFAULT_MAX_EVENT_BYTES,
    maxEventsPerTask = DEFAULT_MAX_EVENTS_PER_TASK
  } = {}) {
    this.#assertOpen();
    const errors = [];
    if (typeof task_id !== "string" || task_id.length < 1 || task_id.length > 256 || CONTROL_CHARS.test(task_id)) {
      errors.push({ path: "$.task_id", message: "must be a non-empty string of at most 256 characters without control characters" });
    }
    if (turn_id !== null && (typeof turn_id !== "string" || turn_id.length < 1 || turn_id.length > 256 || CONTROL_CHARS.test(turn_id))) {
      errors.push({ path: "$.turn_id", message: "must be a non-empty string of at most 256 characters without control characters or null" });
    }
    if (typeof type !== "string" || type.trim() === "" || type.length > 128 || CONTROL_CHARS.test(type)) {
      errors.push({ path: "$.type", message: "must be a non-empty string of at most 128 characters without control characters" });
    }
    if (!isPlainObject(payload)) {
      errors.push({ path: "$.payload", message: "must be an object" });
    } else {
      try {
        JSON.stringify(payload);
      } catch {
        errors.push({ path: "$.payload", message: "must be JSON-serializable" });
      }
    }
    for (const [field, value] of [["replay", replay], ["late", late], ["unknown", unknown]]) {
      if (typeof value !== "boolean") errors.push({ path: `$.${field}`, message: "must be a boolean" });
    }
    if (errors.length > 0) throw validationError(errors, "Event input is invalid.");

    const record = this.requireRecord(task_id);
    let normalizedTurnId = turn_id;
    let effectiveLate = late === true;
    if (normalizedTurnId !== null) {
      const turn = record.turns.find((entry) => entry.turn_id === normalizedTurnId);
      if (!turn) {
        throw validationError(
          [{ path: "$.turn_id", message: "must reference a turn that belongs to the task" }],
          "Event input is invalid."
        );
      }
      const turnState = turn.phase ?? turn.state;
      if (TERMINAL_TURN_STATES.has(turnState) || TERMINAL_LIFECYCLE_STATES.has(record.status ?? record.lifecycle_state)) {
        effectiveLate = true;
        normalizedTurnId = null;
      }
    }
    if (effectiveLate) normalizedTurnId = null;

    const seq = (record.last_event_seq ?? 0) + 1;
    const ts = this.#now();
    const event = {
      seq,
      ts,
      turn_id: normalizedTurnId,
      type,
      payload: clone(payload),
      replay: replay === true,
      late: effectiveLate,
      truncated: false,
      unknown: unknown === true
    };
    let serialized = JSON.stringify(event);
    if (Buffer.byteLength(serialized, "utf8") > maxEventBytes) {
      event.payload = { truncated: true };
      event.truncated = true;
      serialized = JSON.stringify(event);
      if (Buffer.byteLength(serialized, "utf8") > maxEventBytes) {
        throw validationError(
          [{ path: "$.type", message: `event envelope exceeds max_event_bytes (${maxEventBytes}) even with a truncated payload` }],
          "Event input is invalid."
        );
      }
    }
    const entry = {
      cursor: seq,
      seq,
      turn_id: normalizedTurnId,
      kind: type,
      type,
      payload: clone(event.payload),
      created_at: ts,
      ts,
      replay: event.replay,
      late: event.late,
      truncated: event.truncated,
      unknown: event.unknown
    };
    const list = this.#activeEventsByTask.get(task_id) ?? [];
    list.push(entry);
    this.#activeEventsByTask.set(task_id, list);
    record.last_event_seq = seq;
    if (!entry.replay && !entry.late) {
      record.last_event_at = ts;
      record.updated_at = ts;
    }

    const taskTerminal = TERMINAL_LIFECYCLE_STATES.has(record.status ?? record.lifecycle_state);
    let maxEvents = Number.isInteger(maxEventsPerTask) && maxEventsPerTask >= 0 ? maxEventsPerTask : DEFAULT_MAX_EVENTS_PER_TASK;
    if (taskTerminal) maxEvents = Math.min(maxEvents, MAX_TERMINAL_EVENT_BUFFER);
    this.#trimBuffer(record, task_id, maxEvents);
    this.#eventMeta.set(task_id, {
      latest_turn_id: record.latest_turn_id ?? record.turns?.at?.(-1)?.turn_id ?? null,
      last_event_seq: record.last_event_seq,
      last_event_at: record.last_event_at,
      earliest_available_seq: record.earliest_available_seq
    });

    const runtime = this.#activeRuntimeByTask.get(task_id) ?? { currentOutputChunks: [], toolCallsMap: new Map() };
    if (!entry.replay && !entry.late) {
      if (EVENT_TYPES_WITH_TEXT.has(type)) {
        const text = extractEventText(entry.payload);
        if (typeof text === "string" && text.length > 0) runtime.currentOutputChunks.push(text);
      }
      if ((type === "tool_call" || type === "tool_call_update") && typeof entry.payload.toolCallId === "string") {
        runtime.toolCallsMap.set(entry.payload.toolCallId, clone(entry.payload));
      }
    }
    if (!taskTerminal) this.#activeRuntimeByTask.set(task_id, runtime);
    return toV1Event(entry);
  }

  #trimBuffer(record, taskId, maxEvents) {
    const list = this.#activeEventsByTask.get(taskId);
    if (!list) return;
    const max = Number.isInteger(maxEvents) && maxEvents >= 0 ? maxEvents : 0;
    let kept = list;
    if (max <= 0) kept = [];
    else if (list.length > max) kept = list.slice(list.length - max);
    if (kept.length === 0) {
      this.#activeEventsByTask.set(taskId, []);
      record.earliest_available_seq = (record.last_event_seq ?? 0) + 1;
      const meta = this.#eventMeta.get(taskId);
      if (meta) meta.earliest_available_seq = record.earliest_available_seq;
      return;
    }
    this.#activeEventsByTask.set(taskId, kept);
    record.earliest_available_seq = kept[0].seq;
    const meta = this.#eventMeta.get(taskId);
    if (meta) meta.earliest_available_seq = record.earliest_available_seq;
  }

  trimEventsForTask(taskId, maxEventsPerTask) {
    this.#assertOpen();
    const record = this.requireRecord(taskId);
    const list = this.#activeEventsByTask.get(taskId) ?? [];
    const max = Number.isInteger(maxEventsPerTask) && maxEventsPerTask >= 0 ? maxEventsPerTask : DEFAULT_MAX_EVENTS_PER_TASK;
    const before = list.length;
    this.#trimBuffer(record, taskId, max);
    const afterList = this.#activeEventsByTask.get(taskId) ?? [];
    return {
      task_id: taskId,
      trimmed: Math.max(0, before - afterList.length),
      kept: afterList.length,
      earliest_available_seq: record.earliest_available_seq,
      last_event_seq: record.last_event_seq ?? 0,
      discarded_trailing: 0
    };
  }

  retainTerminalEvents(taskId) {
    const record = this.getRecord(taskId);
    if (!record) return;
    const list = this.#activeEventsByTask.get(taskId);
    if (list) this.#trimBuffer(record, taskId, Math.min(MAX_TERMINAL_EVENT_BUFFER, list.length));
    const meta = this.#eventMeta.get(taskId);
    if (meta) {
      meta.latest_turn_id = record.latest_turn_id ?? record.turns?.at?.(-1)?.turn_id ?? meta.latest_turn_id ?? null;
    }
    this.#activeRuntimeByTask.delete(taskId);
  }

  eventsTaskIds() {
    return [...this.#activeEventsByTask.keys()];
  }

  listEventsForRecord(record, { after_cursor = 0, limit = 100 } = {}) {
    if (!Number.isInteger(after_cursor) || after_cursor < 0) {
      throw validationError([{ path: "$.after_cursor", message: "must be a non-negative integer" }], "Event cursor is invalid.");
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw validationError([{ path: "$.limit", message: "must be an integer between 1 and 500" }], "Event limit is invalid.");
    }
    if (!record || !this.#isEventBufferApplicable(record)) {
      return {
        task_id: record?.task_id ?? null,
        events: [],
        next_cursor: after_cursor,
        has_more: false,
        earliest_cursor: 1,
        trimmed_before: false,
        gap: false
      };
    }
    const events = this.#activeEventsByTask.get(record.task_id) ?? [];
    const earliest = record.earliest_available_seq ?? 1;
    const gap = after_cursor < earliest - 1;
    const threshold = gap ? earliest - 1 : after_cursor;
    const matched = events.filter((entry) => entry.seq > threshold);
    const page = matched.slice(0, limit).map(toV1Event);
    const hasMore = matched.length > limit;
    const nextCursor = page.length > 0 ? page[page.length - 1].seq : after_cursor;
    return {
      task_id: record.task_id,
      events: page,
      next_cursor: nextCursor,
      has_more: hasMore,
      earliest_cursor: earliest,
      trimmed_before: gap,
      gap
    };
  }

  listEvents(taskId, { after_cursor = 0, limit = 100 } = {}) {
    this.#assertOpen();
    if (typeof taskId !== "string" || taskId.length < 1 || taskId.length > 256 || CONTROL_CHARS.test(taskId)) {
      throw validationError([{ path: "$.task_id", message: "must be a non-empty string of at most 256 characters without control characters" }], "Task id is invalid.");
    }
    if (!Number.isInteger(after_cursor) || after_cursor < 0) {
      throw validationError([{ path: "$.after_cursor", message: "must be a non-negative integer" }], "Event cursor is invalid.");
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw validationError([{ path: "$.limit", message: "must be an integer between 1 and 500" }], "Event limit is invalid.");
    }
    const record = this.requireRecord(taskId);
    return this.listEventsForRecord(record, { after_cursor, limit });
  }

  taskHasEvent({ task_id, type, predicate = null } = {}) {
    this.#assertOpen();
    const errors = [];
    if (typeof task_id !== "string" || task_id === "") {
      errors.push({ path: "$.task_id", message: "must be a non-empty string" });
    }
    if (typeof type !== "string" || type.length === 0 || type.length > 128 || CONTROL_CHARS.test(type)) {
      errors.push({ path: "$.type", message: "must be a non-empty string of at most 128 characters without control characters" });
    }
    if (predicate !== null && typeof predicate !== "function") {
      errors.push({ path: "$.predicate", message: "must be a function or null" });
    }
    if (errors.length > 0) throw validationError(errors, "Event query input is invalid.");
    const events = this.#activeEventsByTask.get(task_id) ?? [];
    for (const entry of events) {
      if (entry.kind !== type) continue;
      const payload = isPlainObject(entry.payload) ? entry.payload : null;
      if (predicate === null || predicate(payload, toV1Event(entry)) === true) return true;
    }
    return false;
  }

  rememberCreateIdempotency(entry) {
    const key = JSON.stringify([entry.bunny_item_id ?? null, entry.bunny_task_id ?? null, entry.idempotency_key]);
    this.#createIdempotency.set(key, clone(entry));
    return clone(entry);
  }

  lookupCreateIdempotency({ bunny_item_id = null, bunny_task_id = null, idempotency_key }) {
    if (typeof idempotency_key !== "string" || idempotency_key.length === 0) return null;
    const key = JSON.stringify([bunny_item_id ?? null, bunny_task_id ?? null, idempotency_key]);
    const entry = this.#createIdempotency.get(key);
    return entry ? clone(entry) : null;
  }

  createIdempotencySize() {
    return this.#createIdempotency.size;
  }

  rememberTurnIdempotency(taskId, idempotencyKey, turnId) {
    if (typeof idempotencyKey !== "string" || idempotencyKey.length === 0) return;
    this.#turnIdempotency.set(`${taskId}\u0000${idempotencyKey}`, turnId);
  }

  lookupTurnIdempotency(taskId, idempotencyKey) {
    if (typeof idempotencyKey !== "string" || idempotencyKey.length === 0) return null;
    return this.#turnIdempotency.get(`${taskId}\u0000${idempotencyKey}`) ?? null;
  }

  reopenTaskForForceResume(taskId) {
    this.#assertOpen();
    const record = this.requireRecord(taskId);
    if (typeof record.external_session_id !== "string" || record.external_session_id.length === 0) {
      throw new StoreError("external_session_id_missing", `Conductor task ${taskId} has no external_session_id to resume.`, {
        retryable: false,
        details: { task_id: taskId }
      });
    }
    const lifecycle = lifecycleForRecord(record);
    const latest = record.turns.length > 0 ? record.turns[record.turns.length - 1] : null;
    const forcedCancel = record.forced_cancel === true ||
      latest?.forced_cancel === true ||
      (isPlainObject(latest?.diagnostics) && latest.diagnostics.forced_cancel === true);
    if (!(lifecycle === "interrupted" || lifecycle === "unknown" || forcedCancel)) {
      throw new StoreError(
        STORE_ERROR_CODES.INVALID_STATE_TRANSITION,
        `Task ${taskId} in state ${lifecycle} is not reopenable for force resume.`,
        { retryable: false, details: { task_id: taskId, lifecycle_state: lifecycle, forced_cancel: forcedCancel } }
      );
    }
    const draft = structuredClone(record);
    this.assertOwnership(record);
    if (record.active_child) throw ownershipError("identity_unknown");
    draft.last_error = null;
    draft.active_turn_id = null;
    draft.forced_cancel = false;
    draft.reopened_for_force_resume = true;
    draft.updated_at = this.#now();
    this.persistRecord(draft);
    this.putRecord(draft);
    return toTaskSummary(draft);
  }

  async releaseExitedChild(record) {
    this.assertOwnership(record);
    const state = await observeProcessIncarnation(record.active_child, this.#probe);
    if (state !== "gone") throw ownershipError("identity_unknown");
    const draft = { ...record, active_child: null };
    this.persistRecord(draft);
    return this.putRecord(draft);
  }

  #releaseRecoveryClaim(record) {
    if (!record.recovery_owner || !sameOwner(record.recovery_owner, this.#owner)) return;
    try {
      let updated = null;
      this.#locked(record, (file, current) => {
        if (!sameOwner(current.recovery_owner, this.#owner)) return;
        delete current.recovery_owner;
        updated = this.#commit(file, current, record);
      });
      if (updated && this.#tasks.has(record.task_id)) {
        this.#cacheRecord(this.#hydrateRecord(updated));
      }
    } catch (error) {
      this.#logger?.warn?.("task_recovery_release_failed", {
        task_id: record.task_id,
        error_code: error?.code ?? null,
        reason: error?.details?.reason ?? null,
        count: 1
      });
    }
  }

  async #recoverChild(record, targetChild = record.active_child) {
    const child = targetChild;
    if (!child) return record.committed.child ? false : null;
    const { pid } = child;
    const missingChildStart = child.process_started_at === null || child.process_started_at === undefined;
    if (pid === process.pid && missingChildStart) {
      this.#logger?.warn?.("orphan_process_identity_mismatch", { task_id: record.task_id, count: 1 });
      return { pid, terminated: false, confirmed: true };
    }
    const state = await observeProcessIncarnation(child, this.#probe);
    if (state === "gone") {
      this.#logger?.warn?.("orphan_process_identity_mismatch", { task_id: record.task_id, count: 1 });
      return { pid, terminated: false, confirmed: true };
    }
    if (state !== "matching" || pid === process.pid) return false;
    if (!await this.#ensureOwnerIdentityAsync()) return false;
    if (!sameOwner(record.recovery_owner, this.#owner)) {
      this.#wroteOwnership = true;
      this.#locked(record, (file, current) => {
        current.recovery_owner = { ...this.#owner };
        this.#commit(file, current, record);
      });
    }
    let confirmed = false;
    try {
      const result = await this.#terminateClaimedChild(record, child);
      confirmed = result !== false;
      return result;
    } finally {
      if (record.recovery_owner && sameOwner(record.recovery_owner, this.#owner) && !confirmed) {
        this.#releaseRecoveryClaim(record);
      }
    }
  }

  async #terminateClaimedChild(record, child = record.active_child) {
    const pid = child.pid;
    const checked = await observeProcessIncarnation(child, this.#probe);
    this.#locked(record, () => {});
    if (checked === "gone") return { pid, terminated: false, confirmed: true };
    if (checked !== "matching") return false;
    const result = await terminateProcessTree(pid, {
      platform: process.platform, processGroup: process.platform !== "win32",
      confirmPidFallback: async () => {
        if (await observeProcessIncarnation(child, this.#probe) !== "matching") return false;
        this.#locked(record, () => {});
        return true;
      },
      confirmTimeoutMs: FORCE_TERMINATE_CONFIRM_MS, logger: this.#logger
    });
    if (result.confirmed !== true || await observeProcessIncarnation(child, this.#probe) !== "gone") return false;
    return { pid, terminated: true, confirmed: true, method: result.method ?? null };
  }

  #finishRecovery(draft) {
    this.#locked(draft, (file) => {
      const document = toTaskDocument(draft);
      document.owner = null;
      delete document.recovery_owner;
      this.#commit(file, document, draft);
    });
    this.#unknown.delete(draft.task_id);
    this.putRecord(draft);
    this.retainTerminalEvents(draft.task_id);
  }

  async recoverTask(taskId, { now } = {}) {
    this.#assertOpen();
    if (typeof taskId !== "string" || !TASK_ID_PATTERN.test(taskId)) return null;
    return this.#recoverSingleTask(taskId, now ?? this.#now());
  }

  async #recoverSingleTask(taskId, timestamp) {
    const raw = this.#readTaskDocument(taskId);
    if (!raw) return null;
    const record = this.#hydrateRecord(raw);
    const lifecycle = lifecycleForRecord(record);
    const latest = record.turns.length > 0 ? record.turns[record.turns.length - 1] : null;
    const latestState = latest ? (latest.state ?? stateFromPhase(latest.phase)) : null;
    const taskInProgress = !TERMINAL_LIFECYCLE_STATES.has(lifecycle);
    const latestInProgress = latest !== null && !TERMINAL_TURN_STATES.has(latestState);
    const hasActiveChild = raw.active_child != null;
    if (!taskInProgress && !latestInProgress && !hasActiveChild) {
      if (!record.owner && !record.recovery_owner) {
        this.#unknown.delete(taskId);
        if (this.#tasks.has(taskId)) this.#tasks.delete(taskId);
        return null;
      }
      if (record.owner && sameOwner(record.owner, this.#owner)) {
        return null;
      }
    }
    if (this.#recoveringTasks.has(taskId)) return null;
    this.#recoveringTasks.add(taskId);
    let recoveryFinished = false;
    try {
      if (record.recovery_owner && !sameOwner(record.recovery_owner, this.#owner) &&
          await this.#observeOwner(record.recovery_owner) !== "gone") {
        return null;
      }
      const owner = record.owner;
      const state = await this.#observeOwner(owner);
      if (state === "matching") {
        this.#unknown.delete(taskId);
        return null;
      }
      if (!taskInProgress && !latestInProgress && !hasActiveChild && state !== "gone") {
        // For terminal idle-retained records, an indeterminate owner probe should NOT
        // poison #unknown with a non-retryable error; leave owner intact so callers
        // observe retryable task_owner_conflict (foreign_owner) until owner exits.
        return null;
      }
      const targetChild = hasActiveChild ? record.active_child : (record.idle_child ?? null);
      const orphanProcess = state === "gone" ? await this.#recoverChild(record, targetChild) : false;
      if (orphanProcess === false) {
        this.#unknown.set(taskId, {
          revision: record.revision,
          owner: clone(record.owner),
          recovery_owner: clone(record.recovery_owner),
          committed: clone(record.committed)
        });
        this.#logger?.warn?.("task_owner_unknown", { task_id: taskId, count: 1 });
        return null;
      }
      if (!taskInProgress && !latestInProgress) {
        // A terminal task can still carry active_child when forced termination was unconfirmed,
        // or carry a dead owner (and optional idle_child) after an idle-retained ACP host crashed.
        // Clean the orphan/owner without rewriting the finalized task state.
        const draft = structuredClone(record);
        draft.active_child = null;
        draft.idle_child = null;
        draft.updated_at = timestamp;
        this.#finishRecovery(draft);
        recoveryFinished = true;
        return {
          task_id: taskId,
          turn_id: latest?.turn_id ?? null,
          action: hasActiveChild ? "cleared_orphan_child" : "released_dead_owner",
          status: lifecycle,
          reason: hasActiveChild ? "orphan_child_cleanup" : "dead_idle_owner_cleanup",
          diagnostics: null,
          orphan_process: orphanProcess
        };
      }
      const draft = structuredClone(record);
      const interruptedTurnIds = [];
      let lastTurnReason = "conductor_restarted_while_running";
      for (const turn of draft.turns) {
        const phase = turn.phase ?? phaseFromState(turn.state);
        const turnState = turn.state ?? stateFromPhase(phase);
        if (TERMINAL_TURN_STATES.has(phase) || TERMINAL_TURN_STATES.has(turnState)) continue;
        const legacyReason = "conductor_restarted_while_running";
        turn.phase = "interrupted";
        turn.state = "interrupted";
        turn.outcome = "interrupted";
        turn.prompt_delivered = "unknown";
        turn.forced_cancel = null;
        turn.reason = legacyReason;
        turn.finished_at = timestamp;
        turn.completed_at = timestamp;
        turn.diagnostics = {
          ...(isPlainObject(turn.diagnostics) ? turn.diagnostics : {}),
          interrupted_reason: "host_restarted",
          ...(this.#requireDeliveryEvidence
            ? {
                prompt_delivered: turn.diagnostics?.prompt_delivered === false
                  ? false
                  : (turn.diagnostics?.prompt_delivered === true &&
                      ["turn.started", "session/prompt.result"].includes(turn.diagnostics?.delivery_evidence)
                    ? true
                    : "unknown"),
                retry_safe: turn.diagnostics?.prompt_delivered === false
              }
            : {})
        };
        if (this.#requireDeliveryEvidence) {
          turn.prompt_delivered = turn.diagnostics.prompt_delivered;
        }
        interruptedTurnIds.push(turn.turn_id);
        lastTurnReason = legacyReason;
      }
      draft.status = "interrupted";
      draft.lifecycle_state = "interrupted";
      draft.prompt_delivered = "unknown";
      draft.active_child = null;
      draft.active_turn_id = null;
      draft.reopened_for_force_resume = false;
      draft.updated_at = timestamp;
      this.#finishRecovery(draft);
      recoveryFinished = true;
      return {
        task_id: taskId,
        turn_id: interruptedTurnIds[interruptedTurnIds.length - 1] ?? null,
        action: "recovered_interrupted",
        status: "interrupted",
        reason: lastTurnReason,
        diagnostics: { interrupted_reason: "host_restarted" },
        orphan_process: orphanProcess
      };
    } catch (error) {
      if (error.code !== "task_owner_conflict") throw error;
      this.#logger?.warn?.("task_recovery_conflict", {
        task_id: taskId,
        reason: error.details?.reason ?? null,
        count: 1
      });
      const latestDoc = this.#readTaskDocument(taskId);
      if (latestDoc) this.#cacheRecord(this.#hydrateRecord(latestDoc));
      return null;
    } finally {
      if (!recoveryFinished && record.recovery_owner && sameOwner(record.recovery_owner, this.#owner)) {
        this.#releaseRecoveryClaim(record);
      }
      this.#recoveringTasks.delete(taskId);
    }
  }

  async recoverInterruptedTasks({ now } = {}) {
    const timestamp = now ?? this.#now();
    fs.mkdirSync(this.#paths.tasksDir, { recursive: true });
    const taskIds = new Set();
    let names = [];
    try {
      names = fs.readdirSync(this.#paths.tasksDir).filter((name) => name.endsWith(".json"));
    } catch (error) {
      if (error && error.code !== "ENOENT") throw error;
    }
    for (const name of names) {
      const taskId = name.slice(0, -".json".length);
      if (TASK_ID_PATTERN.test(taskId)) taskIds.add(taskId);
    }
    for (const taskId of this.#tasks.keys()) taskIds.add(taskId);

    const recovered = [];
    for (const taskId of taskIds) {
      const entry = await this.#recoverSingleTask(taskId, timestamp);
      if (entry) recovered.push(entry);
    }
    return { changed: recovered.length > 0, recovered };
  }

  #assertOpen() {
    if (!this.#opened) {
      throw new StoreError(STORE_ERROR_CODES.IO, "Task store is not open.", { details: { reason: "not_open" } });
    }
  }
}
