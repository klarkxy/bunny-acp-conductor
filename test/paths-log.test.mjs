import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { ALLOWED_LOG_FIELDS, createLogger, redactText } from "../src/log.mjs";
import { DEFAULT_DATA_DIR_NAME, assertTaskFileId, getDataPaths, resolveDataDir } from "../src/paths.mjs";

test("data directory resolves to the default home directory or BUNNY_ACP_DATA_DIR override", () => {
  const homedir = path.resolve(os.tmpdir(), "fake-home");
  assert.equal(resolveDataDir({ env: {}, homedir }), path.resolve(path.join(homedir, DEFAULT_DATA_DIR_NAME)));

  const override = path.resolve(os.tmpdir(), "bac-data-dir");
  assert.equal(resolveDataDir({ env: { BUNNY_ACP_DATA_DIR: override }, homedir }), override);
  assert.equal(resolveDataDir({ env: { BUNNY_ACP_DATA_DIR: "   " }, homedir }), path.resolve(path.join(homedir, DEFAULT_DATA_DIR_NAME)));
  assert.equal(DEFAULT_DATA_DIR_NAME, ".bunny-acp-conductor");
});

test("data paths keep only v2 task history locations and reject unsafe task file identifiers", () => {
  const root = path.resolve(os.tmpdir(), "bac-paths");
  const paths = getDataPaths(root);
  assert.equal(paths.root, root);
  assert.equal(paths.config, path.join(root, "config.json"));
  assert.equal(paths.tasksDir, path.join(root, "tasks"));
  assert.equal(paths.taskFile("Task_1-alpha"), path.join(root, "tasks", "Task_1-alpha.json"));
  assert.equal(paths.logFile, path.join(root, "logs", "conductor.log"));
  assert.equal(paths.storeDir, undefined);
  assert.equal(paths.state, undefined);
  assert.equal(paths.ownerLock, undefined);

  for (const bad of ["", "../evil", "a/b", "a\\b", "..", ".hidden", "a.b"]) {
    assert.throws(() => assertTaskFileId(bad), TypeError, `should reject ${JSON.stringify(bad)}`);
    assert.throws(() => paths.taskFile(bad), TypeError);
  }
  assert.equal(assertTaskFileId("Task_1-alpha"), "Task_1-alpha");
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

test("redactText covers JSON quoted keys, URL userinfo and logger event names without breaking normal error text", () => {
  const jsonPayload = '{"token":"json-secret","api_key":"api-secret","task_id":"task-1","message":"Invalid arguments."}';
  assert.equal(
    redactText(jsonPayload),
    '{"token":"[REDACTED]","api_key":"[REDACTED]","task_id":"task-1","message":"Invalid arguments."}'
  );

  const escapedJson = JSON.stringify(
    '{"token":"escaped-token-secret","passwd":"escaped-passwd-secret","access_token":"DEMO_ACCESS","refresh_token":"DEMO_REFRESH","id_token":"DEMO_ID","keep":"visible"}'
  ).slice(1, -1);
  const escapedOut = redactText(escapedJson);
  for (const secret of ["escaped-token-secret", "escaped-passwd-secret", "DEMO_ACCESS", "DEMO_REFRESH", "DEMO_ID"]) {
    assert.equal(escapedOut.includes(secret), false, "leaked " + secret);
  }
  assert.ok(escapedOut.includes('\\"keep\\":\\"visible\\"'));

  const escapedInner = JSON.stringify(
    '{"token":"abc\\"def","access_token":"foo\\\\bar","other":"KEEP"}'
  ).slice(1, -1);
  const escapedInnerOut = redactText(escapedInner);
  for (const secret of ["abc", "def", "foo", "bar"]) {
    assert.equal(escapedInnerOut.includes(secret), false, "leaked " + secret);
  }
  assert.ok(escapedInnerOut.includes('\\"other\\":\\"KEEP\\"'));

  const urlInput = "https://" + "user:" + "url-userinfo-secret" + "@example.com/path?token=" + "query-secret";
  const urlOut = redactText(urlInput);
  assert.equal(urlOut.includes("user:"), false);
  assert.equal(urlOut.includes("url-userinfo-secret"), false);
  assert.equal(urlOut.includes("query-secret"), false);
  assert.ok(urlOut.startsWith("https://[REDACTED]@example.com/path"));

  const normalError = '{"error":{"code":"invalid_params","message":"Invalid arguments for acp_create_task.","retryable":false,"details":{"errors":[{"path":"$.task_id","message":"is required"}]}}}';
  assert.equal(redactText(normalError), normalError);

  const errorWithSecrets =
    '{"error":{"code":"auth_required","message":"Authorization: Bearer ' + "abcdefgh12345678" +
    '; token=' + "assignment-secret" +
    '","retryable":false,"details":{"api_key":"detail-secret","url":"https://' +
    "user:" + "url-secret" + '@example.com"}}}';
  const errorOut = redactText(errorWithSecrets);
  for (const secret of ["abcdefgh12345678", "assignment-secret", "detail-secret", "url-secret"]) {
    assert.equal(errorOut.includes(secret), false, "leaked " + secret);
  }
  assert.ok(errorOut.includes('"code":"auth_required"'));
  assert.ok(errorOut.includes('"retryable":false'));
  assert.ok(errorOut.includes('"api_key":"[REDACTED]"'));
  assert.ok(errorOut.includes("https://[REDACTED]@example.com"));

  const lines = [];
  const logger = createLogger({
    stream: { write(chunk) { lines.push(chunk); } },
    now: () => "2026-12-19T00:00:00.000Z",
    secrets: ["event-exact-secret"]
  });
  logger.info("sync token=" + "event-secret-value" + " https://" + "user:" + "event-url-secret" + "@example.com", {
    task_id: "task-1",
    error_code: "none",
    count: 1
  });
  logger.info('{"token":"event-json-secret"}', {});
  logger.warn("event-exact-secret", { turn_id: "turn-1" });

  const first = JSON.parse(lines[0]);
  assert.equal(first.event.includes("event-secret-value"), false);
  assert.equal(first.event.includes("event-url-secret"), false);
  assert.ok(first.event.includes("[REDACTED]"));
  assert.equal(first.task_id, "task-1");
  assert.equal(first.error_code, "none");
  assert.equal(first.count, 1);
  const second = JSON.parse(lines[1]);
  assert.equal(second.event.includes("event-json-secret"), false);
  assert.equal(second.event, '{"token":"[REDACTED]"}');
  const third = JSON.parse(lines[2]);
  assert.equal(third.event, "[REDACTED]");
  assert.equal(third.turn_id, "turn-1");
});
