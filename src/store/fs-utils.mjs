import fsp from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { STORE_ERROR_CODES, StoreError } from "./errors.mjs";
import { isProcessAlive } from "./process-info.mjs";

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
    await fsp.rename(temp, target);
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

async function tryCreateLock(lockPath, payload) {
  let handle;
  let created = false;
  try {
    handle = await fsp.open(lockPath, "wx");
    created = true;
    await handle.writeFile(`${JSON.stringify(payload)}\n`, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    return true;
  } catch (error) {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // ignore close failure
      }
    }
    if (created) {
      try {
        await fsp.unlink(lockPath);
      } catch {
        // ignore partial lock cleanup failure
      }
    }
    if (error && error.code === "EEXIST") return false;
    throw error;
  }
}

export async function acquireStateFileLock(lockPath, {
  now = () => new Date().toISOString(),
  timeoutMs = 10000,
  pollMs = 15,
  staleMs = 30000,
  isAlive = isProcessAlive
} = {}) {
  const directory = path.dirname(lockPath);
  await fsp.mkdir(directory, { recursive: true });
  const token = randomUUID();
  const payload = { pid: process.pid, token, created_at: now() };
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    if (await tryCreateLock(lockPath, payload)) {
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        try {
          const raw = await fsp.readFile(lockPath, "utf8");
          const current = JSON.parse(raw);
          if (current && current.token === token) await fsp.unlink(lockPath);
        } catch (error) {
          if (error && error.code !== "ENOENT") {
            // Never remove a lock whose token cannot be verified.
          }
        }
      };
    }

    let stale = false;
    try {
      const raw = await fsp.readFile(lockPath, "utf8");
      let current = null;
      try {
        current = JSON.parse(raw);
      } catch {
        current = null;
      }
      const stat = await fsp.stat(lockPath);
      if (!current || !Number.isInteger(current.pid) || current.pid <= 0) {
        stale = Date.now() - stat.mtimeMs > staleMs;
      } else if (!isAlive(current.pid)) {
        stale = true;
      }
    } catch (error) {
      if (error && error.code === "ENOENT") continue;
    }

    if (stale) {
      try {
        await fsp.unlink(lockPath);
      } catch (error) {
        if (!error || error.code !== "ENOENT") {
          // Another contender may have changed the lock; retry until the deadline.
        }
      }
      continue;
    }

    if (Date.now() >= deadline) {
      throw new StoreError(
        STORE_ERROR_CODES.LOCK_TIMEOUT,
        `Timed out waiting for the state lock ${path.basename(lockPath)}.`,
        { retryable: true, details: { lock_file: path.basename(lockPath), timeout_ms: timeoutMs } }
      );
    }
    await sleep(pollMs);
  }
}
