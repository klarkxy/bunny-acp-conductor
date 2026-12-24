import "./dispatch-retry.test.mjs";
import assert from "node:assert/strict";
import { caseTest } from "./fixtures/stdio.mjs";

caseTest("auth: session/new fails before prompt delivery", async ({ start, acp }) => {
  const server = await start();
  const result = await server.dispatch(acp("auth-required-session-new"));
  assert.equal(result.error?.code, "auth_required");
  assert.equal(result.diagnostics.prompt_delivered, false);
});
