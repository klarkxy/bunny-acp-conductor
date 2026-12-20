import assert from "node:assert/strict";
import { caseTest } from "./fixtures/stdio.mjs";

caseTest("baseline: first ACP turn through stdio MCP", async ({ start, acp }) => {
  const server = await start();
  const result = await server.dispatch(acp("e2e-multi-turn"));
  assert.equal(result.state, "completed");
  assert.match(result.output_text, /alpha/);
});
