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
