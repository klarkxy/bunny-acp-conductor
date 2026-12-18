import fsp from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { ERROR_CODES } from "../errors.mjs";
import { STORE_ERROR_CODES, StoreError } from "./errors.mjs";
import { createDefaultProcessProbe } from "./process-info.mjs";

const START_TIME_TOLERANCE_MS = 5000;
const POLL_MS = 25;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isLockOwnerAlive(owner, probe) {
  if (!owner || typeof owner !== "object") return false;
  if (!Number.isInteger(owner.pid) || owner.pid <= 0) return false;
  if (!probe.isAlive(owner.pid)) return false;
  if (typeof owner.pid_started_at === "string" && typeof probe.getStartTime === "function") {
    const actual = probe.getStartTime(owner.pid);
    if (typeof actual === "string") {
      const recordedMs = Date.parse(owner.pid_started_at);
      const actualMs = Date.parse(actual);
      if (
        Number.isFinite(recordedMs) && Number.isFinite(actualMs) &&
        Math.abs(actualMs - recordedMs) > START_TIME_TOLERANCE_MS
      ) {
        return false;
      }
    }
  }
  return true;
}

async function createLockFile(lockPath, owner) {
  let handle;
  let created = false;
  try {
    handle = await fsp.open(lockPath, "wx");
    created = true;
    await handle.writeFile(`${JSON.stringify(owner)}\n`, "utf8");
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
    throw new StoreError(
      STORE_ERROR_CODES.IO,
      `Failed to create the data directory lock: ${error.message}`,
      { retryable: false, details: { lock_file: path.basename(lockPath), cause: error.code ?? null } }
    );
  }
}

async function readLockFile(lockPath) {
  try {
    const raw = await fsp.readFile(lockPath, "utf8");
    let owner = null;
    try {
      owner = JSON.parse(raw);
    } catch {
      owner = null;
    }
    return { raw, owner };
  } catch (error) {
    if (error && error.code === "ENOENT") return null;
    throw error;
  }
}

export async function acquireOwnerLock(lockPath, {
  now = () => new Date().toISOString(),
  probe = createDefaultProcessProbe(),
  instanceId = randomUUID()
} = {}) {
  await fsp.mkdir(path.dirname(lockPath), { recursive: true });
  const owner = {
    pid: process.pid,
    pid_started_at: typeof probe.ownStartTime === "function" ? probe.ownStartTime() : new Date().toISOString(),
    started_at: now(),
    instance_id: instanceId
  };

  for (let attempt = 0; attempt < 8; attempt += 1) {
    if (await createLockFile(lockPath, owner)) {
      let released = false;
      return {
        owner: { ...owner },
        async release() {
          if (released) return;
          released = true;
          const current = await readLockFile(lockPath);
          if (current && current.owner && current.owner.instance_id === instanceId) {
            try {
              await fsp.unlink(lockPath);
            } catch (error) {
              if (!error || error.code !== "ENOENT") throw error;
            }
          }
        }
      };
    }

    const current = await readLockFile(lockPath);
    if (!current) continue;

    if (current.owner && isLockOwnerAlive(current.owner, probe)) {
      throw new StoreError(
        ERROR_CODES.CONDUCTOR_INSTANCE_LOCKED,
        `The data directory is already owned by live process ${current.owner.pid}.`,
        {
          retryable: true,
          details: {
            owner: {
              pid: current.owner.pid,
              started_at: current.owner.started_at ?? null,
              pid_started_at: current.owner.pid_started_at ?? null
            },
            lock_file: path.basename(lockPath)
          }
        }
      );
    }

    if (!current.owner) {
      const stat = await fsp.stat(lockPath).catch(() => null);
      if (stat && Date.now() - stat.mtimeMs < 5000) {
        await sleep(POLL_MS);
        continue;
      }
    }

    const verify = await readLockFile(lockPath);
    if (verify && verify.raw === current.raw) {
      try {
        await fsp.unlink(lockPath);
      } catch (error) {
        if (!error || error.code !== "ENOENT") {
          // Another contender changed the lock; retry acquisition.
        }
      }
    }
  }

  throw new StoreError(
    STORE_ERROR_CODES.LOCK_TIMEOUT,
    "Timed out while taking over a stale data directory lock.",
    { retryable: true, details: { lock_file: path.basename(lockPath) } }
  );
}
