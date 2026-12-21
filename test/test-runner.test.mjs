import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

function run(args, cwd) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, args, { cwd, env, encoding: "utf8", timeout: 15000 });
  if (result.error) throw result.error;
  return { status: result.status, output: result.stdout + result.stderr };
}

test("explicit test file runs alone and preserves its exit status", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "bac-runner-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "test"));
  writeFileSync(join(cwd, "test", "selected.test.mjs"), 'console.log("selected-file")');
  writeFileSync(join(cwd, "test", "other.test.mjs"), 'throw Error("unexpected-file")');
  const runner = resolve("scripts/test.mjs");
  mkdirSync(join(cwd, "test", "fixtures"));
  writeFileSync(join(cwd, "test", "fixtures", "trap.mjs"), 'throw Error("fixture-executed")');
  writeFileSync(join(cwd, "test", "fixtures", "trap.test.mjs"), 'throw Error("fixture-executed")');
  for (const flag of ["--conditions", "--test-name-pattern"]) {
    const missing = run([runner, flag], cwd);
    assert.notEqual(missing.status, 0, missing.output);
    assert.match(missing.output, /Missing value/);
    assert.doesNotMatch(missing.output, /selected-file|unexpected-file|fixture-executed|test files/);
  }
  const conditions = run([runner, "--conditions", "development"], cwd);
  assert.doesNotMatch(conditions.output, /fixture-executed/);
  assert.match(conditions.output, /2 test files/);
  assert.match(conditions.output, /unexpected-file/);
  assert.equal(conditions.status, 1, conditions.output);
  const ambiguous = run([runner, "--stack-trace-limit", "10"], cwd);
  assert.equal(ambiguous.status, 1);
  assert.match(ambiguous.output, /Ambiguous --stack-trace-limit/);
  assert.doesNotMatch(ambiguous.output, /fixture-executed/);
  const traced = run([runner, "--trace-uncaught", "test/selected.test.mjs"], cwd);
  assert.equal(traced.status, 0, traced.output);
  assert.match(traced.output, /selected-file/);
  assert.doesNotMatch(traced.output, /unexpected-file|fixture-executed/);
  const tracedDefaults = run([runner, "--trace-uncaught"], cwd);
  assert.equal(tracedDefaults.status, 1, tracedDefaults.output);
  assert.match(tracedDefaults.output, /2 test files/);
  assert.match(tracedDefaults.output, /unexpected-file/);
  assert.doesNotMatch(tracedDefaults.output, /fixture-executed/);
  const selected = run([runner, "test/selected.test.mjs"], cwd);
  assert.equal(selected.status, 0, selected.output);
  assert.match(selected.output, /selected-file/);
  const pattern = "test/selected.test.[m]js";
  const native = run(["--test", pattern], cwd);
  const glob = run([runner, pattern], cwd);
  assert.equal(glob.status, native.status, glob.output);
  assert.doesNotMatch(glob.output, /unexpected-file|test files/);
  if (native.status === 0) assert.match(glob.output, /selected-file/);

  const defaults = run([runner, "--test-reporter", "tap"], cwd);
  assert.equal(defaults.status, 1, defaults.output);
  assert.match(defaults.output, /2 test files/);
  assert.match(defaults.output, /unexpected-file/);
  const other = run([runner, "test/other.test.mjs"], cwd);
  assert.equal(other.status, 1, other.output);
  assert.match(other.output, /unexpected-file/);
});

test("orphan cleanup stops the live fixture and reports forced shutdown", () => {
  const result = run(["test/fixtures/orphan-cleanup.mjs"], process.cwd());
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /Fixture required forced shutdown/);
  assert.doesNotMatch(result.output, /Fixture still running/);
  assert.match(result.output, /cleanup-confirmed/);
});
