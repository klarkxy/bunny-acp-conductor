import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_RETENTION_POLICY,
  STORE_ERROR_CODES,
  computeRequestFingerprint,
  createIndexKey,
  openStore
} from "../src/store.mjs";
import { ERROR_CODES } from "../src/errors.mjs";

function tempDir(t, prefix = "bac-store-retention-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeClock(startSecond = 0) {
  let tick = 0;
  return () => new Date(Date.UTC(2026, 11, 19, 3, 0, startSecond + tick++)).toISOString();
}

function sha(seed) {
  return crypto.createHash("sha256").update(seed).digest("hex");
}

function makeInput(overrides = {}) {
  const promptSha = overrides.prompt_sha256 ?? sha("prompt-1");
  const agentProfileId = overrides.agent_profile_id ?? "example-agent";
  const cwd = overrides.cwd ?? "/workspace/project";
  return {
    bunny_item_id: "item-1",
    bunny_task_id: "task-1",
    agent_profile_id: agentProfileId,
    cwd,
    idempotency_key: "idem-1",
    request_fingerprint: computeRequestFingerprint({ agent_profile_id: agentProfileId, cwd, prompt_sha256: promptSha }),
    prompt_sha256: promptSha,
    prompt_bytes: 12,
    prompt_summary: "do the thing",
    ...overrides
  };
}

function sampleError() {
  return { code: "spawn_failed", message: "Agent process could not be started.", retryable: false, details: {} };
}

async function expectCode(promiseOrFn, code) {
  let error = null;
  try {
    await (typeof promiseOrFn === "function" ? promiseOrFn() : promiseOrFn);
  } catch (caught) {
    error = caught;
  }
  assert.ok(error, `expected error code ${code}`);
  assert.equal(error.code, code, `expected ${code}, got ${error.code}: ${error.message}`);
  return error;
}

function listTree(root) {
  const entries = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      entries.push(path.relative(root, full).split(path.sep).join("/"));
      if (entry.isDirectory()) walk(full);
    }
  };
  walk(root);
  return entries.sort();
}

function eventLines(count) {
  return Array.from({ length: count }, (_, index) =>
    JSON.stringify({ seq: index + 1, type: "test_event", payload: { index: index + 1 } })
  ).join("\n") + "\n";
}

async function createCompletedTask(store, inputOverrides, sessionId) {
  const created = await store.createTask(makeInput(inputOverrides));
  await store.transitionTask({ task_id: created.task.task_id, to: "starting" });
  await store.bindSession({ task_id: created.task.task_id, external_session_id: sessionId });
  await store.transitionTurn({ turn_id: created.turn.turn_id, to: "dispatching" });
  await store.transitionTurn({ turn_id: created.turn.turn_id, to: "dispatched" });
  await store.transitionTurn({ turn_id: created.turn.turn_id, to: "completed", patch: { stop_reason: "end_turn" } });
  return created;
}

test("data directory is configurable and never writes into MiniMax Code internal state directories", async (t) => {
  const home = tempDir(t, "bac-store-home-");
  const minimaxDir = path.join(home, ".minimax");
  fs.mkdirSync(path.join(minimaxDir, "auth"), { recursive: true });
  fs.mkdirSync(path.join(minimaxDir, "v2"), { recursive: true });
  fs.writeFileSync(path.join(minimaxDir, "auth", "sentinel.json"), '{"keep":true}');
  fs.writeFileSync(path.join(minimaxDir, "v2", "session.db"), "sentinel-db");
  const minimaxBefore = listTree(minimaxDir);
  const sentinelBefore = fs.readFileSync(path.join(minimaxDir, "auth", "sentinel.json"), "utf8");

  const defaultStore = await openStore({ env: {}, homedir: home, now: makeClock() });
  assert.equal(defaultStore.dataDir, path.resolve(home, ".bunny-acp-conductor"));
  assert.equal(fs.existsSync(path.join(home, ".bunny-acp-conductor", "store", "state.json")), true);
  await defaultStore.close();
  const customDir = path.join(home, "custom-bunny-data");
  const overrideStore = await openStore({
    env: { BUNNY_ACP_DATA_DIR: customDir },
    homedir: home,
    now: makeClock()
  });
  assert.equal(overrideStore.dataDir, customDir);
  const created = await overrideStore.createTask(makeInput());
  assert.equal(overrideStore.getTask(created.task.task_id).task_id, created.task.task_id);
  assert.equal(fs.existsSync(path.join(customDir, "store", "state.json")), true);
  assert.equal(fs.existsSync(path.join(home, ".bunny-acp-conductor", "store", "events", created.task.task_id + ".jsonl")), false);
  await overrideStore.close();

  assert.deepEqual(listTree(minimaxDir), minimaxBefore);
  assert.equal(fs.readFileSync(path.join(minimaxDir, "auth", "sentinel.json"), "utf8"), sentinelBefore);

  const blocked = await expectCode(
    openStore({
      dataDir: path.join(minimaxDir, "v2", "plugin-data"),
      env: {},
      homedir: home
    }),
    STORE_ERROR_CODES.INVALID_DATA_DIR
  );
  assert.equal(blocked.details.reason, "minimax_internal_state_dir");
  assert.equal(fs.existsSync(path.join(minimaxDir, "v2", "plugin-data")), false);
  await expectCode(
    openStore({ dataDir: minimaxDir, env: {}, homedir: home }),
    STORE_ERROR_CODES.INVALID_DATA_DIR
  );

  const customMinimax = path.join(home, "other-minimax-root");
  fs.mkdirSync(customMinimax, { recursive: true });
  await expectCode(
    openStore({
      dataDir: path.join(customMinimax, "state"),
      env: { MINIMAX_DATA_DIR: customMinimax },
      homedir: home
    }),
    STORE_ERROR_CODES.INVALID_DATA_DIR
  );
  assert.equal(fs.existsSync(path.join(customMinimax, "state")), false);
  assert.deepEqual(listTree(minimaxDir), minimaxBefore);
});

test("owner lock rejects a live second instance and takes over stale or PID-reused locks", async (t) => {
  const dir = tempDir(t, "bac-store-lock-");
  const storeA = await openStore({ dataDir: dir, now: makeClock() });
  const lockPath = path.join(dir, ".owner.lock");
  const lockContent = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  assert.equal(lockContent.pid, process.pid);
  assert.ok(lockContent.started_at);
  assert.ok(lockContent.pid_started_at);
  assert.ok(lockContent.instance_id);

  const locked = await expectCode(openStore({ dataDir: dir, now: makeClock() }), ERROR_CODES.CONDUCTOR_INSTANCE_LOCKED);
  assert.equal(locked.retryable, true);
  assert.equal(locked.details.owner.pid, process.pid);
  assert.equal(locked.details.owner.started_at, lockContent.started_at);
  await storeA.close();
  assert.equal(fs.existsSync(lockPath), false);

  // stale lock from a dead process
  fs.writeFileSync(lockPath, JSON.stringify({
    pid: 2147483647,
    pid_started_at: "2020-01-01T00:00:00.000Z",
    token: "stale-dead",
    created_at: "2020-01-01T00:00:00.000Z",
    started_at: "2020-01-01T00:00:00.000Z",
    instance_id: "stale-dead"
  }));
  const storeB = await openStore({ dataDir: dir, now: makeClock() });
  const lockAfterDead = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  assert.equal(lockAfterDead.pid, process.pid);
  assert.notEqual(lockAfterDead.instance_id, "stale-dead");
  await storeB.close();

  // live PID whose creation time differs: PID was reused by a different process
  fs.writeFileSync(lockPath, JSON.stringify({
    pid: 424242,
    pid_started_at: "2020-01-01T00:00:00.000Z",
    token: "reused-pid",
    created_at: "2020-01-01T00:00:00.000Z",
    started_at: "2020-01-01T00:00:00.000Z",
    instance_id: "reused-pid"
  }));
  const reusedProbe = {
    isAlive: (pid) => pid === 424242,
    getStartTime: (pid) => (pid === 424242 ? "2026-12-19T03:00:00.000Z" : null),
    ownStartTime: () => "2026-12-19T03:00:00.000Z"
  };
  const storeC = await openStore({ dataDir: dir, now: makeClock(), processProbe: reusedProbe });
  assert.equal(JSON.parse(fs.readFileSync(lockPath, "utf8")).instance_id !== "reused-pid", true);
  await storeC.close();

  // live PID with matching creation time: lock is held
  fs.writeFileSync(lockPath, JSON.stringify({
    pid: 424242,
    pid_started_at: "2026-12-19T03:00:00.000Z",
    token: "live-owner",
    created_at: "2026-12-19T03:00:00.000Z",
    started_at: "2026-12-19T03:00:00.000Z",
    instance_id: "live-owner"
  }));
  const liveProbe = {
    isAlive: (pid) => pid === 424242,
    getStartTime: (pid) => (pid === 424242 ? "2026-12-19T03:00:01.000Z" : null),
    ownStartTime: () => "2026-12-19T03:00:00.000Z"
  };
  const liveLocked = await expectCode(
    openStore({ dataDir: dir, now: makeClock(), processProbe: liveProbe }),
    ERROR_CODES.CONDUCTOR_INSTANCE_LOCKED
  );
  assert.equal(liveLocked.details.owner.pid, 424242);
  assert.equal(liveLocked.details.owner.started_at, "2026-12-19T03:00:00.000Z");
  fs.unlinkSync(lockPath);

  // malformed old lock file is replaced
  fs.writeFileSync(lockPath, "not-json");
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(lockPath, old, old);
  const storeD = await openStore({ dataDir: dir, now: makeClock() });
  assert.equal(JSON.parse(fs.readFileSync(lockPath, "utf8")).pid, process.pid);
  await storeD.close();
});

test("state file lock serializes concurrent transactions across independent store instances", async (t) => {
  const dir = tempDir(t, "bac-store-cross-");
  const storeA = await openStore({ dataDir: dir, now: makeClock(), ownerLock: false });
  const storeB = await openStore({ dataDir: dir, now: makeClock(30), ownerLock: false });
  t.after(async () => {
    await storeA.close();
    await storeB.close();
  });
  const same = makeInput({ bunny_task_id: "task-shared", idempotency_key: "idem-shared" });
  const results = await Promise.all([
    storeA.createTask(same),
    storeB.createTask(same),
    storeA.createTask(same),
    storeB.createTask(same)
  ]);
  assert.equal(results.filter((result) => result.reused === false).length, 1);
  assert.equal(results.filter((result) => result.reused === true).length, 3);
  assert.equal(new Set(results.map((result) => result.task.task_id)).size, 1);

  const [left, right] = await Promise.all([
    storeA.createTask(makeInput({ bunny_task_id: "task-left", idempotency_key: "idem-left" })),
    storeB.createTask(makeInput({ bunny_task_id: "task-right", idempotency_key: "idem-right" }))
  ]);
  assert.notEqual(left.task.task_id, right.task.task_id);
  const persisted = JSON.parse(fs.readFileSync(storeA.paths.state, "utf8"));
  assert.equal(Object.keys(persisted.tasks).length, 3);
  assert.equal(Object.keys(persisted.turns).length, 3);
  assert.equal(Object.keys(persisted.createIdempotency).length, 3);
  assert.equal(fs.existsSync(path.join(dir, "store", ".state.lock")), false);
});

test("retention policy is configurable, validated and persisted", async (t) => {
  const dir = tempDir(t, "bac-store-policy-");
  const store = await openStore({ dataDir: dir, now: makeClock() });
  assert.deepEqual(store.getRetentionPolicy(), DEFAULT_RETENTION_POLICY);

  await expectCode(store.setRetentionPolicy({ unknown_key: 1 }), STORE_ERROR_CODES.VALIDATION_FAILED);
  await expectCode(store.setRetentionPolicy({ max_events_per_task: -1 }), STORE_ERROR_CODES.VALIDATION_FAILED);
  await expectCode(store.setRetentionPolicy({ max_event_bytes: 0 }), STORE_ERROR_CODES.VALIDATION_FAILED);
  await expectCode(store.setRetentionPolicy({ result_retention_ms: 1.5 }), STORE_ERROR_CODES.VALIDATION_FAILED);
  assert.deepEqual(store.getRetentionPolicy(), DEFAULT_RETENTION_POLICY);

  const policy = await store.setRetentionPolicy({
    max_events_per_task: 3,
    max_event_bytes: 1024,
    superseded_task_retention_ms: 0,
    result_retention_ms: 60000
  });
  assert.deepEqual(policy, {
    max_events_per_task: 3,
    max_event_bytes: 1024,
    superseded_task_retention_ms: 0,
    result_retention_ms: 60000
  });
  assert.deepEqual(store.getRetentionPolicy(), policy);
  assert.deepEqual(JSON.parse(fs.readFileSync(store.paths.state, "utf8")).retention, policy);
  await store.close();

  const reopened = await openStore({ dataDir: dir, now: makeClock() });
  t.after(() => reopened.close());
  assert.deepEqual(reopened.getRetentionPolicy(), policy);
});

test("event retention trims the oldest contiguous prefix and advances earliest_available_seq", async (t) => {
  const dir = tempDir(t, "bac-store-events-");
  const store = await openStore({ dataDir: dir, now: makeClock() });
  t.after(() => store.close());
  const created = await store.createTask(makeInput());
  const taskId = created.task.task_id;
  const file = store.paths.eventsFile(taskId);
  fs.writeFileSync(file, eventLines(10));

  await store.setRetentionPolicy({ max_events_per_task: 3 });
  // Lowering the retention limit immediately re-applies to existing event logs.
  const keptLines = fs.readFileSync(file, "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line));
  assert.deepEqual(keptLines.map((event) => event.seq), [8, 9, 10]);
  assert.equal(store.getTask(taskId).earliest_available_seq, 8);
  assert.equal(store.getTask(taskId).last_event_seq, 10);
  assert.equal(JSON.parse(fs.readFileSync(store.paths.state, "utf8")).tasks[taskId].earliest_available_seq, 8);
  const first = await store.applyEventRetention(taskId);
  assert.deepEqual(first, {
    task_id: taskId,
    trimmed: 0,
    kept: 3,
    earliest_available_seq: 8,
    last_event_seq: 10,
    discarded_trailing: 0
  });

  const second = await store.applyEventRetention(taskId);
  assert.equal(second.trimmed, 0);
  assert.equal(second.kept, 3);
  assert.equal(second.earliest_available_seq, 8);
  assert.equal(second.last_event_seq, 10);

  fs.appendFileSync(file, '{"seq":11,"type":"partial');
  const third = await store.applyEventRetention(taskId);
  assert.equal(third.discarded_trailing, 1);
  assert.equal(third.trimmed, 0);
  assert.equal(fs.readFileSync(file, "utf8").trim().split(/\r?\n/).length, 3);

  await store.setRetentionPolicy({ max_events_per_task: 0 });
  assert.equal(store.getTask(taskId).earliest_available_seq, 11);
  assert.equal(fs.readFileSync(file, "utf8"), "");
  const emptied = await store.applyEventRetention(taskId);
  assert.equal(emptied.trimmed, 0);
  assert.equal(emptied.kept, 0);
  assert.equal(emptied.earliest_available_seq, 11);
  assert.equal(emptied.last_event_seq, 10);

  // a corrupt middle line is rejected without changing task state or the file
  fs.writeFileSync(file, [
    JSON.stringify({ seq: 12, type: "ok" }),
    "not-json",
    JSON.stringify({ seq: 13, type: "ok" })
  ].join("\n") + "\n");
  const before = store.getTask(taskId);
  await expectCode(store.applyEventRetention(taskId), STORE_ERROR_CODES.CORRUPT);
  assert.deepEqual(store.getTask(taskId), before);
  assert.match(fs.readFileSync(file, "utf8"), /not-json/);
});

test("superseded task cleanup removes old tasks, turns and artifacts without touching the current task", async (t) => {
  const dir = tempDir(t, "bac-store-purge-");
  const store = await openStore({ dataDir: dir, now: makeClock() });
  t.after(() => store.close());
  const input = makeInput({ bunny_task_id: "task-superseded", idempotency_key: "idem-superseded" });
  const oldTask = await store.createTask(input);
  await store.transitionTask({ task_id: oldTask.task.task_id, to: "starting" });
  await store.transitionTurn({ turn_id: oldTask.turn.turn_id, to: "failed", patch: { error: sampleError() } });
  const current = await store.createTask(input);
  assert.equal(current.reattempt, true);

  const oldFiles = [
    store.paths.eventsFile(oldTask.task.task_id),
    store.paths.turnRequestFile(oldTask.turn.turn_id),
    store.paths.resultFile(oldTask.turn.turn_id)
  ];
  fs.writeFileSync(oldFiles[0], eventLines(1));
  fs.writeFileSync(oldFiles[1], '{"request":"old"}');
  fs.writeFileSync(oldFiles[2], '{"status":"failed"}');
  const currentFiles = [
    store.paths.eventsFile(current.task.task_id),
    store.paths.turnRequestFile(current.turn.turn_id)
  ];
  fs.writeFileSync(currentFiles[0], eventLines(1));
  fs.writeFileSync(currentFiles[1], '{"request":"current"}');
  fs.writeFileSync(store.paths.resultFile(current.turn.turn_id), '{"status":"completed"}');

  const noPolicy = await store.purgeSupersededTasks({ now: "2026-12-19T04:00:00.000Z" });
  assert.deepEqual(noPolicy, { removed_task_ids: [], removed_files: 0 });
  assert.ok(store.getTask(oldTask.task.task_id));

  await store.setRetentionPolicy({ superseded_task_retention_ms: 3600000 });
  const notExpired = await store.purgeSupersededTasks({ now: "2026-12-19T03:10:00.000Z" });
  assert.deepEqual(notExpired.removed_task_ids, []);
  assert.ok(store.getTask(oldTask.task.task_id));

  await store.setRetentionPolicy({ superseded_task_retention_ms: 0 });
  const purged = await store.purgeSupersededTasks({ now: "2026-12-19T04:00:00.000Z" });
  assert.deepEqual(purged.removed_task_ids, [oldTask.task.task_id]);
  assert.equal(purged.removed_files, 3);
  for (const file of oldFiles) assert.equal(fs.existsSync(file), false, file);
  for (const file of currentFiles) assert.equal(fs.existsSync(file), true, file);
  assert.equal(fs.existsSync(store.paths.resultFile(current.turn.turn_id)), true);

  assert.equal(store.getTask(oldTask.task.task_id), null);
  assert.equal(store.getTurn(oldTask.turn.turn_id), null);
  assert.ok(store.getTask(current.task.task_id));
  assert.ok(store.getTurn(current.turn.turn_id));
  assert.equal(store.lookupCreateIdempotency({
    bunny_item_id: input.bunny_item_id,
    bunny_task_id: input.bunny_task_id,
    idempotency_key: input.idempotency_key
  }).task_id, current.task.task_id);
  assert.deepEqual(store.listTasksByBunny(input.bunny_item_id, input.bunny_task_id).map((task) => task.task_id), [current.task.task_id]);
});

test("expired terminal results are pruned by policy while turn state stays intact", async (t) => {
  const dir = tempDir(t, "bac-store-results-");
  const store = await openStore({ dataDir: dir, now: makeClock() });
  t.after(() => store.close());
  const created = await createCompletedTask(store, { bunny_task_id: "task-results", idempotency_key: "idem-results" }, "sess-results");
  await store.writeTurnResult({
    task_id: created.task.task_id,
    turn_id: created.turn.turn_id,
    result: { status: "completed", stop_reason: "end_turn", prompt_delivered: true, finalized_at: "2026-12-19T03:00:00.000Z" }
  });
  const resultFile = store.paths.resultFile(created.turn.turn_id);
  assert.equal(fs.existsSync(resultFile), true);

  assert.deepEqual(await store.purgeExpiredResults({ now: "2026-12-19T05:00:00.000Z" }), { removed_turn_ids: [] });
  await store.setRetentionPolicy({ result_retention_ms: 3600000 });
  assert.deepEqual(await store.purgeExpiredResults({ now: "2026-12-19T03:30:00.000Z" }), { removed_turn_ids: [] });
  assert.equal(fs.existsSync(resultFile), true);

  const purged = await store.purgeExpiredResults({ now: "2026-12-19T05:00:00.000Z" });
  assert.deepEqual(purged.removed_turn_ids, [created.turn.turn_id]);
  assert.equal(fs.existsSync(resultFile), false);
  assert.equal(store.getTurn(created.turn.turn_id).phase, "completed");
  assert.equal(store.getTask(created.task.task_id).status, "completed");
  assert.equal(store.readTurnResult(created.turn.turn_id), null);
});

test("runRetention applies event trimming, superseded cleanup and result pruning together", async (t) => {
  const dir = tempDir(t, "bac-store-run-retention-");
  const store = await openStore({ dataDir: dir, now: makeClock() });
  t.after(() => store.close());

  const oldInput = makeInput({ bunny_task_id: "task-old", idempotency_key: "idem-old" });
  const oldTask = await store.createTask(oldInput);
  await store.transitionTask({ task_id: oldTask.task.task_id, to: "starting" });
  await store.transitionTurn({ turn_id: oldTask.turn.turn_id, to: "failed", patch: { error: sampleError() } });
  const superseded = await store.createTask(oldInput);
  await store.bindSession({ task_id: superseded.task.task_id, external_session_id: "sess-current" });
  await store.transitionTask({ task_id: superseded.task.task_id, to: "starting" });
  await store.transitionTurn({ turn_id: superseded.turn.turn_id, to: "dispatching" });
  await store.transitionTurn({ turn_id: superseded.turn.turn_id, to: "dispatched" });
  await store.transitionTurn({ turn_id: superseded.turn.turn_id, to: "completed", patch: { stop_reason: "end_turn" } });
  await store.writeTurnResult({
    task_id: superseded.task.task_id,
    turn_id: superseded.turn.turn_id,
    result: { status: "completed", stop_reason: "end_turn", prompt_delivered: true, finalized_at: "2026-12-19T03:00:00.000Z" }
  });
  fs.writeFileSync(store.paths.eventsFile(oldTask.task.task_id), eventLines(8));
  fs.writeFileSync(store.paths.eventsFile(superseded.task.task_id), eventLines(8));
  fs.writeFileSync(store.paths.turnRequestFile(oldTask.turn.turn_id), "{}");

  await store.setRetentionPolicy({
    max_events_per_task: 2,
    superseded_task_retention_ms: 0,
    result_retention_ms: 0
  });
  const report = await store.runRetention({ now: "2026-12-19T06:00:00.000Z" });
  assert.equal(report.events.length, 2);
  const currentEvents = report.events.find((entry) => entry.task_id === superseded.task.task_id);
  assert.equal(currentEvents.trimmed, 0);
  assert.equal(currentEvents.kept, 2);
  assert.equal(currentEvents.earliest_available_seq, 7);
  assert.deepEqual(report.superseded_tasks.removed_task_ids, [oldTask.task.task_id]);
  assert.equal(report.superseded_tasks.removed_files, 2);
  assert.deepEqual(report.results.removed_turn_ids, [superseded.turn.turn_id]);

  assert.equal(store.getTask(oldTask.task.task_id), null);
  assert.equal(fs.existsSync(store.paths.eventsFile(oldTask.task.task_id)), false);
  assert.equal(store.getTask(superseded.task.task_id).earliest_available_seq, 7);
  const currentLines = fs.readFileSync(store.paths.eventsFile(superseded.task.task_id), "utf8").trim().split(/\r?\n/);
  assert.equal(currentLines.length, 2);
  assert.equal(JSON.parse(currentLines[0]).seq, 7);
  assert.equal(fs.existsSync(store.paths.resultFile(superseded.turn.turn_id)), false);
  assert.equal(store.getTurn(superseded.turn.turn_id).phase, "completed");
});

test("repairCreateIdempotencyIndex adds missing entries, removes dangling entries and follows superseded chains", async (t) => {
  const dir = tempDir(t, "bac-store-repair-");
  const store = await openStore({ dataDir: dir, now: makeClock() });
  const firstInput = makeInput({ bunny_task_id: "task-first", idempotency_key: "idem-first" });
  const first = await store.createTask(firstInput);

  const supersededInput = makeInput({ bunny_task_id: "task-chain", idempotency_key: "idem-chain" });
  const oldChain = await store.createTask(supersededInput);
  await store.transitionTask({ task_id: oldChain.task.task_id, to: "starting" });
  await store.transitionTurn({ turn_id: oldChain.turn.turn_id, to: "failed", patch: { error: sampleError() } });
  const newChain = await store.createTask(supersededInput);
  assert.equal(newChain.reattempt, true);
  await store.close();

  const statePath = path.join(dir, "store", "state.json");
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  const firstKey = createIndexKey("item-1", "task-first", "idem-first");
  delete state.createIdempotency[firstKey];
  const danglingKey = createIndexKey("item-x", "task-y", "idem-z");
  state.createIdempotency[danglingKey] = {
    bunny_item_id: "item-x",
    bunny_task_id: "task-y",
    idempotency_key: "idem-z",
    task_id: "ct_missing",
    request_fingerprint: "b".repeat(64),
    updated_at: "2026-12-19T03:00:00.000Z"
  };
  const chainKey = createIndexKey("item-1", "task-chain", "idem-chain");
  state.createIdempotency[chainKey].task_id = oldChain.task.task_id;
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n");

  const reopened = await openStore({ dataDir: dir, now: makeClock() });
  t.after(() => reopened.close());
  const repair = await reopened.repairCreateIdempotencyIndex();
  assert.deepEqual(repair, { removed: 1, repointed: 1, added: 1 });
  assert.equal(reopened.lookupCreateIdempotency({
    bunny_item_id: "item-1",
    bunny_task_id: "task-first",
    idempotency_key: "idem-first"
  }).task_id, first.task.task_id);
  assert.equal(reopened.lookupCreateIdempotency({
    bunny_item_id: "item-x",
    bunny_task_id: "task-y",
    idempotency_key: "idem-z"
  }), null);
  assert.equal(reopened.lookupCreateIdempotency({
    bunny_item_id: "item-1",
    bunny_task_id: "task-chain",
    idempotency_key: "idem-chain"
  }).task_id, newChain.task.task_id);

  assert.deepEqual(await reopened.repairCreateIdempotencyIndex(), { removed: 0, repointed: 0, added: 0 });
  const persisted = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.deepEqual(Object.keys(persisted.createIdempotency).sort(), [chainKey, firstKey].sort());
});
