import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ERROR_CODES, isPlainObject } from "./errors.mjs";
import { getDataPaths, resolveDataDir } from "./paths.mjs";
import { STORE_ERROR_CODES, StoreError, validationError } from "./store/errors.mjs";
import { createDefaultProcessProbe } from "./store/process-info.mjs";
import {
  CONTROL_CHARS,
  MAX_OUTCOME_LENGTH,
  MAX_REASON_LENGTH,
  PROFILE_ID_PATTERN,
  PROMPT_MAX_BYTES,
  SHA256_PATTERN,
  TASK_FOLLOWUP_BLOCKING_STATUSES,
  TASK_PATCH_KEYS,
  TASK_TERMINAL_STATUSES,
  TASK_TRANSITIONS,
  TURN_TERMINAL_PHASES,
  TURN_TRANSITIONS,
  VALID_STOP_REASONS,
  classifyCreateRetry,
  computeRequestFingerprint,
  createIndexKey,
  evaluateTurnResult,
  generateTaskId,
  generateTurnId,
  isTaskFollowable,
  isTerminalTaskStatus,
  isTerminalTurnPhase,
  normalizeErrorObject,
  validateBindSessionInput,
  validateIsoTimestamp,
  validatePatchKeys,
  validateRetentionPolicyPatch,
  validateTaskTransitionInput,
  validateTurnTransitionInput
} from "./store/domain.mjs";
import {
  DEFAULT_RETENTION_POLICY,
  TASK_SCHEMA_VERSION,
  TaskStore,
  stateFromPhase
} from "./task-store.mjs";

export {
  DEFAULT_RETENTION_POLICY,
  STORE_ERROR_CODES,
  StoreError,
  classifyCreateRetry,
  computeRequestFingerprint,
  isTaskFollowable,
  createIndexKey
};

const PERMISSION_MODES = new Set(["readonly", "workspace-write", "full-auto", "on-request"]);
const DRIVERS = new Set(["acp", "codex"]);

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function taskView(record) {
  const copy = structuredClone(record);
  delete copy.turns;
  delete copy.committed;
  return copy;
}

function turnView(turn) {
  return structuredClone(turn);
}

function setTurnPhase(turn, phase) {
  turn.phase = phase;
  turn.state = stateFromPhase(phase);
}

function setTaskStatus(record, status) {
  record.status = status;
  record.lifecycle_state = status === "created" ? "starting" : status;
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
  return lower !== ".." && !lower.startsWith(".." + path.sep) && !lower.startsWith("../") && !lower.startsWith("..\\");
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

function validateOptionalBunnyRef(errors, value, pathName, label) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.length < 1 || value.length > 128 || CONTROL_CHARS.test(value)) {
    errors.push({ path: pathName, message: `${label} must be a non-empty string of at most 128 characters without control characters or null` });
    return null;
  }
  return value;
}

function validateOptionalIdempotencyKey(errors, value, pathName = "$.idempotency_key") {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.length < 1 || value.length > 128 || CONTROL_CHARS.test(value)) {
    errors.push({ path: pathName, message: "idempotency_key must be a non-empty string of at most 128 characters without control characters or null" });
    return null;
  }
  return value;
}

function validatePromptFields(errors, input) {
  if (typeof input.prompt_sha256 !== "string" || !SHA256_PATTERN.test(input.prompt_sha256)) {
    errors.push({ path: "$.prompt_sha256", message: "prompt_sha256 must be a 64-character lowercase hexadecimal SHA-256 digest" });
  }
  if (!Number.isInteger(input.prompt_bytes) || input.prompt_bytes < 0 || input.prompt_bytes > PROMPT_MAX_BYTES) {
    errors.push({ path: "$.prompt_bytes", message: `must be an integer between 0 and ${PROMPT_MAX_BYTES}` });
  }
  if (input.prompt_summary === undefined) return "";
  if (typeof input.prompt_summary !== "string" || input.prompt_summary.length > 2048 || CONTROL_CHARS.test(input.prompt_summary)) {
    errors.push({ path: "$.prompt_summary", message: "must be a string of at most 2048 characters without control characters" });
    return "";
  }
  return input.prompt_summary;
}

function normalizeCreateInput(input) {
  if (!isPlainObject(input)) {
    throw validationError([{ path: "$", message: "must be an object" }], "Create task input must be an object.");
  }
  const errors = [];
  const bunny_item_id = validateOptionalBunnyRef(errors, input.bunny_item_id, "$.bunny_item_id", "bunny_item_id");
  const bunny_task_id = validateOptionalBunnyRef(errors, input.bunny_task_id, "$.bunny_task_id", "bunny_task_id");
  const idempotency_key = validateOptionalIdempotencyKey(errors, input.idempotency_key);
  if (typeof input.agent_profile_id !== "string" || !PROFILE_ID_PATTERN.test(input.agent_profile_id)) {
    errors.push({ path: "$.agent_profile_id", message: `must match ${PROFILE_ID_PATTERN.source}` });
  }
  if (
    typeof input.cwd !== "string" ||
    input.cwd.length < 1 ||
    input.cwd.length > 4096 ||
    input.cwd.includes("\0") ||
    CONTROL_CHARS.test(input.cwd)
  ) {
    errors.push({ path: "$.cwd", message: "must be a non-empty path string of at most 4096 characters without control characters" });
  }
  const promptSummary = validatePromptFields(errors, input);
  let requestFingerprint = null;
  if (input.request_fingerprint !== undefined && input.request_fingerprint !== null) {
    if (typeof input.request_fingerprint !== "string" || !SHA256_PATTERN.test(input.request_fingerprint)) {
      errors.push({ path: "$.request_fingerprint", message: "request_fingerprint must be a 64-character lowercase hexadecimal SHA-256 digest" });
    } else {
      requestFingerprint = input.request_fingerprint;
    }
  }
  const agentIdRaw = input.agent_id ?? input.agent_profile_id;
  if (agentIdRaw !== undefined && (typeof agentIdRaw !== "string" || !PROFILE_ID_PATTERN.test(agentIdRaw))) {
    errors.push({ path: "$.agent_id", message: `must match ${PROFILE_ID_PATTERN.source}` });
  }
  const profileIdRaw = input.profile_id ?? input.agent_profile_id;
  if (profileIdRaw !== undefined && (typeof profileIdRaw !== "string" || !PROFILE_ID_PATTERN.test(profileIdRaw))) {
    errors.push({ path: "$.profile_id", message: `must match ${PROFILE_ID_PATTERN.source}` });
  }
  let driver = "acp";
  if (input.driver !== undefined && input.driver !== null) {
    if (typeof input.driver !== "string" || !DRIVERS.has(input.driver)) {
      errors.push({ path: "$.driver", message: 'must be "acp" or "codex"' });
    } else {
      driver = input.driver;
    }
  }
  let launch = null;
  if (input.launch !== undefined && input.launch !== null) {
    if (!isPlainObject(input.launch)) {
      errors.push({ path: "$.launch", message: "must be an object with command and args" });
    } else {
      if (typeof input.launch.command !== "string" || input.launch.command.length === 0) {
        errors.push({ path: "$.launch.command", message: "must be a non-empty string" });
      }
      if (input.launch.args !== undefined && (!Array.isArray(input.launch.args) || input.launch.args.some((arg) => typeof arg !== "string"))) {
        errors.push({ path: "$.launch.args", message: "must be an array of strings" });
      } else if (isPlainObject(input.launch)) {
        launch = {
          command: typeof input.launch.command === "string" ? input.launch.command : "",
          args: Array.isArray(input.launch.args) ? input.launch.args.slice() : []
        };
      }
    }
  }
  let permissionMode = "workspace-write";
  if (input.permission_mode !== undefined && input.permission_mode !== null) {
    if (typeof input.permission_mode !== "string" || !PERMISSION_MODES.has(input.permission_mode)) {
      errors.push({ path: "$.permission_mode", message: "must be readonly, workspace-write, full-auto or on-request" });
    } else {
      permissionMode = input.permission_mode;
    }
  }
  const normalizeOptionalString = (value, pathName, zeroToNull = true) => {
    if (value === undefined || value === null) return null;
    if (zeroToNull && value === "") return null;
    if (typeof value !== "string" || CONTROL_CHARS.test(value)) {
      errors.push({ path: pathName, message: "must be a string or null" });
      return null;
    }
    return value;
  };
  const model = normalizeOptionalString(input.model, "$.model");
  const mode = normalizeOptionalString(input.mode, "$.mode");
  if (errors.length > 0) throw validationError(errors, "Create task input is invalid.");
  const agent_id = agentIdRaw;
  const profile_id = profileIdRaw;
  return {
    bunny_item_id,
    bunny_task_id,
    idempotency_key,
    agent_profile_id: input.agent_profile_id,
    agent_id,
    profile_id,
    driver,
    launch: launch ?? { command: agent_id, args: [] },
    cwd: input.cwd,
    permission_mode: permissionMode,
    model,
    mode,
    request_fingerprint: requestFingerprint,
    prompt_sha256: input.prompt_sha256,
    prompt_bytes: input.prompt_bytes,
    prompt_summary: promptSummary
  };
}

function normalizeFollowUpInput(input) {
  if (!isPlainObject(input)) {
    throw validationError([{ path: "$", message: "must be an object" }], "Follow-up input is invalid.");
  }
  const errors = [];
  if (typeof input.task_id !== "string" || input.task_id.length < 1 || input.task_id.length > 256 || CONTROL_CHARS.test(input.task_id)) {
    errors.push({ path: "$.task_id", message: "task_id must be a non-empty string of at most 256 characters without control characters" });
  }
  const idempotency_key = validateOptionalIdempotencyKey(errors, input.idempotency_key);
  const bunny_item_id = validateOptionalBunnyRef(errors, input.bunny_item_id, "$.bunny_item_id", "bunny_item_id");
  const bunny_task_id = validateOptionalBunnyRef(errors, input.bunny_task_id, "$.bunny_task_id", "bunny_task_id");
  const promptSummary = validatePromptFields(errors, input);
  if (errors.length > 0) throw validationError(errors, "Follow-up input is invalid.");
  return {
    task_id: input.task_id,
    idempotency_key,
    bunny_item_id,
    bunny_task_id,
    prompt_sha256: input.prompt_sha256,
    prompt_bytes: input.prompt_bytes,
    prompt_summary: promptSummary
  };
}

function applyTurnPhaseFromResult(turn, status) {
  setTurnPhase(turn, status);
  turn.outcome = status;
}

function hasPersistedTurnSummary(turn) {
  const diagnostics = isPlainObject(turn.diagnostics) ? turn.diagnostics : null;
  if (diagnostics && Object.keys(diagnostics).length > 0) return true;
  if (typeof turn.output_text === "string" && turn.output_text.length > 0) return true;
  if (Array.isArray(turn.tool_calls_summary) && turn.tool_calls_summary.length > 0) return true;
  if (turn.usage !== null && turn.usage !== undefined) return true;
  return false;
}

function buildDiagnosticsFromSummary(turn, state, existing) {
  const base = isPlainObject(existing) ? clone(existing) : {};
  const error = isPlainObject(turn.error) ? turn.error : null;
  const details = isPlainObject(error?.details) ? error.details : {};
  const reason = typeof base.reason === "string"
    ? base.reason
    : (typeof turn.reason === "string" ? turn.reason : null);
  const promptDelivered = [false, true, "unknown"].includes(base.prompt_delivered)
    ? base.prompt_delivered
    : (turn.prompt_delivered ?? false);
  if (base.phase === undefined) {
    if (state === "interrupted" && (base.interrupted_reason === "host_restarted" || reason)) {
      base.phase = "restart_recovery";
    } else if (state === "interrupted" || state === "unknown") {
      base.phase = "restart_recovery";
    } else {
      base.phase = null;
    }
  }
  if (base.error_class === undefined) {
    if (error && typeof error.code === "string" && error.code.length > 0) base.error_class = error.code;
    else if (state === "completed") base.error_class = null;
    else if (typeof reason === "string" && reason.length > 0) base.error_class = reason;
    else if (state === "cancelled") base.error_class = "cancelled";
    else base.error_class = state;
  }
  if (base.error_code === undefined) base.error_code = error?.code ?? null;
  if (base.error_message === undefined) base.error_message = error?.message ?? null;
  if (base.prompt_delivered === undefined) base.prompt_delivered = promptDelivered;
  if (base.retry_safe === undefined) base.retry_safe = promptDelivered === false;
  if (base.uncertain === undefined) base.uncertain = state === "unknown" || state === "interrupted";
  if (base.reason === undefined) base.reason = reason;
  if (base.forced_cancel === undefined) base.forced_cancel = turn.forced_cancel ?? null;
  if (base.exit_code === undefined) {
    base.exit_code = Number.isInteger(details.exit_code) ? details.exit_code : null;
  }
  if (base.signal === undefined) base.signal = typeof details.signal === "string" ? details.signal : null;
  if (base.stderr_summary === undefined) base.stderr_summary = null;
  if (base.cancel_diagnostics === undefined) base.cancel_diagnostics = null;
  if (base.acp_error === undefined) base.acp_error = null;
  return base;
}

function reconstructResultFromSummary(record, turn) {
  const state = turn.state ?? stateFromPhase(turn.phase);
  const phase = turn.phase ?? state;
  if (!TURN_TERMINAL_PHASES.has(phase) && !TURN_TERMINAL_PHASES.has(state)) return null;
  if (!hasPersistedTurnSummary(turn)) return null;
  const diagnostics = buildDiagnosticsFromSummary(turn, state, turn.diagnostics);
  const outputText = typeof turn.output_text === "string" ? turn.output_text : "";
  const outputChars = Array.from(outputText).length;
  const startedMs = typeof turn.started_at === "string" ? Date.parse(turn.started_at) : NaN;
  const finishedRaw = turn.completed_at ?? turn.finished_at ?? null;
  const finishedMs = typeof finishedRaw === "string" ? Date.parse(finishedRaw) : NaN;
  const durationMs = Number.isFinite(startedMs) && Number.isFinite(finishedMs) && finishedMs >= startedMs
    ? finishedMs - startedMs
    : null;
  const toolCalls = Array.isArray(turn.tool_calls_summary) ? clone(turn.tool_calls_summary) : [];
  const promptDelivered = [false, true, "unknown"].includes(diagnostics.prompt_delivered)
    ? diagnostics.prompt_delivered
    : (turn.prompt_delivered ?? false);
  const forcedCancel = state === "cancelled" ? (turn.forced_cancel === true || diagnostics.forced_cancel === true) : null;
  const reason = typeof diagnostics.reason === "string"
    ? diagnostics.reason
    : (typeof turn.reason === "string" ? turn.reason : null);
  return {
    schemaVersion: 1,
    task_id: record.task_id,
    turn_id: turn.turn_id,
    status: state,
    outcome: state,
    stop_reason: turn.stop_reason ?? null,
    prompt_delivered: promptDelivered,
    forced_cancel: forcedCancel,
    reason,
    output_text: outputText,
    output_chars: outputChars,
    output_truncated: diagnostics.output_truncated === true || outputChars >= 1000000,
    tool_calls: toolCalls,
    tool_calls_truncated: diagnostics.tool_calls_truncated === true || toolCalls.length >= 500,
    usage: turn.usage ?? null,
    duration_ms: durationMs,
    started_at: turn.started_at ?? null,
    finished_at: finishedRaw,
    finalized_at: finishedRaw,
    diagnostics,
    error: turn.error ?? null
  };
}

function makePreparedTurn({
  turnId,
  taskId,
  turnIndex,
  startedAt,
  externalSessionId,
  idempotencyKey,
  promptSha256,
  promptBytes,
  promptSummary
}) {
  return {
    turn_id: turnId,
    task_id: taskId,
    turn_index: turnIndex,
    seq: turnIndex,
    prompt: null,
    state: "starting",
    phase: "prepared",
    outcome: null,
    stop_reason: null,
    prompt_delivered: false,
    error: null,
    completed_at: null,
    finished_at: null,
    forced_cancel: null,
    reason: null,
    external_session_id: externalSessionId ?? null,
    idempotency_key: idempotencyKey ?? null,
    jsonrpc_request_id: null,
    prompt_sha256: promptSha256 ?? null,
    prompt_bytes: promptBytes ?? null,
    prompt_summary: promptSummary ?? "",
    started_at: startedAt,
    dispatching_at: null,
    dispatched_at: null,
    output_text: "",
    tool_calls_summary: [],
    usage: null,
    diagnostics: null
  };
}

export class ConductorStore {
  #options;
  #root = null;
  #paths = null;
  #taskStore = null;
  #opened = false;
  #opening = false;
  #now;
  #logger;
  #probe;
  #stderr;
  #recoverOnOpen;
  #retention;
  #onChange;
  #bindings = new Map();
  #turnRequests = new Map();

  constructor(options = {}) {
    this.#options = options;
    this.#now = typeof options.now === "function" ? options.now : () => new Date().toISOString();
    this.#logger = options.logger ?? null;
    this.#probe = options.processProbe ?? createDefaultProcessProbe();
    this.#recoverOnOpen = options.recoverOnOpen !== false;
    this.#stderr = options.stderr ?? process.stderr;
    this.#retention = { ...DEFAULT_RETENTION_POLICY };
    this.#onChange = typeof options.onChange === "function" ? options.onChange : null;
  }

  get dataDir() {
    return this.#root;
  }

  get paths() {
    return this.#paths;
  }

  get schemaVersion() {
    return TASK_SCHEMA_VERSION;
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
      this.#retention = { ...DEFAULT_RETENTION_POLICY, ...retentionPatch };
      const root = this.#options.dataDir
        ? path.resolve(this.#options.dataDir)
        : resolveDataDir({ env, homedir });
      assertSafeDataDir(root, { env, homedir });
      const paths = getDataPaths(root);
      await fsp.mkdir(paths.root, { recursive: true });
      await fsp.mkdir(paths.logsDir, { recursive: true });
      assertSafeDataDir(await fsp.realpath(root), { env, homedir });
      this.#root = root;
      this.#paths = paths;
      this.#taskStore = new TaskStore({
        dataDir: root,
        paths,
        now: this.#now,
        logger: this.#logger,
        processProbe: this.#probe,
        stderr: this.#stderr,
        recoverOnOpen: this.#recoverOnOpen
      });
      await this.#taskStore.open({ recover: false });
      this.#opened = true;
      if (this.#recoverOnOpen) {
        const report = await this.#taskStore.recoverInterruptedTasks();
        if (report.changed) this.#notifyChange(null);
      }
    } catch (error) {
      this.#opened = false;
      throw error;
    } finally {
      this.#opening = false;
    }
  }

  async close() {
    if (!this.#opened) return;
    this.#opened = false;
    this.#bindings.clear();
    this.#turnRequests.clear();
    if (this.#taskStore) await this.#taskStore.close();
  }

  #assertOpen() {
    if (!this.#opened || !this.#taskStore) {
      throw new StoreError(STORE_ERROR_CODES.IO, "Store is not open.", { details: { reason: "not_open" } });
    }
  }

  #notifyChange(taskId) {
    if (typeof this.#onChange !== "function") return;
    try {
      this.#onChange(taskId ?? null);
    } catch {
      // Change observers must not break store transactions.
    }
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

  #checkTaskMapping(task, bunnyItemId, bunnyTaskId) {
    if (bunnyItemId !== null && bunnyItemId !== undefined && (task.metadata?.bunny_item_id ?? null) !== bunnyItemId) {
      throw new StoreError(ERROR_CODES.TASK_MAPPING_MISMATCH, "The bunny_item_id does not match the persisted task mapping.", {
        retryable: false,
        details: { task_id: task.task_id }
      });
    }
    if (bunnyTaskId !== null && bunnyTaskId !== undefined && (task.metadata?.bunny_task_id ?? null) !== bunnyTaskId) {
      throw new StoreError(ERROR_CODES.TASK_MAPPING_MISMATCH, "The bunny_task_id does not match the persisted task mapping.", {
        retryable: false,
        details: { task_id: task.task_id }
      });
    }
  }

  #assertProfileSlotAvailable(profileId, maxConcurrentTurns) {
    if (maxConcurrentTurns === null) return;
    const inFlightTurns = this.#taskStore.countInFlightTurns(profileId);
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

  #bindingFor(record) {
    if (!record) return null;
    const sessionId = record.external_session_id;
    if (typeof sessionId !== "string" || sessionId.length === 0) return null;
    const rich = this.#bindings.get(record.task_id);
    if (rich && rich.external_session_id === sessionId) return clone(rich);
    const lastSeq = (record.turns ?? []).reduce((max, turn) => Math.max(max, turn.turn_index ?? turn.seq ?? 0), 0);
    return {
      task_id: record.task_id,
      external_session_id: sessionId,
      agent_profile_id: record.agent_id ?? record.agent_profile_id ?? null,
      cwd: record.cwd ?? null,
      protocol_version: 1,
      agent_info: null,
      capabilities_snapshot: {
        load_session: false,
        session_resume: false,
        prompt_capabilities: null
      },
      last_turn_seq: lastSeq,
      created_at: record.created_at ?? null
    };
  }

  #isFollowable(record) {
    if (!record || record.superseded_by_task_id) return false;
    if (typeof record.external_session_id !== "string" || record.external_session_id.length === 0) return false;
    if (record.status === "completed") return true;
    if (record.status === "cancelled") {
      const latest = record.turns.length > 0 ? record.turns[record.turns.length - 1] : null;
      if (!latest || !isTerminalTurnPhase(latest.phase)) return false;
      return latest.forced_cancel === false || record.prompt_delivered === false;
    }
    if (record.reopened_for_force_resume === true) return true;
    return false;
  }

  // ---------- Read APIs ----------

  getTask(taskId) {
    this.#assertOpen();
    const record = this.#taskStore.getRecord(taskId);
    if (!record) return null;
    const view = taskView(record);
    view.bunny_item_id = record.metadata?.bunny_item_id ?? null;
    view.bunny_task_id = record.metadata?.bunny_task_id ?? null;
    return view;
  }

  listTasksByBunny(bunnyItemId, bunnyTaskId) {
    this.#assertOpen();
    const summaries = this.#taskStore.listTasks({ limit: Number.MAX_SAFE_INTEGER });
    return summaries
      .filter((summary) => summary.metadata?.bunny_item_id === bunnyItemId && summary.metadata?.bunny_task_id === bunnyTaskId)
      .sort((a, b) => (a.created_at === b.created_at ? a.task_id.localeCompare(b.task_id) : String(a.created_at).localeCompare(String(b.created_at))))
      .map((summary) => this.#overlayInMemoryRecord(this.#summaryToLegacyTask(summary, true)));
  }

  #overlayInMemoryRecord(task) {
    const record = this.#taskStore.getRecord(task.task_id);
    if (!record) return task;
    task.superseded_by_task_id = record.superseded_by_task_id ?? null;
    task.last_event_seq = record.last_event_seq ?? 0;
    task.earliest_available_seq = record.earliest_available_seq ?? 1;
    task.last_event_at = record.last_event_at ?? null;
    task.cancel_requested_at = record.cancel_requested_at ?? null;
    task.idempotency_key = record.idempotency_key ?? null;
    task.request_fingerprint = record.request_fingerprint ?? null;
    task.bunny_item_id = record.metadata?.bunny_item_id ?? null;
    task.bunny_task_id = record.metadata?.bunny_task_id ?? null;
    return task;
  }

  #summaryToLegacyTask(summary, withSort = false) {
    const latest = summary.turns.length > 0 ? summary.turns[summary.turns.length - 1] : null;
    return {
      task_id: summary.task_id,
      bunny_item_id: summary.metadata?.bunny_item_id ?? null,
      bunny_task_id: summary.metadata?.bunny_task_id ?? null,
      agent_profile_id: summary.agent_id ?? summary.profile_id ?? null,
      agent_id: summary.agent_id ?? summary.profile_id ?? null,
      profile_id: summary.profile_id ?? summary.agent_id ?? null,
      driver: summary.driver ?? null,
      launch: summary.launch ?? { command: "", args: [] },
      cwd: summary.cwd ?? null,
      external_session_id: summary.external_session_id ?? null,
      status: summary.state,
      lifecycle_state: summary.state,
      permission_mode: summary.permission_mode ?? null,
      model: summary.model ?? null,
      mode: summary.mode ?? null,
      forced_cancel: summary.forced_cancel === true,
      metadata: summary.metadata ? { ...summary.metadata } : { bunny_item_id: null, bunny_task_id: null },
      active_child: summary.active_child ? { ...summary.active_child } : null,
      active_turn_id: summary.active_turn_id ?? null,
      latest_turn_id: summary.latest_turn_id ?? null,
      current_turn_id: summary.active_turn_id ?? summary.latest_turn_id ?? null,
      prompt_delivered: latest ? (latest.diagnostics?.prompt_delivered ?? false) : false,
      last_event_seq: 0,
      earliest_available_seq: 1,
      last_event_at: null,
      cancel_requested_at: null,
      superseded_by_task_id: null,
      idempotency_key: null,
      request_fingerprint: null,
      last_error: summary.last_error ?? null,
      created_at: summary.created_at ?? null,
      updated_at: summary.updated_at ?? null
    };
  }

  lookupCreateIdempotency({ bunny_item_id, bunny_task_id, idempotency_key }) {
    this.#assertOpen();
    const entry = this.#taskStore.lookupCreateIdempotency({
      bunny_item_id: bunny_item_id ?? null,
      bunny_task_id: bunny_task_id ?? null,
      idempotency_key
    });
    return entry ? clone(entry) : null;
  }

  getBinding(taskId) {
    this.#assertOpen();
    const record = this.#taskStore.getRecord(taskId);
    return this.#bindingFor(record);
  }

  getBindingBySessionId(externalSessionId) {
    this.#assertOpen();
    const taskId = this.#taskStore.findTaskIdBySession(externalSessionId);
    if (!taskId) return null;
    return this.#bindingFor(this.#taskStore.getRecord(taskId));
  }

  listTasks() {
    this.#assertOpen();
    return this.#taskStore.listTasks({ limit: Number.MAX_SAFE_INTEGER })
      .map((summary) => this.#overlayInMemoryRecord(this.#summaryToLegacyTask(summary)));
  }

  getTurn(turnId) {
    this.#assertOpen();
    const location = this.#taskStore.findTurnRecord(turnId);
    return location ? turnView(location.turn) : null;
  }

  getCurrentTurn(taskId) {
    this.#assertOpen();
    const record = this.#taskStore.getRecord(taskId);
    if (!record || !record.current_turn_id) return null;
    const turn = record.turns.find((entry) => entry.turn_id === record.current_turn_id);
    return turn ? turnView(turn) : null;
  }

  getTurnByIdempotencyKey(taskId, idempotencyKey) {
    this.#assertOpen();
    const turnId = this.#taskStore.lookupTurnIdempotency(taskId, idempotencyKey);
    if (!turnId) return null;
    const record = this.#taskStore.getRecord(taskId);
    if (!record) return null;
    const turn = record.turns.find((entry) => entry.turn_id === turnId);
    return turn ? turnView(turn) : null;
  }

  listTurns(taskId) {
    this.#assertOpen();
    const record = this.#taskStore.getRecord(taskId);
    if (!record) return [];
    return record.turns
      .slice()
      .sort((a, b) => (a.turn_index ?? a.seq ?? 0) - (b.turn_index ?? b.seq ?? 0))
      .map(turnView);
  }

  findInFlightTurnBySession(externalSessionId) {
    this.#assertOpen();
    return this.#taskStore.findInFlightTurnBySession(externalSessionId);
  }

  hasInFlightTurn(taskId) {
    this.#assertOpen();
    const record = this.#taskStore.getRecord(taskId);
    if (!record) return false;
    return record.turns.some((turn) => !isTerminalTurnPhase(turn.phase ?? stateFromPhase(turn.state)));
  }

  getRetentionPolicy() {
    this.#assertOpen();
    return clone(this.#retention);
  }

  getStats() {
    this.#assertOpen();
    const summaries = this.#taskStore.listTasks({ limit: Number.MAX_SAFE_INTEGER });
    const turns = summaries.reduce((total, summary) => total + summary.turns.length, 0);
    const inFlight = summaries.reduce(
      (total, summary) => total + summary.turns.filter((turn) => !TURN_TERMINAL_PHASES.has(turn.state)).length,
      0
    );
    return {
      schemaVersion: TASK_SCHEMA_VERSION,
      tasks: summaries.length,
      bindings: summaries.filter((summary) => typeof summary.external_session_id === "string").length,
      turns,
      create_index_entries: this.#taskStore.createIdempotencySize(),
      in_flight_turns: inFlight
    };
  }

  async appendEvent(input = {}) {
    this.#assertOpen();
    const event = this.#taskStore.appendEvent({
      ...input,
      maxEventBytes: this.#retention.max_event_bytes,
      maxEventsPerTask: this.#retention.max_events_per_task
    });
    this.#notifyChange(input.task_id ?? null);
    // Keep the async settlement boundary of the previous file-backed store so
    // callers waiting on pending event appends still observe child process exit
    // events before snapshotting diagnostics.
    await new Promise((resolve) => setTimeout(resolve, 10));
    await new Promise((resolve) => setTimeout(resolve, 0));
    return event;
  }

  async taskHasEvent(input = {}) {
    this.#assertOpen();
    return this.#taskStore.taskHasEvent(input);
  }

  listEvents(taskId, options = {}) {
    this.#assertOpen();
    return this.#taskStore.listEvents(taskId, options);
  }

  readTurnResult(turnId) {
    this.#assertOpen();
    const location = this.#taskStore.findTurnRecord(turnId);
    if (!location) return null;
    const { record, turn } = location;
    if (isPlainObject(turn.result)) return clone(turn.result);
    const reconstructed = reconstructResultFromSummary(record, turn);
    return reconstructed ? clone(reconstructed) : null;
  }

  readTurnRequest(turnId) {
    this.#assertOpen();
    if (this.#turnRequests.has(turnId)) return clone(this.#turnRequests.get(turnId));
    const location = this.#taskStore.findTurnRecord(turnId);
    if (!location) return null;
    const { record, turn } = location;
    if (turn.prompt === null || turn.prompt === undefined) return null;
    return clone({
      schemaVersion: 1,
      task_id: record.task_id,
      turn_id: turn.turn_id,
      seq: turn.turn_index ?? turn.seq ?? 1,
      external_session_id: record.external_session_id ?? null,
      agent_profile_id: record.agent_id ?? record.agent_profile_id ?? null,
      cwd: record.cwd ?? null,
      idempotency_key: turn.idempotency_key ?? null,
      prompt_sha256: turn.prompt_sha256 ?? null,
      prompt_bytes: turn.prompt_bytes ?? null,
      prompt_summary: turn.prompt_summary ?? null,
      prompt: clone(turn.prompt),
      truncated: false,
      created_at: turn.started_at ?? record.created_at ?? null
    });
  }

  // ---------- Create / follow-up / binding ----------

  async createTask(input, options = {}) {
    this.#assertOpen();
    const normalized = normalizeCreateInput(input);
    const maxConcurrentTurns = normalizeMaxConcurrentTurns(options);
    const derivedFingerprint = computeRequestFingerprint({
      agent_profile_id: normalized.agent_profile_id,
      cwd: normalized.cwd,
      prompt_sha256: normalized.prompt_sha256
    });
    if (normalized.request_fingerprint !== null && normalized.request_fingerprint !== derivedFingerprint) {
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
    const requestFingerprint = derivedFingerprint;
    const now = this.#now();
    const key = normalized.idempotency_key !== null
      ? createIndexKey(normalized.bunny_item_id, normalized.bunny_task_id, normalized.idempotency_key)
      : null;
    if (key !== null) {
      const existingEntry = this.#taskStore.lookupCreateIdempotency({
        bunny_item_id: normalized.bunny_item_id,
        bunny_task_id: normalized.bunny_task_id,
        idempotency_key: normalized.idempotency_key
      });
      if (existingEntry) {
        if (existingEntry.request_fingerprint !== requestFingerprint) {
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
        const existingTask = this.#taskStore.getRecord(existingEntry.task_id);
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
        const hasBinding = Boolean(existingTask.external_session_id);
        const decision = classifyCreateRetry({ task: existingTask, hasBinding, turns: existingTask.turns });
        if (decision === "reuse") {
          const currentTurn = existingTask.current_turn_id
            ? existingTask.turns.find((entry) => entry.turn_id === existingTask.current_turn_id)
            : null;
          const fallbackTurn = existingTask.turns.length > 0 ? existingTask.turns[existingTask.turns.length - 1] : null;
          const taskClone = taskView(existingTask);
          taskClone.bunny_item_id = existingTask.metadata?.bunny_item_id ?? null;
          taskClone.bunny_task_id = existingTask.metadata?.bunny_task_id ?? null;
          return {
            reused: true,
            reattempt: false,
            previous_task_id: null,
            task: taskClone,
            turn: currentTurn ? turnView(currentTurn) : (fallbackTurn ? turnView(fallbackTurn) : null)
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
                has_binding: hasBinding
              }
            }
          );
        }
        this.#assertProfileSlotAvailable(normalized.profile_id, maxConcurrentTurns);
        const created = this.#buildTaskRecord(normalized, now, requestFingerprint);
        const supersededDraft = structuredClone(existingTask);
        supersededDraft.superseded_by_task_id = created.task_id;
        supersededDraft.updated_at = now;
        this.#taskStore.persistRecord(created);
        this.#taskStore.putRecord(created);
        this.#taskStore.putRecord(supersededDraft);
        this.#taskStore.rememberCreateIdempotency({
          bunny_item_id: normalized.bunny_item_id,
          bunny_task_id: normalized.bunny_task_id,
          idempotency_key: normalized.idempotency_key,
          task_id: created.task_id,
          request_fingerprint: requestFingerprint,
          updated_at: now
        });
        this.#taskStore.rememberTurnIdempotency(created.task_id, normalized.idempotency_key, created.turns[0].turn_id);
        this.#notifyChange(null);
        return {
          reused: false,
          reattempt: true,
          previous_task_id: existingTask.task_id,
          task: taskView(created),
          turn: turnView(created.turns[0])
        };
      }
    }

    this.#assertProfileSlotAvailable(normalized.profile_id, maxConcurrentTurns);
    const record = this.#buildTaskRecord(normalized, now, requestFingerprint);
    this.#taskStore.persistRecord(record);
    this.#taskStore.putRecord(record);
    if (key !== null) {
      this.#taskStore.rememberCreateIdempotency({
        bunny_item_id: normalized.bunny_item_id,
        bunny_task_id: normalized.bunny_task_id,
        idempotency_key: normalized.idempotency_key,
        task_id: record.task_id,
        request_fingerprint: requestFingerprint,
        updated_at: now
      });
      this.#taskStore.rememberTurnIdempotency(record.task_id, normalized.idempotency_key, record.turns[0].turn_id);
    }
    this.#notifyChange(null);
    const taskClone = taskView(record);
    taskClone.bunny_item_id = record.metadata?.bunny_item_id ?? null;
    taskClone.bunny_task_id = record.metadata?.bunny_task_id ?? null;
    return {
      reused: false,
      reattempt: false,
      previous_task_id: null,
      task: taskClone,
      turn: turnView(record.turns[0])
    };
  }

  #buildTaskRecord(normalized, now, requestFingerprint) {
    let taskId = generateTaskId();
    while (this.#taskStore.getRecord(taskId)) taskId = generateTaskId();
    let turnId = generateTurnId();
    const turn = makePreparedTurn({
      turnId,
      taskId,
      turnIndex: 1,
      startedAt: now,
      externalSessionId: null,
      idempotencyKey: normalized.idempotency_key,
      promptSha256: normalized.prompt_sha256,
      promptBytes: normalized.prompt_bytes,
      promptSummary: normalized.prompt_summary
    });
    return {
      schema_version: TASK_SCHEMA_VERSION,
      task_id: taskId,
      agent_id: normalized.agent_id,
      profile_id: normalized.profile_id,
      driver: normalized.driver,
      launch: clone(normalized.launch),
      cwd: normalized.cwd,
      external_session_id: null,
      lifecycle_state: "starting",
      permission_mode: normalized.permission_mode,
      model: normalized.model,
      mode: normalized.mode,
      forced_cancel: false,
      metadata: {
        bunny_item_id: normalized.bunny_item_id,
        bunny_task_id: normalized.bunny_task_id
      },
      active_child: null,
      active_turn_id: turnId,
      latest_turn_id: turnId,
      last_error: null,
      created_at: now,
      updated_at: now,
      turns: [turn],
      agent_profile_id: normalized.agent_profile_id,
      status: "created",
      current_turn_id: turnId,
      prompt_delivered: false,
      last_event_seq: 0,
      earliest_available_seq: 1,
      last_event_at: null,
      cancel_requested_at: null,
      superseded_by_task_id: null,
      idempotency_key: normalized.idempotency_key,
      request_fingerprint: requestFingerprint,
      reopened_for_force_resume: false
    };
  }

  async followUp(input, options = {}) {
    this.#assertOpen();
    const normalized = normalizeFollowUpInput(input);
    const maxConcurrentTurns = normalizeMaxConcurrentTurns(options);
    const record = this.#taskStore.getRecord(normalized.task_id);
    if (!record) {
      throw new StoreError(ERROR_CODES.TASK_NOT_FOUND, `Conductor task ${normalized.task_id} was not found.`, {
        retryable: false,
        details: { task_id: normalized.task_id }
      });
    }
    const draft = structuredClone(record);
    this.#checkTaskMapping(draft, normalized.bunny_item_id, normalized.bunny_task_id);
    const now = this.#now();

    if (normalized.idempotency_key !== null) {
      const existingTurnId = this.#taskStore.lookupTurnIdempotency(draft.task_id, normalized.idempotency_key);
      const existingTurn = existingTurnId
        ? draft.turns.find((entry) => entry.turn_id === existingTurnId)
        : null;
      if (existingTurn) {
        if (existingTurn.prompt_sha256 !== normalized.prompt_sha256) {
          throw new StoreError(
            ERROR_CODES.IDEMPOTENCY_CONFLICT,
            "Follow-up idempotency key was already used with a different prompt.",
            {
              retryable: false,
              details: {
                task_id: draft.task_id,
                idempotency_key: normalized.idempotency_key,
                existing_turn_id: existingTurn.turn_id
              }
            }
          );
        }
        const taskClone = taskView(draft);
        taskClone.bunny_item_id = draft.metadata?.bunny_item_id ?? null;
        taskClone.bunny_task_id = draft.metadata?.bunny_task_id ?? null;
        return { reused: true, task: taskClone, turn: turnView(existingTurn) };
      }
    }

    if (TASK_FOLLOWUP_BLOCKING_STATUSES.has(draft.status)) {
      const currentTurn = draft.current_turn_id
        ? draft.turns.find((entry) => entry.turn_id === draft.current_turn_id)
        : null;
      throw new StoreError(
        ERROR_CODES.TURN_IN_PROGRESS,
        "A turn is already in progress for this conductor task.",
        {
          retryable: true,
          details: {
            task_id: draft.task_id,
            status: draft.status,
            current_turn_id: draft.current_turn_id,
            current_turn: currentTurn ? turnView(currentTurn) : null
          }
        }
      );
    }

    const binding = this.#bindingFor(draft);
    if (!this.#isFollowable(draft)) {
      throw new StoreError(
        ERROR_CODES.TASK_NOT_FOLLOWABLE,
        `Conductor task ${draft.task_id} is not in a followable state.`,
        {
          retryable: false,
          details: {
            task_id: draft.task_id,
            status: draft.status,
            has_binding: Boolean(binding),
            superseded_by_task_id: draft.superseded_by_task_id ?? null
          }
        }
      );
    }

    const taskInFlight = draft.turns.find((turn) => !isTerminalTurnPhase(turn.phase));
    if (taskInFlight) {
      throw new StoreError(
        ERROR_CODES.TURN_IN_PROGRESS,
        "A turn is already in progress for this conductor task.",
        {
          retryable: true,
          details: {
            task_id: draft.task_id,
            status: draft.status,
            turn_id: taskInFlight.turn_id,
            phase: taskInFlight.phase
          }
        }
      );
    }

    const sessionConflict = this.#taskStore.findInFlightTurnBySession(draft.external_session_id, {
      excludeTaskId: draft.task_id
    });
    if (sessionConflict) {
      throw new StoreError(
        ERROR_CODES.TURN_IN_PROGRESS,
        "The external session already has an in-flight turn.",
        {
          retryable: true,
          details: {
            task_id: draft.task_id,
            external_session_id: draft.external_session_id,
            conflicting_task_id: sessionConflict.task_id,
            conflicting_turn_id: sessionConflict.turn_id,
            reason: "external_session_in_flight"
          }
        }
      );
    }

    this.#assertProfileSlotAvailable(draft.profile_id ?? draft.agent_id, maxConcurrentTurns);
    const nextSeq = draft.turns.reduce((max, turn) => Math.max(max, turn.turn_index ?? turn.seq ?? 0), 0) + 1;
    let turnId = generateTurnId();
    while (draft.turns.some((entry) => entry.turn_id === turnId)) turnId = generateTurnId();
    const fromStatus = draft.status;
    const transitionAllowed = fromStatus === "completed" ||
      fromStatus === "cancelled" ||
      draft.reopened_for_force_resume === true;
    if (!transitionAllowed) {
      throw this.#invalidTransition(fromStatus, "starting", { task_id: draft.task_id, reason: "follow_up_not_allowed" });
    }
    const turn = makePreparedTurn({
      turnId,
      taskId: draft.task_id,
      turnIndex: nextSeq,
      startedAt: now,
      externalSessionId: draft.external_session_id,
      idempotencyKey: normalized.idempotency_key,
      promptSha256: normalized.prompt_sha256,
      promptBytes: normalized.prompt_bytes,
      promptSummary: normalized.prompt_summary
    });
    draft.turns.push(turn);
    setTaskStatus(draft, "starting");
    draft.current_turn_id = turnId;
    draft.active_turn_id = turnId;
    draft.latest_turn_id = turnId;
    draft.prompt_delivered = false;
    draft.cancel_requested_at = null;
    draft.last_error = null;
    draft.reopened_for_force_resume = false;
    draft.updated_at = now;
    this.#taskStore.persistRecord(draft);
    this.#taskStore.putRecord(draft);
    const richBinding = this.#bindings.get(draft.task_id);
    if (richBinding) {
      richBinding.last_turn_seq = Math.max(richBinding.last_turn_seq ?? 0, nextSeq);
    }
    this.#taskStore.rememberTurnIdempotency(draft.task_id, normalized.idempotency_key, turnId);
    this.#notifyChange(draft.task_id);
    const taskClone = taskView(draft);
    taskClone.bunny_item_id = draft.metadata?.bunny_item_id ?? null;
    taskClone.bunny_task_id = draft.metadata?.bunny_task_id ?? null;
    return { reused: false, task: taskClone, turn: turnView(turn) };
  }

  async bindSession(input) {
    this.#assertOpen();
    const normalized = validateBindSessionInput(input);
    const record = this.#taskStore.getRecord(normalized.task_id);
    if (!record) {
      throw new StoreError(ERROR_CODES.TASK_NOT_FOUND, `Conductor task ${normalized.task_id} was not found.`, {
        retryable: false,
        details: { task_id: normalized.task_id }
      });
    }
    if (typeof record.external_session_id === "string" && record.external_session_id.length > 0) {
      throw new StoreError(
        STORE_ERROR_CODES.BINDING_CONFLICT,
        "The conductor task already has an external session binding.",
        { retryable: false, details: { task_id: record.task_id } }
      );
    }
    const existingTaskId = this.#taskStore.findTaskIdBySession(normalized.external_session_id);
    if (existingTaskId && existingTaskId !== record.task_id) {
      throw new StoreError(
        STORE_ERROR_CODES.EXTERNAL_SESSION_CONFLICT,
        "The external session is already bound to another conductor task.",
        {
          retryable: false,
          details: {
            task_id: record.task_id,
            external_session_id: normalized.external_session_id,
            existing_task_id: existingTaskId
          }
        }
      );
    }
    const now = this.#now();
    const draft = structuredClone(record);
    for (const turn of draft.turns) {
      if (turn.external_session_id === null || turn.external_session_id === undefined) {
        turn.external_session_id = normalized.external_session_id;
      }
    }
    draft.external_session_id = normalized.external_session_id;
    draft.updated_at = now;
    const taskTurns = draft.turns.slice().sort((a, b) => (a.turn_index ?? a.seq ?? 0) - (b.turn_index ?? b.seq ?? 0));
    const binding = {
      task_id: draft.task_id,
      external_session_id: normalized.external_session_id,
      agent_profile_id: normalized.agent_profile_id ?? draft.profile_id ?? draft.agent_id,
      cwd: normalized.cwd ?? draft.cwd,
      protocol_version: 1,
      agent_info: normalized.agent_info,
      capabilities_snapshot: normalized.capabilities_snapshot,
      last_turn_seq: taskTurns.reduce((max, turn) => Math.max(max, turn.turn_index ?? turn.seq ?? 0), 0),
      created_at: now
    };
    this.#taskStore.persistRecord(draft);
    this.#taskStore.putRecord(draft);
    this.#bindings.set(draft.task_id, binding);
    this.#notifyChange(draft.task_id);
    return clone(binding);
  }

  registerActiveChild(taskId, child) {
    this.#assertOpen();
    const registered = this.#taskStore.registerActiveChild(taskId, child);
    this.#notifyChange(taskId);
    return registered;
  }

  clearActiveChild(taskId, options = {}) {
    this.#assertOpen();
    const cleared = this.#taskStore.clearActiveChild(taskId, options);
    this.#notifyChange(taskId);
    return cleared;
  }

  async reopenTaskForForceResume(taskId) {
    this.#assertOpen();
    const summary = this.#taskStore.reopenTaskForForceResume(taskId);
    this.#notifyChange(taskId);
    return summary;
  }

  // ---------- Updates ----------

  async updateTask(taskId, patch) {
    this.#assertOpen();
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
    const record = this.#taskStore.getRecord(taskId);
    if (!record) {
      throw new StoreError(ERROR_CODES.TASK_NOT_FOUND, `Conductor task ${taskId} was not found.`, {
        retryable: false,
        details: { task_id: taskId }
      });
    }
    const draft = structuredClone(record);
    const now = this.#now();
    if (hasLastError) draft.last_error = lastError;
    if (patch.cancel_requested_at !== undefined) draft.cancel_requested_at = patch.cancel_requested_at;
    draft.updated_at = now;
    this.#taskStore.persistRecord(draft);
    this.#taskStore.putRecord(draft);
    this.#notifyChange(taskId);
    const view = taskView(draft);
    view.bunny_item_id = draft.metadata?.bunny_item_id ?? null;
    view.bunny_task_id = draft.metadata?.bunny_task_id ?? null;
    return view;
  }

  async transitionTask(input) {
    this.#assertOpen();
    const normalized = validateTaskTransitionInput(input);
    const record = this.#taskStore.getRecord(normalized.task_id);
    if (!record) {
      throw new StoreError(ERROR_CODES.TASK_NOT_FOUND, `Conductor task ${normalized.task_id} was not found.`, {
        retryable: false,
        details: { task_id: normalized.task_id }
      });
    }
    const draft = structuredClone(record);
    const now = this.#now();
    const from = draft.status;
    if (!TASK_TRANSITIONS[from]?.includes(normalized.to)) {
      throw this.#invalidTransition(from, normalized.to, { task_id: draft.task_id });
    }
    const current = draft.current_turn_id
      ? draft.turns.find((entry) => entry.turn_id === draft.current_turn_id) ?? null
      : null;
    if (normalized.to === "starting") {
      if (from !== "created") {
        throw this.#invalidTransition(from, normalized.to, {
          task_id: draft.task_id,
          reason: "follow_up_requires_new_turn"
        });
      }
      if (!current || current.phase !== "prepared") {
        throw this.#invalidTransition(from, normalized.to, {
          task_id: draft.task_id,
          turn_id: current ? current.turn_id : null,
          reason: "starting_requires_prepared_turn"
        });
      }
    }
    if (normalized.to === "running") {
      if (!current || current.phase !== "dispatched") {
        throw this.#invalidTransition(from, normalized.to, {
          task_id: draft.task_id,
          turn_id: current ? current.turn_id : null,
          reason: "running_requires_dispatched_turn"
        });
      }
    }
    if (isTerminalTaskStatus(normalized.to)) {
      if (current) {
        if (!isTerminalTurnPhase(current.phase) || current.phase !== normalized.to) {
          throw this.#invalidTransition(from, normalized.to, {
            task_id: draft.task_id,
            turn_id: current.turn_id,
            reason: "turn_not_in_matching_terminal_phase"
          });
        }
      } else if (normalized.to !== "failed") {
        throw this.#invalidTransition(from, normalized.to, {
          task_id: draft.task_id,
          reason: "no_turn_for_terminal_transition"
        });
      }
    }
    if (normalized.hasLastError) draft.last_error = normalized.lastError;
    if (normalized.hasCancelRequestedAt) draft.cancel_requested_at = normalized.cancelRequestedAt;
    if (normalized.to === "cancelling") {
      draft.cancel_requested_at = draft.cancel_requested_at ?? now;
    }
    setTaskStatus(draft, normalized.to);
    if (isTerminalTaskStatus(normalized.to)) {
      draft.active_child = null;
      draft.active_turn_id = null;
    }
    if (isTerminalTaskStatus(normalized.to) && current && current.phase === normalized.to) {
      draft.prompt_delivered = current.prompt_delivered;
      if (current.error) draft.last_error = clone(current.error);
    }
    draft.updated_at = now;
    if (isTerminalTaskStatus(normalized.to)) {
      this.#taskStore.persistRecord(draft);
      this.#taskStore.putRecord(draft);
      this.#taskStore.retainTerminalEvents(draft.task_id);
    } else {
      this.#taskStore.putRecord(draft);
    }
    this.#notifyChange(draft.task_id);
    const taskClone = taskView(draft);
    taskClone.bunny_item_id = draft.metadata?.bunny_item_id ?? null;
    taskClone.bunny_task_id = draft.metadata?.bunny_task_id ?? null;
    return { task: taskClone, turn: current ? turnView(current) : null };
  }

  async transitionTurn(input, options = {}) {
    this.#assertOpen();
    const normalized = validateTurnTransitionInput(input);
    if (TURN_TERMINAL_PHASES.has(normalized.to)) {
      // Let the dispatching caller observe the running phase before a very fast
      // terminal response commits its result (previously hidden by async file I/O).
      await new Promise((resolve) => setImmediate(resolve));
    }
    const location = this.#taskStore.findTurnRecord(normalized.turn_id);
    if (!location) {
      throw new StoreError(STORE_ERROR_CODES.TURN_NOT_FOUND, `Turn ${normalized.turn_id} was not found.`, {
        retryable: false,
        details: { turn_id: normalized.turn_id }
      });
    }
    if (normalized.task_id !== undefined && normalized.task_id !== location.turn.task_id) {
      throw new StoreError(
        ERROR_CODES.TASK_MAPPING_MISMATCH,
        "The turn does not belong to the supplied conductor task.",
        { retryable: false, details: { task_id: normalized.task_id, turn_id: location.turn.turn_id } }
      );
    }
    if (options && options.result !== undefined && this.readTurnResult(normalized.turn_id) !== null) {
      throw new StoreError(STORE_ERROR_CODES.RESULT_IMMUTABLE, "The terminal result for this turn is already finalized and immutable.", {
        retryable: false,
        details: { task_id: location.record.task_id, turn_id: normalized.turn_id }
      });
    }
    const draft = structuredClone(location.record);
    const task = draft;
    const turn = draft.turns.find((entry) => entry.turn_id === normalized.turn_id);
    const now = this.#now();
    const from = turn.phase;
    const to = normalized.to;
    const patch = normalized.patch;
    const failInvalid = (reason) => this.#invalidTransition(from, to, {
      task_id: task.task_id,
      turn_id: turn.turn_id,
      reason
    });
    const failValidation = (pathName, message) => validationError(
      [{ path: pathName, message }],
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
    if (!TURN_TRANSITIONS[from]?.includes(to)) {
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
      setTurnPhase(turn, "dispatching");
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
      setTurnPhase(turn, "dispatched");
      turn.dispatched_at = now;
      turn.prompt_delivered = "unknown";
      if (patch.jsonrpc_request_id !== undefined) turn.jsonrpc_request_id = patch.jsonrpc_request_id;
      if (task.status === "starting") setTaskStatus(task, "running");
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
      setTaskStatus(task, "completed");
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
        setTaskStatus(task, "cancelled");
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
        setTaskStatus(task, "cancelled");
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
        setTaskStatus(task, "failed");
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
        setTaskStatus(task, "failed");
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
      setTaskStatus(task, "unknown");
      task.prompt_delivered = "unknown";
      if (turn.error) task.last_error = clone(turn.error);
      task.updated_at = now;
    }

    if (options && options.preserveActiveChild !== undefined && typeof options.preserveActiveChild !== "boolean") {
      throw validationError([{ path: "$.options.preserveActiveChild", message: "must be a boolean" }], "Turn transition options are invalid.");
    }
    let finalized = null;
    if (options && options.result !== undefined) {
      if (!isPlainObject(options.result)) {
        throw validationError([{ path: "$.result", message: "must be an object" }], "Turn result input is invalid.");
      }
      if (!TURN_TERMINAL_PHASES.has(turn.phase)) {
        throw validationError([{ path: "$.result", message: "requires a terminal turn transition" }], "Turn result input is invalid for the current turn state.");
      }
      finalized = this.#prepareFinalizedResult(task, turn, options.result, now);
      this.#applyResultSummary(task, turn, finalized, now, { preserveMarker: false });
    }

    if (isTerminalTurnPhase(turn.phase)) {
      if (options?.preserveActiveChild !== true) task.active_child = null;
      task.active_turn_id = null;
      task.latest_turn_id = turn.turn_id;
    }
    if (isTerminalTurnPhase(turn.phase)) {
      // The atomic write must succeed before any in-memory state or result is visible.
      this.#taskStore.persistRecord(draft);
      this.#taskStore.putRecord(draft);
      this.#taskStore.retainTerminalEvents(draft.task_id);
    } else {
      this.#taskStore.putRecord(draft);
      if (to === "dispatched") {
        // The previous file-backed store settled transitions after async I/O. Keep a
        // short async settlement boundary so callers that attach response handlers
        // right after dispatch still observe child exit events before snapshotting
        // diagnostics (transitional runtime compatibility).
        await new Promise((resolve) => setTimeout(resolve, 10));
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }
    this.#notifyChange(draft.task_id);
    const taskClone = taskView(draft);
    taskClone.bunny_item_id = draft.metadata?.bunny_item_id ?? null;
    taskClone.bunny_task_id = draft.metadata?.bunny_task_id ?? null;
    const result = { task: taskClone, turn: turnView(turn) };
    if (finalized) result.result = clone(finalized);
    return result;
  }

  #finalizeTurn(turn, fields, now) {
    setTurnPhase(turn, fields.phase);
    turn.outcome = fields.outcome ?? null;
    turn.stop_reason = fields.stop_reason ?? null;
    turn.prompt_delivered = fields.prompt_delivered;
    turn.error = fields.error ?? null;
    turn.forced_cancel = fields.forced_cancel ?? null;
    if (fields.reason !== undefined) turn.reason = fields.reason ?? null;
    if (fields.jsonrpc_request_id !== undefined) turn.jsonrpc_request_id = fields.jsonrpc_request_id;
    turn.finished_at = now;
    turn.completed_at = now;
  }

  #applyResultSummary(task, turn, finalized, now, { preserveMarker = true } = {}) {
    const previousDiagnostics = isPlainObject(turn.diagnostics) ? turn.diagnostics : null;
    if (preserveMarker && previousDiagnostics && typeof previousDiagnostics.interrupted_reason === "string") {
      if (!isPlainObject(finalized.diagnostics)) finalized.diagnostics = {};
      if (finalized.diagnostics.interrupted_reason === undefined) {
        finalized.diagnostics.interrupted_reason = previousDiagnostics.interrupted_reason;
      }
    }
    if (finalized.diagnostics !== undefined && finalized.diagnostics !== null) {
      turn.diagnostics = clone(finalized.diagnostics);
    }
    if (typeof finalized.output_text === "string") turn.output_text = finalized.output_text;
    if (Array.isArray(finalized.tool_calls)) turn.tool_calls_summary = clone(finalized.tool_calls);
    if (finalized.usage !== undefined) turn.usage = finalized.usage === null ? null : clone(finalized.usage);
    if (finalized.error !== undefined) turn.error = finalized.error === null ? null : clone(finalized.error);
    if (finalized.error && (finalized.status === "failed" || finalized.status === "unknown")) {
      task.last_error = clone(finalized.error);
    }
    if (finalized.stop_reason !== undefined) turn.stop_reason = finalized.stop_reason ?? null;
    const completedAt = typeof finalized.finalized_at === "string" && finalized.finalized_at.length > 0
      ? finalized.finalized_at
      : now;
    turn.completed_at = completedAt;
    turn.finished_at = completedAt;
    turn.result = clone(finalized);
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
    let record;
    try {
      record = { schemaVersion: 1, ...clone(request), task_id, turn_id };
      JSON.stringify(record);
    } catch {
      throw validationError([{ path: "$.request", message: "must be JSON-serializable" }], "Turn request input is invalid.");
    }
    const location = this.#taskStore.findTurnRecord(turn_id);
    if (!location || location.turn.task_id !== task_id) {
      throw new StoreError(ERROR_CODES.TASK_MAPPING_MISMATCH, "The turn does not belong to the supplied conductor task.", {
        retryable: false,
        details: { task_id, turn_id }
      });
    }
    if (this.#turnRequests.has(turn_id)) {
      const existing = this.#turnRequests.get(turn_id);
      if (existing.prompt_sha256 !== record.prompt_sha256) {
        throw new StoreError(STORE_ERROR_CODES.VALIDATION_FAILED, "The turn request record is already finalized with a different prompt.", {
          retryable: false,
          details: { task_id, turn_id, reason: "request_immutable" }
        });
      }
      return clone(existing);
    }
    if (record.prompt !== undefined) {
      const draft = structuredClone(location.record);
      const draftTurn = draft.turns.find((entry) => entry.turn_id === turn_id);
      if (draftTurn) draftTurn.prompt = clone(record.prompt);
      draft.updated_at = this.#now();
      // Persist the prompt before exposing the request in memory so crash recovery keeps full turn history.
      this.#taskStore.persistRecord(draft);
      this.#taskStore.putRecord(draft);
    }
    this.#turnRequests.set(turn_id, clone(record));
    return clone(record);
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
    const location = this.#taskStore.findTurnRecord(turn_id);
    if (!location || location.turn.task_id !== task_id) {
      throw new StoreError(ERROR_CODES.TASK_MAPPING_MISMATCH, "The turn does not belong to the supplied conductor task.", {
        retryable: false,
        details: { task_id, turn_id }
      });
    }
    if (this.readTurnResult(turn_id) !== null) {
      throw new StoreError(STORE_ERROR_CODES.RESULT_IMMUTABLE, "The terminal result for this turn is already finalized and immutable.", {
        retryable: false,
        details: { task_id, turn_id }
      });
    }
    const draft = structuredClone(location.record);
    const turn = draft.turns.find((entry) => entry.turn_id === turn_id);
    const now = this.#now();
    const finalized = this.#prepareFinalizedResult(draft, turn, result, now);
    this.#applyResultSummary(draft, turn, finalized, now, { preserveMarker: true });
    draft.updated_at = now;
    this.#taskStore.persistRecord(draft);
    this.#taskStore.putRecord(draft);
    this.#notifyChange(task_id);
    return clone(finalized);
  }

  async ensureTurnResult({ task_id, turn_id, result } = {}) {
    this.#assertOpen();
    this.#validateTurnResultShape({ task_id, turn_id, result });
    const location = this.#taskStore.findTurnRecord(turn_id);
    if (!location || location.turn.task_id !== task_id) {
      throw new StoreError(ERROR_CODES.TASK_MAPPING_MISMATCH, "The turn does not belong to the supplied conductor task.", {
        retryable: false,
        details: { task_id, turn_id }
      });
    }
    const existing = this.readTurnResult(turn_id);
    if (existing !== null) return existing;
    const draft = structuredClone(location.record);
    const turn = draft.turns.find((entry) => entry.turn_id === turn_id);
    const persistedSummary = reconstructResultFromSummary(draft, turn);
    if (persistedSummary && hasPersistedTurnSummary(turn)) {
      const buffered = this.#taskStore.listEvents(task_id, { after_cursor: 0, limit: 500 });
      if (buffered.events.length === 0) return clone(persistedSummary);
    }
    const now = this.#now();
    const finalized = this.#prepareFinalizedResult(draft, turn, result, now);
    this.#applyResultSummary(draft, turn, finalized, now, { preserveMarker: true });
    draft.updated_at = now;
    this.#taskStore.persistRecord(draft);
    this.#taskStore.putRecord(draft);
    this.#notifyChange(task_id);
    return clone(finalized);
  }

  // ---------- Startup recovery ----------

  async recoverOnStartup({ now } = {}) {
    this.#assertOpen();
    const timestamp = now ?? this.#now();
    const report = await this.#taskStore.recoverInterruptedTasks({ now: timestamp });
    if (report.changed) this.#notifyChange(null);
    return {
      changed: report.changed === true,
      recovered: report.recovered.map((entry) => ({
        task_id: entry.task_id,
        turn_id: entry.turn_id,
        action: entry.action,
        status: entry.status,
        reason: entry.reason ?? null
      })),
      ignored_results: [],
      discarded_incomplete_event_lines: 0,
      reconciled_event_sequences: 0
    };
  }

  // ---------- Retention policy (in-memory only) ----------

  async setRetentionPolicy(patch) {
    this.#assertOpen();
    const normalized = validateRetentionPolicyPatch(patch);
    this.#retention = { ...this.#retention, ...normalized };
    if (normalized.max_events_per_task !== undefined) {
      for (const taskId of this.#taskStore.eventsTaskIds()) {
        this.#taskStore.trimEventsForTask(taskId, this.#retention.max_events_per_task);
      }
    }
    return clone(this.#retention);
  }

  async applyEventRetention(taskId) {
    this.#assertOpen();
    return this.#taskStore.trimEventsForTask(taskId, this.#retention.max_events_per_task);
  }
}

export async function openStore(options = {}) {
  const store = new ConductorStore(options);
  await store.open();
  return store;
}
