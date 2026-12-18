import fsp from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { STORE_ERROR_CODES, StoreError } from "./errors.mjs";
import { createDefaultProcessProbe } from "./process-info.mjs";
import { acquireLockFile, isValidLockPayload, isLockOwnerAlive, ownStartTimeFrom } from "./lock-file.mjs";

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const WINDOWS_RENAME_RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const WINDOWS_RENAME_RETRY_DELAYS_MS = Object.freeze([10, 20, 40, 80, 120, 200, 300, 400, 500]);

export async function renameWithRetry(renameFn, {
  platform = process.platform,
  retryDelaysMs = WINDOWS_RENAME_RETRY_DELAYS_MS
} = {}) {
  if (platform !== "win32") return renameFn();
  let lastError = null;
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
    try {
      return await renameFn();
    } catch (error) {
      lastError = error;
      if (!error || !WINDOWS_RENAME_RETRY_CODES.has(error.code) || attempt === retryDelaysMs.length) {
        throw error;
      }
      if (retryDelaysMs[attempt] > 0) await sleep(retryDelaysMs[attempt]);
    }
  }
  throw lastError;
}

async function syncDirectory(directory) {
  if (process.platform === "win32") return;
  let handle;
  try {
    handle = await fsp.open(directory, "r");
    await handle.sync();
  } catch {
    // Directory fsync is best effort; some filesystems do not support it.
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // ignore close failure
      }
    }
  }
}

export async function atomicWriteFile(target, data, { encoding = "utf8" } = {}) {
  const directory = path.dirname(target);
  await fsp.mkdir(directory, { recursive: true });
  const temp = path.join(directory, `.${path.basename(target)}.${process.pid}.${randomUUID()}.tmp`);
  let handle;
  try {
    handle = await fsp.open(temp, "wx");
    await handle.writeFile(data, { encoding });
    await handle.sync();
    await handle.close();
    handle = null;
    await renameWithRetry(() => fsp.rename(temp, target));
    await syncDirectory(directory);
  } catch (error) {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // ignore close failure
      }
    }
    try {
      await fsp.unlink(temp);
    } catch {
      // ignore temp cleanup failure
    }
    if (error instanceof StoreError) throw error;
    throw new StoreError(
      STORE_ERROR_CODES.IO,
      `Failed to persist ${path.basename(target)}: ${error.message}`,
      { retryable: false, details: { file: path.basename(target), cause: error.code ?? null } }
    );
  }
}

export async function acquireStateFileLock(lockPath, {
  now = () => new Date().toISOString(),
  timeoutMs = 10000,
  pollMs = 15,
  probe = createDefaultProcessProbe(),
  staleAfterMs = 300000
} = {}) {
  const directory = path.dirname(lockPath);
  await fsp.mkdir(directory, { recursive: true });
  const base = path.basename(lockPath);
  const payload = {
    pid: process.pid,
    pid_started_at: ownStartTimeFrom(probe),
    token: randomUUID(),
    created_at: now()
  };
  const handle = await acquireLockFile(lockPath, {
    payload,
    probe,
    now,
    timeoutMs,
    pollMs,
    liveOwnerBehavior: "wait",
    validate: isValidLockPayload,
    isAliveOwner: (owner) => isLockOwnerAlive(owner, probe, { maxAgeMs: staleAfterMs }),
    buildTimeoutError: () => new StoreError(
      STORE_ERROR_CODES.LOCK_TIMEOUT,
      `Timed out waiting for the state lock ${base}.`,
      { retryable: true, details: { lock_file: base, timeout_ms: timeoutMs } }
    )
  });
  return async () => {
    await handle.release();
  };
}
