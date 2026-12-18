import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CURRENT_STATE_SCHEMA_VERSION,
  DEFAULT_RETENTION_POLICY,
  STORE_ERROR_CODES,
  openStore,
  createIndexKey
} from "../src/store.mjs";
import { migrateStateDocument } from "../src/store/migrations.mjs";

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bac-store-migrate-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const FIXED_NOW = "2026-12-19T02:00:00.000Z";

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

test("a fresh data directory receives a schemaVersion 1 state document", async (t) => {
  const dir = tempDir(t);
  const store = await openStore({ dataDir: dir, now: () => FIXED_NOW });
  t.after(() => store.close());
  assert.equal(store.schemaVersion, CURRENT_STATE_SCHEMA_VERSION);
  assert.equal(CURRENT_STATE_SCHEMA_VERSION, 1);
  const state = JSON.parse(fs.readFileSync(path.join(dir, "store", "state.json"), "utf8"));
  assert.deepEqual(state, {
    schemaVersion: 1,
    updated_at: FIXED_NOW,
    tasks: {},
    bindings: {},
    turns: {},
    createIdempotency: {},
    retention: { ...DEFAULT_RETENTION_POLICY }
  });
  for (const subdir of ["store/events", "store/turns", "store/results", "logs"]) {
    assert.equal(fs.statSync(path.join(dir, subdir)).isDirectory(), true, subdir);
  }
});

test("a legacy unversioned state document is migrated to v1 with a backup of the original", async (t) => {
  const dir = tempDir(t);
  const storeDir = path.join(dir, "store");
  fs.mkdirSync(storeDir, { recursive: true });
  const legacy = {
    tasks: [
      {
        task_id: "ct_legacy",
        bunny_item_id: "item-old",
        bunny_task_id: "task-old",
        agent_profile_id: "example-agent",
        cwd: "/workspace/legacy",
        idempotency_key: "legacy-key",
        request_fingerprint: "b".repeat(64),
        status: "completed"
      }
    ],
    turns: [
      {
        turn_id: "trn_legacy",
        task_id: "ct_legacy",
        seq: 1,
        prompt_sha256: "a".repeat(64),
        prompt_bytes: 3,
        prompt_summary: "old",
        phase: "completed",
        stop_reason: "end_turn"
      }
    ],
    bindings: [
      {
        task_id: "ct_legacy",
        external_session_id: "sess-legacy",
        agent_profile_id: "example-agent",
        cwd: "/workspace/legacy"
      }
    ],
    createIdempotency: []
  };
  const statePath = path.join(storeDir, "state.json");
  fs.writeFileSync(statePath, JSON.stringify(legacy, null, 2));

  const store = await openStore({ dataDir: dir, now: () => FIXED_NOW });
  t.after(() => store.close());

  const backupPath = path.join(storeDir, "state.json.v0.bak");
  assert.equal(fs.existsSync(backupPath), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(backupPath, "utf8")), legacy);

  const migrated = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(migrated.schemaVersion, 1);
  assert.equal(migrated.updated_at, FIXED_NOW);
  assert.deepEqual(migrated.retention, { ...DEFAULT_RETENTION_POLICY });
  assert.deepEqual(Object.keys(migrated.tasks), ["ct_legacy"]);
  assert.deepEqual(Object.keys(migrated.turns), ["trn_legacy"]);
  assert.deepEqual(Object.keys(migrated.bindings), ["ct_legacy"]);

  const task = migrated.tasks.ct_legacy;
  assert.equal(task.current_turn_id, "trn_legacy");
  assert.equal(task.last_event_seq, 0);
  assert.equal(task.earliest_available_seq, 1);
  assert.equal(task.last_event_at, null);
  assert.equal(task.cancel_requested_at, null);
  assert.equal(task.last_error, null);
  assert.equal(task.superseded_by_task_id, null);
  assert.equal(task.created_at, FIXED_NOW);
  assert.equal(task.updated_at, FIXED_NOW);

  const turn = migrated.turns.trn_legacy;
  assert.equal(turn.external_session_id, "sess-legacy");
  assert.equal(turn.idempotency_key, null);
  assert.equal(turn.jsonrpc_request_id, null);
  assert.equal(turn.started_at, FIXED_NOW);
  assert.equal(turn.dispatching_at, null);
  assert.equal(turn.dispatched_at, null);
  assert.equal(turn.finished_at, null);
  assert.equal(turn.forced_cancel, null);
  assert.equal(turn.reason, null);
  assert.equal(turn.prompt_delivered, "unknown");

  const binding = migrated.bindings.ct_legacy;
  assert.equal(binding.protocol_version, 1);
  assert.equal(binding.last_turn_seq, 0);
  assert.deepEqual(binding.capabilities_snapshot, {
    load_session: false,
    session_resume: false,
    prompt_capabilities: null
  });
  assert.equal(binding.created_at, FIXED_NOW);

  const indexKey = createIndexKey("item-old", "task-old", "legacy-key");
  assert.deepEqual(migrated.createIdempotency[indexKey], {
    bunny_item_id: "item-old",
    bunny_task_id: "task-old",
    idempotency_key: "legacy-key",
    task_id: "ct_legacy",
    request_fingerprint: "b".repeat(64),
    updated_at: FIXED_NOW
  });

  assert.equal(store.getTask("ct_legacy").current_turn_id, "trn_legacy");
  assert.equal(store.getBindingBySessionId("sess-legacy").task_id, "ct_legacy");
  assert.equal(store.listTurns("ct_legacy").length, 1);
  assert.equal(store.lookupCreateIdempotency({
    bunny_item_id: "item-old",
    bunny_task_id: "task-old",
    idempotency_key: "legacy-key"
  }).task_id, "ct_legacy");

  // A second open uses the migrated v1 file without creating another backup.
  await store.close();
  const reopened = await openStore({ dataDir: dir, now: () => FIXED_NOW });
  t.after(() => reopened.close());
  assert.equal(reopened.getTask("ct_legacy").task_id, "ct_legacy");
  assert.equal(fs.existsSync(path.join(storeDir, "state.json.v1.bak")), false);
});

test("a newer schema version is refused without modifying the state file or keeping the owner lock", async (t) => {
  const dir = tempDir(t);
  const storeDir = path.join(dir, "store");
  fs.mkdirSync(storeDir, { recursive: true });
  const statePath = path.join(storeDir, "state.json");
  const raw = JSON.stringify({ schemaVersion: 99, tasks: {}, bindings: {}, turns: {}, createIdempotency: {} });
  fs.writeFileSync(statePath, raw);

  const error = await expectCode(
    openStore({ dataDir: dir, now: () => FIXED_NOW }),
    STORE_ERROR_CODES.SCHEMA_TOO_NEW
  );
  assert.equal(error.details.found_version, 99);
  assert.equal(error.details.supported_version, 1);
  assert.match(error.message, /newer than supported/);
  assert.equal(fs.readFileSync(statePath, "utf8"), raw);
  assert.equal(fs.existsSync(path.join(storeDir, "state.json.v99.bak")), false);
  assert.equal(fs.existsSync(path.join(dir, ".owner.lock")), false);

  fs.writeFileSync(statePath, JSON.stringify({
    schemaVersion: 1,
    updated_at: FIXED_NOW,
    tasks: {},
    bindings: {},
    turns: {},
    createIdempotency: {},
    retention: { ...DEFAULT_RETENTION_POLICY }
  }));
  const store = await openStore({ dataDir: dir, now: () => FIXED_NOW });
  t.after(() => store.close());
  assert.equal(store.schemaVersion, 1);
});

test("corrupt state files fail with store_corrupt and remain untouched", async (t) => {
  const dir = tempDir(t);
  const storeDir = path.join(dir, "store");
  fs.mkdirSync(storeDir, { recursive: true });
  const statePath = path.join(storeDir, "state.json");

  fs.writeFileSync(statePath, "{ not json");
  const jsonError = await expectCode(openStore({ dataDir: dir }), STORE_ERROR_CODES.CORRUPT);
  assert.match(jsonError.message, /not valid JSON/);
  assert.equal(fs.readFileSync(statePath, "utf8"), "{ not json");
  assert.equal(fs.existsSync(path.join(dir, ".owner.lock")), false);

  const badShape = JSON.stringify({
    schemaVersion: 1,
    tasks: [],
    bindings: {},
    turns: {},
    createIdempotency: {}
  });
  fs.writeFileSync(statePath, badShape);
  const shapeError = await expectCode(openStore({ dataDir: dir }), STORE_ERROR_CODES.CORRUPT);
  assert.match(shapeError.message, /validation failed/);
  assert.equal(fs.readFileSync(statePath, "utf8"), badShape);
  assert.equal(fs.existsSync(path.join(dir, ".owner.lock")), false);

  fs.writeFileSync(statePath, JSON.stringify({
    schemaVersion: "one",
    tasks: {},
    bindings: {},
    turns: {},
    createIdempotency: {}
  }));
  await expectCode(openStore({ dataDir: dir }), STORE_ERROR_CODES.CORRUPT);
});

test("the migration framework applies sequential migrations and reports missing or broken steps", () => {
  const migrations = {
    0: (doc) => ({ ...doc, schemaVersion: 1, stepZero: true }),
    1: (doc) => ({ ...doc, schemaVersion: 2, stepOne: true })
  };
  const result = migrateStateDocument(
    { schemaVersion: 0, payload: "x" },
    { migrations, targetVersion: 2, now: () => FIXED_NOW }
  );
  assert.equal(result.state.schemaVersion, 2);
  assert.equal(result.state.stepZero, true);
  assert.equal(result.state.stepOne, true);
  assert.equal(result.state.payload, "x");
  assert.equal(result.fromVersion, 0);
  assert.equal(result.toVersion, 2);
  assert.equal(result.migrated, true);
  assert.deepEqual(result.applied, [
    { from_version: 0, to_version: 1 },
    { from_version: 1, to_version: 2 }
  ]);

  const current = migrateStateDocument({ schemaVersion: 1, tasks: {} });
  assert.equal(current.migrated, false);
  assert.deepEqual(current.applied, []);

  let missingError = null;
  try {
    migrateStateDocument({ schemaVersion: 1 }, { migrations: {}, targetVersion: 2 });
  } catch (error) {
    missingError = error;
  }
  assert.equal(missingError.code, STORE_ERROR_CODES.MIGRATION_FAILED);
  assert.deepEqual(missingError.details, { from_version: 1, to_version: 2 });

  let throwingError = null;
  try {
    migrateStateDocument({ schemaVersion: 0 }, {
      targetVersion: 1,
      migrations: {
        0: () => {
          throw new Error("boom");
        }
      }
    });
  } catch (error) {
    throwingError = error;
  }
  assert.equal(throwingError.code, STORE_ERROR_CODES.MIGRATION_FAILED);
  assert.match(throwingError.message, /boom/);

  let invalidResultError = null;
  try {
    migrateStateDocument({ schemaVersion: 0 }, {
      targetVersion: 1,
      migrations: { 0: (doc) => ({ ...doc, schemaVersion: 2 }) }
    });
  } catch (error) {
    invalidResultError = error;
  }
  assert.equal(invalidResultError.code, STORE_ERROR_CODES.MIGRATION_FAILED);

  let notObjectError = null;
  try {
    migrateStateDocument([]);
  } catch (error) {
    notObjectError = error;
  }
  assert.equal(notObjectError.code, STORE_ERROR_CODES.CORRUPT);

  let badVersionError = null;
  try {
    migrateStateDocument({ schemaVersion: 1.5 });
  } catch (error) {
    badVersionError = error;
  }
  assert.equal(badVersionError.code, STORE_ERROR_CODES.CORRUPT);
});
