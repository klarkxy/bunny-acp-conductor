import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { ALLOWED_LOG_FIELDS, createLogger, redactText } from "../src/log.mjs";
import { DEFAULT_DATA_DIR_NAME, assertDataId, getDataPaths, resolveDataDir } from "../src/paths.mjs";

test("data directory resolves to the default home directory or BUNNY_ACP_DATA_DIR override", () => {
  const homedir = path.resolve(os.tmpdir(), "fake-home");
  assert.equal(resolveDataDir({ env: {}, homedir }), path.resolve(path.join(homedir, DEFAULT_DATA_DIR_NAME)));

  const override = path.resolve(os.tmpdir(), "bac-data-dir");
  assert.equal(resolveDataDir({ env: { BUNNY_ACP_DATA_DIR: override }, homedir }), override);
  assert.equal(resolveDataDir({ env: { BUNNY_ACP_DATA_DIR: "   " }, homedir }), path.resolve(path.join(homedir, DEFAULT_DATA_DIR_NAME)));
  assert.equal(DEFAULT_DATA_DIR_NAME, ".bunny-acp-conductor");
});

test("data paths follow the ADR naming convention and reject unsafe identifiers", () => {
  const root = path.resolve(os.tmpdir(), "bac-paths");
  const paths = getDataPaths(root);
  assert.equal(paths.root, root);
  assert.equal(paths.config, path.join(root, "config.json"));
  assert.equal(paths.state, path.join(root, "store", "state.json"));
  assert.equal(paths.eventsFile("task-1"), path.join(root, "store", "events", "task-1.jsonl"));
  assert.equal(paths.turnRequestFile("turn-1"), path.join(root, "store", "turns", "turn-1.request.json"));
  assert.equal(paths.resultFile("turn-1"), path.join(root, "store", "results", "turn-1.json"));
  assert.equal(paths.logFile, path.join(root, "logs", "conductor.log"));
  assert.equal(paths.ownerLock, path.join(root, ".owner.lock"));

  for (const bad of ["", "../evil", "a/b", "a\\b", "..", ".hidden"]) {
    assert.throws(() => assertDataId(bad, "task_id"), TypeError, `should reject ${JSON.stringify(bad)}`);
    assert.throws(() => paths.eventsFile(bad), TypeError);
  }
  assert.equal(assertDataId("Task_1.alpha-2", "task_id"), "Task_1.alpha-2");
  assert.throws(() => paths.resultFile("bad/id"), TypeError);
});

test("logger writes single-line JSON with allowed fields and redacts sensitive values", () => {
  const lines = [];
  const stream = { write(chunk) { lines.push(chunk); } };
  const logger = createLogger({ stream, now: () => "2026-12-19T00:00:00.000Z", secrets: ["super-secret-value"] });
  logger.info("task_created", {
    task_id: "task-1",
    profile_id: "super-secret-value",
    error_code: "none",
    count: 2,
    env: "must-not-appear",
    prompt: "must-not-appear",
    duration_ms: 12
  });
  logger.warn("slow_wait", { turn_id: "turn-1" });
  logger.error("tool_handler_failed", { tool: "acp_wait", error_code: "internal_error" });

  assert.equal(lines.length, 3);
  for (const line of lines) {
    assert.ok(line.endsWith("\n"));
    assert.equal(line.trim().split("\n").length, 1);
  }
  const first = JSON.parse(lines[0]);
  assert.deepEqual(first, {
    ts: "2026-12-19T00:00:00.000Z",
    level: "info",
    event: "task_created",
    task_id: "task-1",
    profile_id: "[REDACTED]",
    error_code: "none",
    count: 2,
    duration_ms: 12
  });
  assert.deepEqual(JSON.parse(lines[1]), {
    ts: "2026-12-19T00:00:00.000Z",
    level: "warn",
    event: "slow_wait",
    turn_id: "turn-1"
  });
  assert.deepEqual(JSON.parse(lines[2]), {
    ts: "2026-12-19T00:00:00.000Z",
    level: "error",
    event: "tool_handler_failed",
    tool: "acp_wait",
    error_code: "internal_error"
  });
  assert.ok(ALLOWED_LOG_FIELDS.includes("task_id"));
  assert.equal(ALLOWED_LOG_FIELDS.includes("prompt"), false);
});

test("redactText removes explicit secrets and common credential patterns", () => {
  const bearerToken = "Bearer " + "abcdefgh12345678";
  const skToken = "sk-" + "abcdefgh12345678";
  const input = "Authorization: " + bearerToken + " and " + skToken + " token=" + "supersecret";
  const output = redactText(input, ["supersecret"]);
  assert.equal(output.includes("abcdefgh12345678"), false);
  assert.equal(output.includes("supersecret"), false);
  assert.equal(output.includes("[REDACTED]"), true);
  assert.equal(redactText("plain text", ["", "text"]), "plain [REDACTED]");
  assert.equal(redactText("Authorization: Bearer some-token-value"), "Authorization: [REDACTED]");
});
