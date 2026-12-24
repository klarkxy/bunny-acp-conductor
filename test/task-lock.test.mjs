import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { withTaskLock } from "../src/store/lock-file.mjs";
import { StoreError } from "../src/store/errors.mjs";

const owner = { instance_id: randomUUID(), pid: process.pid, process_started_at: null };
const child = `
  import { withTaskLock } from "${new URL("../src/store/lock-file.mjs", import.meta.url).href}";
  import fs from "node:fs";
  const file = process.argv[1];
  const owner = { instance_id: crypto.randomUUID(), pid: process.pid, process_started_at: null };
`;

function taskFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "task-lock-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "task.json");
}

test("task lock returns synchronously and releases on callback failure", (t) => {
  const file = taskFile(t);
  const failure = new Error("callback failed");
  assert.throws(() => withTaskLock(file, owner, () => { throw failure; }), (e) => e === failure);
  assert.equal(withTaskLock(file, owner, () => 42), 42);
});

test("an old live task lock blocks another process but allows unrelated tasks", (t) => {
  const file = taskFile(t);
  withTaskLock(file, owner, () => {
    const lock = file + ".lock";
    const payload = JSON.parse(fs.readFileSync(lock, "utf8"));
    fs.writeFileSync(lock, JSON.stringify({ ...payload, created_at: new Date(0).toISOString() }));
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", child + `
      withTaskLock(file.replace(".json", "-other.json"), owner, () => {});
      try {
        withTaskLock(file, owner, () => process.exit(2));
      } catch (error) {
        console.log(error.code, error.details.reason);
      }
    `, file], { encoding: "utf8", timeout: 5000 });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "task_owner_conflict lock_busy");
  });
});

test("release preserves a replacement token and unreadable ownership blocks writes", (t) => {
  const file = taskFile(t);
  const lock = file + ".lock";
  const replacement = JSON.stringify({ ...owner, token: randomUUID() });
  withTaskLock(file, owner, () => fs.writeFileSync(lock, replacement));
  assert.equal(fs.readFileSync(lock, "utf8"), replacement);
  fs.writeFileSync(lock, "{");
  assert.throws(() => withTaskLock(file, owner, assert.fail), (e) =>
    e instanceof StoreError && e.code === "task_owner_conflict" && e.details.reason === "lock_busy");
  assert.equal(fs.readFileSync(lock, "utf8"), "{");
});

test("concurrent processes recover a crashed holder and serialize increments", async (t) => {
  const file = taskFile(t);
  fs.writeFileSync(file, "0");
  const crash = spawnSync(process.execPath, ["--input-type=module", "-e",
    child + "withTaskLock(file, owner, () => process.exit(17));", file]);
  assert.equal(crash.status, 17);
  const increment = child + `
    withTaskLock(file, owner, () => {
      const value = Number(fs.readFileSync(file, "utf8"));
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      fs.writeFileSync(file, String(value + 1));
    });
  `;
  await Promise.all(Array.from({ length: 4 }, () =>
    promisify(execFile)(process.execPath, ["--input-type=module", "-e", increment, file], { timeout: 5000 })));
  assert.equal(fs.readFileSync(file, "utf8"), "4");
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ["task.json"]);
});

test("crashed reclaim markers with dead owners are recovered while corrupt markers stay busy", (t) => {
  const file = taskFile(t);
  const lock = file + ".lock";
  const deadHolder = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
  const deadReclaimer = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
  assert.ok(Number.isInteger(deadHolder.pid) && deadHolder.pid > 0);
  assert.ok(Number.isInteger(deadReclaimer.pid) && deadReclaimer.pid > 0);
  const lockToken = randomUUID();
  fs.writeFileSync(lock, JSON.stringify({
    instance_id: randomUUID(),
    pid: deadHolder.pid,
    process_started_at: null,
    token: lockToken,
    created_at: new Date().toISOString()
  }));
  const marker = `${lock}.reclaim.${lockToken}`;
  fs.writeFileSync(marker, JSON.stringify({
    instance_id: randomUUID(),
    pid: deadReclaimer.pid,
    process_started_at: null,
    token: randomUUID(),
    created_at: new Date().toISOString()
  }));

  assert.equal(withTaskLock(file, owner, () => "recovered"), "recovered");
  assert.deepEqual(fs.readdirSync(path.dirname(file)), []);

  // An unreadable or empty reclaim marker cannot prove its creator exited and must keep writes blocked.
  const lockToken2 = randomUUID();
  fs.writeFileSync(lock, JSON.stringify({
    instance_id: randomUUID(),
    pid: deadHolder.pid,
    process_started_at: null,
    token: lockToken2,
    created_at: new Date().toISOString()
  }));
  fs.writeFileSync(`${lock}.reclaim.${lockToken2}`, "");
  assert.throws(() => withTaskLock(file, owner, assert.fail), (e) =>
    e instanceof StoreError && e.code === "task_owner_conflict" && e.details.reason === "lock_busy");
});

test("release I/O errors retry transient unlink failures and never mask callback results or errors", (t) => {
  const file = taskFile(t);
  const lock = file + ".lock";
  const origUnlink = fs.unlinkSync;
  let releaseAttempts = 0;
  t.mock.method(fs, "unlinkSync", (target) => {
    if (target === lock && releaseAttempts++ === 0) {
      throw Object.assign(new Error("transient EPERM"), { code: "EPERM" });
    }
    return origUnlink(target);
  });
  assert.equal(withTaskLock(file, owner, () => "ok-after-retry"), "ok-after-retry");
  assert.equal(releaseAttempts, 2);
  assert.equal(fs.existsSync(lock), false);

  // Persistent release failure must preserve both callback return values and callback errors.
  t.mock.restoreAll();
  const persistentFailure = new Error("callback boom");
  t.mock.method(fs, "unlinkSync", (target) => {
    if (target === lock) throw Object.assign(new Error("permanent EPERM"), { code: "EPERM" });
    return origUnlink(target);
  });
  assert.equal(withTaskLock(file, owner, () => "committed"), "committed");
  origUnlink(lock);
  assert.throws(() => withTaskLock(file, owner, () => { throw persistentFailure; }), (e) => e === persistentFailure);
  origUnlink(lock);
});
