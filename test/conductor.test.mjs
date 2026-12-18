import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createConductorRuntime } from "../src/conductor/runtime.mjs";
import { createLogger } from "../src/log.mjs";
import { ACP_PROTOCOL_VERSION, AcpConnection, createProtocolAdapter, getTrackedProcessCount } from "../src/acp/index.mjs";
import { STORE_ERROR_CODES, StoreError } from "../src/store/errors.mjs";
import { ownProcessStartTime } from "../src/store/process-info.mjs";
import {
  createTempDir,
  removeTempDir,
  makeFakeProfile,
  readTrace,
  waitFor
} from "./fixtures/acp-test-helpers.mjs";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const crashHelperPath = path.join(ROOT, "test", "fixtures", "conductor-crash-helper.mjs");
const silentLogger = createLogger({ stream: { write() { return true; } } });

function writeConfig(dataDir, profiles) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, "config.json"),
    JSON.stringify({ schemaVersion: 1, profiles }, null, 2),
    "utf8"
  );
}

function setupRoot(prefix = "bac-conductor-") {
  const root = createTempDir(prefix);
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  const dataDir = path.join(root, "data");
  return { root, workspace, dataDir };
}

function makeRuntime(dataDir) {
  return createConductorRuntime({ dataDir, logger: silentLogger });
}

function createArgs(workspace, overrides = {}) {
  return {
    bunny_item_id: "item-1",
    bunny_task_id: "task-1",
    agent_profile_id: "fake-acp",
    cwd: workspace,
    prompt: [{ type: "text", text: "hello" }],
    idempotency_key: "create-1",
    ...overrides
  };
}

function followArgs(taskId, overrides = {}) {
  return {
    task_id: taskId,
    prompt: [{ type: "text", text: "follow up" }],
    idempotency_key: "follow-1",
    ...overrides
  };
}

async function waitTurnPhase(store, turnId, phase, timeoutMs = 4000) {
  await waitFor(() => store.getTurn(turnId)?.phase === phase, {
    timeoutMs,
    description: "turn phase " + phase
  });
  return store.getTurn(turnId);
}

test("acp_create_task creates a session and first turn while follow-up reuses the same session and process", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "normal",
    trace,
    allowedCwdRoots: [workspace]
  })]);
  const runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });

  const created = await runtime.handlers.acp_create_task(createArgs(workspace));
  assert.equal(created.ok, true);
  assert.match(created.task_id, /^ct_/);
  assert.match(created.turn_id, /^trn_/);
  assert.equal(created.external_session_id, "fake-session-1");
  assert.equal(created.status, "running");
  assert.equal(created.prompt_delivered, "unknown");
  assert.equal(created.reused, false);
  assert.equal(created.reattempt, false);

  const store = runtime.store;
  assert.equal(store.getTask(created.task_id).status, "running");
  assert.equal(store.getBinding(created.task_id).external_session_id, "fake-session-1");
  const requestRecord = store.readTurnRequest(created.turn_id);
  assert.equal(requestRecord.task_id, created.task_id);
  assert.equal(requestRecord.turn_id, created.turn_id);
  assert.equal(requestRecord.external_session_id, "fake-session-1");
  assert.equal(requestRecord.prompt[0].text, "hello");
  assert.equal(requestRecord.prompt_sha256, store.getTurn(created.turn_id).prompt_sha256);

  const firstTurn = await waitTurnPhase(store, created.turn_id, "completed");
  assert.equal(firstTurn.stop_reason, "end_turn");
  assert.equal(firstTurn.prompt_delivered, true);
  assert.equal(store.getTask(created.task_id).status, "completed");

  const followed = await runtime.handlers.acp_follow_up(followArgs(created.task_id, {
    prompt: [{ type: "text", text: "second turn" }]
  }));
  assert.equal(followed.ok, true);
  assert.equal(followed.task_id, created.task_id);
  assert.equal(followed.external_session_id, "fake-session-1");
  assert.notEqual(followed.turn_id, created.turn_id);
  assert.equal(followed.status, "running");
  assert.equal(followed.reused, false);
  const secondTurn = await waitTurnPhase(store, followed.turn_id, "completed");
  assert.equal(secondTurn.seq, 2);
  assert.equal(secondTurn.stop_reason, "end_turn");

  const secondRecord = store.readTurnRequest(followed.turn_id);
  assert.equal(secondRecord.prompt[0].text, "second turn");
  assert.equal(store.getBinding(created.task_id).external_session_id, "fake-session-1");
  assert.equal(store.listTurns(created.task_id).length, 2);

  const messages = readTrace(trace);
  assert.equal(messages.filter((message) => message.method === "initialize").length, 1);
  assert.equal(messages.filter((message) => message.method === "session/new").length, 1);
  assert.equal(messages.filter((message) => message.method === "session/prompt").length, 2);
  assert.equal(messages.filter((message) => message.method === "session/resume").length, 0);
  assert.equal(messages.filter((message) => message.method === "session/load").length, 0);
});

test("idempotent retries return existing task and turn without resending prompts", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    trace,
    allowedCwdRoots: [workspace]
  })]);
  const runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });

  const args = createArgs(workspace);
  const created = await runtime.handlers.acp_create_task(args);
  assert.equal(created.ok, true);
  await waitTurnPhase(runtime.store, created.turn_id, "completed");

  const createRetry = await runtime.handlers.acp_create_task(args);
  assert.equal(createRetry.ok, true);
  assert.equal(createRetry.reused, true);
  assert.equal(createRetry.task_id, created.task_id);
  assert.equal(createRetry.turn_id, created.turn_id);
  assert.equal(createRetry.external_session_id, created.external_session_id);
  assert.equal(createRetry.status, "completed");

  const createConflict = await runtime.handlers.acp_create_task(createArgs(workspace, {
    prompt: [{ type: "text", text: "different prompt" }]
  }));
  assert.equal(createConflict.ok, false);
  assert.equal(createConflict.error.code, "idempotency_conflict");

  const followPrompt = [{ type: "text", text: "follow up" }];
  const followed = await runtime.handlers.acp_follow_up(followArgs(created.task_id, { prompt: followPrompt }));
  assert.equal(followed.ok, true);
  await waitTurnPhase(runtime.store, followed.turn_id, "completed");

  const followRetry = await runtime.handlers.acp_follow_up(followArgs(created.task_id, { prompt: followPrompt }));
  assert.equal(followRetry.ok, true);
  assert.equal(followRetry.reused, true);
  assert.equal(followRetry.task_id, created.task_id);
  assert.equal(followRetry.turn_id, followed.turn_id);
  assert.equal(followRetry.status, "completed");

  const followConflict = await runtime.handlers.acp_follow_up(followArgs(created.task_id, {
    prompt: [{ type: "text", text: "different follow prompt" }]
  }));
  assert.equal(followConflict.ok, false);
  assert.equal(followConflict.error.code, "idempotency_conflict");

  const messages = readTrace(trace);
  assert.equal(messages.filter((message) => message.method === "session/new").length, 1);
  assert.equal(messages.filter((message) => message.method === "session/prompt").length, 2);
  assert.equal(runtime.store.listTasksByBunny("item-1", "task-1").length, 1);
});

test("pre-dispatch create failure is safely retried with a new task after configuration is fixed", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "v2",
    trace,
    allowedCwdRoots: [workspace]
  })]);
  const runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });

  const args = createArgs(workspace, { idempotency_key: "retry-create" });
  const failed = await runtime.handlers.acp_create_task(args);
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, "protocol_version_unsupported");
  assert.equal(failed.error.retryable, false);
  assert.match(failed.error.details.task_id, /^ct_/);
  assert.match(failed.error.details.turn_id, /^trn_/);
  assert.equal(failed.error.details.status, "failed");
  assert.equal(failed.error.details.prompt_delivered, false);
  const oldTaskId = failed.error.details.task_id;
  assert.equal(runtime.store.getTask(oldTaskId).status, "failed");
  assert.equal(runtime.store.getBinding(oldTaskId), null);
  assert.equal(runtime.store.getTurn(failed.error.details.turn_id).prompt_delivered, false);

  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "normal",
    trace,
    allowedCwdRoots: [workspace]
  })]);
  const retried = await runtime.handlers.acp_create_task(args);
  assert.equal(retried.ok, true);
  assert.equal(retried.reused, false);
  assert.equal(retried.reattempt, true);
  assert.equal(retried.previous_task_id, oldTaskId);
  assert.notEqual(retried.task_id, oldTaskId);
  assert.equal(retried.status, "running");
  await waitTurnPhase(runtime.store, retried.turn_id, "completed");
  assert.equal(runtime.store.getTask(oldTaskId).superseded_by_task_id, retried.task_id);
  assert.equal(runtime.store.getBinding(oldTaskId), null);
  assert.equal(runtime.store.getBinding(retried.task_id).external_session_id, retried.external_session_id);

  const messages = readTrace(trace);
  assert.equal(messages.filter((message) => message.method === "session/new").length, 1);
  assert.equal(messages.filter((message) => message.method === "session/prompt").length, 1);
});

test("concurrent duplicate create shares one task and in-flight follow-up is rejected", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "slow-prompt",
    delayMs: 600,
    trace,
    uniqueSessions: true,
    allowedCwdRoots: [workspace],
    max_concurrent_turns: 2
  })]);
  const runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });

  const args = createArgs(workspace, { idempotency_key: "same-key" });
  const [first, second] = await Promise.all([
    runtime.handlers.acp_create_task(args),
    runtime.handlers.acp_create_task(args)
  ]);
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(first.task_id, second.task_id);
  assert.equal(first.turn_id, second.turn_id);
  assert.deepEqual([first.reused, second.reused].sort(), [false, true]);
  assert.equal(runtime.store.listTasksByBunny("item-1", "task-1").length, 1);

  const conflict = await runtime.handlers.acp_follow_up(followArgs(first.task_id, {
    idempotency_key: "during-create"
  }));
  assert.equal(conflict.ok, false);
  assert.equal(conflict.error.code, "turn_in_progress");
  assert.equal(conflict.error.retryable, true);
  assert.equal(conflict.error.details.status, "running");

  await waitTurnPhase(runtime.store, first.turn_id, "completed");
  const retry = await runtime.handlers.acp_create_task(args);
  assert.equal(retry.ok, true);
  assert.equal(retry.reused, true);
  assert.equal(retry.status, "completed");

  const messages = readTrace(trace);
  assert.equal(messages.filter((message) => message.method === "session/new").length, 1);
  assert.equal(messages.filter((message) => message.method === "session/prompt").length, 1);
});

test("different tasks run in parallel up to profile max_concurrent_turns and release slots on completion", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "slow-prompt",
    delayMs: 600,
    trace,
    uniqueSessions: true,
    allowedCwdRoots: [workspace],
    max_concurrent_turns: 2
  })]);
  const runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });

  const a = await runtime.handlers.acp_create_task(createArgs(workspace, {
    bunny_item_id: "item-a",
    bunny_task_id: "task-a",
    idempotency_key: "create-a"
  }));
  const b = await runtime.handlers.acp_create_task(createArgs(workspace, {
    bunny_item_id: "item-b",
    bunny_task_id: "task-b",
    idempotency_key: "create-b"
  }));
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.notEqual(a.task_id, b.task_id);
  assert.notEqual(a.external_session_id, b.external_session_id);
  assert.equal(a.status, "running");
  assert.equal(b.status, "running");

  const limited = await runtime.handlers.acp_create_task(createArgs(workspace, {
    bunny_item_id: "item-c",
    bunny_task_id: "task-c",
    idempotency_key: "create-c"
  }));
  assert.equal(limited.ok, false);
  assert.equal(limited.error.code, "profile_concurrency_limit");
  assert.equal(limited.error.retryable, true);
  assert.equal(limited.error.details.agent_profile_id, "fake-acp");
  assert.equal(limited.error.details.max_concurrent_turns, 2);
  assert.equal(limited.error.details.in_flight_turns, 2);

  const inFlight = await runtime.handlers.acp_follow_up(followArgs(a.task_id, {
    idempotency_key: "while-running"
  }));
  assert.equal(inFlight.ok, false);
  assert.equal(inFlight.error.code, "turn_in_progress");

  await waitFor(() => (
    runtime.store.getTurn(a.turn_id)?.phase === "completed" &&
    runtime.store.getTurn(b.turn_id)?.phase === "completed"
  ), { timeoutMs: 5000, description: "parallel turns to complete" });

  const retried = await runtime.handlers.acp_create_task(createArgs(workspace, {
    bunny_item_id: "item-c",
    bunny_task_id: "task-c",
    idempotency_key: "create-c"
  }));
  assert.equal(retried.ok, true);
  assert.equal(retried.status, "running");
  await waitTurnPhase(runtime.store, retried.turn_id, "completed");
  await waitFor(
    () => readTrace(trace).filter((message) => message.method === "session/prompt").length === 3,
    { timeoutMs: 3000, description: "three prompts in trace" }
  );
});

test("follow-up after conductor restart restores the session with session/resume", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "normal",
    trace,
    allowedCwdRoots: [workspace]
  })]);
  let runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });
  const created = await runtime.handlers.acp_create_task(createArgs(workspace));
  assert.equal(created.ok, true);
  await waitTurnPhase(runtime.store, created.turn_id, "completed");
  await runtime.close();

  runtime = makeRuntime(dataDir);
  const followed = await runtime.handlers.acp_follow_up(followArgs(created.task_id));
  assert.equal(followed.ok, true);
  assert.equal(followed.task_id, created.task_id);
  assert.equal(followed.external_session_id, created.external_session_id);
  assert.notEqual(followed.turn_id, created.turn_id);
  assert.equal(followed.status, "running");
  await waitTurnPhase(runtime.store, followed.turn_id, "completed");

  const messages = readTrace(trace);
  assert.equal(messages.filter((message) => message.method === "initialize").length, 2);
  assert.equal(messages.filter((message) => message.method === "session/new").length, 1);
  assert.equal(messages.filter((message) => message.method === "session/resume").length, 1);
  assert.equal(messages.filter((message) => message.method === "session/load").length, 0);
  assert.equal(messages.filter((message) => message.method === "session/prompt").length, 2);
});

test("follow-up after conductor restart uses session/load when only loadSession is declared", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "load-only",
    trace,
    allowedCwdRoots: [workspace]
  })]);
  let runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });
  const created = await runtime.handlers.acp_create_task(createArgs(workspace));
  assert.equal(created.ok, true);
  await waitTurnPhase(runtime.store, created.turn_id, "completed");
  await runtime.close();

  runtime = makeRuntime(dataDir);
  const followed = await runtime.handlers.acp_follow_up(followArgs(created.task_id));
  assert.equal(followed.ok, true);
  assert.equal(followed.external_session_id, created.external_session_id);
  await waitTurnPhase(runtime.store, followed.turn_id, "completed");

  const messages = readTrace(trace);
  assert.equal(messages.filter((message) => message.method === "session/new").length, 1);
  assert.equal(messages.filter((message) => message.method === "session/resume").length, 0);
  assert.equal(messages.filter((message) => message.method === "session/load").length, 1);
  assert.equal(messages.filter((message) => message.method === "session/prompt").length, 2);
});

test("follow-up falls back from session/resume method-not-found to session/load", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "resume-method-not-found",
    trace,
    allowedCwdRoots: [workspace]
  })]);
  let runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });
  const created = await runtime.handlers.acp_create_task(createArgs(workspace));
  assert.equal(created.ok, true);
  await waitTurnPhase(runtime.store, created.turn_id, "completed");
  await runtime.close();

  runtime = makeRuntime(dataDir);
  const followed = await runtime.handlers.acp_follow_up(followArgs(created.task_id));
  assert.equal(followed.ok, true);
  await waitTurnPhase(runtime.store, followed.turn_id, "completed");

  const messages = readTrace(trace);
  assert.equal(messages.filter((message) => message.method === "session/new").length, 1);
  assert.equal(messages.filter((message) => message.method === "session/resume").length, 1);
  assert.equal(messages.filter((message) => message.method === "session/load").length, 1);
  assert.equal(messages.filter((message) => message.method === "session/prompt").length, 2);
});

test("follow-up returns session_unresumable without creating a new session when restoration is unsupported or fails", async (t) => {
  for (const scenario of ["no-capabilities", "resume-not-found"]) {
    const { root, workspace, dataDir } = setupRoot();
    const trace = path.join(root, "trace.jsonl");
    writeConfig(dataDir, [makeFakeProfile(workspace, {
      profileId: "fake-acp",
      scenario,
      trace,
      allowedCwdRoots: [workspace]
    })]);
    let runtime = makeRuntime(dataDir);
    try {
      const created = await runtime.handlers.acp_create_task(createArgs(workspace));
      assert.equal(created.ok, true, scenario);
      await waitTurnPhase(runtime.store, created.turn_id, "completed");
      await runtime.close();

      runtime = makeRuntime(dataDir);
      const failed = await runtime.handlers.acp_follow_up(followArgs(created.task_id, {
        idempotency_key: "restore-fails"
      }));
      assert.equal(failed.ok, false, scenario);
      assert.equal(failed.error.code, "session_unresumable", scenario);
      assert.equal(failed.error.retryable, false, scenario);
      assert.equal(failed.error.details.task_id, created.task_id, scenario);
      assert.match(failed.error.details.turn_id, /^trn_/, scenario);
      assert.equal(failed.error.details.status, "failed", scenario);
      assert.equal(failed.error.details.prompt_delivered, false, scenario);
      assert.ok(failed.error.details.capabilities, scenario);

      const task = runtime.store.getTask(created.task_id);
      assert.equal(task.status, "failed", scenario);
      assert.equal(task.prompt_delivered, false, scenario);
      assert.equal(runtime.store.getBinding(created.task_id).external_session_id, created.external_session_id, scenario);
      const failedTurn = runtime.store.getTurn(failed.error.details.turn_id);
      assert.equal(failedTurn.phase, "failed", scenario);
      assert.equal(failedTurn.prompt_delivered, false, scenario);

      const wrongKey = await runtime.handlers.acp_follow_up(followArgs(created.task_id, {
        idempotency_key: "after-failure",
        prompt: [{ type: "text", text: "should not send" }]
      }));
      assert.equal(wrongKey.ok, false, scenario);
      assert.equal(wrongKey.error.code, "task_not_followable", scenario);

      const sameKey = await runtime.handlers.acp_follow_up(followArgs(created.task_id, {
        idempotency_key: "restore-fails"
      }));
      assert.equal(sameKey.ok, true, scenario);
      assert.equal(sameKey.reused, true, scenario);
      assert.equal(sameKey.turn_id, failed.error.details.turn_id, scenario);
      assert.equal(sameKey.status, "failed", scenario);

      const messages = readTrace(trace);
      assert.equal(messages.filter((message) => message.method === "session/new").length, 1, scenario);
      assert.equal(messages.filter((message) => message.method === "session/prompt").length, 1, scenario);
      if (scenario === "no-capabilities") {
        assert.equal(messages.filter((message) => message.method === "session/resume").length, 0, scenario);
        assert.equal(messages.filter((message) => message.method === "session/load").length, 0, scenario);
      } else {
        assert.equal(messages.filter((message) => message.method === "session/resume").length, 1, scenario);
        assert.equal(messages.filter((message) => message.method === "session/load").length, 0, scenario);
      }
    } finally {
      await runtime.close();
      removeTempDir(root);
    }
  }
});

test("conductor crash after dispatch recovers interrupted state and never replays the prompt", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "slow-prompt",
    delayMs: 5000,
    trace,
    allowedCwdRoots: [workspace]
  })]);
  const args = createArgs(workspace, { idempotency_key: "crash-create" });
  const child = spawn(process.execPath, [
    crashHelperPath,
    JSON.stringify({ dataDir, args, exitDelayMs: 150 })
  ], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const exitCode = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => resolve(code));
  });
  assert.equal(exitCode, 0, stderr);
  const created = JSON.parse(stdout.trim().split(/\r?\n/).pop());
  assert.equal(created.ok, true, stdout);
  assert.equal(created.status, "running");
  await waitFor(
    () => readTrace(trace).filter((message) => message.method === "session/prompt").length === 1,
    { timeoutMs: 3000, description: "first prompt received before crash" }
  );

  const runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });
  const store = await runtime.open();
  const recoveredTask = store.getTask(created.task_id);
  assert.equal(recoveredTask.status, "interrupted");
  assert.equal(recoveredTask.prompt_delivered, "unknown");
  const recoveredTurn = store.getTurn(created.turn_id);
  assert.equal(recoveredTurn.phase, "interrupted");
  assert.equal(recoveredTurn.prompt_delivered, "unknown");

  const retry = await runtime.handlers.acp_create_task(args);
  assert.equal(retry.ok, true);
  assert.equal(retry.reused, true);
  assert.equal(retry.task_id, created.task_id);
  assert.equal(retry.turn_id, created.turn_id);
  assert.equal(retry.external_session_id, created.external_session_id);
  assert.equal(retry.status, "interrupted");

  const follow = await runtime.handlers.acp_follow_up(followArgs(created.task_id, {
    idempotency_key: "after-crash-follow"
  }));
  assert.equal(follow.ok, false);
  assert.equal(follow.error.code, "task_not_followable");

  const messages = readTrace(trace);
  assert.equal(messages.filter((message) => message.method === "session/new").length, 1);
  assert.equal(messages.filter((message) => message.method === "session/prompt").length, 1);
});

test("runtime marks a dispatched turn unknown when the agent exits before responding, and failed on prompt errors", async (t) => {
  const unknownCase = setupRoot();
  const unknownTrace = path.join(unknownCase.root, "trace.jsonl");
  writeConfig(unknownCase.dataDir, [makeFakeProfile(unknownCase.workspace, {
    profileId: "fake-acp",
    scenario: "exit-on-prompt-delayed",
    delayMs: 120,
    trace: unknownTrace,
    allowedCwdRoots: [unknownCase.workspace]
  })]);
  const unknownRuntime = makeRuntime(unknownCase.dataDir);
  try {
    const created = await unknownRuntime.handlers.acp_create_task(createArgs(unknownCase.workspace, {
      idempotency_key: "unknown-create"
    }));
    assert.equal(created.ok, true);
    assert.equal(created.status, "running");
    await waitFor(() => unknownRuntime.store.getTask(created.task_id)?.status === "unknown", {
      timeoutMs: 4000,
      description: "task to become unknown"
    });
    const task = unknownRuntime.store.getTask(created.task_id);
    assert.equal(task.prompt_delivered, "unknown");
    assert.equal(task.last_error.code, "process_exited");
    const turn = unknownRuntime.store.getTurn(created.turn_id);
    assert.equal(turn.phase, "unknown");
    assert.equal(turn.prompt_delivered, "unknown");
    assert.equal(turn.error.code, "process_exited");
    const follow = await unknownRuntime.handlers.acp_follow_up(followArgs(created.task_id, {
      idempotency_key: "unknown-follow"
    }));
    assert.equal(follow.ok, false);
    assert.equal(follow.error.code, "task_not_followable");
    assert.equal(readTrace(unknownTrace).filter((message) => message.method === "session/prompt").length, 1);
  } finally {
    await unknownRuntime.close();
    removeTempDir(unknownCase.root);
  }

  const failedCase = setupRoot();
  const failedTrace = path.join(failedCase.root, "trace.jsonl");
  writeConfig(failedCase.dataDir, [makeFakeProfile(failedCase.workspace, {
    profileId: "fake-acp",
    scenario: "prompt-error",
    trace: failedTrace,
    allowedCwdRoots: [failedCase.workspace]
  })]);
  const failedRuntime = makeRuntime(failedCase.dataDir);
  try {
    const created = await failedRuntime.handlers.acp_create_task(createArgs(failedCase.workspace, {
      idempotency_key: "failed-create"
    }));
    assert.equal(created.ok, true);
    await waitFor(() => failedRuntime.store.getTask(created.task_id)?.status === "failed", {
      timeoutMs: 4000,
      description: "task to become failed"
    });
    const task = failedRuntime.store.getTask(created.task_id);
    assert.equal(task.prompt_delivered, true);
    assert.equal(task.last_error.code, "agent_error");
    assert.equal(JSON.stringify(task.last_error).includes("promptSecretValue"), false);
    const turn = failedRuntime.store.getTurn(created.turn_id);
    assert.equal(turn.phase, "failed");
    assert.equal(turn.prompt_delivered, true);
    assert.equal(turn.error.code, "agent_error");
  } finally {
    await failedRuntime.close();
    removeTempDir(failedCase.root);
  }
});

test("restore timeout fails the prepared follow-up turn with request_timeout and releases the process", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "resume-no-response",
    trace,
    allowedCwdRoots: [workspace],
    setup_timeout_ms: 1000
  })]);
  let runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });
  const created = await runtime.handlers.acp_create_task(createArgs(workspace));
  assert.equal(created.ok, true);
  await waitTurnPhase(runtime.store, created.turn_id, "completed");
  await runtime.close();

  runtime = makeRuntime(dataDir);
  const started = Date.now();
  const failed = await runtime.handlers.acp_follow_up(followArgs(created.task_id, {
    idempotency_key: "timeout-follow"
  }));
  const elapsed = Date.now() - started;
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, "request_timeout");
  assert.equal(failed.error.retryable, false);
  assert.equal(failed.error.details.status, "failed");
  assert.equal(failed.error.details.prompt_delivered, false);
  assert.ok(elapsed >= 800 && elapsed < 4000, "unexpected elapsed " + elapsed);
  const task = runtime.store.getTask(created.task_id);
  assert.equal(task.status, "failed");
  assert.equal(task.prompt_delivered, false);
  assert.equal(runtime.store.getBinding(created.task_id).external_session_id, created.external_session_id);
  const messages = readTrace(trace);
  assert.equal(messages.filter((message) => message.method === "session/new").length, 1);
  assert.equal(messages.filter((message) => message.method === "session/resume").length, 1);
  assert.equal(messages.filter((message) => message.method === "session/prompt").length, 1);
});

test("dispatchPrompt waits for beforeWrite before writing the prompt frame and resolves the response after flush", async (t) => {
  const { root, workspace } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  const profile = makeFakeProfile(workspace, {
    profileId: "fake-acp",
    trace,
    allowedCwdRoots: [workspace]
  });
  const connection = new AcpConnection({
    profile,
    cwd: workspace,
    logger: silentLogger,
    requestTimeoutMs: 5000
  });
  t.after(async () => {
    await connection.close({ gracefulMs: 0, killTimeoutMs: 500 });
    removeTempDir(root);
  });
  const adapter = createProtocolAdapter(ACP_PROTOCOL_VERSION, connection, {
    initializeTimeoutMs: 5000,
    sessionSetupTimeoutMs: 5000
  });
  await adapter.initialize();
  const session = await adapter.newSession(workspace);
  let traceHadPromptDuringBeforeWrite = null;
  let observedRequestId = null;
  const started = await adapter.dispatchPrompt(session.sessionId, [{ type: "text", text: "ordering" }], {
    beforeWrite: async ({ requestId }) => {
      observedRequestId = requestId;
      await new Promise((resolve) => setTimeout(resolve, 30));
      traceHadPromptDuringBeforeWrite = readTrace(trace).some((message) => message.method === "session/prompt");
    }
  });
  assert.equal(Number.isInteger(observedRequestId), true);
  assert.equal(observedRequestId, started.requestId);
  assert.equal(traceHadPromptDuringBeforeWrite, false);
  await waitFor(
    () => readTrace(trace).some((message) => message.method === "session/prompt"),
    { timeoutMs: 2000, description: "prompt frame to reach agent" }
  );
  const result = await started.response;
  assert.deepEqual(result, { stop_reason: "end_turn" });
});

test("input validation rejects missing profile, cwd escape, unsupported blocks and mapping mismatch without creating tasks", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const other = path.join(root, "outside");
  fs.mkdirSync(other, { recursive: true });
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    allowedCwdRoots: [workspace]
  })]);
  const runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });

  const noProfile = await runtime.handlers.acp_create_task(createArgs(workspace, {
    agent_profile_id: "missing-profile"
  }));
  assert.equal(noProfile.ok, false);
  assert.equal(noProfile.error.code, "profile_not_found");

  const badCwd = await runtime.handlers.acp_create_task(createArgs(other, {
    idempotency_key: "bad-cwd"
  }));
  assert.equal(badCwd.ok, false);
  assert.equal(badCwd.error.code, "cwd_not_allowed");

  const badBlock = await runtime.handlers.acp_create_task(createArgs(workspace, {
    idempotency_key: "bad-block",
    prompt: [{ type: "image", data: "abc" }]
  }));
  assert.equal(badBlock.ok, false);
  assert.equal(badBlock.error.code, "unsupported_content_block");

  assert.equal(runtime.store.getStats().tasks, 0);

  const unknownTask = await runtime.handlers.acp_follow_up(followArgs("ct_missing", {
    idempotency_key: "missing-follow"
  }));
  assert.equal(unknownTask.ok, false);
  assert.equal(unknownTask.error.code, "task_not_found");

  const created = await runtime.handlers.acp_create_task(createArgs(workspace, {
    idempotency_key: "valid-create"
  }));
  assert.equal(created.ok, true);
  await waitTurnPhase(runtime.store, created.turn_id, "completed");
  const mismatch = await runtime.handlers.acp_follow_up(followArgs(created.task_id, {
    bunny_item_id: "wrong-item",
    idempotency_key: "mismatch-follow"
  }));
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.error.code, "task_mapping_mismatch");
});

test("dispatch timeout during slow dispatching persistence converges unknown, sends no prompt and keeps persisted phase consistent", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    trace,
    allowedCwdRoots: [workspace],
    setup_timeout_ms: 1000
  })]);
  const runtime = makeRuntime(dataDir);
  const store = await runtime.open();
  const lockPath = path.join(dataDir, "store", ".state.lock");
  let lockTimer = null;
  t.after(async () => {
    if (lockTimer) clearTimeout(lockTimer);
    try { fs.unlinkSync(lockPath); } catch { /* already released */ }
    await runtime.close();
    removeTempDir(root);
  });
  const originalWrite = store.writeTurnRequest.bind(store);
  let installed = false;
  store.writeTurnRequest = async (input) => {
    const result = await originalWrite(input);
    if (!installed) {
      installed = true;
      const payload = {
        pid: process.pid,
        pid_started_at: ownProcessStartTime(),
        token: "slow-dispatching-lock",
        created_at: new Date().toISOString()
      };
      fs.writeFileSync(lockPath, JSON.stringify(payload), "utf8");
      lockTimer = setTimeout(() => {
        try { fs.unlinkSync(lockPath); } catch { /* already released */ }
      }, 1500);
    }
    return result;
  };

  const startedAt = Date.now();
  const result = await runtime.handlers.acp_create_task(createArgs(workspace, { idempotency_key: "slow-dispatch" }));
  const elapsed = Date.now() - startedAt;
  assert.equal(installed, true);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "request_timeout");
  assert.equal(result.error.details.status, "unknown");
  assert.equal(result.error.details.prompt_delivered, "unknown");
  assert.match(result.error.details.task_id, /^ct_/);
  assert.match(result.error.details.turn_id, /^trn_/);
  assert.ok(elapsed >= 1400 && elapsed < 5000, "unexpected elapsed " + elapsed);

  const task = store.getTask(result.error.details.task_id);
  const turn = store.getTurn(result.error.details.turn_id);
  assert.equal(task.status, "unknown");
  assert.equal(task.prompt_delivered, "unknown");
  assert.equal(turn.phase, "unknown");
  assert.equal(turn.prompt_delivered, "unknown");
  assert.notEqual(turn.dispatching_at, null);
  assert.equal(readTrace(trace).filter((message) => message.method === "session/prompt").length, 0);

  const retry = await runtime.handlers.acp_create_task(createArgs(workspace, { idempotency_key: "slow-dispatch" }));
  assert.equal(retry.ok, true);
  assert.equal(retry.reused, true);
  assert.equal(retry.status, "unknown");
  assert.equal(retry.task_id, result.error.details.task_id);
  assert.equal(readTrace(trace).filter((message) => message.method === "session/prompt").length, 0);
});

test("createTask converges to failed when created-to-starting transition fails", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    trace,
    uniqueSessions: true,
    allowedCwdRoots: [workspace],
    max_concurrent_turns: 1
  })]);
  const runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });
  const store = await runtime.open();
  const originalTransition = store.transitionTask.bind(store);
  let failedOnce = false;
  store.transitionTask = async (input) => {
    if (!failedOnce && input.to === "starting") {
      failedOnce = true;
      throw new StoreError(STORE_ERROR_CODES.IO, "simulated starting transition failure", {
        retryable: false,
        details: { reason: "simulated_io" }
      });
    }
    return originalTransition(input);
  };

  const first = await runtime.handlers.acp_create_task(createArgs(workspace, { idempotency_key: "start-fail" }));
  assert.equal(first.ok, false);
  assert.equal(first.error.code, "internal_error");
  assert.match(first.error.details.task_id, /^ct_/);
  assert.match(first.error.details.turn_id, /^trn_/);
  assert.equal(first.error.details.status, "failed");
  assert.equal(first.error.details.prompt_delivered, false);
  const oldTaskId = first.error.details.task_id;
  assert.equal(store.getTask(oldTaskId).status, "failed");
  assert.equal(store.getTask(oldTaskId).prompt_delivered, false);
  assert.equal(store.getTurn(first.error.details.turn_id).phase, "failed");
  assert.equal(store.getTurn(first.error.details.turn_id).prompt_delivered, false);
  assert.equal(readTrace(trace).length, 0);

  const retried = await runtime.handlers.acp_create_task(createArgs(workspace, { idempotency_key: "start-fail" }));
  assert.equal(retried.ok, true);
  assert.equal(retried.reused, false);
  assert.equal(retried.reattempt, true);
  assert.equal(retried.previous_task_id, oldTaskId);
  assert.notEqual(retried.task_id, oldTaskId);
  await waitTurnPhase(store, retried.turn_id, "completed");
  assert.equal(store.getTask(oldTaskId).superseded_by_task_id, retried.task_id);

  const other = await runtime.handlers.acp_create_task(createArgs(workspace, {
    bunny_item_id: "item-other",
    bunny_task_id: "task-other",
    idempotency_key: "other-create"
  }));
  assert.equal(other.ok, true);
  await waitTurnPhase(store, other.turn_id, "completed");
  const messages = readTrace(trace);
  assert.equal(messages.filter((message) => message.method === "session/new").length, 2);
  assert.equal(messages.filter((message) => message.method === "session/prompt").length, 2);
});

test("follow-up launch validation failure drops the task's live connection", async (t) => {
  const baseline = getTrackedProcessCount();
  const { root, workspace, dataDir } = setupRoot();
  const other = path.join(root, "other");
  fs.mkdirSync(other, { recursive: true });
  const trace = path.join(root, "trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    trace,
    allowedCwdRoots: [workspace]
  })]);
  const runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });
  const created = await runtime.handlers.acp_create_task(createArgs(workspace));
  assert.equal(created.ok, true);
  await waitTurnPhase(runtime.store, created.turn_id, "completed");
  assert.equal(getTrackedProcessCount(), baseline + 1);

  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    trace,
    allowedCwdRoots: [other]
  })]);
  const failed = await runtime.handlers.acp_follow_up(followArgs(created.task_id, {
    idempotency_key: "cwd-changed"
  }));
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, "cwd_not_allowed");
  assert.equal(failed.error.details.task_id, created.task_id);
  assert.match(failed.error.details.turn_id, /^trn_/);
  assert.equal(failed.error.details.status, "failed");
  assert.equal(failed.error.details.prompt_delivered, false);
  assert.equal(runtime.store.getTask(created.task_id).status, "failed");
  assert.equal(getTrackedProcessCount(), baseline);
  const messages = readTrace(trace);
  assert.equal(messages.filter((message) => message.method === "session/new").length, 1);
  assert.equal(messages.filter((message) => message.method === "session/prompt").length, 1);
});

test("runtime close aborts and reaps in-flight preparation connections and rejects new work", async (t) => {
  const baseline = getTrackedProcessCount();
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "normal",
    trace,
    allowedCwdRoots: [workspace]
  })]);
  let runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });
  const created = await runtime.handlers.acp_create_task(createArgs(workspace));
  assert.equal(created.ok, true);
  await waitTurnPhase(runtime.store, created.turn_id, "completed");
  await runtime.close();

  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "resume-no-response",
    trace,
    allowedCwdRoots: [workspace],
    setup_timeout_ms: 5000
  })]);
  runtime = makeRuntime(dataDir);
  assert.equal(getTrackedProcessCount(), baseline);
  const pending = runtime.handlers.acp_follow_up(followArgs(created.task_id, {
    idempotency_key: "close-during-resume"
  }));
  await waitFor(
    () => readTrace(trace).some((message) => message.method === "session/resume"),
    { timeoutMs: 3000, description: "restore request in flight" }
  );
  assert.equal(getTrackedProcessCount(), baseline + 1);
  const closeStarted = Date.now();
  await runtime.close();
  const closeElapsed = Date.now() - closeStarted;
  assert.ok(closeElapsed < 2000, "runtime.close took " + closeElapsed);
  assert.equal(getTrackedProcessCount(), baseline);
  const result = await Promise.race([
    pending,
    new Promise((_, reject) => setTimeout(() => reject(new Error("pending follow-up did not settle after close")), 2000))
  ]);
  assert.equal(result.ok, false);
  assert.equal(readTrace(trace).filter((message) => message.method === "session/prompt").length, 1);

  const checkRuntime = makeRuntime(dataDir);
  try {
    const store = await checkRuntime.open();
    const task = store.getTask(created.task_id);
    assert.equal(task.status, "failed");
    const turns = store.listTurns(created.task_id);
    assert.equal(turns.length, 2);
    assert.equal(turns[1].phase, "failed");
    assert.equal(turns[1].prompt_delivered, false);
    assert.equal(store.getBinding(created.task_id).external_session_id, created.external_session_id);
  } finally {
    await checkRuntime.close();
  }
  const rejected = await runtime.handlers.acp_create_task(createArgs(workspace, { idempotency_key: "after-close" }));
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.details.reason, "runtime_closing");
});
