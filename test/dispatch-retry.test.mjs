import assert from "node:assert/strict";
import { caseTest } from "./fixtures/stdio.mjs";

caseTest("retry: Codex error followed by turn.completed preserves success", async ({ start, codex }) => {
  const server = await start();
  const result = await server.dispatch(codex("retry"));
  assert.equal(result.state, "completed", JSON.stringify(result.error));
  assert.equal(result.output_text, "recovered");
});
