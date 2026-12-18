import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { STORE_ERROR_CODES, openStore } from "../src/store.mjs";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const OWNER_LOCK_URL = pathToFileURL(path.join(ROOT, "src", "store", "owner-lock.mjs")).href;
const FS_UTILS_URL = pathToFileURL(path.join(ROOT, "src", "store", "fs-utils.mjs")).href;

function tempDir(t, prefix = "bac-lock-race-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function runChild(script) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("close", (code) => {
      const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
      let parsed = null;
      try {
        parsed = lines.length > 0 ? JSON.parse(lines[lines.length - 1]) : null;
      } catch {
        parsed = null;
      }
      resolve({ code, parsed, stdout, stderr });
    });
  });
}

async function runBarrierRace({ roundDir, count, scriptFor }) {
  fs.mkdirSync(roundDir, { recursive: true });
  const goPath = path.join(roundDir, "go");
  const readyPaths = Array.from({ length: count }, (_, index) => path.join(roundDir, `ready-${index}`));
  const runs = readyPaths.map((readyPath, index) => runChild(scriptFor({ index, readyPath, goPath })));
  let allReady = false;
  for (let attempt = 0; attempt < 4000; attempt += 1) {
    if (readyPaths.every((readyPath) => fs.existsSync(readyPath))) {
      allReady = true;
      break;
    }
    await sleep(5);
  }
  if (!allReady) {
    fs.writeFileSync(goPath, "go");
    const settled = await Promise.all(runs);
    throw new Error(`barrier did not open; children=${JSON.stringify(settled.map((run) => ({ code: run.code, stdout: run.stdout, stderr: run.stderr })))}`);
  }
  fs.writeFileSync(goPath, "go");
  return Promise.all(runs);
}

function raceProbeSource() {
  return `const probe = {
  isAlive: (pid) => {
    if (pid === process.pid) return true;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return Boolean(error && error.code === "EPERM");
    }
  },
  getStartTime: () => null,
  ownStartTime: () => "2026-12-19T05:00:00.000Z"
};`;
}

test("12 concurrent processes racing for a stale owner lock produce exactly one active holder", async (t) => {
  const root = tempDir(t);
  const count = 12;
  for (let round = 0; round < 3; round += 1) {
    const roundDir = path.join(root, `round-${round}`);
    fs.mkdirSync(roundDir, { recursive: true });
    const lockPath = path.join(roundDir, ".owner.lock");
    fs.writeFileSync(lockPath, JSON.stringify({
      pid: 2147483647,
      pid_started_at: "2020-01-01T00:00:00.000Z",
      token: "stale-owner",
      instance_id: "stale-owner",
      created_at: "2020-01-01T00:00:00.000Z",
      started_at: "2020-01-01T00:00:00.000Z"
    }) + "\n");

    const results = await runBarrierRace({
      roundDir,
      count,
      scriptFor: ({ readyPath, goPath }) => `
import fs from "node:fs";
import { acquireOwnerLock } from ${JSON.stringify(OWNER_LOCK_URL)};
${raceProbeSource()}
const lockPath = ${JSON.stringify(lockPath)};
const readyPath = ${JSON.stringify(readyPath)};
const goPath = ${JSON.stringify(goPath)};
fs.writeFileSync(readyPath, String(process.pid));
while (!fs.existsSync(goPath)) {}
try {
  const handle = await acquireOwnerLock(lockPath, {
    probe,
    now: () => "2026-12-19T05:00:00.000Z",
    timeoutMs: 3000,
    pollMs: 5
  });
  const first = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  await new Promise((resolve) => setTimeout(resolve, 500));
  const second = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  const stillOwn = second.instance_id === handle.owner.instance_id && second.pid === process.pid;
  const firstOwn = first.instance_id === handle.owner.instance_id && first.pid === process.pid;
  await handle.release();
  console.log(JSON.stringify({ result: "ACQUIRED", pid: process.pid, firstOwn, stillOwn }));
} catch (error) {
  console.log(JSON.stringify({
    result: error.code === "conductor_instance_locked" ? "LOCKED" : "OTHER",
    code: error.code ?? null,
    message: error.message
  }));
}
`
    });

    for (const run of results) {
      assert.equal(run.code, 0, run.stderr);
      assert.ok(run.parsed, `expected JSON output, got stdout=${run.stdout} stderr=${run.stderr}`);
    }
    const acquired = results.filter((run) => run.parsed.result === "ACQUIRED");
    const locked = results.filter((run) => run.parsed.result === "LOCKED");
    const other = results.filter((run) => run.parsed.result !== "ACQUIRED" && run.parsed.result !== "LOCKED");
    assert.deepEqual(other, [], JSON.stringify(other.map((run) => run.parsed)));
    assert.equal(acquired.length, 1, `round ${round}: expected exactly one holder, got ${JSON.stringify(results.map((run) => run.parsed))}`);
    assert.equal(acquired[0].parsed.firstOwn, true);
    assert.equal(acquired[0].parsed.stillOwn, true, `round ${round}: the first holder lost its lock to another contender`);
    assert.equal(locked.length, count - 1);
    assert.equal(fs.existsSync(lockPath), false);
    assert.equal(fs.existsSync(`${lockPath}.reclaim`), false);
  }
});

test("12 concurrent processes racing for a stale state lock keep mutual exclusion", async (t) => {
  const root = tempDir(t);
  const count = 12;
  for (let round = 0; round < 2; round += 1) {
    const roundDir = path.join(root, `state-round-${round}`);
    fs.mkdirSync(roundDir, { recursive: true });
    const lockPath = path.join(roundDir, ".state.lock");
    const stale = JSON.stringify({
      pid: 2147483647,
      pid_started_at: "2020-01-01T00:00:00.000Z",
      token: "stale-state",
      created_at: "2020-01-01T00:00:00.000Z"
    }) + "\n";
    fs.writeFileSync(lockPath, stale);

    const results = await runBarrierRace({
      roundDir,
      count,
      scriptFor: ({ readyPath, goPath }) => `
import fs from "node:fs";
import { acquireStateFileLock } from ${JSON.stringify(FS_UTILS_URL)};
${raceProbeSource()}
const lockPath = ${JSON.stringify(lockPath)};
const readyPath = ${JSON.stringify(readyPath)};
const goPath = ${JSON.stringify(goPath)};
fs.writeFileSync(readyPath, String(process.pid));
while (!fs.existsSync(goPath)) {}
try {
  const release = await acquireStateFileLock(lockPath, {
    probe,
    now: () => "2026-12-19T05:00:00.000Z",
    timeoutMs: 500,
    pollMs: 5
  });
  const first = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const second = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  const heldStable = first.token === second.token && first.pid === process.pid && second.pid === process.pid;
  await release();
  console.log(JSON.stringify({ result: "ACQUIRED", pid: process.pid, heldStable }));
} catch (error) {
  console.log(JSON.stringify({
    result: error.code === "store_lock_timeout" ? "TIMEOUT" : "OTHER",
    code: error.code ?? null,
    message: error.message
  }));
}
`
    });

    for (const run of results) {
      assert.equal(run.code, 0, run.stderr);
      assert.ok(run.parsed, `expected JSON output, got stdout=${run.stdout} stderr=${run.stderr}`);
    }
    const acquired = results.filter((run) => run.parsed.result === "ACQUIRED");
    const timedOut = results.filter((run) => run.parsed.result === "TIMEOUT");
    const other = results.filter((run) => run.parsed.result !== "ACQUIRED" && run.parsed.result !== "TIMEOUT");
    assert.deepEqual(other, [], JSON.stringify(other.map((run) => run.parsed)));
    assert.equal(acquired.length, 1, `round ${round}: expected exactly one holder, got ${JSON.stringify(results.map((run) => run.parsed))}`);
    assert.equal(acquired[0].parsed.heldStable, true, `round ${round}: a waiter replaced a live state lock`);
    assert.equal(timedOut.length, count - 1);
    assert.equal(fs.existsSync(lockPath), false);
    assert.equal(fs.existsSync(`${lockPath}.reclaim`), false);
  }
});

test("state lock detects PID reuse, recovers legacy lock payloads, and respects a live owner", async (t) => {
  const dir = tempDir(t);
  const storeDir = path.join(dir, "store");
  fs.mkdirSync(storeDir, { recursive: true });
  const lockPath = path.join(storeDir, ".state.lock");
  const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  t.after(() => {
    try {
      holder.kill();
    } catch {
      // ignore kill failure
    }
  });
  for (let attempt = 0; attempt < 200 && holder.pid === undefined; attempt += 1) await sleep(5);
  assert.ok(Number.isInteger(holder.pid));
  await sleep(100);

  const fixedStart = "2026-12-19T05:00:00.000Z";
  const reusedProbe = {
    isAlive: (pid) => pid === holder.pid || pid === process.pid,
    getStartTime: (pid) => (pid === holder.pid ? "2026-12-19T05:30:00.000Z" : null),
    ownStartTime: () => fixedStart
  };

  // New-format state lock with a live PID whose process start time differs: PID reuse, safe to take over.
  fs.writeFileSync(lockPath, JSON.stringify({
    pid: holder.pid,
    pid_started_at: "2020-01-01T00:00:00.000Z",
    token: "reused-state",
    created_at: "2026-12-19T05:00:00.000Z"
  }) + "\n");
  const reopened = await openStore({ dataDir: dir, lockTimeoutMs: 800, processProbe: reusedProbe, now: () => fixedStart });
  assert.equal(reopened.getStats().schemaVersion, 1);
  await reopened.close();
  assert.equal(fs.existsSync(lockPath), false);

  // Legacy payload without pid_started_at (the reviewer counterexample): treated as stale and recovered.
  fs.writeFileSync(lockPath, JSON.stringify({
    pid: holder.pid,
    token: "legacy-live-pid",
    created_at: "2026-12-19T05:00:00.000Z"
  }) + "\n");
  const started = Date.now();
  const legacyRecovered = await openStore({ dataDir: dir, lockTimeoutMs: 600, now: () => fixedStart });
  assert.ok(Date.now() - started < 1500);
  assert.equal(legacyRecovered.getStats().schemaVersion, 1);
  await legacyRecovered.close();
  assert.equal(fs.existsSync(lockPath), false);

  // Matching live PID + start time is a real holder and must not be stolen.
  fs.writeFileSync(lockPath, JSON.stringify({
    pid: holder.pid,
    pid_started_at: fixedStart,
    token: "live-state",
    created_at: "2026-12-19T05:00:00.000Z"
  }) + "\n");
  const liveProbe = {
    isAlive: (pid) => pid === holder.pid || pid === process.pid,
    getStartTime: (pid) => (pid === holder.pid ? fixedStart : null),
    ownStartTime: () => fixedStart
  };
  const waitStarted = Date.now();
  const timeoutError = await openStore({ dataDir: dir, lockTimeoutMs: 300, processProbe: liveProbe, now: () => fixedStart }).then(
    () => null,
    (error) => error
  );
  assert.ok(timeoutError, "expected lock timeout for a live state-lock owner");
  assert.equal(timeoutError.code, STORE_ERROR_CODES.LOCK_TIMEOUT);
  assert.ok(Date.now() - waitStarted >= 250);
  const untouched = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  assert.equal(untouched.token, "live-state");
  assert.equal(untouched.pid, holder.pid);
  fs.unlinkSync(lockPath);
});
