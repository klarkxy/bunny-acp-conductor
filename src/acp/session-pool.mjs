// Reuse eligibility & idle session pool adapted from:
// - openclaw/acpx @ efc2088abc49b0cb4fb867b4df9707b5ce90f72e:
//   src/runtime/engine/reuse-policy.ts (shouldReuseExistingRecord),
//   src/acp/client.ts (hasReusableSession),
//   src/runtime/engine/manager.ts (readRetainedSessionOwner, retainPersistentSessionOwnerAfterTurn)
//   Copyright (c) 2025 OpenClaw Team (MIT License, see THIRD_PARTY_NOTICES.md)
// - Fei-Craft/Agent-Bridge @ 50f154f21fb7df37aaf65dfa0883a8b771e91911:
//   src/agent_bridge/registry.py (_cancel_idle, _schedule_idle)
//   Copyright (c) 2026 Fei2411 (MIT License, see THIRD_PARTY_NOTICES.md)

import path from "node:path";
import { DEFAULT_MAX_IDLE_ACP_CONNECTIONS } from "../limits.mjs";

function stableSerialize(value) {
  if (value === null || value === undefined) return "null";
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableSerialize(item)).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableSerialize(value[key])}`).join(",")}}`;
}

export function computeMcpServersSignature(mcpServers) {
  if (!Array.isArray(mcpServers) || mcpServers.length === 0) return "[]";
  return stableSerialize(mcpServers);
}

function sameWorkspacePath(left, right, platform = process.platform) {
  if (typeof left !== "string" || typeof right !== "string" || left.length === 0 || right.length === 0) {
    return false;
  }
  const normalizedLeft = path.resolve(left);
  const normalizedRight = path.resolve(right);
  return platform === "win32"
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight;
}

// Adapted from openclaw/acpx@efc2088a src/runtime/engine/reuse-policy.ts:4-38
// (shouldReuseExistingRecord) & src/acp/client.ts:632-644 (hasReusableSession).
export function evaluateAcpReuseEligibility(entry, request) {
  if (!request || typeof request !== "object") {
    return { reusable: false, reason: "invalid_request" };
  }
  if (!(Number.isInteger(request.idleUnloadMs) && request.idleUnloadMs > 0)) {
    return { reusable: false, reason: "reuse_disabled" };
  }
  if (request.driverName !== "acp") {
    return { reusable: false, reason: "non_acp_driver" };
  }
  if (!entry || entry.unloading === true) {
    return { reusable: false, reason: "no_idle_connection" };
  }
  if (typeof request.ownerInstanceId !== "string" || request.ownerInstanceId.length === 0 ||
      entry.ownerInstanceId !== request.ownerInstanceId) {
    return { reusable: false, reason: "owner_mismatch" };
  }
  if (typeof request.taskId !== "string" || entry.taskId !== request.taskId) {
    return { reusable: false, reason: "task_mismatch" };
  }
  if (typeof request.externalSessionId !== "string" || request.externalSessionId.length === 0 ||
      entry.externalSessionId !== request.externalSessionId) {
    return { reusable: false, reason: "session_mismatch" };
  }
  if (!sameWorkspacePath(entry.cwd, request.cwd, request.platform ?? process.platform)) {
    return { reusable: false, reason: "cwd_mismatch" };
  }
  if (typeof request.launchSignature !== "string" || request.launchSignature.length === 0 ||
      entry.launchSignature !== request.launchSignature) {
    return { reusable: false, reason: "launch_signature_changed" };
  }
  if (entry.permissionMode !== request.permissionMode) {
    return { reusable: false, reason: "permission_mode_changed" };
  }
  const requestedMcp = request.mcpServersSignature ?? computeMcpServersSignature(request.mcpServers);
  if (entry.mcpServersSignature !== requestedMcp) {
    return { reusable: false, reason: "mcp_servers_changed" };
  }
  if (!entry.driver || typeof entry.driver.hasReusableSession !== "function" ||
      entry.driver.hasReusableSession(request.externalSessionId) !== true) {
    return { reusable: false, reason: "connection_unhealthy" };
  }
  return { reusable: true, reason: null };
}

function defaultClock() {
  return {
    now: () => Date.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle)
  };
}

function raceCloseBounded(promise, timeoutMs) {
  if (!(timeoutMs > 0)) return Promise.resolve(promise).catch(() => null);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    Promise.resolve(promise).then(finish, () => finish(null));
  });
}

// Adapted from openclaw/acpx@efc2088a src/runtime/engine/manager.ts:673-695,765-793
// and Fei-Craft/Agent-Bridge@50f154f2 src/agent_bridge/registry.py:1315-1356.
export class AcpIdleSessionPool {
  #entries = new Map();
  #taskOps = new Map();
  #pendingBackground = new Set();
  #generation = 0;
  #maxIdleConnections;
  #clock;
  #onUnload;
  #logger;
  #closed = false;

  constructor({
    maxIdleConnections = DEFAULT_MAX_IDLE_ACP_CONNECTIONS,
    clock = null,
    onUnload = null,
    logger = null
  } = {}) {
    this.#maxIdleConnections = Number.isInteger(maxIdleConnections) && maxIdleConnections >= 0
      ? maxIdleConnections
      : DEFAULT_MAX_IDLE_ACP_CONNECTIONS;
    this.#clock = clock ?? defaultClock();
    this.#onUnload = typeof onUnload === "function" ? onUnload : null;
    this.#logger = logger;
  }

  get maxIdleConnections() {
    return this.#maxIdleConnections;
  }

  get size() {
    return this.#entries.size;
  }

  has(taskId) {
    return this.#entries.has(taskId);
  }

  updateChildProcessStartedAt(taskId, pid, processStartedAt) {
    const entry = this.#entries.get(taskId);
    if (!entry || entry.childPid !== pid || typeof processStartedAt !== "string") return false;
    entry.childProcessStartedAt = processStartedAt;
    return true;
  }

  snapshot(taskId) {
    const entry = this.#entries.get(taskId);
    if (!entry) return null;
    return {
      taskId: entry.taskId,
      generation: entry.generation,
      externalSessionId: entry.externalSessionId,
      ownerInstanceId: entry.ownerInstanceId,
      cwd: entry.cwd,
      launchSignature: entry.launchSignature,
      permissionMode: entry.permissionMode,
      childPid: entry.childPid,
      idleUnloadMs: entry.idleUnloadMs,
      retainedAt: entry.retainedAt
    };
  }

  #withTaskOp(taskId, fn) {
    const previous = this.#taskOps.get(taskId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(fn);
    const tracked = next.finally(() => {
      if (this.#taskOps.get(taskId) === tracked) {
        this.#taskOps.delete(taskId);
      }
    });
    this.#taskOps.set(taskId, tracked);
    return next;
  }

  #trackBackground(promise) {
    const tracked = Promise.resolve(promise)
      .catch((error) => {
        this.#logger?.warn?.("acp_idle_pool_background_error", {
          error_code: typeof error?.code === "string" ? error.code : null,
          count: 1
        });
      })
      .finally(() => {
        this.#pendingBackground.delete(tracked);
      });
    this.#pendingBackground.add(tracked);
    return tracked;
  }

  #cancelIdleTimer(entry) {
    if (!entry || entry.timer === null) return;
    try {
      this.#clock.clearTimeout(entry.timer);
    } catch {
      // Timer cancellation is best effort.
    }
    entry.timer = null;
  }

  #scheduleIdleTimer(entry) {
    this.#cancelIdleTimer(entry);
    if (this.#closed || entry.unloading || !(entry.idleUnloadMs > 0)) return;
    const expectedGeneration = entry.generation;
    const taskId = entry.taskId;
    const handle = this.#clock.setTimeout(() => {
      entry.timer = null;
      this.#trackBackground(this.unload(taskId, {
        generation: expectedGeneration,
        reason: "idle_timeout"
      }));
    }, entry.idleUnloadMs);
    if (handle && typeof handle.unref === "function") handle.unref();
    entry.timer = handle;
  }

  async #closeDriverQuietly(driver, timeoutMs = 1500) {
    if (!driver || typeof driver.close !== "function") return { exitConfirmed: true };
    try {
      const outcome = await raceCloseBounded(driver.close(), timeoutMs);
      return { exitConfirmed: outcome?.exitConfirmed === true };
    } catch {
      // Idle driver close is best effort; treat thrown close as unconfirmed.
      return { exitConfirmed: false };
    }
  }

  // Adapted from openclaw/acpx@efc2088a retainPersistentSessionOwnerAfterTurn.
  retain({
    taskId,
    driver,
    ownerInstanceId,
    externalSessionId,
    cwd,
    launchSignature,
    permissionMode,
    mcpServersSignature = "[]",
    idleUnloadMs,
    childInfo = null
  }) {
    if (this.#closed || this.#maxIdleConnections <= 0 || !(Number.isInteger(idleUnloadMs) && idleUnloadMs > 0) ||
        !driver || typeof driver.hasReusableSession !== "function" ||
        driver.hasReusableSession(externalSessionId) !== true) {
      this.#trackBackground(this.#closeDriverQuietly(driver));
      return null;
    }

    const existing = this.#entries.get(taskId);
    if (existing) {
      this.#cancelIdleTimer(existing);
      existing.unloading = true;
      this.#entries.delete(taskId);
      if (existing.driver !== driver) {
        this.#trackBackground(this.#closeDriverQuietly(existing.driver));
      }
    }

    this.#generation += 1;
    const generation = this.#generation;
    const entry = {
      taskId,
      generation,
      driver,
      ownerInstanceId,
      externalSessionId,
      cwd,
      launchSignature,
      permissionMode,
      mcpServersSignature,
      idleUnloadMs,
      childPid: Number.isInteger(childInfo?.pid) ? childInfo.pid : (driver.pid ?? null),
      childCommand: typeof childInfo?.command === "string" ? childInfo.command : (driver.childInfo?.command ?? null),
      childStartedAt: typeof childInfo?.startedAt === "string" ? childInfo.startedAt : (driver.childInfo?.startedAt ?? null),
      childProcessStartedAt: typeof childInfo?.processStartedAt === "string" ? childInfo.processStartedAt : null,
      retainedAt: this.#clock.now(),
      timer: null,
      unloading: false
    };

    // Enforce bounded idle connection cap (oldest-idle-first eviction).
    while (this.#entries.size >= this.#maxIdleConnections) {
      const oldestKey = this.#entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.#entries.get(oldestKey);
      this.#cancelIdleTimer(oldest);
      oldest.unloading = true;
      this.#entries.delete(oldestKey);
      this.#trackBackground(this.#unloadDetachedEntry(oldest, { reason: "pool_capacity_evicted" }));
    }

    this.#entries.set(taskId, entry);
    if (typeof driver.enterIdle === "function") {
      driver.enterIdle({
        onDisconnect: () => {
          this.#trackBackground(this.unload(taskId, {
            generation,
            reason: "connection_exited_idle"
          }));
        }
      });
    }
    this.#scheduleIdleTimer(entry);
    return entry;
  }

  async #unloadDetachedEntry(entry, { reason, closeTimeoutMs = 1500 } = {}) {
    return this.#withTaskOp(entry.taskId, async () => {
      const closeRes = await this.#closeDriverQuietly(entry.driver, closeTimeoutMs);
      if (this.#onUnload) {
        try {
          await this.#onUnload({
            taskId: entry.taskId,
            generation: entry.generation,
            reason,
            childPid: entry.childPid,
            exitConfirmed: closeRes.exitConfirmed === true
          });
        } catch (error) {
          this.#logger?.warn?.("acp_idle_unload_hook_failed", {
            task_id: entry.taskId,
            reason,
            error_code: typeof error?.code === "string" ? error.code : null,
            count: 1
          });
        }
      }
      return closeRes.exitConfirmed === true;
    });
  }

  async unload(taskId, { generation = null, reason = "explicit_unload", closeTimeoutMs = 1500 } = {}) {
    return this.#withTaskOp(taskId, async () => {
      const entry = this.#entries.get(taskId);
      if (!entry) return false;
      if (generation !== null && entry.generation !== generation) return false;
      this.#cancelIdleTimer(entry);
      entry.unloading = true;
      this.#entries.delete(taskId);
      const closeRes = await this.#closeDriverQuietly(entry.driver, closeTimeoutMs);
      if (this.#onUnload) {
        try {
          await this.#onUnload({
            taskId,
            generation: entry.generation,
            reason,
            childPid: entry.childPid,
            exitConfirmed: closeRes.exitConfirmed === true
          });
        } catch (error) {
          this.#logger?.warn?.("acp_idle_unload_hook_failed", {
            task_id: taskId,
            reason,
            error_code: typeof error?.code === "string" ? error.code : null,
            count: 1
          });
        }
      }
      return closeRes.exitConfirmed === true;
    });
  }

  // Serializes with any concurrent idle timeout / disconnect / eviction for the same task.
  async acquireForDispatch(taskId, request) {
    return this.#withTaskOp(taskId, async () => {
      const entry = this.#entries.get(taskId);
      if (!entry) {
        return { status: "miss", reason: "no_idle_connection", entry: null };
      }
      this.#cancelIdleTimer(entry);
      this.#entries.delete(taskId);
      const check = evaluateAcpReuseEligibility(entry, request);
      if (check.reusable) {
        if (typeof entry.driver.leaveIdle === "function") {
          entry.driver.leaveIdle();
        }
        return { status: "reused", reason: null, entry };
      }
      entry.unloading = true;
      await this.#closeDriverQuietly(entry.driver);
      return {
        status: "rebuilt",
        reason: check.reason,
        previousPid: entry.childPid,
        entry: null
      };
    });
  }

  async closeAll({ timeoutMs = 1000 } = {}) {
    this.#closed = true;
    const deadline = Date.now() + Math.max(0, timeoutMs);
    const detached = [...this.#entries.values()];
    this.#entries.clear();
    for (const entry of detached) {
      this.#cancelIdleTimer(entry);
      entry.unloading = true;
    }
    const perDriverTimeout = Math.max(150, timeoutMs);
    await Promise.allSettled([
      ...detached.map((entry) => this.#unloadDetachedEntry(entry, {
        reason: "runtime_closed",
        closeTimeoutMs: perDriverTimeout
      })),
      ...this.#pendingBackground,
      ...this.#taskOps.values()
    ]);
    const remaining = Math.max(0, deadline - Date.now());
    const trailing = [...this.#pendingBackground, ...this.#taskOps.values()];
    if (trailing.length > 0 && remaining > 0) {
      await raceCloseBounded(Promise.allSettled(trailing), remaining);
    }
  }
}
