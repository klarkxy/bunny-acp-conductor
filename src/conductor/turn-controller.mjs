// Ported from openclaw/acpx@efc2088abc49b0cb4fb867b4df9707b5ce90f72e
// src/session/queue/owner-turn-controller.ts:23-103.
// MIT License, Copyright (c) 2025 OpenClaw Team (see ../acp/acpx-LICENSE.txt and ../../THIRD_PARTY_NOTICES.md).
// Adapted for Bunny: removes steer/queue retry while preserving per-turn AbortSignal,
// deferred startup cancel, turn-identity verification, and single memoized active cancel.

export class TurnController {
  #pendingCancel = false;
  #activeController = undefined;
  #waitingTurn = undefined;
  #activeCancelPromise = null;
  #activeCancelTurn = undefined;

  beginTurn() {
    this.#pendingCancel = false;
    this.#activeCancelPromise = null;
    this.#activeCancelTurn = undefined;
    this.#waitingTurn = new AbortController();
    return this.#waitingTurn.signal;
  }

  endTurn() {
    this.#pendingCancel = false;
    this.#waitingTurn = undefined;
    this.#activeCancelPromise = null;
    this.#activeCancelTurn = undefined;
  }

  beginClosing() {
    this.endTurn();
    this.#activeController = undefined;
  }

  setActiveController(controller) {
    this.#activeController = controller;
  }

  clearActiveController() {
    this.#activeController = undefined;
  }

  get signal() {
    return this.#waitingTurn?.signal ?? null;
  }

  get hasPendingCancel() {
    return this.#pendingCancel;
  }

  async requestCancel() {
    const activeController = this.#activeController;
    if (activeController?.hasActivePrompt()) {
      return await this.#cancelActivePrompt(activeController);
    }

    if (this.#waitingTurn) {
      this.#pendingCancel = true;
      this.#waitingTurn.abort();
      return true;
    }

    return false;
  }

  async applyPendingCancel() {
    const activeController = this.#activeController;
    if (!this.#pendingCancel || !activeController || !activeController.hasActivePrompt()) {
      return false;
    }

    return await this.#cancelActivePrompt(activeController);
  }

  async #cancelActivePrompt(activeController) {
    const turn = this.#waitingTurn;
    if (this.#activeCancelPromise && this.#activeCancelTurn === turn) {
      return await this.#activeCancelPromise;
    }
    // Start native cancellation synchronously before abort callbacks can reenter.
    let cancellation;
    try {
      cancellation = Promise.resolve(activeController.requestCancelActivePrompt());
    } catch (error) {
      cancellation = Promise.reject(error);
    }
    this.#activeCancelPromise = cancellation;
    this.#activeCancelTurn = turn;
    turn?.abort();
    const cancelled = await cancellation;
    if (cancelled && this.#waitingTurn === turn) {
      this.#pendingCancel = false;
    }
    return cancelled;
  }
}
