import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { STORE_ERROR_CODES, StoreError } from "./errors.mjs";
import { createDefaultProcessProbe } from "./process-info.mjs";

const START_TIME_TOLERANCE_MS = 5000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseLockPayload(raw) {
  if (typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function isValidLockPayload(owner) {
  return Boolean(
    owner &&
    Number.isInteger(owner.pid) && owner.pid > 0 &&
    typeof owner.pid_started_at === "string" && Number.isFinite(Date.parse(owner.pid_started_at)) &&
    typeof owner.token === "string" && owner.token.length > 0 &&
    typeof owner.created_at === "string" && Number.isFinite(Date.parse(owner.created_at))
  );
}

export function ownStartTimeFrom(probe) {
  if (probe && typeof probe.ownStartTime === "function") return probe.ownStartTime();
  return new Date(Date.now() - process.uptime() * 1000).toISOString();
}

export function isLockOwnerAlive(owner, probe, { toleranceMs = START_TIME_TOLERANCE_MS, maxAgeMs = null, nowMs = Date.now() } = {}) {
  if (!owner || typeof owner !== "object") return false;
  if (!Number.isInteger(owner.pid) || owner.pid <= 0) return false;
  if (!probe.isAlive(owner.pid)) return false;
  let actual = null;
  if (typeof probe.getStartTime === "function") actual = probe.getStartTime(owner.pid);
  if (typeof actual === "string") {
    const recordedMs = Date.parse(owner.pid_started_at);
    const actualMs = Date.parse(actual);
    if (Number.isFinite(recordedMs) && Number.isFinite(actualMs) && Math.abs(actualMs - recordedMs) > toleranceMs) {
      return false;
    }
    return true;
  }
  if (Number.isInteger(maxAgeMs) && typeof owner.created_at === "string") {
    const createdMs = Date.parse(owner.created_at);
    if (Number.isFinite(createdMs) && nowMs - createdMs > maxAgeMs) return false;
  }
  return true;
}

function readTaskLock(lockPath) {
  try {
    return parseLockPayload(fs.readFileSync(lockPath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function linkExclusive(source, target) {
  try {
    fs.linkSync(source, target);
    return true;
  } catch (error) {
    if (error.code === "EEXIST") return false;
    throw error;
  }
}

const TRANSIENT_FS_ERRORS = new Set(["EPERM", "EACCES", "EBUSY"]);
const MAX_RECLAIM_DEPTH = 4;

function isValidTaskLockOwner(observed) {
  return Boolean(
    observed &&
    typeof observed.token === "string" &&
    /^[a-f0-9-]{36}$/.test(observed.token) &&
    Number.isInteger(observed.pid) && observed.pid > 0 && observed.pid <= 0x7fffffff &&
    typeof observed.instance_id === "string" && observed.instance_id.length > 0
  );
}

function isConfirmedDeadPid(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error?.code === "ESRCH";
  }
}

function unlinkOwnedLockBestEffort(filePath, expectedToken, wait) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      if (readTaskLock(filePath)?.token !== expectedToken) return true;
      fs.unlinkSync(filePath);
      return true;
    } catch (error) {
      if (error?.code === "ENOENT") return true;
      if (!TRANSIENT_FS_ERRORS.has(error?.code) || attempt === 3) return false;
      Atomics.wait(wait, 0, 0, 2 << attempt);
    }
  }
  return false;
}

function reclaimTaskLock(targetPath, lockPath, candidate, candidateToken, wait, depth = 0) {
  if (depth > MAX_RECLAIM_DEPTH) return false;
  let observed;
  try {
    observed = readTaskLock(targetPath);
  } catch (error) {
    if (TRANSIENT_FS_ERRORS.has(error?.code)) return false;
    throw error;
  }
  if (!isValidTaskLockOwner(observed) || !isConfirmedDeadPid(observed.pid)) return false;

  // Only one reclaimer can act on this token. A late contender must recheck
  // after taking the marker, even if the previous reclaimer already left.
  const marker = `${lockPath}.reclaim.${observed.token}`;
  let acquiredMarker = false;
  try {
    acquiredMarker = linkExclusive(candidate, marker);
  } catch (error) {
    if (TRANSIENT_FS_ERRORS.has(error?.code)) return false;
    throw error;
  }
  if (!acquiredMarker) {
    // If a previous reclaimer crashed while holding the marker, reclaim that marker first.
    if (!reclaimTaskLock(marker, lockPath, candidate, candidateToken, wait, depth + 1)) return false;
    try {
      if (!linkExclusive(candidate, marker)) return false;
    } catch (error) {
      if (TRANSIENT_FS_ERRORS.has(error?.code)) return false;
      throw error;
    }
  }
  try {
    if (readTaskLock(targetPath)?.token === observed.token) {
      try {
        fs.unlinkSync(targetPath);
        return true;
      } catch (error) {
        if (error?.code === "ENOENT") return true;
        if (TRANSIENT_FS_ERRORS.has(error?.code)) return false;
        throw error;
      }
    }
    return false;
  } catch (error) {
    if (TRANSIENT_FS_ERRORS.has(error?.code)) return false;
    throw error;
  } finally {
    unlinkOwnedLockBestEffort(marker, candidateToken, wait);
  }
}

export function withTaskLock(filePath, owner, callback) {
  const lockPath = filePath + ".lock";
  const token = randomUUID();
  const candidate = lockPath + "." + token + ".tmp";
  const payload = { ...owner, token, created_at: new Date().toISOString() };
  const wait = new Int32Array(new SharedArrayBuffer(4));
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    try {
      fs.writeFileSync(candidate, JSON.stringify(payload) + "\n", { flag: "wx", flush: true });
      for (let delay = 2; !linkExclusive(candidate, lockPath); delay *= 2) {
        if (delay > 64) {
          throw new StoreError("task_owner_conflict", "Task lock is busy.", {
            retryable: true, details: { reason: "lock_busy" }
          });
        }
        reclaimTaskLock(lockPath, lockPath, candidate, token, wait);
        Atomics.wait(wait, 0, 0, delay);
      }
    } finally {
      try {
        fs.unlinkSync(candidate);
      } catch {
        // A leftover temporary link must not prevent release of the task lock.
      }
    }
  } catch (error) {
    if (error instanceof StoreError) throw error;
    throw new StoreError(STORE_ERROR_CODES.IO, "Failed to acquire task lock.", {
      details: { cause: error.code ?? null }
    });
  }
  try {
    return callback();
  } finally {
    unlinkOwnedLockBestEffort(lockPath, token, wait);
  }
}

async function tryCreateLockFile(lockPath, payload) {
  const directory = path.dirname(lockPath);
  const base = path.basename(lockPath);
  await fsp.mkdir(directory, { recursive: true });
  const temp = path.join(directory, `.${base}.${process.pid}.${randomUUID()}.tmp`);
  let handle = null;
  try {
    handle = await fsp.open(temp, "wx");
    await handle.writeFile(`${JSON.stringify(payload)}\n`, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    try {
      await fsp.link(temp, lockPath);
      return true;
    } catch (error) {
      if (error && error.code === "EEXIST") return false;
      throw new StoreError(
        STORE_ERROR_CODES.IO,
        `Failed to create lock ${base}: ${error.message}`,
        { retryable: false, details: { lock_file: base, cause: error.code ?? null } }
      );
    }
  } catch (error) {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // ignore close failure
      }
    }
    if (error instanceof StoreError) throw error;
    throw new StoreError(
      STORE_ERROR_CODES.IO,
      `Failed to create lock ${base}: ${error.message}`,
      { retryable: false, details: { lock_file: base, cause: error.code ?? null } }
    );
  } finally {
    try {
      await fsp.unlink(temp);
    } catch {
      // temp file cleanup is best effort
    }
  }
}

async function reclaimStaleGuard(guardPath, observedRaw) {
  const reclaimedPath = `${guardPath}.stale.${process.pid}.${randomUUID()}`;
  try {
    await fsp.rename(guardPath, reclaimedPath);
  } catch (error) {
    return Boolean(error && error.code === "ENOENT");
  }
  let movedRaw = null;
  try {
    movedRaw = await fsp.readFile(reclaimedPath, "utf8");
  } catch {
    movedRaw = null;
  }
  if (movedRaw === observedRaw) {
    try {
      await fsp.unlink(reclaimedPath);
    } catch {
      // best effort
    }
    return true;
  }
  try {
    await fsp.link(reclaimedPath, guardPath);
  } catch {
    // another live guard exists; discard our stale copy
  }
  try {
    await fsp.unlink(reclaimedPath);
  } catch {
    // best effort
  }
  return false;
}

async function acquireReclaimGuard(guardPath, { probe, now, deadline, pollMs }) {
  const guardPayload = {
    pid: process.pid,
    pid_started_at: ownStartTimeFrom(probe),
    token: randomUUID(),
    created_at: now()
  };
  for (;;) {
    if (await tryCreateLockFile(guardPath, guardPayload)) {
      let released = false;
      return {
        token: guardPayload.token,
        async release() {
          if (released) return;
          released = true;
          try {
            const raw = await fsp.readFile(guardPath, "utf8");
            const owner = parseLockPayload(raw);
            if (owner && owner.token === guardPayload.token) await fsp.unlink(guardPath);
          } catch {
            // Never remove a guard whose token cannot be verified.
          }
        }
      };
    }
    let raw;
    try {
      raw = await fsp.readFile(guardPath, "utf8");
    } catch (error) {
      if (error && error.code === "ENOENT") continue;
      throw new StoreError(STORE_ERROR_CODES.IO, `Failed to read reclaim guard: ${error.message}`, {
        retryable: false,
        details: { cause: error.code ?? null }
      });
    }
    const owner = parseLockPayload(raw);
    const valid = owner !== null && isValidLockPayload(owner);
    const alive = valid && isLockOwnerAlive(owner, probe, { maxAgeMs: 10000 });
    if (!alive) {
      await reclaimStaleGuard(guardPath, raw);
      continue;
    }
    if (Date.now() >= deadline) return null;
    await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
  }
}

export async function acquireLockFile(lockPath, {
  payload,
  validate = isValidLockPayload,
  isAliveOwner,
  probe = createDefaultProcessProbe(),
  now = () => new Date().toISOString(),
  timeoutMs = 10000,
  pollMs = 15,
  liveOwnerBehavior = "wait",
  buildLiveError = null,
  buildTimeoutError = null
} = {}) {
  if (!payload || typeof payload.token !== "string" || payload.token.length === 0) {
    throw new TypeError("lock payload requires a non-empty token");
  }
  await fsp.mkdir(path.dirname(lockPath), { recursive: true });
  const base = path.basename(lockPath);
  const deadline = Date.now() + timeoutMs;
  const timeoutError = () => (
    typeof buildTimeoutError === "function"
      ? buildTimeoutError()
      : new StoreError(
        STORE_ERROR_CODES.LOCK_TIMEOUT,
        `Timed out waiting for lock ${base}.`,
        { retryable: true, details: { lock_file: base, timeout_ms: timeoutMs } }
      )
  );
  const checkAlive = typeof isAliveOwner === "function"
    ? isAliveOwner
    : (owner) => isLockOwnerAlive(owner, probe);

  for (;;) {
    if (await tryCreateLockFile(lockPath, payload)) {
      let released = false;
      return {
        owner: structuredClone(payload),
        async release() {
          if (released) return;
          released = true;
          try {
            const raw = await fsp.readFile(lockPath, "utf8");
            const owner = parseLockPayload(raw);
            if (owner && owner.token === payload.token) await fsp.unlink(lockPath);
          } catch {
            // Never remove a lock whose token cannot be verified.
          }
        }
      };
    }

    let raw;
    try {
      raw = await fsp.readFile(lockPath, "utf8");
    } catch (error) {
      if (error && error.code === "ENOENT") continue;
      throw new StoreError(STORE_ERROR_CODES.IO, `Failed to read lock ${base}: ${error.message}`, {
        retryable: false,
        details: { lock_file: base, cause: error.code ?? null }
      });
    }
    const owner = parseLockPayload(raw);
    const valid = owner !== null && validate(owner);
    const alive = valid && checkAlive(owner, probe);
    if (alive) {
      if (liveOwnerBehavior === "throw" && typeof buildLiveError === "function") {
        throw buildLiveError(owner);
      }
      if (Date.now() >= deadline) throw timeoutError();
      await sleep(pollMs);
      continue;
    }

    if (Date.now() >= deadline) throw timeoutError();
    const guard = await acquireReclaimGuard(`${lockPath}.reclaim`, {
      probe,
      now,
      deadline: Math.min(deadline, Date.now() + Math.max(pollMs * 4, 1000)),
      pollMs
    });
    if (!guard) {
      if (Date.now() >= deadline) throw timeoutError();
      await sleep(pollMs);
      continue;
    }
    try {
      let currentRaw;
      try {
        currentRaw = await fsp.readFile(lockPath, "utf8");
      } catch (error) {
        if (error && error.code === "ENOENT") continue;
        throw new StoreError(STORE_ERROR_CODES.IO, `Failed to re-read lock ${base}: ${error.message}`, {
          retryable: false,
          details: { lock_file: base, cause: error.code ?? null }
        });
      }
      const currentOwner = parseLockPayload(currentRaw);
      const currentValid = currentOwner !== null && validate(currentOwner);
      const currentAlive = currentValid && checkAlive(currentOwner, probe);
      if (!currentAlive) {
        try {
          await fsp.unlink(lockPath);
        } catch (error) {
          if (!error || error.code !== "ENOENT") {
            // Retry on the next iteration until the deadline.
          }
        }
      }
    } finally {
      await guard.release();
    }
  }
}
