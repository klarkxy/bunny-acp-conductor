import path from "node:path";
import { randomUUID } from "node:crypto";
import { ERROR_CODES } from "../errors.mjs";
import { STORE_ERROR_CODES, StoreError } from "./errors.mjs";
import { createDefaultProcessProbe } from "./process-info.mjs";
import { acquireLockFile, isLockOwnerAlive as sharedIsLockOwnerAlive, isValidLockPayload, ownStartTimeFrom } from "./lock-file.mjs";

export { sharedIsLockOwnerAlive as isLockOwnerAlive };

export async function acquireOwnerLock(lockPath, {
  now = () => new Date().toISOString(),
  probe = createDefaultProcessProbe(),
  instanceId = randomUUID(),
  timeoutMs = 15000,
  pollMs = 25
} = {}) {
  const startedAt = now();
  const payload = {
    pid: process.pid,
    pid_started_at: ownStartTimeFrom(probe),
    token: instanceId,
    instance_id: instanceId,
    created_at: startedAt,
    started_at: startedAt
  };
  const handle = await acquireLockFile(lockPath, {
    payload,
    probe,
    now,
    timeoutMs,
    pollMs,
    liveOwnerBehavior: "throw",
    validate: (owner) => (
      isValidLockPayload(owner) &&
      typeof owner.started_at === "string" &&
      typeof owner.instance_id === "string" && owner.instance_id.length > 0
    ),
    isAliveOwner: (owner) => sharedIsLockOwnerAlive(owner, probe),
    buildLiveError: (owner) => new StoreError(
      ERROR_CODES.CONDUCTOR_INSTANCE_LOCKED,
      `The data directory is already owned by live process ${owner.pid}.`,
      {
        retryable: true,
        details: {
          owner: {
            pid: owner.pid,
            started_at: owner.started_at ?? null,
            pid_started_at: owner.pid_started_at ?? null
          },
          lock_file: path.basename(lockPath)
        }
      }
    ),
    buildTimeoutError: () => new StoreError(
      STORE_ERROR_CODES.LOCK_TIMEOUT,
      "Timed out while taking over a stale data directory lock.",
      { retryable: true, details: { lock_file: path.basename(lockPath) } }
    )
  });
  return {
    owner: { ...handle.owner },
    release: () => handle.release()
  };
}
