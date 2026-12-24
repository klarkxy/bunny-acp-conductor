import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { isProcessAlive, observeProcessIncarnation, ownProcessStartTime } from "../src/store/process-info.mjs";

// Adapted from openclaw/acpx test/process-identity.test.ts @ efc2088abc49b0cb4fb867b4df9707b5ce90f72e.
const identity = { pid: 2000001, process_started_at: "2026-09-21T10:00:01.123Z" };
const alive = { isAlive: () => true, getStartTime: () => identity.process_started_at };

test("Windows identity probes retain precision and filter the requested PID", async () => {
  const birth = "2026-09-21T10:00:01.1234567Z";
  const expected = { ...identity, process_started_at: birth };
  const getStartTime = (pid) => pid === identity.pid ? birth : null;
  assert.equal(await observeProcessIncarnation(expected, { ...alive, getStartTime }), "matching");
  assert.equal(await observeProcessIncarnation(expected, {
    ...alive, getStartTime: () => "2026-09-21T10:00:01.1234568Z"
  }), "gone");
});

test("only confirmed ESRCH is dead and avoids launching an identity helper", async (t) => {
  let code = "ESRCH";
  t.mock.method(process, "kill", () => { throw Object.assign(new Error(), { code }); });
  assert.equal(await observeProcessIncarnation(identity), "gone");
  code = "EPERM";
  assert.equal(isProcessAlive(identity.pid), true);
  assert.equal(await observeProcessIncarnation(identity), "unknown");
  code = "EIO";
  assert.equal(await observeProcessIncarnation(identity), "unknown");
});

test("missing and malformed creation times preserve uncertain custody", async () => {
  for (const value of [null, undefined, "", "invalid", "2026-02-30T10:00:01Z"]) {
    assert.equal(await observeProcessIncarnation({ ...identity, process_started_at: value }, alive), "unknown");
    assert.equal(await observeProcessIncarnation(identity, { ...alive, getStartTime: () => value }), "unknown");
  }
  for (const method of ["isAlive", "getStartTime"]) {
    const probe = { ...alive, [method]: async () => { throw new Error("query unavailable"); } };
    assert.equal(await observeProcessIncarnation(identity, probe), "unknown");
  }
});

test("missing creation time still confirms absence on ESRCH while malformed values stay unknown", async () => {
  const dead = { isAlive: () => false, getStartTime: () => assert.fail("must not query dead pid") };
  assert.equal(await observeProcessIncarnation({ ...identity, process_started_at: null }, dead), "gone");
  assert.equal(await observeProcessIncarnation({ ...identity, process_started_at: undefined }, dead), "gone");
  for (const malformed of ["", "invalid", "2026-02-30T10:00:01Z"]) {
    assert.equal(await observeProcessIncarnation({ ...identity, process_started_at: malformed }, dead), "unknown");
  }
});

test("invalid PID input launches no helper", async (t) => {
  const isAlive = t.mock.fn(() => false);
  for (const pid of [0, -1, Number.NaN, Infinity, 1.5]) {
    assert.equal(await observeProcessIncarnation({ ...identity, pid }, { isAlive }), "unknown");
  }
  assert.equal(isAlive.mock.callCount(), 0);
});

test("identity query timeout reports uncertainty", { timeout: 2000 }, async () => {
  for (const method of ["isAlive", "getStartTime"]) {
    const probe = { ...alive, [method]: () => new Promise(() => {}), timeoutMs: 10 };
    assert.equal(await observeProcessIncarnation(identity, probe), "unknown");
  }
});

test("new probes never reuse an earlier PID identity observation", async () => {
  let birth = identity.process_started_at;
  const probe = { isAlive: async () => true, getStartTime: async () => birth };
  assert.equal(await observeProcessIncarnation(identity, probe), "matching");
  birth = "2026-09-21T10:00:02.123Z";
  assert.equal(await observeProcessIncarnation(identity, probe), "gone");
  const observations = [identity.process_started_at, birth];
  probe.getStartTime = () => observations.shift();
  assert.deepEqual(await Promise.all([observeProcessIncarnation(identity, probe), observeProcessIncarnation(identity, probe)]),
    ["matching", "gone"]);
  assert.equal(await observeProcessIncarnation(identity, { isAlive: () => false }), "gone");
});

test("self creation time matches an independent OS query from another process", () => {
  const start = ownProcessStartTime();
  assert.ok(start);
  const child = spawnSync(process.execPath, ["--input-type=module", "-e",
    'import { getProcessStartTime } from "./src/store/process-info.mjs"; console.log(getProcessStartTime(process.ppid));'
  ], { cwd: new URL("../", import.meta.url), encoding: "utf8", timeout: 10000 });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout.trim(), start);
});
