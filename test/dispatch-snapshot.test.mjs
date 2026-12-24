import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { caseTest } from "./fixtures/stdio.mjs";

const active = new Set(["starting", "running"]);

// Adapted from Fei-Craft/Agent-Bridge tests/test_registry.py @ 50f154f21fb7df37aaf65dfa0883a8b771e91911.
caseTest("snapshot: an early reader observes completion with matching turn, output, pagination and history", async ({ dir, start, codex, waitReady, finish }) => {
  const owner = await start();
  const reader = await start();
  await reader.send("inspect", { list_history: true });
  const task = await owner.dispatch(codex("hold"));
  assert.equal(task.snapshot_source, "local");
  const pid = await waitReady("codex");

  const before = await reader.send("inspect", {
    task_id: task.task_id,
    wait_ms: 0,
    include_events: true,
    after_cursor: 2
  });
  assert.ok(active.has(before.task?.state), JSON.stringify(before));
  assert.equal(before.task?.snapshot_source, "disk");
  assert.equal(before.timed_out, false);
  assert.deepEqual(before.pending_permissions, []);
  assert.deepEqual(before.events, { events: [], next_cursor: 2, has_more: false });

  // Timeout wait on an active foreign task reports timed_out without advancing event cursor.
  const timed = await reader.send("inspect", {
    task_id: task.task_id,
    wait_ms: 150,
    include_events: true,
    after_cursor: 2
  });
  assert.equal(timed.timed_out, true);
  assert.ok(active.has(timed.task?.state), JSON.stringify(timed));
  assert.equal(timed.task?.snapshot_source, "disk");
  assert.equal(timed.events.next_cursor, 2);

  // External control operations must fail with foreign_owner without modifying disk or signaling A's child.
  const taskFile = join(dir, "data", "tasks", task.task_id + ".json");
  const diskBefore = JSON.parse(readFileSync(taskFile, "utf8"));
  const cancelRes = await reader.send("cancel", { task_id: task.task_id, reason: "foreign" });
  assert.equal(cancelRes.ok, false);
  assert.equal(cancelRes.error?.code, "task_owner_conflict");
  assert.equal(cancelRes.error?.details?.reason, "foreign_owner");
  const permRes = await reader.send("respond_permission", {
    task_id: task.task_id,
    request_id: "perm_1",
    decision: "allow_once",
    wait_ms: 0
  });
  assert.equal(permRes.ok, false);
  assert.equal(permRes.error?.code, "task_owner_conflict");
  assert.equal(permRes.error?.details?.reason, "foreign_owner");
  const resumeRes = await reader.dispatch({
    task_id: task.task_id,
    force_resume: true,
    prompt: "hijack",
    wait_ms: 0
  });
  assert.equal(resumeRes.ok, false);
  assert.equal(resumeRes.error?.code, "task_owner_conflict");
  assert.equal(resumeRes.error?.details?.reason, "foreign_owner");
  const diskAfter = JSON.parse(readFileSync(taskFile, "utf8"));
  assert.deepEqual(diskAfter.owner, diskBefore.owner);
  assert.equal(diskAfter.recovery_owner, undefined);
  assert.equal(diskAfter.lifecycle_state, diskBefore.lifecycle_state);
  assert.equal(diskAfter.active_turn_id, diskBefore.active_turn_id);
  assert.equal(diskAfter.turns.length, diskBefore.turns.length);
  assert.equal(diskAfter.active_child?.pid, pid);
  process.kill(pid, 0);

  // Reader starts waiting BEFORE owner finishes and wakes early on completion.
  const waiting = reader.send("inspect", { task_id: task.task_id, wait_ms: 8000 });
  await delay(60);
  finish();
  const readerDone = await waiting;
  assert.equal(readerDone.timed_out, false, JSON.stringify(readerDone));
  assert.equal(readerDone.task?.state, "completed");
  assert.equal(readerDone.task?.snapshot_source, "disk");

  const ownerDone = await owner.send("inspect", { task_id: task.task_id, wait_ms: 5000 });
  assert.equal(ownerDone.task?.state, "completed");
  assert.equal(readerDone.result.turn_id, ownerDone.result.turn_id);
  assert.equal(readerDone.result.output_text, "recovered");
  assert.equal(readerDone.result.output_text, ownerDone.result.output_text);
  assert.equal(readerDone.result.next_result_cursor, ownerDone.result.next_result_cursor);

  // Result pagination on reader matches owner byte-for-byte.
  const page1 = await reader.send("inspect", { task_id: task.task_id, max_chars: 4, result_cursor: "0" });
  const page2 = await reader.send("inspect", { task_id: task.task_id, max_chars: 20, result_cursor: page1.result.next_result_cursor });
  assert.equal(page1.result.output_text + page2.result.output_text, ownerDone.result.output_text);
  assert.equal(page1.result.has_more, true);
  assert.equal(page2.result.has_more, false);

  // History list on reader matches detail state and never persists snapshot_source to disk.
  const history = await reader.send("inspect", { list_history: true });
  const entry = history.tasks.find((item) => item.task_id === task.task_id);
  assert.equal(entry?.state, "completed");
  assert.equal(entry?.snapshot_source, "disk");
  assert.equal("snapshot_source" in JSON.parse(readFileSync(taskFile, "utf8")), false);
});

caseTest("snapshot: two instances racing to follow up a released terminal task start only one turn", async ({ dir, start, acp }) => {
  const owner = await start();
  const sibling = await start();
  const first = await owner.dispatch(acp("normal"));
  assert.equal(first.state, "completed");
  assert.ok(first.external_session_id);

  // Warm sibling history before competing on follow-up.
  await sibling.send("inspect", { list_history: true });

  const [a, b] = await Promise.all([
    owner.dispatch({ task_id: first.task_id, prompt: "follow-a", wait_ms: 8000 }),
    sibling.dispatch({ task_id: first.task_id, prompt: "follow-b", wait_ms: 8000 })
  ]);
  const winners = [a, b].filter((res) => res.ok === true);
  const losers = [a, b].filter((res) => res.ok === false);
  assert.equal(winners.length, 1, JSON.stringify({ a, b }));
  assert.equal(losers.length, 1, JSON.stringify({ a, b }));
  assert.equal(losers[0].error?.code, "task_owner_conflict");
  assert.ok(["stale_revision", "lock_busy", "foreign_owner"].includes(losers[0].error?.details?.reason), JSON.stringify(losers[0]));

  const saved = JSON.parse(readFileSync(join(dir, "data", "tasks", first.task_id + ".json"), "utf8"));
  assert.equal(saved.turns.length, 2);
});

caseTest("snapshot: waiting_permission is visible on disk without misjudging approval-free or allowing foreign response", async ({ start, acp }) => {
  const owner = await start();
  const reader = await start();
  const dispatched = await owner.dispatch({
    ...acp("permission-prompt"),
    permission_mode: "on-request",
    wait_ms: 8000
  });
  assert.equal(dispatched.state, "waiting_permission");
  assert.equal(dispatched.snapshot_source, "local");
  assert.equal(dispatched.pending_permissions.length, 1);

  const foreignInspect = await reader.send("inspect", { task_id: dispatched.task_id, wait_ms: 0 });
  assert.equal(foreignInspect.task?.state, "waiting_permission");
  assert.equal(foreignInspect.task?.snapshot_source, "disk");
  assert.deepEqual(foreignInspect.pending_permissions, []);

  const foreignRespond = await reader.send("respond_permission", {
    task_id: dispatched.task_id,
    request_id: dispatched.pending_permissions[0].request_id,
    decision: "allow_once",
    wait_ms: 0
  });
  assert.equal(foreignRespond.ok, false);
  assert.equal(foreignRespond.error?.code, "task_owner_conflict");
  assert.equal(foreignRespond.error?.details?.reason, "foreign_owner");

  const approved = await owner.send("respond_permission", {
    task_id: dispatched.task_id,
    request_id: dispatched.pending_permissions[0].request_id,
    decision: "allow_once",
    wait_ms: 8000
  });
  assert.equal(approved.ok, true);
  assert.equal(approved.state, "completed");

  const after = await reader.send("inspect", { task_id: dispatched.task_id, wait_ms: 0 });
  assert.equal(after.task?.state, "completed");
  assert.equal(after.task?.snapshot_source, "disk");
});
