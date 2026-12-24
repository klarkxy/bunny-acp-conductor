import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { caseTest } from "./stdio.mjs";

export function requests(dir) {
  return readFileSync(join(dir, "acp.jsonl"), "utf8").trim().split("\n")
    .map((line) => JSON.parse(line).message.method)
    .filter((method) => ["initialize", "session/new", "session/prompt"].includes(method));
}

caseTest("auth: session/new fails before prompt delivery", async ({ start, acp, dir }) => {
  const server = await start();
  const result = await server.dispatch(acp("auth-required-session-new"));
  assert.deepEqual(requests(dir), ["initialize", "session/new"]);
  assert.equal(result.ok, true);
  assert.equal(result.state, "failed");
  assert.equal(result.error?.code, "auth_required");
  assert.equal(result.diagnostics.prompt_delivered, false);
  assert.equal(result.diagnostics.phase, "session_new");
  assert.equal(result.diagnostics.method, "session/new");
});
