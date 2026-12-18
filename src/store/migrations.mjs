import { isPlainObject } from "../errors.mjs";
import { STORE_ERROR_CODES, StoreError } from "./errors.mjs";

export const CURRENT_STATE_SCHEMA_VERSION = 1;

export const DEFAULT_RETENTION_POLICY = Object.freeze({
  max_events_per_task: 20000,
  max_event_bytes: 65536,
  superseded_task_retention_ms: null,
  result_retention_ms: null
});

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function toMap(value, keyField) {
  if (Array.isArray(value)) {
    const result = {};
    for (const item of value) {
      if (isPlainObject(item) && typeof item[keyField] === "string" && item[keyField] !== "") {
        result[item[keyField]] = clone(item);
      }
    }
    return result;
  }
  if (isPlainObject(value)) return clone(value);
  return {};
}

function legacyTaskDefaults(task, turnsMap, now) {
  const next = clone(task);
  if (typeof next.task_id !== "string") {
    return null;
  }
  const taskTurns = Object.values(turnsMap)
    .filter((turn) => turn && turn.task_id === next.task_id)
    .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  const lastTurn = taskTurns[taskTurns.length - 1] ?? null;
  const current = next.current_turn_id ? turnsMap[next.current_turn_id] : lastTurn;
  next.status = typeof next.status === "string" ? next.status : "created";
  next.current_turn_id = next.current_turn_id ?? (current ? current.turn_id : null);
  next.prompt_delivered = next.prompt_delivered !== undefined
    ? next.prompt_delivered
    : (current && current.prompt_delivered !== undefined ? current.prompt_delivered : false);
  next.idempotency_key = next.idempotency_key ?? null;
  next.request_fingerprint = next.request_fingerprint ?? null;
  next.last_event_seq = Number.isInteger(next.last_event_seq) ? next.last_event_seq : 0;
  next.earliest_available_seq = Number.isInteger(next.earliest_available_seq) ? next.earliest_available_seq : 1;
  next.last_event_at = next.last_event_at ?? null;
  next.cancel_requested_at = next.cancel_requested_at ?? null;
  next.last_error = next.last_error ?? null;
  next.superseded_by_task_id = next.superseded_by_task_id ?? null;
  next.created_at = next.created_at ?? now;
  next.updated_at = next.updated_at ?? next.created_at;
  return next;
}

function legacyTurnDefaults(turn, now) {
  const next = clone(turn);
  if (typeof next.turn_id !== "string" || typeof next.task_id !== "string") return null;
  next.seq = Number.isInteger(next.seq) ? next.seq : 1;
  next.external_session_id = next.external_session_id ?? null;
  next.idempotency_key = next.idempotency_key ?? null;
  next.jsonrpc_request_id = next.jsonrpc_request_id ?? null;
  next.prompt_sha256 = next.prompt_sha256 ?? null;
  next.prompt_bytes = Number.isInteger(next.prompt_bytes) ? next.prompt_bytes : 0;
  next.prompt_summary = typeof next.prompt_summary === "string" ? next.prompt_summary : "";
  next.phase = typeof next.phase === "string" ? next.phase : "prepared";
  next.outcome = next.outcome ?? null;
  next.stop_reason = next.stop_reason ?? null;
  next.prompt_delivered = next.prompt_delivered !== undefined
    ? next.prompt_delivered
    : (next.phase === "prepared" ? false : "unknown");
  next.error = next.error ?? null;
  next.started_at = next.started_at ?? now;
  next.dispatching_at = next.dispatching_at ?? null;
  next.dispatched_at = next.dispatched_at ?? null;
  next.finished_at = next.finished_at ?? null;
  next.forced_cancel = next.forced_cancel ?? null;
  next.reason = next.reason ?? null;
  return next;
}

function legacyBindingDefaults(binding, now) {
  const next = clone(binding);
  if (typeof next.task_id !== "string" || typeof next.external_session_id !== "string") return null;
  next.protocol_version = next.protocol_version ?? 1;
  next.agent_info = next.agent_info ?? null;
  next.capabilities_snapshot = isPlainObject(next.capabilities_snapshot)
    ? next.capabilities_snapshot
    : { load_session: false, session_resume: false, prompt_capabilities: null };
  next.last_turn_seq = Number.isInteger(next.last_turn_seq) ? next.last_turn_seq : 0;
  next.created_at = next.created_at ?? now;
  return next;
}

function migrate0To1(document, { now }) {
  const tasksIn = toMap(document.tasks, "task_id");
  const turnsIn = toMap(document.turns, "turn_id");
  const bindingsIn = toMap(document.bindings, "task_id");

  const turns = {};
  for (const [key, turn] of Object.entries(turnsIn)) {
    const normalized = legacyTurnDefaults(turn, now);
    if (normalized) turns[key] = normalized;
  }

  const tasks = {};
  for (const [key, task] of Object.entries(tasksIn)) {
    const normalized = legacyTaskDefaults(task, turns, now);
    if (normalized) tasks[normalized.task_id] = normalized;
  }

  const bindings = {};
  for (const [key, binding] of Object.entries(bindingsIn)) {
    const normalized = legacyBindingDefaults(binding, now);
    if (normalized) bindings[normalized.task_id] = normalized;
  }
  for (const turn of Object.values(turns)) {
    if (turn.external_session_id === null) {
      const binding = bindings[turn.task_id];
      if (binding) turn.external_session_id = binding.external_session_id;
    }
  }

  const createIdempotency = {};
  const indexIn = toMap(document.createIdempotency, "task_id");
  if (Object.keys(indexIn).length > 0) {
    for (const entry of Object.values(indexIn)) {
      if (!isPlainObject(entry)) continue;
      if (
        typeof entry.bunny_item_id !== "string" ||
        typeof entry.bunny_task_id !== "string" ||
        typeof entry.idempotency_key !== "string" ||
        typeof entry.task_id !== "string"
      ) {
        continue;
      }
      const key = JSON.stringify([entry.bunny_item_id, entry.bunny_task_id, entry.idempotency_key]);
      createIdempotency[key] = {
        bunny_item_id: entry.bunny_item_id,
        bunny_task_id: entry.bunny_task_id,
        idempotency_key: entry.idempotency_key,
        task_id: entry.task_id,
        request_fingerprint: entry.request_fingerprint ?? null,
        updated_at: entry.updated_at ?? now
      };
    }
  } else {
    for (const task of Object.values(tasks)) {
      if (
        task.superseded_by_task_id === null &&
        typeof task.bunny_item_id === "string" &&
        typeof task.bunny_task_id === "string" &&
        typeof task.idempotency_key === "string"
      ) {
        const key = JSON.stringify([task.bunny_item_id, task.bunny_task_id, task.idempotency_key]);
        if (!createIdempotency[key] || createIdempotency[key].updated_at < task.updated_at) {
          createIdempotency[key] = {
            bunny_item_id: task.bunny_item_id,
            bunny_task_id: task.bunny_task_id,
            idempotency_key: task.idempotency_key,
            task_id: task.task_id,
            request_fingerprint: task.request_fingerprint ?? null,
            updated_at: task.updated_at ?? now
          };
        }
      }
    }
  }

  return {
    schemaVersion: 1,
    updated_at: now,
    tasks,
    bindings,
    turns,
    createIdempotency,
    retention: { ...DEFAULT_RETENTION_POLICY, ...(isPlainObject(document.retention) ? document.retention : {}) }
  };
}

export const STATE_MIGRATIONS = Object.freeze({
  0: migrate0To1
});

export function createEmptyState(now, retention = {}) {
  return {
    schemaVersion: CURRENT_STATE_SCHEMA_VERSION,
    updated_at: now,
    tasks: {},
    bindings: {},
    turns: {},
    createIdempotency: {},
    retention: { ...DEFAULT_RETENTION_POLICY, ...(isPlainObject(retention) ? retention : {}) }
  };
}

export function migrateStateDocument(raw, {
  migrations = STATE_MIGRATIONS,
  targetVersion = CURRENT_STATE_SCHEMA_VERSION,
  now = () => new Date().toISOString()
} = {}) {
  if (!isPlainObject(raw)) {
    throw new StoreError(STORE_ERROR_CODES.CORRUPT, "State file must contain a JSON object.", {
      details: { reason: "state_not_object" }
    });
  }
  const fromVersion = raw.schemaVersion === undefined ? 0 : raw.schemaVersion;
  if (!Number.isInteger(fromVersion) || fromVersion < 0) {
    throw new StoreError(STORE_ERROR_CODES.CORRUPT, "State file has an invalid schemaVersion.", {
      details: { schema_version: raw.schemaVersion ?? null }
    });
  }
  if (fromVersion > targetVersion) {
    throw new StoreError(
      STORE_ERROR_CODES.SCHEMA_TOO_NEW,
      `State schema version ${fromVersion} is newer than supported schema version ${targetVersion}; refusing to modify the data directory.`,
      { retryable: false, details: { found_version: fromVersion, supported_version: targetVersion } }
    );
  }

  let state = clone(raw);
  let version = fromVersion;
  const applied = [];
  while (version < targetVersion) {
    const migration = migrations[version];
    if (typeof migration !== "function") {
      throw new StoreError(
        STORE_ERROR_CODES.MIGRATION_FAILED,
        `No migration is registered for state schema version ${version} -> ${version + 1}.`,
        { retryable: false, details: { from_version: version, to_version: version + 1 } }
      );
    }
    let next;
    try {
      next = migration(state, { now: now(), fromVersion: version, toVersion: version + 1 });
    } catch (error) {
      throw new StoreError(
        STORE_ERROR_CODES.MIGRATION_FAILED,
        `State migration from schema version ${version} to ${version + 1} failed: ${error.message}`,
        { retryable: false, details: { from_version: version, to_version: version + 1, cause: error.code ?? null } }
      );
    }
    if (!isPlainObject(next) || next.schemaVersion !== version + 1) {
      throw new StoreError(
        STORE_ERROR_CODES.MIGRATION_FAILED,
        `State migration from schema version ${version} to ${version + 1} returned an invalid document.`,
        { retryable: false, details: { from_version: version, to_version: version + 1 } }
      );
    }
    applied.push({ from_version: version, to_version: version + 1 });
    state = next;
    version += 1;
  }

  return {
    state,
    fromVersion,
    toVersion: targetVersion,
    migrated: fromVersion !== targetVersion,
    applied
  };
}
