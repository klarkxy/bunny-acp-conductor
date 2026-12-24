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
    const cancel = await owner.send("cancel", { task_id: task.task_id });
    assert.ok(!cancel.error, JSON.stringify(cancel));
    const deadline = Date.now() + 8000;
    let state;
    do {
      await delay(50);
      state = (await owner.inspect(task.task_id)).task.state;
    } while (state !== "cancelled" && Date.now() < deadline);
    assert.equal(state, "cancelled");
  });
}
