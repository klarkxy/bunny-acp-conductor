import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { caseTest } from "./fixtures/stdio.mjs";

function history(dir, taskId) {
  return JSON.parse(readFileSync(join(dir, "data", "tasks", taskId + ".json"), "utf8")).turns;
}

caseTest("concurrent ACP turns isolate replay, permissions and same-write response boundaries", async ({ start, acp, dir }) => {
  const server = await start();
  const sessions = ["left", "right"];
  const tasks = await Promise.all(sessions.map(async (session, index) => {
    const trace = join(dir, session + ".jsonl");
    const args = acp("prompt-scopes");
    args.args.push("--session-id", session, "--trace", trace);
    if (index === 1) args.args.push("--omit-usage");
    const first = await server.dispatch({ ...args, permission_mode: "on-request" });
    assert.equal(first.state, "completed", JSON.stringify(first));
    const task_id = first.task_id;
    const waiting = await server.dispatch({ task_id, prompt: sessions[1 - index], wait_ms: 8000 });
    assert.equal(waiting.state, "waiting_permission", JSON.stringify(waiting));
    assert.equal(waiting.partial_output_text, session);
    return { task_id, session, trace, turn_id: waiting.turn_id };
  }));

  const overlap = await server.dispatch({ task_id: tasks[0].task_id, prompt: "overlap" });
  assert.equal(overlap.error?.code, "task_busy");
  assert.equal(overlap.error.details.turn_id, tasks[0].turn_id);
  for (const { task_id, session, trace, turn_id } of tasks) {
    const snapshot = await server.inspect(task_id);
    assert.equal(snapshot.result.final, false);
    assert.equal(snapshot.result.output_text, session);
    assert.deepEqual(snapshot.result.tool_calls_summary.map(tool => tool.tool_call_id), ["call-913"]);
    assert.equal(snapshot.pending_permissions.length, 1);
    const [pending] = snapshot.pending_permissions;
    assert.equal(pending.task_id, task_id);
    const done = await server.send("respond_permission", {
      task_id, request_id: pending.request_id, decision: "allow_once", wait_ms: 8000
    });
    assert.equal(done.state, "completed", JSON.stringify(done));
    assert.equal(done.output_text, session + " tail");
    const detail = await server.send("inspect", { task_id, include_events: true, limit: 100 });
    assert.deepEqual(detail.pending_permissions, []);
    const turns = history(dir, task_id);
    assert.deepEqual(turns.map(turn => turn.output_text), ["first", session + " tail"]);
    for (const result of [detail.result, turns[1]]) {
      assert.equal(result.output_text, session + " tail");
      assert.deepEqual(result.tool_calls_summary.map(tool => tool.tool_call_id), ["call-913"]);
      if (session === "left") assert.equal(result.usage?.used, 7);
      else assert.equal(result.usage, null);
    }
    const events = detail.events.events;
    const replay = events.find(event => event.payload.content?.text === "replayed");
    assert.equal(replay?.kind, "agent_message_chunk");
    assert.equal(replay.turn_id, turn_id);
    assert.equal(replay.replay, true);
    assert.equal(replay.late, false);
    assert.ok(!events.some(event => event.payload.content?.text === "foreign"));
    assert.ok(!events.some(({ payload }) => payload.toolCallId === "foreign" || payload.used === 91));
    // "between" follows the load response during drain, with no prompt owner.
    // "late" follows the prompt response. Neither is confirmed load replay.
    for (const [text, late] of [["between", true], [" tail", false], ["late", true]]) {
      const event = events.find(event => event.payload.content?.text === text);
      assert.equal(event?.late, late, text);
      assert.equal(event.replay, false);
      assert.equal(event.turn_id, late ? null : turn_id);
    }
    assert.equal(events.find(event => event.payload.toolCallId === "historical")?.replay, true);
    assert.equal(events.find(event => event.payload.used === 90)?.replay, true);
    assert.equal(events.find(event => event.payload.used === 92)?.late, true);
    const messages = readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line).message);
    for (const id of [910, 911, 912, 914]) {
      assert.equal(messages.find(message => message.id === id)?.result?.outcome?.outcome, "cancelled", String(id));
    }
  }
});

caseTest("session/new binds same-write setup updates before prompt", async ({ start, acp }) => {
  const server = await start();
  const first = await server.dispatch(acp("combined-session-new-update"));
  assert.equal(first.state, "completed");
  const detail = await server.send("inspect", { task_id: first.task_id, include_events: true });
  const setup = detail.events.events.find(event => event.kind === "available_commands_update");
  assert.ok(setup);
  assert.equal(setup.replay, false);
  assert.equal(setup.late, true);
  assert.equal(setup.turn_id, null);
});

caseTest("session/new buffers pre-response updates and isolates foreign frames", async ({ start, acp }) => {
  const server = await start();
  const first = await server.dispatch(acp("pre-response-session-new-update"));
  assert.equal(first.state, "completed");
  const detail = await server.send("inspect", { task_id: first.task_id, include_events: true, limit: 100 });
  const events = detail.events.events;
  const commands = events
    .filter(event => event.kind === "available_commands_update")
    .map(event => ({
      name: event.payload.availableCommands?.[0]?.name,
      replay: event.replay,
      late: event.late,
      turn_id: event.turn_id
    }));
  assert.deepEqual(commands, [
    { name: "before-response", replay: false, late: true, turn_id: null },
    { name: "after-response", replay: false, late: true, turn_id: null }
  ]);
  assert.ok(!events.some(event => event.payload.content?.text === "foreign-before"));
  assert.doesNotMatch(detail.result.output_text, /foreign-before/);
});

caseTest("slow post-load replay frames spaced beyond 80ms stay isolated from turn output", async ({ start, acp, dir }) => {
  const server = await start();
  const args = acp("prompt-scopes");
  args.args.push("--session-id", "slow-sess", "--slow-replay");
  const first = await server.dispatch({ ...args, permission_mode: "on-request" });
  assert.equal(first.state, "completed", JSON.stringify(first));
  const waiting = await server.dispatch({ task_id: first.task_id, prompt: "other-sess", wait_ms: 8000 });
  assert.equal(waiting.state, "waiting_permission", JSON.stringify(waiting));
  assert.equal(waiting.partial_output_text, "slow-sess");
  const [pending] = waiting.pending_permissions;
  const done = await server.send("respond_permission", {
    task_id: first.task_id,
    request_id: pending.request_id,
    decision: "allow_once",
    wait_ms: 8000
  });
  assert.equal(done.state, "completed", JSON.stringify(done));
  assert.equal(done.output_text, "slow-sess tail");
  const detail = await server.send("inspect", { task_id: first.task_id, include_events: true, limit: 100 });
  const turns = history(dir, first.task_id);
  assert.equal(turns[1].output_text, "slow-sess tail");
  for (const text of ["slow-replay-1", "slow-replay-2"]) {
    const event = detail.events.events.find(item => item.payload.content?.text === text);
    assert.ok(event, text);
    assert.equal(event.replay, false);
    assert.equal(event.late, true);
    assert.equal(event.turn_id, null);
  }
});

caseTest("cancelling replay drain skips session config and session/cancel with undelivered prompt", async ({ start, acp, dir }) => {
  const server = await start();
  const args = acp("prompt-scopes");
  const trace = join(dir, "drain.jsonl");
  args.args.push("--keep-draining", "--hang-config-after-load", "--trace", trace);
  const { task_id } = await server.dispatch({ ...args, mode: "plan", model: "demo-model" });
  await server.dispatch({ task_id, prompt: "again", mode: "plan", model: "demo-model", wait_ms: 0 });
  const deadline = Date.now() + 8000;
  let detail;
  do {
    detail = await server.send("inspect", { task_id, include_events: true, wait_ms: 100, limit: 100 });
    assert.ok(Date.now() < deadline, "expected drain before prompt");
  } while (!detail.events.events.some(event => event.payload.content?.text === "draining"));
  assert.equal((await server.send("cancel", { task_id })).accepted, true);
  do {
    detail = await server.send("inspect", { task_id, wait_ms: 200 });
    assert.ok(Date.now() < deadline, "expected cancellation to settle");
  } while (!detail.result.final);
  assert.equal(detail.task.state, "cancelled");
  assert.equal(detail.task.forced_cancel, false);
  assert.equal(detail.result.diagnostics.forced_cancel, false);
  assert.equal(detail.result.diagnostics.prompt_delivered, false);
  assert.equal(detail.result.diagnostics.retry_safe, true);
  const sent = readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line).message);
  const loadIndex = sent.findIndex(message => message.method === "session/load");
  assert.ok(loadIndex >= 0);
  const afterLoad = sent.slice(loadIndex + 1);
  assert.equal(afterLoad.some(message => message.method === "session/set_mode"), false);
  assert.equal(afterLoad.some(message => message.method === "session/set_config_option"), false);
  assert.equal(afterLoad.some(message => message.method === "session/cancel"), false);
  assert.equal(sent.filter(message => message.method === "session/prompt").length, 1);
  const storedTurn = history(dir, task_id)[1];
  assert.equal(storedTurn.forced_cancel, false);
  assert.equal(storedTurn.diagnostics.prompt_delivered, false);
  assert.equal(storedTurn.diagnostics.retry_safe, true);
  // Because forced_cancel is false, follow-up does not require force_resume.
  const resumed = await server.dispatch({ task_id, prompt: "follow-up-without-force", wait_ms: 0 });
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.equal((await server.send("cancel", { task_id })).accepted, true);
  do {
    detail = await server.send("inspect", { task_id, wait_ms: 200 });
    assert.ok(Date.now() < deadline, "expected follow-up cancel to settle");
  } while (!detail.result.final);
});

caseTest("cancelling during a hung session/set_mode converges cleanly without forced_cancel", async ({ start, acp, dir }) => {
  const server = await start();
  const args = acp("prompt-scopes");
  const trace = join(dir, "hang-config.jsonl");
  args.args.push("--hang-config-after-load", "--trace", trace);
  const { task_id } = await server.dispatch({ ...args, mode: "plan" });
  await server.dispatch({ task_id, prompt: "hung-mode", mode: "plan", wait_ms: 0 });
  const deadline = Date.now() + 8000;
  let sent;
  do {
    await new Promise(resolve => setTimeout(resolve, 40));
    const lines = readFileSync(trace, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line).message);
    const loadIdx = lines.findIndex(message => message.method === "session/load");
    sent = loadIdx >= 0 ? lines.slice(loadIdx + 1) : [];
    assert.ok(Date.now() < deadline, "expected session/set_mode to be sent after load");
  } while (!sent.some(message => message.method === "session/set_mode"));
  const cancelStart = Date.now();
  assert.equal((await server.send("cancel", { task_id })).accepted, true);
  let detail;
  do {
    detail = await server.send("inspect", { task_id, wait_ms: 100 });
    assert.ok(Date.now() < deadline, "expected hung config cancellation to settle");
  } while (!detail.result.final);
  assert.ok(Date.now() - cancelStart < 2500, "pre-prompt cancel should not wait full 3s prompt grace");
  assert.equal(detail.task.state, "cancelled");
  assert.equal(detail.task.forced_cancel, false);
  assert.equal(detail.result.diagnostics.forced_cancel, false);
  assert.equal(detail.result.diagnostics.prompt_delivered, false);
  assert.equal(detail.result.diagnostics.retry_safe, true);
  const storedTurn = history(dir, task_id)[1];
  assert.equal(storedTurn.forced_cancel, false);
  assert.equal(storedTurn.diagnostics.prompt_delivered, false);
  assert.equal(storedTurn.diagnostics.retry_safe, true);
  const allMessages = readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line).message);
  assert.equal(allMessages.some(message => message.method === "session/cancel"), false);
  assert.equal(allMessages.filter(message => message.method === "session/prompt").length, 1);
  // Follow-up without force_resume is allowed because forced_cancel is false.
  const resumed = await server.dispatch({ task_id, prompt: "after-config-cancel", wait_ms: 0 });
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.equal((await server.send("cancel", { task_id })).accepted, true);
  do {
    detail = await server.send("inspect", { task_id, wait_ms: 100 });
    assert.ok(Date.now() < deadline, "expected follow-up cancel to settle");
  } while (!detail.result.final);
});

caseTest("replay drain timeout fails with prompt_delivered=false and retry_safe=true", async ({ start, acp, dir }) => {
  const server = await start();
  const args = acp("prompt-scopes");
  const trace = join(dir, "drain-timeout.jsonl");
  args.args.push("--keep-draining", "--trace", trace);
  const { task_id } = await server.dispatch(args);
  const failed = await server.dispatch({ task_id, prompt: "never-delivered", wait_ms: 10000 });
  assert.equal(failed.state, "failed", JSON.stringify(failed));
  assert.equal(failed.error?.code, "session_setup_failed");
  assert.equal(failed.error?.details?.reason, "replay_drain_timeout");
  assert.equal(failed.diagnostics?.prompt_delivered, false);
  assert.equal(failed.diagnostics?.retry_safe, true);
  const storedTurn = history(dir, task_id)[1];
  assert.equal(storedTurn.diagnostics.prompt_delivered, false);
  assert.equal(storedTurn.diagnostics.retry_safe, true);
  const sent = readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line).message);
  assert.equal(sent.filter(message => message.method === "session/prompt").length, 1);
});

caseTest("cancel rejects approvals but retains prompt updates through the response", async ({ start, acp, dir }) => {
  const server = await start();
  const trace = join(dir, "cancel.jsonl");
  const args = acp("cancel-tail");
  args.args.push("--trace", trace);
  const first = await server.dispatch({ ...args, permission_mode: "on-request" });
  assert.equal(first.state, "waiting_permission");
  const { task_id } = first;
  assert.equal((await server.send("cancel", { task_id })).accepted, true);
  const deadline = Date.now() + 8000;
  let detail;
  do {
    detail = await server.send("inspect", { task_id, include_events: true, wait_ms: 200 });
    assert.ok(Date.now() < deadline, "expected cancelled response");
  } while (!detail.result.final);
  assert.equal(detail.task.state, "cancelled");
  assert.deepEqual(detail.pending_permissions, []);
  const sent = readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line).message);
  assert.equal(sent.find(message => message.id === 916)?.result.outcome.outcome, "cancelled");
  for (const result of [detail.result, history(dir, task_id)[0]]) {
    assert.equal(result.output_text, "start tail");
    assert.equal(result.usage.used, 8);
  }
  const events = detail.events.events;
  assert.equal(events.find(event => event.payload.content?.text === " tail")?.late, false);
  assert.equal(events.find(event => event.payload.content?.text === "late")?.late, true);
});
