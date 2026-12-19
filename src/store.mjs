import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ERROR_CODES, isPlainObject } from "./errors.mjs";
import { getDataPaths, resolveDataDir } from "./paths.mjs";
import { STORE_ERROR_CODES, StoreError, validationError } from "./store/errors.mjs";
import { atomicWriteFile, acquireStateFileLock } from "./store/fs-utils.mjs";
import { acquireOwnerLock } from "./store/owner-lock.mjs";
import { createDefaultProcessProbe } from "./store/process-info.mjs";
import {
  CURRENT_STATE_SCHEMA_VERSION,
  DEFAULT_RETENTION_POLICY,
  STATE_MIGRATIONS,
  createEmptyState,
  migrateStateDocument
} from "./store/migrations.mjs";
import {
  CONTROL_CHARS,
  MAX_OUTCOME_LENGTH,
  MAX_REASON_LENGTH,
  TASK_STATUSES,
  TASK_TERMINAL_STATUSES,
  TASK_TRANSITIONS,
  TURN_PHASES,
  TURN_TERMINAL_PHASES,
  TURN_TRANSITIONS,
  TASK_PATCH_KEYS,
  TASK_FOLLOWUP_BLOCKING_STATUSES,
  VALID_STOP_REASONS,
  classifyCreateRetry,
  computeRequestFingerprint,
  createIndexKey,
  findBindingBySession,
  findInFlightTurnForSession,
  findInFlightTurnForTask,
  findTurnByKey,
  evaluateTurnResult,
  generateTaskId,
  generateTurnId,
  isTaskFollowable,
  isTerminalTaskStatus,
  isTerminalTurnPhase,
  isTurnRetrySafe,
  normalizeErrorObject,
  turnsForTask,
  validateBindSessionInput,
  validateCreateTaskInput,
  validateFollowUpInput,
  validateIsoTimestamp,
  validatePatchKeys,
  validateRetentionPolicyPatch,
  validateTaskTransitionInput,
  validateTurnTransitionInput
} from "./store/domain.mjs";

export {
  CURRENT_STATE_SCHEMA_VERSION,
  DEFAULT_RETENTION_POLICY,
  STORE_ERROR_CODES,
  StoreError,
  classifyCreateRetry,
  computeRequestFingerprint,
  isTaskFollowable,
  isTurnRetrySafe,
  createIndexKey
};

const STATE_LOCK_FILE = ".state.lock";

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function normalizeMaxConcurrentTurns(options) {
  if (!isPlainObject(options)) return null;
  if (options.maxConcurrentTurns === undefined || options.maxConcurrentTurns === null) return null;
  if (!Number.isInteger(options.maxConcurrentTurns) || options.maxConcurrentTurns < 1) {
    throw validationError(
      [{ path: "$.options.maxConcurrentTurns", message: "must be a positive integer" }],
      "Store options are invalid."
    );
  }
  return options.maxConcurrentTurns;
}

function serializeState(state) {
  return `${JSON.stringify(state, null, 2)}\n`;
}

function realPathWithExistingAncestor(target) {
  const resolved = path.resolve(target);
  const tail = [];
  let current = resolved;
  for (;;) {
    try {
      const real = typeof fs.realpathSync.native === "function"
        ? fs.realpathSync.native(current)
        : fs.realpathSync(current);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch (error) {
      if (!error || (error.code !== "ENOENT" && error.code !== "ENOTDIR")) {
        return resolved;
      }
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

function normalizeForCompare(value) {
  const resolved = path.resolve(value);
  const caseInsensitive = process.platform === "win32" || process.platform === "darwin";
  return caseInsensitive ? resolved.toLowerCase() : resolved;
}

function isSameOrInside(candidate, parent) {
  const rel = path.relative(normalizeForCompare(parent), normalizeForCompare(candidate));
  if (rel === "") return true;
  if (path.isAbsolute(rel)) return false;
  const lower = rel.toLowerCase();
  return lower !== ".." && !lower.startsWith(`..${path.sep}`) && !lower.startsWith("../") && !lower.startsWith("..\\");
}

export function assertSafeDataDir(dataDir, {
  env = process.env,
  homedir = os.homedir()
} = {}) {
  const candidateLexical = path.resolve(dataDir);
  const candidateReal = realPathWithExistingAncestor(candidateLexical);
  const candidates = [candidateLexical, candidateReal];
  const protectedRawRoots = [path.join(homedir, ".minimax")];
  if (typeof env.MINIMAX_DATA_DIR === "string" && env.MINIMAX_DATA_DIR.trim() !== "") {
    protectedRawRoots.push(env.MINIMAX_DATA_DIR);
  }
  for (const rawRoot of protectedRawRoots) {
    const roots = [path.resolve(rawRoot), realPathWithExistingAncestor(rawRoot)];
    for (const root of roots) {
      for (const candidate of candidates) {
        if (isSameOrInside(candidate, root)) {
          throw new StoreError(
            STORE_ERROR_CODES.INVALID_DATA_DIR,
            "The plugin data directory must be a plugin-owned location outside MiniMax Code's internal state directory.",
            { retryable: false, details: { reason: "minimax_internal_state_dir" } }
          );
        }
      }
    }
  }
}

function parseEventLines(raw, taskId) {
  const lines = raw.split(/\r?\n/);
  let end = lines.length;
  while (end > 0 && lines[end - 1] === "") end -= 1;
  while (end > 0 && lines[end - 1].trim() === "") end -= 1;
  const events = [];
  let discardedTrailing = 0;
  for (let index = 0; index < end; index += 1) {
    const line = lines[index];
    if (line.trim() === "") {
      if (index === end - 1) continue;
      throw new StoreError(
        STORE_ERROR_CODES.CORRUPT,
        `Event log for task ${taskId} contains an empty line at line ${index + 1}.`,
        { retryable: false, details: { task_id: taskId, line: index + 1 } }
      );
    }
    let parsed = null;
    try {
      parsed = JSON.parse(line);
    } catch {
      parsed = null;
    }
    if (!isPlainObject(parsed) || !Number.isInteger(parsed.seq) || parsed.seq < 1) {
      if (index === end - 1) {
        discardedTrailing += 1;
        continue;
      }
      throw new StoreError(
        STORE_ERROR_CODES.CORRUPT,
        `Event log for task ${taskId} contains an invalid line at line ${index + 1}.`,
        { retryable: false, details: { task_id: taskId, line: index + 1 } }
      );
    }
    events.push(parsed);
  }
  for (let index = 1; index < events.length; index += 1) {
    if (events[index].seq <= events[index - 1].seq) {
      throw new StoreError(
        STORE_ERROR_CODES.CORRUPT,
        `Event log for task ${taskId} is not ordered by ascending seq.`,
        { retryable: false, details: { task_id: taskId } }
      );
    }
  }
  return { events, discardedTrailing };
}

async function scanEventLogFile(file, taskId) {
  let raw;
  try {
    raw = await fsp.readFile(file, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") {
      return { exists: false, size: 0, events: [], maxSeq: 0, lastTs: null, valid: true, needsNewline: false, hasTrailingBlankLines: false };
    }
    throw new StoreError(STORE_ERROR_CODES.IO, `Unable to read event log for task ${taskId}: ${error.message}`, {
      retryable: false,
      details: { task_id: taskId }
    });
  }
  const size = Buffer.byteLength(raw, "utf8");
  const lines = raw.split(/\r?\n/);
  let end = lines.length;
  while (end > 0 && lines[end - 1] === "") end -= 1;
  while (end > 0 && lines[end - 1].trim() === "") end -= 1;
  let maxSeq = 0;
  let lastTs = null;
  let previousSeq = 0;
  let valid = true;
  const events = [];
  for (let index = 0; index < end; index += 1) {
    const line = lines[index];
    if (line.trim() === "") {
      valid = false;
      break;
    }
    let parsed = null;
    try {
      parsed = JSON.parse(line);
    } catch {
      parsed = null;
    }
    if (!isPlainObject(parsed) || !Number.isInteger(parsed.seq) || parsed.seq < 1 || parsed.seq <= previousSeq) {
      valid = false;
      break;
    }
    previousSeq = parsed.seq;
    maxSeq = parsed.seq;
    lastTs = typeof parsed.ts === "string" && validateIsoTimestamp(parsed.ts) ? parsed.ts : null;
    events.push(parsed);
  }
  let hasTrailingBlankLines = false;
  if (raw.length > 0) {
    let body = raw;
    if (body.endsWith("\n")) body = body.slice(0, -1);
    if (body.endsWith("\r")) body = body.slice(0, -1);
    if (body.length > 0) {
      const lastBreak = Math.max(body.lastIndexOf("\n"), body.lastIndexOf("\r"));
      const tail = lastBreak >= 0 ? body.slice(lastBreak + 1) : body;
      if (tail.trim() === "") hasTrailingBlankLines = true;
    }
  }
  return {
    exists: true,
    size,
    events,
    maxSeq,
    lastTs,
    valid,
    needsNewline: raw.length > 0 && !raw.endsWith("\n"),
    hasTrailingBlankLines
  };
}

function serializeEventLine(event) {
  return `${JSON.stringify(event)}\n`;
}

function defaultEventFields(event) {
  const normalized = {
    seq: event.seq,
    ts: typeof event.ts === "string" ? event.ts : null,
    turn_id: typeof event.turn_id === "string" ? event.turn_id : null,
    type: typeof event.type === "string" ? event.type : "unknown_update",
    payload: event.payload === undefined ? null : event.payload,
    replay: event.replay === true,
    late: event.late === true,
    truncated: event.truncated === true,
    unknown: event.unknown === true
  };
  return clone(normalized);
}

function validateStateDocument(state) {
  const fail = (message, details = {}) => {
    throw new StoreError(STORE_ERROR_CODES.CORRUPT, `State file validation failed: ${message}`, {
      retryable: false,
      details
    });
  };
  if (!isPlainObject(state)) fail("document must be an object");
  if (state.schemaVersion !== CURRENT_STATE_SCHEMA_VERSION) {
    fail(`unsupported schemaVersion ${state.schemaVersion}`, { schema_version: state.schemaVersion ?? null });
  }
  for (const collection of ["tasks", "bindings", "turns", "createIdempotency"]) {
    if (!isPlainObject(state[collection])) fail(`${collection} must be an object`, { collection });
  }
  for (const [key, task] of Object.entries(state.tasks)) {
    if (!isPlainObject(task) || task.task_id !== key) fail("task entry key must equal task_id", { task_id: key });
    if (!TASK_STATUSES.includes(task.status)) fail("task status is invalid", { task_id: key, status: task.status ?? null });
    if (task.current_turn_id !== null && typeof task.current_turn_id !== "string") fail("task current_turn_id must be a string or null", { task_id: key });
    if (![false, true, "unknown", null].includes(task.prompt_delivered)) fail("task prompt_delivered is invalid", { task_id: key });
    if (!Number.isInteger(task.last_event_seq) || task.last_event_seq < 0) fail("task last_event_seq is invalid", { task_id: key });
    if (!Number.isInteger(task.earliest_available_seq) || task.earliest_available_seq < 0) fail("task earliest_available_seq is invalid", { task_id: key });
  }
  for (const [key, turn] of Object.entries(state.turns)) {
    if (!isPlainObject(turn) || turn.turn_id !== key) fail("turn entry key must equal turn_id", { turn_id: key });
    if (!TURN_PHASES.includes(turn.phase)) fail("turn phase is invalid", { turn_id: key, phase: turn.phase ?? null });
    if (typeof turn.task_id !== "string") fail("turn task_id is invalid", { turn_id: key });
    if (!Number.isInteger(turn.seq) || turn.seq < 1) fail("turn seq is invalid", { turn_id: key });
    if (![false, true, "unknown"].includes(turn.prompt_delivered)) fail("turn prompt_delivered is invalid", { turn_id: key });
  }
  for (const [key, binding] of Object.entries(state.bindings)) {
    if (!isPlainObject(binding) || binding.task_id !== key) fail("binding entry key must equal task_id", { task_id: key });
    if (binding.protocol_version !== 1) fail("binding protocol_version must be 1", { task_id: key });
    if (typeof binding.external_session_id !== "string" || binding.external_session_id === "") fail("binding external_session_id is invalid", { task_id: key });
  }
  for (const [key, entry] of Object.entries(state.createIdempotency)) {
    if (
      !isPlainObject(entry) ||
      typeof entry.bunny_item_id !== "string" ||
      typeof entry.bunny_task_id !== "string" ||
      typeof entry.idempotency_key !== "string" ||
      typeof entry.task_id !== "string"
    ) {
      fail("create idempotency entry is invalid", { key });
    }
  }
  if (!isPlainObject(state.retention)) state.retention = {};
  state.retention = { ...DEFAULT_RETENTION_POLICY, ...state.retention };
}

export class ConductorStore {
  #options;
  #root = null;
  #paths = null;
  #state = null;
  #ownerLock = null;
  #opened = false;
  #opening = false;
  #queue = Promise.resolve();
  #now;
  #logger;
  #probe;
  #ownerLockEnabled;
  #recoverOnOpen;
  #migrations;
  #lockTimeoutMs;
  #lockPollMs;
  #defaultRetention;
  #onChange;

  constructor(options = {}) {
    this.#options = options;
    this.#now = typeof options.now === "function" ? options.now : () => new Date().toISOString();
    this.#logger = options.logger ?? null;
    this.#probe = options.processProbe ?? createDefaultProcessProbe();
    this.#ownerLockEnabled = options.ownerLock !== false;
    this.#recoverOnOpen = options.recoverOnOpen !== false;
    this.#migrations = options.migrations ?? STATE_MIGRATIONS;
    this.#lockTimeoutMs = Number.isInteger(options.lockTimeoutMs) ? options.lockTimeoutMs : 10000;
    this.#lockPollMs = Number.isInteger(options.lockPollMs) ? options.lockPollMs : 15;
    this.#defaultRetention = { ...DEFAULT_RETENTION_POLICY };
    this.#onChange = typeof options.onChange === "function" ? options.onChange : null;
  }

  get dataDir() {
    return this.#root;
  }

  get paths() {
    return this.#paths;
  }

  get schemaVersion() {
    return this.#state ? this.#state.schemaVersion : CURRENT_STATE_SCHEMA_VERSION;
  }

  get isOpen() {
    return this.#opened;
  }

  async open() {
    if (this.#opened || this.#opening) {
      throw new StoreError(STORE_ERROR_CODES.IO, "Store is already open.", { details: { reason: "already_open" } });
    }
    this.#opening = true;
    try {
      const env = this.#options.env ?? process.env;
      const homedir = this.#options.homedir ?? os.homedir();
      const retentionPatch = validateRetentionPolicyPatch(this.#options.retention ?? {});
      this.#defaultRetention = { ...DEFAULT_RETENTION_POLICY, ...retentionPatch };
      const root = this.#options.dataDir
        ? path.resolve(this.#options.dataDir)
        : resolveDataDir({ env, homedir });
      assertSafeDataDir(root, { env, homedir });
      const paths = getDataPaths(root);
      this.#root = root;
      this.#paths = paths;
      for (const directory of [paths.root, paths.storeDir, paths.eventsDir, paths.turnsDir, paths.resultsDir, paths.logsDir]) {
        await fsp.mkdir(directory, { recursive: true });
      }
      assertSafeDataDir(await fsp.realpath(root), { env, homedir });
      let ownerLock = null;
      try {
        if (this.#ownerLockEnabled) {
          ownerLock = await acquireOwnerLock(paths.ownerLock, { now: this.#now, probe: this.#probe });
        }
        await this.#loadState();
        this.#opened = true;
        if (this.#recoverOnOpen) await this.recoverOnStartup();
      } catch (error) {
        this.#opened = false;
        if (ownerLock) {
          try {
            await ownerLock.release();
          } catch {
            // Preserve the original failure.
          }
        }
        throw error;
      }
      this.#ownerLock = ownerLock;
    } finally {
      this.#opening = false;
    }
  }

  async close() {
    if (!this.#opened) return;
    try {
      await this.#queue;
    } catch {
      // Pending transaction errors are surfaced to their callers.
    }
    this.#opened = false;
    const lock = this.#ownerLock;
    this.#ownerLock = null;
    if (lock) await lock.release();
  }

  #assertOpen() {
    if (!this.#opened) {
      throw new StoreError(STORE_ERROR_CODES.IO, "Store is not open.", { details: { reason: "not_open" } });
    }
  }

  async #loadState() {
    const release = await this.#acquireStateLock();
    try {
      let rawText = null;
      try {
        rawText = await fsp.readFile(this.#paths.state, "utf8");
      } catch (error) {
        if (!error || error.code !== "ENOENT") throw error;
      }
      if (rawText === null) {
        const state = createEmptyState(this.#now(), this.#defaultRetention);
        validateStateDocument(state);
        await atomicWriteFile(this.#paths.state, serializeState(state));
        this.#state = state;
        return;
      }
      let raw;
      try {
        raw = JSON.parse(rawText);
      } catch {
        throw new StoreError(
          STORE_ERROR_CODES.CORRUPT,
          "State file store/state.json is not valid JSON.",
          { retryable: false, details: { file: "store/state.json" } }
        );
      }
      const migrated = migrateStateDocument(raw, { migrations: this.#migrations, now: this.#now });
      if (migrated.migrated) {
        let backup = `${this.#paths.state}.v${migrated.fromVersion}.bak`;
        if (fs.existsSync(backup)) backup = `${backup}.${Date.now()}`;
        await fsp.copyFile(this.#paths.state, backup);
        try {
          validateStateDocument(migrated.state);
        } catch (error) {
          throw new StoreError(
            STORE_ERROR_CODES.MIGRATION_FAILED,
            `State migration from schema version ${migrated.fromVersion} produced an invalid document: ${error.message}`,
            { retryable: false, details: { from_version: migrated.fromVersion, to_version: migrated.toVersion } }
          );
        }
        await atomicWriteFile(this.#paths.state, serializeState(migrated.state));
        this.#state = migrated.state;
      } else {
        validateStateDocument(migrated.state);
        this.#state = migrated.state;
      }
    } finally {
      await release();
    }
  }

  async #readStateFile() {
    let text;
    try {
      text = await fsp.readFile(this.#paths.state, "utf8");
    } catch (error) {
      throw new StoreError(
        STORE_ERROR_CODES.IO,
        `Unable to read state file: ${error.message}`,
        { details: { file: "store/state.json", cause: error.code ?? null } }
      );
    }
    let state;
    try {
      state = JSON.parse(text);
    } catch {
      throw new StoreError(
        STORE_ERROR_CODES.CORRUPT,
        "State file store/state.json is not valid JSON.",
        { details: { file: "store/state.json" } }
      );
    }
    if (isPlainObject(state) && Number.isInteger(state.schemaVersion) && state.schemaVersion > CURRENT_STATE_SCHEMA_VERSION) {
      throw new StoreError(
        STORE_ERROR_CODES.SCHEMA_TOO_NEW,
        `State schema version ${state.schemaVersion} is newer than supported schema version ${CURRENT_STATE_SCHEMA_VERSION}; refusing to modify the data directory.`,
        { details: { found_version: state.schemaVersion, supported_version: CURRENT_STATE_SCHEMA_VERSION } }
      );
    }
    validateStateDocument(state);
    return state;
  }

  #acquireStateLock() {
    return acquireStateFileLock(path.join(this.#paths.storeDir, STATE_LOCK_FILE), {
      now: this.#now,
      timeoutMs: this.#lockTimeoutMs,
      pollMs: this.#lockPollMs,
      probe: this.#probe
    });
  }

  async #enqueue(task) {
    const next = this.#queue.then(task, task);
    this.#queue = next.then(() => undefined, () => undefined);
    return next;
  }

  async #withTransaction(fn) {
    this.#assertOpen();
    return this.#enqueue(async () => {
      const release = await this.#acquireStateLock();
      try {
        const draft = await this.#readStateFile();
        const result = await fn(draft);
        draft.updated_at = this.#now();
        await atomicWriteFile(this.#paths.state, serializeState(draft));
        this.#state = draft;
        this.#notifyChange(null);
        return result;
      } finally {
        await release();
      }
    });
  }

  #notifyChange(taskId) {
    if (typeof this.#onChange !== "function") return;
    try {
      this.#onChange(taskId ?? null);
    } catch {
      // Change observers must not break store transactions.
    }
  }

  #currentState() {
    this.#assertOpen();
    return this.#state;
  }

  #invalidTransition(from, to, details = {}) {
    if (this.#logger && typeof this.#logger.warn === "function") {
      this.#logger.warn("invalid_state_transition", {
        task_id: details.task_id,
        turn_id: details.turn_id,
        error_code: STORE_ERROR_CODES.INVALID_STATE_TRANSITION
      });
    }
    return new StoreError(
      STORE_ERROR_CODES.INVALID_STATE_TRANSITION,
      `Illegal state transition from ${from} to ${to}.`,
      { retryable: false, details: { from, to, ...details } }
    );
  }

  #requireTask(state, taskId) {
    const task = state.tasks[taskId];
    if (!task) {
      throw new StoreError(ERROR_CODES.TASK_NOT_FOUND, `Conductor task ${taskId} was not found.`, {
        retryable: false,
        details: { task_id: taskId }
      });
    }
    return task;
  }

  #checkTaskMapping(task, bunnyItemId, bunnyTaskId) {
    if (bunnyItemId !== undefined && task.bunny_item_id !== bunnyItemId) {
      throw new StoreError(ERROR_CODES.TASK_MAPPING_MISMATCH, "The bunny_item_id does not match the persisted task mapping.", {
        retryable: false,
        details: { task_id: task.task_id }
      });
    }
    if (bunnyTaskId !== undefined && task.bunny_task_id !== bunnyTaskId) {
      throw new StoreError(ERROR_CODES.TASK_MAPPING_MISMATCH, "The bunny_task_id does not match the persisted task mapping.", {
        retryable: false,
        details: { task_id: task.task_id }
      });
    }
  }

  #assertProfileSlotAvailable(state, profileId, maxConcurrentTurns) {
    if (maxConcurrentTurns === null) return;
    let inFlightTurns = 0;
    for (const turn of Object.values(state.turns)) {
      if (TURN_TERMINAL_PHASES.has(turn.phase)) continue;
      const owner = state.tasks[turn.task_id];
      if (owner && owner.agent_profile_id === profileId) inFlightTurns += 1;
    }
    if (inFlightTurns >= maxConcurrentTurns) {
      throw new StoreError(
        ERROR_CODES.PROFILE_CONCURRENCY_LIMIT,
        `Agent profile ${profileId} has reached its max_concurrent_turns limit (${maxConcurrentTurns}).`,
        {
          retryable: true,
          details: {
            agent_profile_id: profileId,
            max_concurrent_turns: maxConcurrentTurns,
            in_flight_turns: inFlightTurns
          }
        }
      );
    }
  }

  #buildTaskAndTurn(state, normalized, now) {
    let taskId = generateTaskId();
    while (state.tasks[taskId]) taskId = generateTaskId();
    let turnId = generateTurnId();
    while (state.turns[turnId]) turnId = generateTurnId();
    const task = {
      task_id: taskId,
      bunny_item_id: normalized.bunny_item_id,
      bunny_task_id: normalized.bunny_task_id,
      agent_profile_id: normalized.agent_profile_id,
      cwd: normalized.cwd,
      idempotency_key: normalized.idempotency_key,
      request_fingerprint: normalized.request_fingerprint,
      status: "created",
      current_turn_id: turnId,
      prompt_delivered: false,
      last_event_seq: 0,
      earliest_available_seq: 1,
      last_event_at: null,
      cancel_requested_at: null,
      created_at: now,
      updated_at: now,
      last_error: null,
      superseded_by_task_id: null
    };
    const turn = {
      turn_id: turnId,
      task_id: taskId,
      seq: 1,
      external_session_id: null,
      idempotency_key: normalized.idempotency_key,
      jsonrpc_request_id: null,
      prompt_sha256: normalized.prompt_sha256,
      prompt_bytes: normalized.prompt_bytes,
      prompt_summary: normalized.prompt_summary,
      phase: "prepared",
      outcome: null,
      stop_reason: null,
      prompt_delivered: false,
      error: null,
      started_at: now,
      dispatching_at: null,
      dispatched_at: null,
      finished_at: null,
      forced_cancel: null,
      reason: null
    };
    return { task, turn };
  }

  // ---------- Read APIs ----------

  getTask(taskId) {
    const state = this.#currentState();
    return state.tasks[taskId] ? clone(state.tasks[taskId]) : null;
  }

  listTasksByBunny(bunnyItemId, bunnyTaskId) {
    const state = this.#currentState();
    return Object.values(state.tasks)
      .filter((task) => task.bunny_item_id === bunnyItemId && task.bunny_task_id === bunnyTaskId)
      .sort((a, b) => (a.created_at === b.created_at ? a.task_id.localeCompare(b.task_id) : a.created_at.localeCompare(b.created_at)))
      .map((task) => clone(task));
  }

  lookupCreateIdempotency({ bunny_item_id, bunny_task_id, idempotency_key }) {
    const state = this.#currentState();
    const entry = state.createIdempotency[createIndexKey(bunny_item_id, bunny_task_id, idempotency_key)];
    return entry ? clone(entry) : null;
  }

  getBinding(taskId) {
    const state = this.#currentState();
    return state.bindings[taskId] ? clone(state.bindings[taskId]) : null;
  }

  getBindingBySessionId(externalSessionId) {
    const state = this.#currentState();
    const binding = findBindingBySession(state, externalSessionId);
    return binding ? clone(binding) : null;
  }

  listTasks() {
    const state = this.#currentState();
    return Object.values(state.tasks)
      .slice()
      .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))
      .map((task) => clone(task));
  }

  getTurn(turnId) {
    const state = this.#currentState();
    return state.turns[turnId] ? clone(state.turns[turnId]) : null;
  }

  getCurrentTurn(taskId) {
    const state = this.#currentState();
    const task = state.tasks[taskId];
    if (!task || !task.current_turn_id) return null;
    const turn = state.turns[task.current_turn_id];
    return turn ? clone(turn) : null;
  }

  getTurnByIdempotencyKey(taskId, idempotencyKey) {
    const state = this.#currentState();
    const turn = findTurnByKey(state, taskId, idempotencyKey);
    return turn ? clone(turn) : null;
  }

  listTurns(taskId) {
    const state = this.#currentState();
    return turnsForTask(state, taskId).map((turn) => clone(turn));
  }

  findInFlightTurnBySession(externalSessionId) {
    const state = this.#currentState();
    const turn = findInFlightTurnForSession(state, externalSessionId);
    return turn ? clone(turn) : null;
  }

  hasInFlightTurn(taskId) {
    const state = this.#currentState();
    return findInFlightTurnForTask(state, taskId) !== null;
  }

  getRetentionPolicy() {
    const state = this.#currentState();
    return clone(state.retention);
  }

  getStats() {
    const state = this.#currentState();
    const turns = Object.values(state.turns);
    return {
      schemaVersion: state.schemaVersion,
      tasks: Object.keys(state.tasks).length,
      bindings: Object.keys(state.bindings).length,
      turns: turns.length,
      create_index_entries: Object.keys(state.createIdempotency).length,
      in_flight_turns: turns.filter((turn) => !TURN_TERMINAL_PHASES.has(turn.phase)).length
    };
  }

  async appendEvent({ task_id, turn_id = null, type, payload = {}, replay = false, late = false, unknown = false } = {}) {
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

    return this.#enqueue(async () => {
      const release = await this.#acquireStateLock();
      let eventFile = null;
      let appended = false;
      let previousSize = null;
      try {
        const draft = await this.#readStateFile();
        const task = this.#requireTask(draft, task_id);
        let normalizedTurnId = turn_id;
        let effectiveLate = late === true;
        if (normalizedTurnId !== null) {
          const turn = draft.turns[normalizedTurnId];
          if (!turn || turn.task_id !== task_id) {
            throw validationError(
              [{ path: "$.turn_id", message: "must reference a turn that belongs to the task" }],
              "Event input is invalid."
            );
          }
          if (TURN_TERMINAL_PHASES.has(turn.phase) || isTerminalTaskStatus(task.status)) {
            effectiveLate = true;
            normalizedTurnId = null;
          }
        }
        if (effectiveLate) normalizedTurnId = null;
        try {
          eventFile = this.#paths.eventsFile(task_id);
        } catch (error) {
          throw validationError([{ path: "$.task_id", message: error.message }], "Task id is invalid.");
        }
        const summary = await scanEventLogFile(eventFile, task_id);
        if (!summary.valid || summary.hasTrailingBlankLines) {
          throw new StoreError(
            STORE_ERROR_CODES.CORRUPT,
            `Event log for task ${task_id} is not a valid ordered JSONL file; refusing to append.`,
            { retryable: false, details: { task_id, reason: summary.valid ? "trailing_blank_lines" : "invalid_event_lines" } }
          );
        }
        previousSize = summary.size;
        const seq = Math.max(task.last_event_seq ?? 0, summary.maxSeq) + 1;
        const ts = this.#now();
        const maxEventBytes = Number.isInteger(draft.retention?.max_event_bytes)
          ? draft.retention.max_event_bytes
          : DEFAULT_RETENTION_POLICY.max_event_bytes;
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
        let line = serializeEventLine(event);
        if (Buffer.byteLength(line, "utf8") > maxEventBytes) {
          event.payload = { truncated: true };
          event.truncated = true;
          line = serializeEventLine(event);
          if (Buffer.byteLength(line, "utf8") > maxEventBytes) {
            throw validationError(
              [{ path: "$.type", message: `event envelope exceeds max_event_bytes (${maxEventBytes}) even with a truncated payload` }],
              "Event input is invalid."
            );
          }
        }
        const maxEvents = Number.isInteger(draft.retention?.max_events_per_task)
          ? draft.retention.max_events_per_task
          : DEFAULT_RETENTION_POLICY.max_events_per_task;
        const shouldKeep = maxEvents > 0;
        if (shouldKeep) {
          const text = `${summary.needsNewline ? "\n" : ""}${line}`;
          try {
            const handle = await fsp.open(eventFile, "a");
            try {
              await handle.writeFile(text, "utf8");
              await handle.sync();
            } finally {
              await handle.close();
            }
          } catch (error) {
            throw new StoreError(STORE_ERROR_CODES.IO, `Unable to append event log for task ${task_id}: ${error.message}`, {
              retryable: false,
              details: { task_id }
            });
          }
          appended = true;
        }
        let rewriteText = null;
        let earliest;
        if (!shouldKeep) {
          rewriteText = "";
          earliest = seq + 1;
        } else {
          const allEvents = [...summary.events, event];
          if (allEvents.length > maxEvents) {
            const kept = allEvents.slice(allEvents.length - maxEvents);
            earliest = kept.length > 0 ? kept[0].seq : seq + 1;
            rewriteText = kept.map((entry) => serializeEventLine(entry)).join("");
          } else {
            earliest = Number.isInteger(task.earliest_available_seq) && task.earliest_available_seq >= 1
              ? task.earliest_available_seq
              : (summary.events.length > 0 ? summary.events[0].seq : seq);
          }
        }
        task.last_event_seq = seq;
        task.last_event_at = ts;
        task.earliest_available_seq = earliest;
        task.updated_at = ts;
        draft.updated_at = ts;
        try {
          await atomicWriteFile(this.#paths.state, serializeState(draft));
          this.#state = draft;
        } catch (error) {
          if (appended) {
            try {
              await fsp.truncate(eventFile, previousSize);
            } catch {
              // Restoring the event file is best effort; the state file keeps the old sequence.
            }
          }
          throw error;
        }
        if (rewriteText !== null) {
          await atomicWriteFile(eventFile, rewriteText);
        }
        this.#notifyChange(task_id);
        return clone(event);
      } finally {
        await release();
      }
    });
  }

  async taskHasEvent({ task_id, type, predicate = null } = {}) {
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
    let eventFile;
    try {
      eventFile = this.#paths.eventsFile(task_id);
    } catch (error) {
      throw validationError([{ path: "$.task_id", message: error.message }], "Task id is invalid.");
    }
    return this.#enqueue(async () => {
      let raw;
      try {
        raw = await fsp.readFile(eventFile, "utf8");
      } catch (error) {
        if (error && error.code === "ENOENT") return false;
        throw new StoreError(STORE_ERROR_CODES.IO, `Unable to read event log for task ${task_id}: ${error.message}`, {
          retryable: false,
          details: { task_id }
        });
      }
      for (const line of raw.split(/\r?\n/)) {
        if (line.trim() === "") continue;
        let parsed = null;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        if (!isPlainObject(parsed) || parsed.type !== type) continue;
        const payload = isPlainObject(parsed.payload) ? parsed.payload : null;
        if (predicate === null || predicate(payload, parsed) === true) return true;
      }
      return false;
    });
  }

  async listEvents(taskId, { after_cursor = 0, limit = 100 } = {}) {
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
    return this.#enqueue(async () => {
      const state = this.#currentState();
      const task = this.#requireTask(state, taskId);
      let file;
      try {
        file = this.#paths.eventsFile(taskId);
      } catch (error) {
        throw validationError([{ path: "$.task_id", message: error.message }], "Task id is invalid.");
      }
      let raw = null;
      try {
        raw = fs.readFileSync(file, "utf8");
      } catch (error) {
        if (!error || error.code !== "ENOENT") {
          throw new StoreError(STORE_ERROR_CODES.IO, `Unable to read event log for task ${taskId}: ${error.message}`, {
            retryable: false,
            details: { task_id: taskId }
          });
        }
      }
      const events = raw === null ? [] : parseEventLines(raw, taskId).events;
      const earliest = task.earliest_available_seq ?? 1;
      const gap = after_cursor < earliest - 1;
      const threshold = gap ? earliest - 1 : after_cursor;
      const matched = events.filter((event) => event.seq > threshold);
      const page = matched.slice(0, limit).map(defaultEventFields);
      const hasMore = matched.length > limit;
      const nextCursor = page.length > 0 ? page[page.length - 1].seq : after_cursor;
      return {
        task_id: task.task_id,
        events: page,
        next_cursor: nextCursor,
        has_more: hasMore,
        earliest_cursor: earliest,
        trimmed_before: gap,
        gap
      };
    });
  }

  readTurnResult(turnId) {
    this.#assertOpen();
    return this.#readResultFile(turnId);
  }

  readTurnRequest(turnId) {
    this.#assertOpen();
    let file;
    try {
      file = this.#paths.turnRequestFile(turnId);
    } catch (error) {
      throw validationError([{ path: "$.turn_id", message: error.message }], "Turn id is invalid.");
    }
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (error) {
      if (error && error.code === "ENOENT") return null;
      throw new StoreError(STORE_ERROR_CODES.IO, `Unable to read turn request ${turnId}: ${error.message}`, {
        retryable: false,
        details: { turn_id: turnId }
      });
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new StoreError(STORE_ERROR_CODES.CORRUPT, `Request file for turn ${turnId} is not valid JSON.`, {
        retryable: false,
        details: { turn_id: turnId }
      });
    }
    if (
      !isPlainObject(parsed) ||
      typeof parsed.task_id !== "string" ||
      typeof parsed.turn_id !== "string" ||
      parsed.turn_id !== turnId
    ) {
      throw new StoreError(STORE_ERROR_CODES.CORRUPT, `Request file for turn ${turnId} has an invalid structure.`, {
        retryable: false,
        details: { turn_id: turnId }
      });
    }
    return clone(parsed);
  }

  #readResultFile(turnId) {
    let file;
    try {
      file = this.#paths.resultFile(turnId);
    } catch (error) {
      throw validationError([{ path: "$.turn_id", message: error.message }], "Turn id is invalid.");
    }
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (error) {
      if (error && error.code === "ENOENT") return null;
      throw new StoreError(STORE_ERROR_CODES.IO, `Unable to read turn result ${turnId}: ${error.message}`, {
        retryable: false,
        details: { turn_id: turnId }
      });
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new StoreError(STORE_ERROR_CODES.CORRUPT, `Result file for turn ${turnId} is not valid JSON.`, {
        retryable: false,
        details: { turn_id: turnId, file: "results/" + turnId + ".json" }
      });
    }
    if (!isPlainObject(parsed) || !TASK_TERMINAL_STATUSES.has(parsed.status)) {
      throw new StoreError(STORE_ERROR_CODES.CORRUPT, `Result file for turn ${turnId} has an invalid terminal status.`, {
        retryable: false,
        details: { turn_id: turnId, status: isPlainObject(parsed) ? parsed.status ?? null : null }
      });
    }
    if (parsed.turn_id !== undefined && parsed.turn_id !== turnId) {
      throw new StoreError(STORE_ERROR_CODES.CORRUPT, `Result file turn_id does not match the requested turn ${turnId}.`, {
        retryable: false,
        details: { turn_id: turnId }
      });
    }
    if (parsed.task_id !== undefined && typeof parsed.task_id !== "string") {
      throw new StoreError(STORE_ERROR_CODES.CORRUPT, `Result file for turn ${turnId} has an invalid task_id.`, {
        retryable: false,
        details: { turn_id: turnId }
      });
    }
    return clone(parsed);
  }

  // ---------- Create / follow-up / binding ----------

  async createTask(input, options = {}) {
    const normalized = validateCreateTaskInput(input);
    const maxConcurrentTurns = normalizeMaxConcurrentTurns(options);
    const derivedFingerprint = computeRequestFingerprint({
      agent_profile_id: normalized.agent_profile_id,
      cwd: normalized.cwd,
      prompt_sha256: normalized.prompt_sha256
    });
    if (normalized.request_fingerprint !== derivedFingerprint) {
      throw new StoreError(
        ERROR_CODES.IDEMPOTENCY_CONFLICT,
        "The request_fingerprint does not match the canonical create request fields (agent_profile_id, cwd, prompt_sha256).",
        {
          retryable: false,
          details: {
            bunny_item_id: normalized.bunny_item_id,
            bunny_task_id: normalized.bunny_task_id,
            idempotency_key: normalized.idempotency_key,
            reason: "request_fingerprint_mismatch"
          }
        }
      );
    }
    return this.#withTransaction((state) => {
      const now = this.#now();
      const key = createIndexKey(normalized.bunny_item_id, normalized.bunny_task_id, normalized.idempotency_key);
      const existingEntry = state.createIdempotency[key];
      if (existingEntry) {
        if (existingEntry.request_fingerprint !== normalized.request_fingerprint) {
          throw new StoreError(
            ERROR_CODES.IDEMPOTENCY_CONFLICT,
            "Idempotency key was already used with a different create request fingerprint.",
            {
              retryable: false,
              details: {
                bunny_item_id: normalized.bunny_item_id,
                bunny_task_id: normalized.bunny_task_id,
                idempotency_key: normalized.idempotency_key,
                existing_task_id: existingEntry.task_id
              }
            }
          );
        }
        const existingTask = state.tasks[existingEntry.task_id];
        if (!existingTask) {
          throw new StoreError(
            ERROR_CODES.CREATE_RETRY_NOT_ALLOWED,
            "Create idempotency index points to a task that does not exist.",
            {
              retryable: false,
              details: {
                existing_task_id: existingEntry.task_id,
                status: null,
                prompt_delivered: null,
                has_binding: false,
                reason: "index_target_missing"
              }
            }
          );
        }
        const binding = state.bindings[existingTask.task_id] ?? null;
        const existingTurns = turnsForTask(state, existingTask.task_id);
        const decision = classifyCreateRetry({ task: existingTask, hasBinding: Boolean(binding), turns: existingTurns });
        if (decision === "reuse") {
          const currentTurn = existingTask.current_turn_id ? state.turns[existingTask.current_turn_id] : null;
          const fallbackTurn = existingTurns[existingTurns.length - 1] ?? null;
          return {
            reused: true,
            reattempt: false,
            previous_task_id: null,
            task: clone(existingTask),
            turn: clone(currentTurn ?? fallbackTurn)
          };
        }
        if (decision === "not_allowed") {
          throw new StoreError(
            ERROR_CODES.CREATE_RETRY_NOT_ALLOWED,
            "Create idempotency key matched an existing task that cannot be safely retried.",
            {
              retryable: false,
              details: {
                existing_task_id: existingTask.task_id,
                status: existingTask.status,
                prompt_delivered: existingTask.prompt_delivered,
                has_binding: Boolean(binding)
              }
            }
          );
        }
        this.#assertProfileSlotAvailable(state, normalized.agent_profile_id, maxConcurrentTurns);
        const created = this.#buildTaskAndTurn(state, normalized, now);
        state.tasks[created.task.task_id] = created.task;
        state.turns[created.turn.turn_id] = created.turn;
        existingTask.superseded_by_task_id = created.task.task_id;
        existingTask.updated_at = now;
        state.createIdempotency[key] = {
          bunny_item_id: normalized.bunny_item_id,
          bunny_task_id: normalized.bunny_task_id,
          idempotency_key: normalized.idempotency_key,
          task_id: created.task.task_id,
          request_fingerprint: normalized.request_fingerprint,
          updated_at: now
        };
        return {
          reused: false,
          reattempt: true,
          previous_task_id: existingTask.task_id,
          task: clone(created.task),
          turn: clone(created.turn)
        };
      }

      this.#assertProfileSlotAvailable(state, normalized.agent_profile_id, maxConcurrentTurns);
      const created = this.#buildTaskAndTurn(state, normalized, now);
      state.tasks[created.task.task_id] = created.task;
      state.turns[created.turn.turn_id] = created.turn;
      state.createIdempotency[key] = {
        bunny_item_id: normalized.bunny_item_id,
        bunny_task_id: normalized.bunny_task_id,
        idempotency_key: normalized.idempotency_key,
        task_id: created.task.task_id,
        request_fingerprint: normalized.request_fingerprint,
        updated_at: now
      };
      return {
        reused: false,
        reattempt: false,
        previous_task_id: null,
        task: clone(created.task),
        turn: clone(created.turn)
      };
    });
  }

  async followUp(input, options = {}) {
    const normalized = validateFollowUpInput(input);
    const maxConcurrentTurns = normalizeMaxConcurrentTurns(options);
    return this.#withTransaction((state) => {
      const now = this.#now();
      const task = this.#requireTask(state, normalized.task_id);
      this.#checkTaskMapping(task, normalized.bunny_item_id, normalized.bunny_task_id);

      const existingTurn = findTurnByKey(state, task.task_id, normalized.idempotency_key);
      if (existingTurn) {
        if (existingTurn.prompt_sha256 !== normalized.prompt_sha256) {
          throw new StoreError(
            ERROR_CODES.IDEMPOTENCY_CONFLICT,
            "Follow-up idempotency key was already used with a different prompt.",
            {
              retryable: false,
              details: {
                task_id: task.task_id,
                idempotency_key: normalized.idempotency_key,
                existing_turn_id: existingTurn.turn_id
              }
            }
          );
        }
        return {
          reused: true,
          task: clone(task),
          turn: clone(existingTurn)
        };
      }

      if (TASK_FOLLOWUP_BLOCKING_STATUSES.has(task.status)) {
        const currentTurn = task.current_turn_id ? state.turns[task.current_turn_id] : null;
        throw new StoreError(
          ERROR_CODES.TURN_IN_PROGRESS,
          "A turn is already in progress for this conductor task.",
          {
            retryable: true,
            details: {
              task_id: task.task_id,
              status: task.status,
              current_turn_id: task.current_turn_id,
              current_turn: currentTurn ? clone(currentTurn) : null
            }
          }
        );
      }

      const binding = state.bindings[task.task_id] ?? null;
      if (!isTaskFollowable(state, task)) {
        throw new StoreError(
          ERROR_CODES.TASK_NOT_FOLLOWABLE,
          `Conductor task ${task.task_id} is not in a followable state.`,
          {
            retryable: false,
            details: {
              task_id: task.task_id,
              status: task.status,
              has_binding: Boolean(binding),
              superseded_by_task_id: task.superseded_by_task_id ?? null
            }
          }
        );
      }

      const taskInFlight = findInFlightTurnForTask(state, task.task_id);
      if (taskInFlight) {
        throw new StoreError(
          ERROR_CODES.TURN_IN_PROGRESS,
          "A turn is already in progress for this conductor task.",
          {
            retryable: true,
            details: {
              task_id: task.task_id,
              status: task.status,
              turn_id: taskInFlight.turn_id,
              phase: taskInFlight.phase
            }
          }
        );
      }

      const sessionConflict = findInFlightTurnForSession(state, binding.external_session_id, {
        excludeTaskId: task.task_id
      });
      if (sessionConflict) {
        throw new StoreError(
          ERROR_CODES.TURN_IN_PROGRESS,
          "The external session already has an in-flight turn.",
          {
            retryable: true,
            details: {
              task_id: task.task_id,
              external_session_id: binding.external_session_id,
              conflicting_task_id: sessionConflict.task_id,
              conflicting_turn_id: sessionConflict.turn_id,
              reason: "external_session_in_flight"
            }
          }
        );
      }

      this.#assertProfileSlotAvailable(state, task.agent_profile_id, maxConcurrentTurns);

      const existingTurns = turnsForTask(state, task.task_id);
      const nextSeq = existingTurns.reduce((max, turn) => Math.max(max, turn.seq), 0) + 1;
      let turnId = generateTurnId();
      while (state.turns[turnId]) turnId = generateTurnId();

      const fromStatus = task.status;
      if (!TASK_TRANSITIONS[fromStatus].includes("starting")) {
        throw this.#invalidTransition(fromStatus, "starting", { task_id: task.task_id, reason: "follow_up_not_allowed" });
      }

      const turn = {
        turn_id: turnId,
        task_id: task.task_id,
        seq: nextSeq,
        external_session_id: binding.external_session_id,
        idempotency_key: normalized.idempotency_key,
        jsonrpc_request_id: null,
        prompt_sha256: normalized.prompt_sha256,
        prompt_bytes: normalized.prompt_bytes,
        prompt_summary: normalized.prompt_summary,
        phase: "prepared",
        outcome: null,
        stop_reason: null,
        prompt_delivered: false,
        error: null,
        started_at: now,
        dispatching_at: null,
        dispatched_at: null,
        finished_at: null,
        forced_cancel: null,
        reason: null
      };
      state.turns[turnId] = turn;
      task.status = "starting";
      task.current_turn_id = turnId;
      task.prompt_delivered = false;
      task.cancel_requested_at = null;
      task.last_error = null;
      task.updated_at = now;
      binding.last_turn_seq = Math.max(binding.last_turn_seq ?? 0, nextSeq);
      return {
        reused: false,
        task: clone(task),
        turn: clone(turn)
      };
    });
  }

  async bindSession(input) {
    const normalized = validateBindSessionInput(input);
    return this.#withTransaction((state) => {
      const now = this.#now();
      const task = this.#requireTask(state, normalized.task_id);
      if (state.bindings[task.task_id]) {
        throw new StoreError(
          STORE_ERROR_CODES.BINDING_CONFLICT,
          "The conductor task already has an external session binding.",
          { retryable: false, details: { task_id: task.task_id } }
        );
      }
      const existing = findBindingBySession(state, normalized.external_session_id);
      if (existing && existing.task_id !== task.task_id) {
        throw new StoreError(
          STORE_ERROR_CODES.EXTERNAL_SESSION_CONFLICT,
          "The external session is already bound to another conductor task.",
          {
            retryable: false,
            details: {
              task_id: task.task_id,
              external_session_id: normalized.external_session_id,
              existing_task_id: existing.task_id
            }
          }
        );
      }
      const taskTurns = turnsForTask(state, task.task_id);
      for (const turn of taskTurns) {
        if (turn.external_session_id === null) turn.external_session_id = normalized.external_session_id;
      }
      const binding = {
        task_id: task.task_id,
        external_session_id: normalized.external_session_id,
        agent_profile_id: normalized.agent_profile_id ?? task.agent_profile_id,
        cwd: normalized.cwd ?? task.cwd,
        protocol_version: 1,
        agent_info: normalized.agent_info,
        capabilities_snapshot: normalized.capabilities_snapshot,
        last_turn_seq: taskTurns.reduce((max, turn) => Math.max(max, turn.seq), 0),
        created_at: now
      };
      state.bindings[task.task_id] = binding;
      task.updated_at = now;
      return clone(binding);
    });
  }

  // ---------- Updates ----------

  async updateTask(taskId, patch) {
    if (typeof taskId !== "string" || taskId.length < 1 || taskId.length > 256 || CONTROL_CHARS.test(taskId)) {
      throw validationError([{ path: "$.task_id", message: "must be a non-empty string of at most 256 characters" }], "Task id is invalid.");
    }
    if (!isPlainObject(patch)) {
      throw validationError([{ path: "$.patch", message: "must be an object" }], "Task patch is invalid.");
    }
    const errors = [];
    validatePatchKeys(patch, TASK_PATCH_KEYS, errors);
    let hasLastError = false;
    let lastError = null;
    if (patch.last_error !== undefined) {
      hasLastError = true;
      lastError = normalizeErrorObject(patch.last_error, "$.patch.last_error", errors, { allowNull: true });
    }
    if (patch.cancel_requested_at !== undefined) {
      if (patch.cancel_requested_at !== null && !validateIsoTimestamp(patch.cancel_requested_at)) {
        errors.push({ path: "$.patch.cancel_requested_at", message: "must be an ISO-8601 timestamp or null" });
      }
    }
    if (errors.length > 0) throw validationError(errors, "Task patch is invalid.");
    return this.#withTransaction((state) => {
      const now = this.#now();
      const task = this.#requireTask(state, taskId);
      if (hasLastError) task.last_error = lastError;
      if (patch.cancel_requested_at !== undefined) task.cancel_requested_at = patch.cancel_requested_at;
      task.updated_at = now;
      return clone(task);
    });
  }

  async transitionTask(input) {
    const normalized = validateTaskTransitionInput(input);
    return this.#withTransaction((state) => {
      const now = this.#now();
      const task = this.#requireTask(state, normalized.task_id);
      const from = task.status;
      if (!TASK_TRANSITIONS[from].includes(normalized.to)) {
        throw this.#invalidTransition(from, normalized.to, { task_id: task.task_id });
      }
      const current = task.current_turn_id ? state.turns[task.current_turn_id] : null;
      if (normalized.to === "starting") {
        if (from !== "created") {
          throw this.#invalidTransition(from, normalized.to, {
            task_id: task.task_id,
            reason: "follow_up_requires_new_turn"
          });
        }
        if (!current || current.phase !== "prepared") {
          throw this.#invalidTransition(from, normalized.to, {
            task_id: task.task_id,
            turn_id: current ? current.turn_id : null,
            reason: "starting_requires_prepared_turn"
          });
        }
      }
      if (normalized.to === "running") {
        if (!current || current.phase !== "dispatched") {
          throw this.#invalidTransition(from, normalized.to, {
            task_id: task.task_id,
            turn_id: current ? current.turn_id : null,
            reason: "running_requires_dispatched_turn"
          });
        }
      }
      if (isTerminalTaskStatus(normalized.to)) {
        if (current) {
          if (!isTerminalTurnPhase(current.phase) || current.phase !== normalized.to) {
            throw this.#invalidTransition(from, normalized.to, {
              task_id: task.task_id,
              turn_id: current.turn_id,
              reason: "turn_not_in_matching_terminal_phase"
            });
          }
        } else if (normalized.to !== "failed") {
          throw this.#invalidTransition(from, normalized.to, {
            task_id: task.task_id,
            reason: "no_turn_for_terminal_transition"
          });
        }
      }
      if (normalized.hasLastError) {
        task.last_error = normalized.lastError;
      }
      if (normalized.hasCancelRequestedAt) {
        task.cancel_requested_at = normalized.cancelRequestedAt;
      }
      if (normalized.to === "cancelling") {
        task.cancel_requested_at = task.cancel_requested_at ?? now;
      }
      task.status = normalized.to;
      if (isTerminalTaskStatus(normalized.to) && current && current.phase === normalized.to) {
        task.prompt_delivered = current.prompt_delivered;
        if (current.error) task.last_error = clone(current.error);
      }
      task.updated_at = now;
      return { task: clone(task), turn: current ? clone(current) : null };
    });
  }

  async transitionTurn(input, options = {}) {
    const normalized = validateTurnTransitionInput(input);
    return this.#withTransaction(async (state) => {
      const now = this.#now();
      const turn = state.turns[normalized.turn_id];
      if (!turn) {
        throw new StoreError(STORE_ERROR_CODES.TURN_NOT_FOUND, `Turn ${normalized.turn_id} was not found.`, {
          retryable: false,
          details: { turn_id: normalized.turn_id }
        });
      }
      if (normalized.task_id !== undefined && normalized.task_id !== turn.task_id) {
        throw new StoreError(
          ERROR_CODES.TASK_MAPPING_MISMATCH,
          "The turn does not belong to the supplied conductor task.",
          { retryable: false, details: { task_id: normalized.task_id, turn_id: turn.turn_id } }
        );
      }
      const task = this.#requireTask(state, turn.task_id);
      const from = turn.phase;
      const to = normalized.to;
      const patch = normalized.patch;
      const failInvalid = (reason) => this.#invalidTransition(from, to, {
        task_id: task.task_id,
        turn_id: turn.turn_id,
        reason
      });
      const failValidation = (path, message) => validationError(
        [{ path, message }],
        "Turn transition input is invalid for the requested state."
      );
      const rejectForcedCancel = () => {
        if (patch.forced_cancel !== undefined && patch.forced_cancel !== null) {
          throw failValidation("$.patch.forced_cancel", "is only valid for cancelled turns");
        }
      };
      const rejectNullTerminalFields = () => {
        if (patch.stop_reason !== undefined && patch.stop_reason !== null) {
          throw failValidation("$.patch.stop_reason", "must be null for this transition");
        }
      };
      const requireTaskStatus = (allowed, reason) => {
        if (!allowed.includes(task.status)) throw failInvalid(reason);
      };

      if (!TURN_TRANSITIONS[from].includes(to)) {
        throw this.#invalidTransition(from, to, { task_id: task.task_id, turn_id: turn.turn_id });
      }
      if (task.current_turn_id !== turn.turn_id) {
        throw failInvalid("not_current_turn");
      }

      if (to === "dispatching") {
        if (task.status === "cancelling") throw failInvalid("pre_dispatch_cancelled_task_cannot_dispatch");
        requireTaskStatus(["starting"], "dispatching_requires_starting_task");
        rejectForcedCancel();
        rejectNullTerminalFields();
        if (patch.error !== undefined && patch.error !== null) throw failValidation("$.patch.error", "must be null while dispatching");
        if (patch.prompt_delivered !== undefined && patch.prompt_delivered !== "unknown") {
          throw failValidation("$.patch.prompt_delivered", 'must be "unknown" while dispatching');
        }
        turn.phase = "dispatching";
        turn.dispatching_at = now;
        turn.prompt_delivered = "unknown";
        if (patch.jsonrpc_request_id !== undefined) turn.jsonrpc_request_id = patch.jsonrpc_request_id;
        if (patch.reason !== undefined) turn.reason = patch.reason;
        task.prompt_delivered = "unknown";
        task.updated_at = now;
      } else if (to === "dispatched") {
        requireTaskStatus(["starting", "cancelling"], "dispatched_requires_starting_or_cancelling_task");
        rejectForcedCancel();
        rejectNullTerminalFields();
        if (patch.error !== undefined && patch.error !== null) throw failValidation("$.patch.error", "must be null while the turn is active");
        if (patch.prompt_delivered !== undefined && patch.prompt_delivered !== "unknown") {
          throw failValidation("$.patch.prompt_delivered", 'must be "unknown" while the turn is active');
        }
        turn.phase = "dispatched";
        turn.dispatched_at = now;
        turn.prompt_delivered = "unknown";
        if (patch.jsonrpc_request_id !== undefined) turn.jsonrpc_request_id = patch.jsonrpc_request_id;
        if (task.status === "starting") task.status = "running";
        task.prompt_delivered = "unknown";
        task.updated_at = now;
      } else if (to === "completed") {
        requireTaskStatus(["running", "cancelling"], "completed_requires_running_or_cancelling_task");
        rejectForcedCancel();
        if (!VALID_STOP_REASONS.includes(patch.stop_reason)) {
          throw failValidation("$.patch.stop_reason", `must be one of ${VALID_STOP_REASONS.join(", ")}`);
        }
        if (patch.prompt_delivered !== undefined && patch.prompt_delivered !== true) {
          throw failValidation("$.patch.prompt_delivered", "must be true for completed turns");
        }
        if (patch.error !== undefined && patch.error !== null) {
          throw failValidation("$.patch.error", "must be null for completed turns");
        }
        this.#finalizeTurn(turn, {
          phase: "completed",
          outcome: patch.outcome ?? null,
          stop_reason: patch.stop_reason,
          prompt_delivered: true,
          error: null,
          forced_cancel: null,
          reason: patch.reason ?? null,
          jsonrpc_request_id: patch.jsonrpc_request_id
        }, now);
        task.status = "completed";
        task.prompt_delivered = true;
        task.last_error = null;
        task.updated_at = now;
      } else if (to === "cancelled") {
        if (from === "prepared") {
          requireTaskStatus(["cancelling"], "pre_dispatch_cancel_requires_cancelling_task");
          if (patch.forced_cancel !== true) {
            throw failValidation("$.patch.forced_cancel", "must be true for pre-dispatch cancellation");
          }
          if (patch.prompt_delivered !== undefined && patch.prompt_delivered !== false) {
            throw failValidation("$.patch.prompt_delivered", "must be false for pre-dispatch cancellation");
          }
          if (patch.stop_reason !== undefined && patch.stop_reason !== null) {
            throw failValidation("$.patch.stop_reason", "must be null for pre-dispatch cancellation");
          }
          this.#finalizeTurn(turn, {
            phase: "cancelled",
            outcome: patch.outcome ?? null,
            stop_reason: null,
            prompt_delivered: false,
            error: normalized.errorObject,
            forced_cancel: true,
            reason: patch.reason ?? null,
            jsonrpc_request_id: patch.jsonrpc_request_id
          }, now);
          task.status = "cancelled";
          task.prompt_delivered = false;
          task.updated_at = now;
        } else {
          if (typeof patch.forced_cancel !== "boolean") {
            throw failValidation("$.patch.forced_cancel", "is required for cancellation of a dispatched turn");
          }
          if (patch.forced_cancel === true) {
            requireTaskStatus(["cancelling"], "forced_cancel_requires_cancelling_task");
          } else {
            requireTaskStatus(["running", "cancelling"], "dispatched_cancel_requires_running_or_cancelling_task");
          }
          let stopReason;
          let promptDelivered;
          if (patch.forced_cancel === false) {
            if (patch.prompt_delivered !== undefined && patch.prompt_delivered !== true) {
              throw failValidation("$.patch.prompt_delivered", "must be true when the agent confirms cancellation");
            }
            if (patch.stop_reason !== undefined && patch.stop_reason !== null && patch.stop_reason !== "cancelled") {
              throw failValidation("$.patch.stop_reason", 'must be "cancelled" when the agent confirms cancellation');
            }
            stopReason = patch.stop_reason ?? "cancelled";
            promptDelivered = true;
          } else {
            if (patch.prompt_delivered !== undefined && patch.prompt_delivered !== "unknown") {
              throw failValidation("$.patch.prompt_delivered", 'must be "unknown" for forced cancellation');
            }
            if (patch.stop_reason !== undefined && patch.stop_reason !== null) {
              throw failValidation("$.patch.stop_reason", "must be null for forced cancellation");
            }
            stopReason = null;
            promptDelivered = "unknown";
          }
          this.#finalizeTurn(turn, {
            phase: "cancelled",
            outcome: patch.outcome ?? null,
            stop_reason: stopReason,
            prompt_delivered: promptDelivered,
            error: normalized.errorObject,
            forced_cancel: patch.forced_cancel,
            reason: patch.reason ?? null,
            jsonrpc_request_id: patch.jsonrpc_request_id
          }, now);
          task.status = "cancelled";
          task.prompt_delivered = promptDelivered;
          task.updated_at = now;
        }
      } else if (to === "failed") {
        if (patch.error === undefined || patch.error === null) {
          throw failValidation("$.patch.error", "is required for failed turns");
        }
        rejectForcedCancel();
        rejectNullTerminalFields();
        if (from === "prepared") {
          requireTaskStatus(["created", "starting"], "pre_dispatch_failure_requires_created_or_starting_task");
          if (patch.prompt_delivered !== undefined && patch.prompt_delivered !== false) {
            throw failValidation("$.patch.prompt_delivered", "must be false before dispatch");
          }
          this.#finalizeTurn(turn, {
            phase: "failed",
            outcome: patch.outcome ?? null,
            stop_reason: null,
            prompt_delivered: false,
            error: normalized.errorObject,
            forced_cancel: null,
            reason: patch.reason ?? null,
            jsonrpc_request_id: patch.jsonrpc_request_id
          }, now);
          task.status = "failed";
          task.prompt_delivered = false;
          task.last_error = clone(turn.error);
          task.updated_at = now;
        } else {
          requireTaskStatus(["running", "cancelling"], "dispatched_failure_requires_running_or_cancelling_task");
          if (patch.prompt_delivered !== undefined && patch.prompt_delivered !== true) {
            throw failValidation("$.patch.prompt_delivered", "must be true for a failed dispatched turn");
          }
          this.#finalizeTurn(turn, {
            phase: "failed",
            outcome: patch.outcome ?? null,
            stop_reason: null,
            prompt_delivered: true,
            error: normalized.errorObject,
            forced_cancel: null,
            reason: patch.reason ?? null,
            jsonrpc_request_id: patch.jsonrpc_request_id
          }, now);
          task.status = "failed";
          task.prompt_delivered = true;
          task.last_error = clone(turn.error);
          task.updated_at = now;
        }
      } else if (to === "unknown") {
        if (from === "prepared") {
          requireTaskStatus(["cancelling"], "prepared_unknown_requires_cancelling_task");
        } else {
          requireTaskStatus(["starting", "running", "cancelling"], "unknown_requires_starting_running_or_cancelling_task");
        }
        rejectForcedCancel();
        rejectNullTerminalFields();
        if (patch.prompt_delivered !== undefined && patch.prompt_delivered !== "unknown") {
          throw failValidation("$.patch.prompt_delivered", 'must be "unknown" for this unknown transition');
        }
        this.#finalizeTurn(turn, {
          phase: "unknown",
          outcome: patch.outcome ?? null,
          stop_reason: null,
          prompt_delivered: "unknown",
          error: normalized.errorObject,
          forced_cancel: null,
          reason: patch.reason ?? null,
          jsonrpc_request_id: patch.jsonrpc_request_id
        }, now);
        task.status = "unknown";
        task.prompt_delivered = "unknown";
        if (turn.error) task.last_error = clone(turn.error);
        task.updated_at = now;
      }

      if (options && options.result !== undefined) {
        if (!isPlainObject(options.result)) {
          throw validationError([{ path: "$.result", message: "must be an object" }], "Turn result input is invalid.");
        }
        if (!TURN_TERMINAL_PHASES.has(turn.phase)) {
          throw validationError([{ path: "$.result", message: "requires a terminal turn transition" }], "Turn result input is invalid for the current turn state.");
        }
        let file;
        try {
          file = this.#paths.resultFile(turn.turn_id);
        } catch (error) {
          throw validationError([{ path: "$.turn_id", message: error.message }], "Turn id is invalid.");
        }
        if (fs.existsSync(file)) {
          throw new StoreError(STORE_ERROR_CODES.RESULT_IMMUTABLE, "The terminal result for this turn is already finalized and immutable.", {
            retryable: false,
            details: { task_id: task.task_id, turn_id: turn.turn_id }
          });
        }
        const finalized = this.#prepareFinalizedResult(task, turn, options.result, now);
        await atomicWriteFile(file, JSON.stringify(finalized, null, 2) + "\n");
        return { task: clone(task), turn: clone(turn), result: clone(finalized) };
      }
      return { task: clone(task), turn: clone(turn) };
    });
  }

  #finalizeTurn(turn, fields, now) {
    turn.phase = fields.phase;
    turn.outcome = fields.outcome ?? null;
    turn.stop_reason = fields.stop_reason ?? null;
    turn.prompt_delivered = fields.prompt_delivered;
    turn.error = fields.error ?? null;
    turn.forced_cancel = fields.forced_cancel ?? null;
    if (fields.reason !== undefined) turn.reason = fields.reason ?? null;
    if (fields.jsonrpc_request_id !== undefined) turn.jsonrpc_request_id = fields.jsonrpc_request_id;
    turn.finished_at = now;
  }

  // ---------- Turn request records & results ----------

  async writeTurnRequest({ task_id, turn_id, request } = {}) {
    this.#assertOpen();
    if (typeof task_id !== "string" || task_id === "" || typeof turn_id !== "string" || turn_id === "") {
      throw validationError([{ path: "$", message: "task_id and turn_id are required strings" }], "Turn request input is invalid.");
    }
    if (!isPlainObject(request)) {
      throw validationError([{ path: "$.request", message: "must be an object" }], "Turn request input is invalid.");
    }
    if (request.task_id !== undefined && request.task_id !== task_id) {
      throw validationError([{ path: "$.request.task_id", message: "must equal the requested task_id" }], "Turn request input is invalid.");
    }
    if (request.turn_id !== undefined && request.turn_id !== turn_id) {
      throw validationError([{ path: "$.request.turn_id", message: "must equal the requested turn_id" }], "Turn request input is invalid.");
    }
    let serialized;
    const record = { schemaVersion: 1, ...clone(request), task_id, turn_id };
    try {
      serialized = `${JSON.stringify(record, null, 2)}\n`;
    } catch {
      throw validationError([{ path: "$.request", message: "must be JSON-serializable" }], "Turn request input is invalid.");
    }
    return this.#enqueue(async () => {
      const state = this.#currentState();
      const turn = state.turns[turn_id];
      if (!turn || turn.task_id !== task_id) {
        throw new StoreError(ERROR_CODES.TASK_MAPPING_MISMATCH, "The turn does not belong to the supplied conductor task.", {
          retryable: false,
          details: { task_id, turn_id }
        });
      }
      let file;
      try {
        file = this.#paths.turnRequestFile(turn_id);
      } catch (error) {
        throw validationError([{ path: "$.turn_id", message: error.message }], "Turn id is invalid.");
      }
      if (fs.existsSync(file)) {
        let existing;
        try {
          existing = JSON.parse(fs.readFileSync(file, "utf8"));
        } catch {
          throw new StoreError(STORE_ERROR_CODES.CORRUPT, `Request file for turn ${turn_id} is not valid JSON.`, {
            retryable: false,
            details: { turn_id, file: "turns/" + turn_id + ".request.json" }
          });
        }
        if (!isPlainObject(existing) || existing.task_id !== task_id || existing.turn_id !== turn_id) {
          throw new StoreError(STORE_ERROR_CODES.CORRUPT, `Request file for turn ${turn_id} has an invalid identity.`, {
            retryable: false,
            details: { turn_id }
          });
        }
        if (existing.prompt_sha256 !== record.prompt_sha256) {
          throw new StoreError(STORE_ERROR_CODES.VALIDATION_FAILED, "The turn request record is already finalized with a different prompt.", {
            retryable: false,
            details: { task_id, turn_id, reason: "request_immutable" }
          });
        }
        return clone(existing);
      }
      await atomicWriteFile(file, serialized);
      return clone(record);
    });
  }

  #validateTurnResultShape({ task_id, turn_id, result }) {
    if (typeof task_id !== "string" || task_id === "" || typeof turn_id !== "string" || turn_id === "") {
      throw validationError([{ path: "$", message: "task_id and turn_id are required strings" }], "Turn result input is invalid.");
    }
    if (!isPlainObject(result)) {
      throw validationError([{ path: "$.result", message: "must be an object" }], "Turn result input is invalid.");
    }
    const errors = [];
    if (!TASK_TERMINAL_STATUSES.has(result.status)) {
      errors.push({ path: "$.result.status", message: `must be one of ${[...TASK_TERMINAL_STATUSES].join(", ")}` });
    }
    if (result.turn_id !== undefined && result.turn_id !== turn_id) {
      errors.push({ path: "$.result.turn_id", message: "must equal the requested turn_id" });
    }
    if (result.task_id !== undefined && result.task_id !== task_id) {
      errors.push({ path: "$.result.task_id", message: "must equal the requested task_id" });
    }
    if (result.prompt_delivered !== undefined && ![false, true, "unknown"].includes(result.prompt_delivered)) {
      errors.push({ path: "$.result.prompt_delivered", message: 'must be false, true or "unknown"' });
    }
    if (result.stop_reason !== undefined && result.stop_reason !== null && typeof result.stop_reason !== "string") {
      errors.push({ path: "$.result.stop_reason", message: "must be a string or null" });
    }
    if (result.forced_cancel !== undefined && result.forced_cancel !== null && typeof result.forced_cancel !== "boolean") {
      errors.push({ path: "$.result.forced_cancel", message: "must be a boolean or null" });
    }
    if (
      result.outcome !== undefined &&
      result.outcome !== null &&
      (typeof result.outcome !== "string" || result.outcome.length > MAX_OUTCOME_LENGTH || CONTROL_CHARS.test(result.outcome))
    ) {
      errors.push({ path: "$.result.outcome", message: `must be a string of at most ${MAX_OUTCOME_LENGTH} characters without control characters or null` });
    }
    if (
      result.reason !== undefined &&
      result.reason !== null &&
      (typeof result.reason !== "string" || result.reason.length > MAX_REASON_LENGTH || CONTROL_CHARS.test(result.reason))
    ) {
      errors.push({ path: "$.result.reason", message: `must be a string of at most ${MAX_REASON_LENGTH} characters without control characters or null` });
    }
    let normalizedResultError = null;
    if (result.error !== undefined && result.error !== null) {
      normalizedResultError = normalizeErrorObject(result.error, "$.result.error", errors, { allowNull: false });
    }
    if (result.finalized_at !== undefined && !validateIsoTimestamp(result.finalized_at)) {
      errors.push({ path: "$.result.finalized_at", message: "must be an ISO-8601 timestamp" });
    }
    if (errors.length > 0) throw validationError(errors, "Turn result input is invalid.");
    return { normalizedResultError };
  }

  #prepareFinalizedResult(task, turn, result, now) {
    const { normalizedResultError } = this.#validateTurnResultShape({
      task_id: task.task_id,
      turn_id: turn.turn_id,
      result
    });
    const compatibility = evaluateTurnResult(task, turn, result);
    if (!compatibility.ok) {
      throw validationError(
        [{ path: "$.result", message: `is incompatible with task status ${task.status} and turn phase ${turn.phase}: ${compatibility.reason}` }],
        "Turn result input is invalid for the current turn state."
      );
    }
    return {
      schemaVersion: 1,
      ...clone(result),
      task_id: task.task_id,
      turn_id: turn.turn_id,
      status: compatibility.normalized.status,
      prompt_delivered: compatibility.normalized.prompt_delivered,
      forced_cancel: compatibility.normalized.forced_cancel,
      stop_reason: compatibility.normalized.stop_reason,
      error: compatibility.normalized.error ?? normalizedResultError,
      finalized_at: result.finalized_at ?? now
    };
  }

  async writeTurnResult({ task_id, turn_id, result } = {}) {
    this.#assertOpen();
    this.#validateTurnResultShape({ task_id, turn_id, result });

    return this.#enqueue(async () => {
      const state = this.#currentState();
      const turn = state.turns[turn_id];
      if (!turn || turn.task_id !== task_id) {
        throw new StoreError(ERROR_CODES.TASK_MAPPING_MISMATCH, "The turn does not belong to the supplied conductor task.", {
          retryable: false,
          details: { task_id, turn_id }
        });
      }
      const task = state.tasks[turn.task_id] ?? { status: null };
      let file;
      try {
        file = this.#paths.resultFile(turn_id);
      } catch (error) {
        throw validationError([{ path: "$.turn_id", message: error.message }], "Turn id is invalid.");
      }
      if (fs.existsSync(file)) {
        throw new StoreError(STORE_ERROR_CODES.RESULT_IMMUTABLE, "The terminal result for this turn is already finalized and immutable.", {
          retryable: false,
          details: { task_id, turn_id }
        });
      }
      const finalized = this.#prepareFinalizedResult(task, turn, result, this.#now());
      await atomicWriteFile(file, JSON.stringify(finalized, null, 2) + "\n");
      return clone(finalized);
    });
  }

  async ensureTurnResult({ task_id, turn_id, result } = {}) {
    this.#assertOpen();
    this.#validateTurnResultShape({ task_id, turn_id, result });
    return this.#withTransaction(async (state) => {
      const turn = state.turns[turn_id];
      if (!turn || turn.task_id !== task_id) {
        throw new StoreError(ERROR_CODES.TASK_MAPPING_MISMATCH, "The turn does not belong to the supplied conductor task.", {
          retryable: false,
          details: { task_id, turn_id }
        });
      }
      let file;
      try {
        file = this.#paths.resultFile(turn_id);
      } catch (error) {
        throw validationError([{ path: "$.turn_id", message: error.message }], "Turn id is invalid.");
      }
      if (fs.existsSync(file)) return this.#readResultFile(turn_id);
      const task = this.#requireTask(state, turn.task_id);
      const finalized = this.#prepareFinalizedResult(task, turn, result, this.#now());
      await atomicWriteFile(file, JSON.stringify(finalized, null, 2) + "\n");
      return clone(finalized);
    });
  }

  // ---------- Startup recovery ----------
  async recoverOnStartup({ now } = {}) {
    const timestamp = now ?? this.#now();
    return this.#withTransaction(async (state) => {
      const report = this.#recoverState(state, timestamp);
      const discarded = await this.#discardIncompleteEventLines();
      const reconciled = await this.#reconcileEventStateWithLogs(state, timestamp);
      return { ...report, discarded_incomplete_event_lines: discarded, reconciled_event_sequences: reconciled };
    });
  }

  async #reconcileEventStateWithLogs(state, timestamp) {
    let reconciled = 0;
    const rewrites = [];
    for (const task of Object.values(state.tasks)) {
      let file;
      try {
        file = this.#paths.eventsFile(task.task_id);
      } catch {
        continue;
      }
      const summary = await scanEventLogFile(file, task.task_id);
      if (!summary.exists || !summary.valid || summary.maxSeq <= 0) continue;
      let changed = false;
      if (summary.maxSeq > (task.last_event_seq ?? 0)) {
        task.last_event_seq = summary.maxSeq;
        if (typeof summary.lastTs === "string") task.last_event_at = summary.lastTs;
        changed = true;
      } else if (
        typeof summary.lastTs === "string" &&
        (typeof task.last_event_at !== "string" || Date.parse(summary.lastTs) > Date.parse(task.last_event_at))
      ) {
        task.last_event_at = summary.lastTs;
        changed = true;
      }
      const events = summary.events;
      const maxEvents = state.retention.max_events_per_task ?? DEFAULT_RETENTION_POLICY.max_events_per_task;
      let earliest = task.earliest_available_seq;
      if (maxEvents <= 0) {
        earliest = task.last_event_seq + 1;
        rewrites.push({ file, text: "" });
      } else if (events.length > maxEvents) {
        const kept = events.slice(events.length - maxEvents);
        earliest = kept[0].seq;
        rewrites.push({ file, text: kept.map((entry) => serializeEventLine(entry)).join("") });
      } else {
        const first = events[0];
        earliest = Math.max(
          Number.isInteger(task.earliest_available_seq) ? task.earliest_available_seq : 1,
          first ? first.seq : 1
        );
      }
      if (task.earliest_available_seq !== earliest) {
        task.earliest_available_seq = earliest;
        changed = true;
      }
      if (changed) {
        task.updated_at = timestamp;
        reconciled += 1;
      }
    }
    for (const rewrite of rewrites) {
      await atomicWriteFile(rewrite.file, rewrite.text);
    }
    return reconciled;
  }

  #recoverState(state, now) {
    const actions = [];
    const ignoredResults = [];

    for (const task of Object.values(state.tasks)) {
      if (isTerminalTaskStatus(task.status)) continue;
      const current = task.current_turn_id ? state.turns[task.current_turn_id] : null;
      if (current && isTerminalTurnPhase(current.phase)) {
        task.status = current.phase;
        task.prompt_delivered = current.prompt_delivered;
        if (current.error) task.last_error = clone(current.error);
        task.updated_at = now;
        actions.push({
          task_id: task.task_id,
          turn_id: current.turn_id,
          action: "sync_task_from_turn",
          status: task.status,
          reason: current.reason ?? null
        });
      }
    }

    for (const task of Object.values(state.tasks)) {
      for (const turn of turnsForTask(state, task.task_id)) {
        if (isTerminalTurnPhase(turn.phase)) continue;
        const result = this.#readResultFile(turn.turn_id);
        if (!result) continue;
        if (result.task_id !== undefined && result.task_id !== task.task_id) {
          throw new StoreError(STORE_ERROR_CODES.CORRUPT, `Result file for turn ${turn.turn_id} belongs to another task.`, {
            retryable: false,
            details: { task_id: task.task_id, turn_id: turn.turn_id }
          });
        }
        const compatibility = evaluateTurnResult(task, turn, result);
        if (!compatibility.ok) {
          ignoredResults.push({
            task_id: task.task_id,
            turn_id: turn.turn_id,
            result_status: result.status ?? null,
            turn_phase: turn.phase,
            reason: compatibility.reason
          });
          continue;
        }
        this.#applyResultToTurn(task, turn, result, compatibility.normalized, now);
        actions.push({
          task_id: task.task_id,
          turn_id: turn.turn_id,
          action: "recovered_from_result",
          status: turn.phase,
          reason: turn.reason ?? null
        });
      }
    }

    for (const task of Object.values(state.tasks)) {
      if (isTerminalTaskStatus(task.status)) continue;
      const current = task.current_turn_id ? state.turns[task.current_turn_id] : null;
      if (!current) {
        task.status = "failed";
        task.prompt_delivered = false;
        task.current_turn_id = null;
        task.last_error = {
          code: ERROR_CODES.CONDUCTOR_STATE_INCOMPLETE,
          message: "The task was in progress without a matching turn during restart recovery.",
          retryable: false,
          details: { retry_safe: true, reason: "conductor_restarted_without_turn" }
        };
        task.updated_at = now;
        actions.push({
          task_id: task.task_id,
          turn_id: null,
          action: "failed_state_incomplete",
          status: "failed",
          reason: "conductor_restarted_without_turn"
        });
        continue;
      }
      if (isTerminalTurnPhase(current.phase)) continue;

      if (current.phase === "prepared") {
        if (task.status === "cancelling") {
          this.#finalizeTurn(current, {
            phase: "cancelled",
            outcome: null,
            stop_reason: null,
            prompt_delivered: false,
            error: null,
            forced_cancel: true,
            reason: "conductor_restarted_during_cancel"
          }, now);
          task.status = "cancelled";
          task.prompt_delivered = false;
          task.updated_at = now;
          actions.push({
            task_id: task.task_id,
            turn_id: current.turn_id,
            action: "recovered_pre_dispatch_cancel",
            status: "cancelled",
            reason: "conductor_restarted_during_cancel"
          });
        } else {
          this.#finalizeTurn(current, {
            phase: "failed",
            outcome: null,
            stop_reason: null,
            prompt_delivered: false,
            error: null,
            forced_cancel: null,
            reason: "conductor_restarted_before_dispatch"
          }, now);
          task.status = "failed";
          task.prompt_delivered = false;
          task.updated_at = now;
          actions.push({
            task_id: task.task_id,
            turn_id: current.turn_id,
            action: "recovered_before_dispatch",
            status: "failed",
            reason: "conductor_restarted_before_dispatch"
          });
        }
      } else if (current.phase === "dispatching" || current.phase === "dispatched") {
        const reason = current.phase === "dispatching"
          ? "conductor_restarted_during_dispatch"
          : "conductor_restarted_while_running";
        this.#finalizeTurn(current, {
          phase: "interrupted",
          outcome: null,
          stop_reason: null,
          prompt_delivered: "unknown",
          error: null,
          forced_cancel: null,
          reason
        }, now);
        task.status = "interrupted";
        task.prompt_delivered = "unknown";
        task.updated_at = now;
        actions.push({
          task_id: task.task_id,
          turn_id: current.turn_id,
          action: "recovered_interrupted",
          status: "interrupted",
          reason
        });
      }
    }

    return { changed: actions.length > 0, recovered: actions, ignored_results: ignoredResults };
  }

  #applyResultToTurn(task, turn, result, normalized, now) {
    const status = normalized.status;
    const promptDelivered = normalized.prompt_delivered;
    const forcedCancel = normalized.forced_cancel;
    const stopReason = normalized.stop_reason;
    const error = normalized.error === undefined || normalized.error === null ? null : clone(normalized.error);
    turn.phase = status;
    turn.outcome = result.outcome ?? null;
    turn.stop_reason = stopReason;
    turn.prompt_delivered = promptDelivered;
    turn.error = error;
    turn.forced_cancel = forcedCancel;
    turn.reason = result.reason ?? null;
    turn.finished_at = validateIsoTimestamp(result.finalized_at) ? result.finalized_at : now;
    task.status = status;
    task.prompt_delivered = promptDelivered;
    task.updated_at = now;
    if (error) task.last_error = clone(error);
    if (status === "completed") task.last_error = null;
  }

  async #discardIncompleteEventLines() {
    const isValidEventLine = (line) => {
      let parsed = null;
      try {
        parsed = JSON.parse(line);
      } catch {
        parsed = null;
      }
      return isPlainObject(parsed) && Number.isInteger(parsed.seq) && parsed.seq >= 1;
    };
    let entries;
    try {
      entries = await fsp.readdir(this.#paths.eventsDir, { withFileTypes: true });
    } catch (error) {
      if (error && error.code === "ENOENT") return 0;
      throw error;
    }
    const rewrites = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const file = path.join(this.#paths.eventsDir, entry.name);
      let text;
      try {
        text = await fsp.readFile(file, "utf8");
      } catch {
        continue;
      }
      const lines = text.split(/\r?\n/);
      let end = lines.length;
      while (end > 0 && lines[end - 1] === "") end -= 1;
      while (end > 0 && lines[end - 1].trim() === "") end -= 1;
      if (end === 0) continue;
      if (isValidEventLine(lines[end - 1])) continue;
      if (end >= 2 && !isValidEventLine(lines[end - 2])) {
        throw new StoreError(
          STORE_ERROR_CODES.CORRUPT,
          `Event log ${entry.name} contains more than one invalid trailing line; preserving it for inspection.`,
          {
            retryable: false,
            details: { file: entry.name, task_id: entry.name.slice(0, -".jsonl".length) }
          }
        );
      }
      const kept = lines.slice(0, end - 1);
      rewrites.push({
        file,
        text: kept.length > 0 ? `${kept.join("\n")}\n` : ""
      });
    }
    for (const rewrite of rewrites) {
      await atomicWriteFile(rewrite.file, rewrite.text);
    }
    return rewrites.length;
  }

  // ---------- Retention & cleanup ----------

  async setRetentionPolicy(patch) {
    const normalized = validateRetentionPolicyPatch(patch);
    const result = await this.#withTransaction((state) => {
      state.retention = { ...DEFAULT_RETENTION_POLICY, ...state.retention, ...normalized };
      return clone(state.retention);
    });
    if (normalized.max_events_per_task !== undefined) {
      for (const taskId of Object.keys(this.#currentState().tasks)) {
        let file;
        try {
          file = this.#paths.eventsFile(taskId);
        } catch {
          continue;
        }
        if (fs.existsSync(file)) await this.applyEventRetention(taskId);
      }
    }
    return result;
  }

  async applyEventRetention(taskId) {
    this.#assertOpen();
    return this.#enqueue(async () => {
      const release = await this.#acquireStateLock();
      try {
        const state = await this.#readStateFile();
        const now = this.#now();
        const task = this.#requireTask(state, taskId);
        let file;
        try {
          file = this.#paths.eventsFile(taskId);
        } catch (error) {
          throw validationError([{ path: "$.task_id", message: error.message }], "Task id is invalid.");
        }
        let raw;
        try {
          raw = await fsp.readFile(file, "utf8");
        } catch (error) {
          if (error && error.code === "ENOENT") {
            return {
              task_id: taskId,
              trimmed: 0,
              kept: 0,
              earliest_available_seq: task.earliest_available_seq,
              last_event_seq: task.last_event_seq,
              discarded_trailing: 0
            };
          }
          throw new StoreError(STORE_ERROR_CODES.IO, `Unable to read event log for task ${taskId}: ${error.message}`, {
            retryable: false,
            details: { task_id: taskId }
          });
        }
        const parsed = parseEventLines(raw, taskId);
        const max = state.retention.max_events_per_task;
        const kept = max <= 0 ? [] : parsed.events.slice(Math.max(0, parsed.events.length - max));
        const trimmed = parsed.events.length - kept.length;
        const maxSeq = parsed.events.reduce((current, event) => Math.max(current, event.seq), 0);
        const lastSeq = Math.max(task.last_event_seq ?? 0, maxSeq);
        const earliest = kept.length > 0 ? kept[0].seq : (lastSeq > 0 ? lastSeq + 1 : 1);
        const needsRewrite = trimmed > 0 || parsed.discardedTrailing > 0;
        const stateChanged = needsRewrite || lastSeq !== task.last_event_seq || earliest !== task.earliest_available_seq;
        if (stateChanged) {
          task.last_event_seq = lastSeq;
          task.earliest_available_seq = earliest;
          task.updated_at = now;
        }
        const result = {
          task_id: taskId,
          trimmed,
          kept: kept.length,
          earliest_available_seq: earliest,
          last_event_seq: lastSeq,
          discarded_trailing: parsed.discardedTrailing
        };
        if (stateChanged) {
          state.updated_at = this.#now();
          await atomicWriteFile(this.#paths.state, serializeState(state));
          this.#state = state;
        }
        if (needsRewrite) {
          const nextText = kept.length > 0 ? `${kept.map((event) => JSON.stringify(event)).join("\n")}\n` : "";
          await atomicWriteFile(file, nextText);
        }
        this.#notifyChange(taskId);
        return result;
      } finally {
        await release();
      }
    });
  }

  async purgeSupersededTasks({ older_than_ms, now } = {}) {
    this.#assertOpen();
    const nowIso = now ?? this.#now();
    const nowMs = Date.parse(nowIso);
    if (!Number.isFinite(nowMs)) {
      throw validationError([{ path: "$.now", message: "must be an ISO-8601 timestamp" }], "Retention input is invalid.");
    }
    const txResult = await this.#withTransaction((state) => {
      const threshold = older_than_ms === undefined ? state.retention.superseded_task_retention_ms : older_than_ms;
      if (threshold === null || threshold === undefined) {
        return { removed_task_ids: [], files: [] };
      }
      if (!Number.isInteger(threshold) || threshold < 0) {
        throw validationError([{ path: "$.older_than_ms", message: "must be a non-negative integer or null" }], "Retention input is invalid.");
      }
      const indexedTargets = new Set(Object.values(state.createIdempotency).map((entry) => entry.task_id));
      const removedTaskIds = [];
      const files = [];
      for (const task of Object.values(state.tasks)) {
        if (!task.superseded_by_task_id) continue;
        if (indexedTargets.has(task.task_id)) continue;
        const updatedMs = Date.parse(task.updated_at);
        if (!Number.isFinite(updatedMs) || nowMs - updatedMs < threshold) continue;
        removedTaskIds.push(task.task_id);
        files.push(this.#paths.eventsFile(task.task_id));
        for (const turn of turnsForTask(state, task.task_id)) {
          files.push(this.#paths.turnRequestFile(turn.turn_id), this.#paths.resultFile(turn.turn_id));
          delete state.turns[turn.turn_id];
        }
        delete state.tasks[task.task_id];
        delete state.bindings[task.task_id];
        for (const [key, entry] of Object.entries(state.createIdempotency)) {
          if (entry.task_id === task.task_id) delete state.createIdempotency[key];
        }
      }
      return { removed_task_ids: removedTaskIds, files };
    });
    let removedFiles = 0;
    for (const file of txResult.files) {
      if (await this.#unlinkQuiet(file)) removedFiles += 1;
    }
    return { removed_task_ids: txResult.removed_task_ids, removed_files: removedFiles };
  }

  async purgeExpiredResults({ older_than_ms, now } = {}) {
    const state = this.#currentState();
    const nowIso = now ?? this.#now();
    const nowMs = Date.parse(nowIso);
    if (!Number.isFinite(nowMs)) {
      throw validationError([{ path: "$.now", message: "must be an ISO-8601 timestamp" }], "Retention input is invalid.");
    }
    const threshold = older_than_ms === undefined ? state.retention.result_retention_ms : older_than_ms;
    if (threshold === null || threshold === undefined) {
      return { removed_turn_ids: [] };
    }
    if (!Number.isInteger(threshold) || threshold < 0) {
      throw validationError([{ path: "$.older_than_ms", message: "must be a non-negative integer or null" }], "Retention input is invalid.");
    }
    const removed = [];
    for (const turn of Object.values(state.turns)) {
      if (!isTerminalTurnPhase(turn.phase)) continue;
      const finishedMs = Date.parse(turn.finished_at);
      if (!Number.isFinite(finishedMs) || nowMs - finishedMs < threshold) continue;
      if (await this.#unlinkQuiet(this.#paths.resultFile(turn.turn_id))) {
        removed.push(turn.turn_id);
      }
    }
    return { removed_turn_ids: removed };
  }

  async runRetention({ now } = {}) {
    this.#assertOpen();
    const timestamp = now ?? this.#now();
    const state = this.#currentState();
    const eventResults = [];
    for (const task of Object.values(state.tasks)) {
      let file;
      try {
        file = this.#paths.eventsFile(task.task_id);
      } catch {
        continue;
      }
      if (fs.existsSync(file)) eventResults.push(await this.applyEventRetention(task.task_id));
    }
    const superseded = await this.purgeSupersededTasks({ now: timestamp });
    const results = await this.purgeExpiredResults({ now: timestamp });
    return {
      events: eventResults,
      superseded_tasks: superseded,
      results
    };
  }

  async #unlinkQuiet(file) {
    try {
      await fsp.unlink(file);
      return true;
    } catch (error) {
      if (error && error.code === "ENOENT") return false;
      throw error;
    }
  }

  // ---------- Idempotency index maintenance ----------

  async repairCreateIdempotencyIndex() {
    return this.#withTransaction((state) => {
      const now = this.#now();
      let removed = 0;
      let repointed = 0;
      let added = 0;
      for (const [key, entry] of Object.entries(state.createIdempotency)) {
        let target = state.tasks[entry.task_id];
        if (!target) {
          delete state.createIdempotency[key];
          removed += 1;
          continue;
        }
        const seen = new Set();
        let dangling = false;
        while (target.superseded_by_task_id && !seen.has(target.task_id)) {
          seen.add(target.task_id);
          const next = state.tasks[target.superseded_by_task_id];
          if (!next) {
            dangling = true;
            break;
          }
          target = next;
        }
        if (dangling || !target) {
          delete state.createIdempotency[key];
          removed += 1;
          continue;
        }
        if (target.task_id !== entry.task_id) {
          entry.task_id = target.task_id;
          entry.updated_at = now;
          repointed += 1;
        }
        if ((entry.request_fingerprint === null || entry.request_fingerprint === undefined) && target.request_fingerprint) {
          entry.request_fingerprint = target.request_fingerprint;
        }
        const canonicalKey = createIndexKey(entry.bunny_item_id, entry.bunny_task_id, entry.idempotency_key);
        if (canonicalKey !== key) {
          delete state.createIdempotency[key];
          state.createIdempotency[canonicalKey] = entry;
          repointed += 1;
        }
      }
      for (const task of Object.values(state.tasks)) {
        if (task.superseded_by_task_id) continue;
        if (
          typeof task.bunny_item_id !== "string" ||
          typeof task.bunny_task_id !== "string" ||
          typeof task.idempotency_key !== "string"
        ) {
          continue;
        }
        const key = createIndexKey(task.bunny_item_id, task.bunny_task_id, task.idempotency_key);
        if (!state.createIdempotency[key]) {
          state.createIdempotency[key] = {
            bunny_item_id: task.bunny_item_id,
            bunny_task_id: task.bunny_task_id,
            idempotency_key: task.idempotency_key,
            task_id: task.task_id,
            request_fingerprint: task.request_fingerprint ?? null,
            updated_at: now
          };
          added += 1;
        }
      }
      return { removed, repointed, added };
    });
  }
}

export async function openStore(options = {}) {
  const store = new ConductorStore(options);
  await store.open();
  return store;
}
