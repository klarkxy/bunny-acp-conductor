import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { caseTest } from "./fixtures/stdio.mjs";

const active = new Set(["starting", "running"]);

for (const driver of ["acp", "codex"]) {
  caseTest(driver + "-owner: a second reader leaves the live task running", async ({ start, acp, codex, waitReady }) => {
    const owner = await start();
    const args = driver === "acp" ? acp("prompt-hang") : codex("hold");
    const task = await owner.dispatch({ ...args, wait_ms: 0 });
    assert.ok(active.has(task.state), JSON.stringify(task));
    const pid = await waitReady(driver);
    process.kill(pid, 0);
    const reader = await start();
    const other = await reader.inspect(task.task_id);
    const own = await owner.inspect(task.task_id);
    assert.ok(active.has(own.task?.state), JSON.stringify({ reader: other.task?.state, owner: own.task?.state, error: own.result?.error }));
    assert.ok(active.has(other.task?.state), JSON.stringify(other));
    process.kill(pid, 0);
  });
}

caseTest("snapshot: an early reader observes completion", async ({ start, codex, waitReady, finish }) => {
  const owner = await start();
  const reader = await start();
  await reader.send("inspect", { list_history: true });
  const task = await owner.dispatch(codex("hold"));
  await waitReady("codex");
  const before = await reader.inspect(task.task_id);
  assert.ok(active.has(before.task?.state), JSON.stringify(before));
  finish();
  for (const server of [owner, reader]) {
    const deadline = Date.now() + 5000;
    let latest = await server.inspect(task.task_id);
    while (active.has(latest.task?.state) && Date.now() < deadline) {
      await delay(50);
      latest = await server.inspect(task.task_id);
    }
    assert.equal(latest.task?.state, "completed", server === owner ? "owner state" : "reader still has an old snapshot");
    assert.equal(latest.result.output_text, "recovered");
  }
});

caseTest("auth: session/new fails before prompt delivery", async ({ start, acp }) => {
  const server = await start();
  const result = await server.dispatch(acp("auth-required-session-new"));
  assert.equal(result.error?.code, "auth_required");
  assert.equal(result.diagnostics.prompt_delivered, false);
});

caseTest("history: session/load excludes replay and other sessions", async ({ start, acp }) => {
  const server = await start();
  const first = await server.dispatch(acp("e2e-multi-turn"));
  assert.equal(first.state, "completed");
  assert.ok(first.task_id);
  const next = await server.dispatch({ task_id: first.task_id, prompt: "again", wait_ms: 8000 });
  assert.equal(next.state, "completed");
  assert.match(next.output_text, /alpha/);
  assert.doesNotMatch(next.output_text, /replayed|ghost/);
});

caseTest("idempotency: same key in one stdio write creates one task", async ({ start, acp }) => {
  const server = await start();
  const [first, second] = await server.duplicate({ ...acp("e2e-multi-turn"), metadata: { idempotency_key: "same" } });
  assert.ok(first.task_id && second.task_id);
  assert.equal(first.task_id, second.task_id);
  assert.equal((await server.send("inspect", { list_history: true })).tasks.length, 1);
});

caseTest("retry: Codex error followed by turn.completed preserves success", async ({ start, codex }) => {
  const server = await start();
  const result = await server.dispatch(codex("retry"));
  assert.equal(result.state, "completed", JSON.stringify(result.error));
  assert.equal(result.output_text, "recovered");
});
