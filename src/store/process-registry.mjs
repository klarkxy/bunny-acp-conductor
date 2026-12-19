import fsp from "node:fs/promises";
import { atomicWriteFile } from "./fs-utils.mjs";

const REGISTRY_SCHEMA_VERSION = 1;

function cloneRecord(record) {
  return record ? { ...record } : null;
}

function normalizeRecord(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (typeof raw.task_id !== "string" || raw.task_id.length === 0) return null;
  if (!Number.isInteger(raw.pid) || raw.pid <= 0) return null;
  if (raw.started_at !== null && raw.started_at !== undefined && (typeof raw.started_at !== "string" || !Number.isFinite(Date.parse(raw.started_at)))) {
    return null;
  }
  return {
    task_id: raw.task_id,
    pid: raw.pid,
    profile_id: typeof raw.profile_id === "string" ? raw.profile_id : null,
    started_at: typeof raw.started_at === "string" ? raw.started_at : null,
    recorded_at: typeof raw.recorded_at === "string" && Number.isFinite(Date.parse(raw.recorded_at))
      ? raw.recorded_at
      : new Date().toISOString()
  };
}

export class ProcessRegistry {
  #filePath;
  #now;
  #logger;
  #records = new Map();
  #loaded = false;
  #queue = Promise.resolve();

  constructor({ filePath, now = () => new Date().toISOString(), logger = null } = {}) {
    if (typeof filePath !== "string" || filePath.length === 0) {
      throw new TypeError("ProcessRegistry requires a filePath");
    }
    this.#filePath = filePath;
    this.#now = typeof now === "function" ? now : () => new Date().toISOString();
    this.#logger = logger;
  }

  get filePath() {
    return this.#filePath;
  }

  async list() {
    return this.#enqueue(async () => {
      await this.#load();
      return [...this.#records.values()].map(cloneRecord);
    });
  }

  async record({ task_id, pid, profile_id = null } = {}) {
    return this.#enqueue(async () => {
      await this.#load();
      const normalized = normalizeRecord({
        task_id,
        pid,
        profile_id,
        started_at: null,
        recorded_at: this.#now()
      });
      if (!normalized) return null;
      this.#records.set(normalized.task_id, normalized);
      await this.#persist();
      return cloneRecord(normalized);
    });
  }

  async setStartedAt(taskId, pid, startedAt) {
    return this.#enqueue(async () => {
      await this.#load();
      const current = this.#records.get(taskId);
      if (!current || current.pid !== pid) return null;
      const normalized = normalizeRecord({ ...current, started_at: startedAt });
      if (!normalized) return null;
      this.#records.set(taskId, normalized);
      await this.#persist();
      return cloneRecord(normalized);
    });
  }

  async remove(taskId, { pid = null } = {}) {
    return this.#enqueue(async () => {
      await this.#load();
      const current = this.#records.get(taskId);
      if (!current) return false;
      if (pid !== null && current.pid !== pid) return false;
      this.#records.delete(taskId);
      await this.#persist();
      return true;
    });
  }

  async removeIfPid(taskId, pid) {
    return this.remove(taskId, { pid });
  }

  #enqueue(task) {
    const run = this.#queue.then(task, task);
    this.#queue = run.catch(() => {});
    return run;
  }

  async #load() {
    if (this.#loaded) return;
    this.#loaded = true;
    let rawText = null;
    try {
      rawText = await fsp.readFile(this.#filePath, "utf8");
    } catch (error) {
      if (error && error.code === "ENOENT") return;
      this.#logWarn("process_registry_read_failed");
      return;
    }
    try {
      const parsed = JSON.parse(rawText);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      const processes = parsed.processes;
      if (processes && typeof processes === "object" && !Array.isArray(processes)) {
        for (const raw of Object.values(processes)) {
          const normalized = normalizeRecord(raw);
          if (normalized) this.#records.set(normalized.task_id, normalized);
        }
      }
    } catch {
      this.#logWarn("process_registry_corrupt");
    }
  }

  async #persist() {
    const processes = {};
    for (const [taskId, record] of this.#records) {
      processes[taskId] = cloneRecord(record);
    }
    const document = {
      schemaVersion: REGISTRY_SCHEMA_VERSION,
      updated_at: this.#now(),
      processes
    };
    try {
      await atomicWriteFile(this.#filePath, `${JSON.stringify(document, null, 2)}\n`);
      return true;
    } catch {
      this.#logWarn("process_registry_write_failed");
      return false;
    }
  }

  #logWarn(event) {
    if (this.#logger && typeof this.#logger.warn === "function") {
      this.#logger.warn(event, { count: 1 });
    }
  }
}
