// Ported from openclaw/acpx@efc2088abc49b0cb4fb867b4df9707b5ce90f72e
// test/turn-controller.test.ts.
// MIT License, Copyright (c) 2025 OpenClaw Team (see ../src/acp/acpx-LICENSE.txt and ../THIRD_PARTY_NOTICES.md).
// Adapted for Bunny: removes steer tests and adds double-cancel memoization coverage.

import assert from "node:assert/strict";
import test from "node:test";
import { TurnController } from "../src/conductor/turn-controller.mjs";

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("TurnController cancels an active prompt immediately and aborts the turn signal", async () => {
  const controller = new TurnController();
  const signal = controller.beginTurn();
  const order = [];
  signal.addEventListener("abort", () => {
    order.push("abort");
  });

  let cancelCalls = 0;
  controller.setActiveController({
    hasActivePrompt: () => true,
    requestCancelActivePrompt: async () => {
      cancelCalls += 1;
      order.push("native_cancel");
      return true;
    }
  });

  const cancelled = await controller.requestCancel();
  assert.equal(cancelled, true);
  assert.equal(cancelCalls, 1);
  assert.equal(signal.aborted, true);
  assert.equal(controller.hasPendingCancel, false);
  // Native cancel must start before abort callbacks reenter.
  assert.deepEqual(order, ["native_cancel", "abort"]);
});

test("TurnController defers cancellation during turn startup until an active prompt exists", async () => {
  const controller = new TurnController();
  const signal = controller.beginTurn();
  let active = false;
  let cancelCalls = 0;

  controller.setActiveController({
    hasActivePrompt: () => active,
    requestCancelActivePrompt: async () => {
      cancelCalls += 1;
      return true;
    }
  });

  assert.equal(await controller.requestCancel(), true);
  assert.equal(signal.aborted, true);
  assert.equal(controller.hasPendingCancel, true);
  assert.equal(cancelCalls, 0);

  // Still no active prompt -> applyPendingCancel returns false.
  assert.equal(await controller.applyPendingCancel(), false);
  assert.equal(cancelCalls, 0);

  // Once the prompt becomes active, applyPendingCancel fires native cancel once.
  active = true;
  assert.equal(await controller.applyPendingCancel(), true);
  assert.equal(cancelCalls, 1);
  assert.equal(controller.hasPendingCancel, false);

  // Subsequent applyPendingCancel is a no-op.
  assert.equal(await controller.applyPendingCancel(), false);
  assert.equal(cancelCalls, 1);
});

test("TurnController does not clear a newer turn's pending cancel when an old cancel resolves", async () => {
  const controller = new TurnController();
  const firstSignal = controller.beginTurn();
  const firstCancel = createDeferred();
  let active = true;
  let cancelCalls = 0;

  controller.setActiveController({
    hasActivePrompt: () => active,
    requestCancelActivePrompt: () => {
      cancelCalls += 1;
      return firstCancel.promise;
    }
  });

  const firstCancelPromise = controller.requestCancel();
  assert.equal(firstSignal.aborted, true);
  assert.equal(cancelCalls, 1);

  // Start a brand-new turn and queue a deferred cancel on it before the old cancel settles.
  active = false;
  const secondSignal = controller.beginTurn();
  assert.equal(await controller.requestCancel(), true);
  assert.equal(secondSignal.aborted, true);
  assert.equal(controller.hasPendingCancel, true);

  // Resolving the first turn's cancel must NOT wipe the second turn's pendingCancel flag.
  firstCancel.resolve(true);
  assert.equal(await firstCancelPromise, true);
  assert.equal(controller.hasPendingCancel, true);
});

test("TurnController returns false when cancelling with no active turn or prompt", async () => {
  const controller = new TurnController();
  assert.equal(await controller.requestCancel(), false);
  assert.equal(await controller.applyPendingCancel(), false);

  controller.setActiveController({
    hasActivePrompt: () => false,
    requestCancelActivePrompt: async () => true
  });
  assert.equal(await controller.requestCancel(), false);
});

test("TurnController endTurn and beginClosing clear turn state and active controller", async () => {
  const controller = new TurnController();
  const signal = controller.beginTurn();
  let cancelCalls = 0;
  controller.setActiveController({
    hasActivePrompt: () => false,
    requestCancelActivePrompt: async () => {
      cancelCalls += 1;
      return true;
    }
  });

  await controller.requestCancel();
  assert.equal(signal.aborted, true);
  assert.equal(controller.hasPendingCancel, true);

  controller.endTurn();
  assert.equal(controller.signal, null);
  assert.equal(controller.hasPendingCancel, false);
  assert.equal(await controller.applyPendingCancel(), false);

  controller.beginTurn();
  controller.setActiveController({
    hasActivePrompt: () => true,
    requestCancelActivePrompt: async () => {
      cancelCalls += 1;
      return true;
    }
  });
  controller.beginClosing();
  assert.equal(controller.signal, null);
  assert.equal(await controller.requestCancel(), false);
  assert.equal(cancelCalls, 0);
});

test("TurnController memoizes concurrent double cancel on the same active turn without restarting", async () => {
  const controller = new TurnController();
  controller.beginTurn();
  const deferred = createDeferred();
  let cancelCalls = 0;

  controller.setActiveController({
    hasActivePrompt: () => true,
    requestCancelActivePrompt: () => {
      cancelCalls += 1;
      return deferred.promise;
    }
  });

  const first = controller.requestCancel();
  const second = controller.requestCancel();
  assert.equal(cancelCalls, 1);

  deferred.resolve(true);
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.equal(cancelCalls, 1);
});
