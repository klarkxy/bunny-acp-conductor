// Dual execution-silence and total-turn watchdog with injectable monotonic clock.
// Ported from:
// - Fei-Craft/Agent-Bridge@50f154f21fb7df37aaf65dfa0883a8b771e91911
//   src/agent_bridge/registry.py:1124-1195 (_stall_watch dual deadline, nearest wakeup,
//   and shielded teardown). MIT License (see ../../test/Agent-Bridge.LICENSE and ../../THIRD_PARTY_NOTICES.md).
// - openclaw/acpx@efc2088abc49b0cb4fb867b4df9707b5ce90f72e
//   src/async-control.ts:25-44 (withTimeout finally timer cleanup).
//   MIT License, Copyright (c) 2025 OpenClaw Team (see ../acp/acpx-LICENSE.txt and ../../THIRD_PARTY_NOTICES.md).
// Adapted for Bunny: millisecond units per ADR 0003 §4, execution-phase silence start,
// concurrent approval freeze/resume preserving remaining silence budget, and real cancellation callback.

import { MAX_TIMEOUT_MS } from "../limits.mjs";

export const DEFAULT_STALL_TIMEOUT_MS = 1800000;
export const DEFAULT_TURN_TIMEOUT_MS = 0;
export { MAX_TIMEOUT_MS };

export function createDefaultClock() {
  return {
    now: () => performance.now(),
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: (handle) => globalThis.clearTimeout(handle)
  };
}

export function normalizeClock(clock) {
  const base = createDefaultClock();
  if (!clock || typeof clock !== "object") return base;
  return {
    now: typeof clock.now === "function" ? () => clock.now() : base.now,
    setTimeout: typeof clock.setTimeout === "function" ? (fn, ms) => clock.setTimeout(fn, ms) : base.setTimeout,
    clearTimeout: typeof clock.clearTimeout === "function" ? (handle) => clock.clearTimeout(handle) : base.clearTimeout
  };
}

export function isValidTimeoutMs(value) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_TIMEOUT_MS;
}

export class TurnWatchdog {
  #stallTimeoutMs;
  #turnTimeoutMs;
  #clock;
  #onTimeout;
  #startedAt;
  #executing = false;
  #silentSince = null;
  #pendingApprovals = 0;
  #pausedAt = null;
  #timer = null;
  #fired = false;
  #disposed = false;

  constructor({
    stallTimeoutMs = DEFAULT_STALL_TIMEOUT_MS,
    turnTimeoutMs = DEFAULT_TURN_TIMEOUT_MS,
    clock = null,
    startedAt = null,
    onTimeout = null
  } = {}) {
    if (!isValidTimeoutMs(stallTimeoutMs)) {
      throw new RangeError(`stallTimeoutMs must be an integer between 0 and ${MAX_TIMEOUT_MS}`);
    }
    if (!isValidTimeoutMs(turnTimeoutMs)) {
      throw new RangeError(`turnTimeoutMs must be an integer between 0 and ${MAX_TIMEOUT_MS}`);
    }
    this.#stallTimeoutMs = stallTimeoutMs;
    this.#turnTimeoutMs = turnTimeoutMs;
    this.#clock = normalizeClock(clock);
    this.#onTimeout = typeof onTimeout === "function" ? onTimeout : null;
    this.#startedAt = typeof startedAt === "number" && Number.isFinite(startedAt)
      ? startedAt
      : this.#clock.now();
  }

  get stallTimeoutMs() {
    return this.#stallTimeoutMs;
  }

  get turnTimeoutMs() {
    return this.#turnTimeoutMs;
  }

  get fired() {
    return this.#fired;
  }

  get disposed() {
    return this.#disposed;
  }

  get paused() {
    return this.#pausedAt !== null;
  }

  get pendingApprovals() {
    return this.#pendingApprovals;
  }

  get hasActiveTimer() {
    return this.#timer !== null;
  }

  start() {
    if (this.#disposed || this.#fired) return;
    this.#reschedule();
  }

  enterExecution() {
    if (this.#disposed || this.#fired || this.#executing) return;
    this.#executing = true;
    const now = this.#clock.now();
    this.#silentSince = now;
    if (this.#pendingApprovals > 0) {
      // Anchor pause to execution start so pre-execution approvals do not shift silence negative.
      this.#pausedAt = now;
    }
    this.#reschedule();
  }

  recordActivity() {
    if (this.#disposed || this.#fired || !this.#executing) return;
    if (this.#pendingApprovals > 0 || this.#pausedAt !== null) return;
    this.#silentSince = this.#clock.now();
    this.#reschedule();
  }

  beginApproval() {
    if (this.#disposed || this.#fired) return;
    this.#pendingApprovals += 1;
    if (this.#pendingApprovals === 1) {
      this.#pausedAt = this.#clock.now();
      this.#reschedule();
    }
  }

  endApproval() {
    if (this.#disposed || this.#fired || this.#pendingApprovals === 0) return;
    this.#pendingApprovals -= 1;
    if (this.#pendingApprovals === 0) {
      this.#resumeFromApproval();
    }
  }

  syncPendingApprovals(count) {
    if (this.#disposed || this.#fired) return;
    const next = Number.isInteger(count) && count > 0 ? count : 0;
    const prev = this.#pendingApprovals;
    this.#pendingApprovals = next;
    if (prev === 0 && next > 0) {
      this.#pausedAt = this.#clock.now();
      this.#reschedule();
    } else if (prev > 0 && next === 0) {
      this.#resumeFromApproval();
    }
  }

  getSnapshot() {
    const now = this.#clock.now();
    const elapsedMs = Math.max(0, Math.floor(now - this.#startedAt));
    const silentForMs = this.#silentSince === null
      ? null
      : Math.max(0, Math.floor((this.#pausedAt ?? now) - this.#silentSince));
    return {
      elapsedMs,
      silentForMs,
      paused: this.#pausedAt !== null
    };
  }

  dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#clearTimer();
  }

  #resumeFromApproval() {
    const now = this.#clock.now();
    if (this.#silentSince !== null && this.#pausedAt !== null) {
      this.#silentSince = Math.min(now, this.#silentSince + Math.max(0, now - this.#pausedAt));
    }
    this.#pausedAt = null;
    this.#reschedule();
  }

  #clearTimer() {
    const timer = this.#timer;
    this.#timer = null;
    if (timer !== null) {
      try {
        this.#clock.clearTimeout(timer);
      } catch {
        // Timer cleanup is best effort.
      }
    }
  }

  #reschedule() {
    this.#clearTimer();
    if (this.#disposed || this.#fired) return;
    const now = this.#clock.now();
    const elapsed = Math.max(0, now - this.#startedAt);
    const silence = this.#silentSince === null ? 0 : Math.max(0, (this.#pausedAt ?? now) - this.#silentSince);
    const stallActive = this.#executing && this.#pausedAt === null && this.#stallTimeoutMs > 0;
    const turnActive = this.#turnTimeoutMs > 0;

    if (stallActive && silence >= this.#stallTimeoutMs) {
      this.#fire("stalled", this.#stallTimeoutMs, Math.floor(silence), Math.floor(elapsed));
      return;
    }
    if (turnActive && elapsed >= this.#turnTimeoutMs) {
      this.#fire("timed_out", this.#turnTimeoutMs, this.#silentSince === null ? null : Math.floor(silence), Math.floor(elapsed));
      return;
    }

    const delays = [];
    if (stallActive) delays.push(Math.max(0, this.#stallTimeoutMs - silence));
    if (turnActive) delays.push(Math.max(0, this.#turnTimeoutMs - elapsed));
    if (delays.length === 0) return;

    const nextDelay = Math.min(MAX_TIMEOUT_MS, Math.max(0, Math.ceil(Math.min(...delays))));
    this.#timer = this.#clock.setTimeout(() => {
      this.#timer = null;
      this.#tick();
    }, nextDelay);
  }

  #tick() {
    if (this.#disposed || this.#fired) return;
    this.#reschedule();
  }

  #fire(code, limitMs, silentForMs, elapsedMs) {
    if (this.#disposed || this.#fired) return;
    this.#fired = true;
    try {
      this.#clearTimer();
    } finally {
      this.#disposed = true;
    }
    if (!this.#onTimeout) return;
    try {
      this.#onTimeout({
        code,
        reason: code,
        limitMs,
        silentForMs,
        elapsedMs
      });
    } catch {
      // Timeout listener errors stay isolated from the timer loop.
    }
  }
}
