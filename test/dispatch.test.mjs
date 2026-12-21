import assert from "node:assert/strict";
import { caseTest } from "./fixtures/stdio.mjs";

caseTest("baseline: first ACP turn through stdio MCP", async ({ start, acp }) => {
  const server = await start();
  const result = await server.dispatch(acp("e2e-multi-turn"));
  assert.equal(result.state, "completed");
  assert.match(result.output_text, /alpha/);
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
