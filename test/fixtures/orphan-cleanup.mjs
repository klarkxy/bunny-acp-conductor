import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { caseTest } from "./stdio.mjs";
let child, closed, root;

caseTest("orphaned agent", async ({ acp, dir, waitReady }) => {
  root = dir;
  child = spawn(process.execPath, acp("prompt-hang").args, { cwd: dir });
  const watchdog = setTimeout(() => child.kill("SIGKILL"), 6000);
  child.once("close", () => clearTimeout(watchdog));
  closed = new Promise(resolve => child.once("close", resolve));
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/prompt",
    params: { sessionId: "test", prompt: [] } }) + "\n");
  assert.equal(await waitReady("acp"), child.pid);
});
test("check cleanup", async () => {
  assert.equal(await closed, 4);
  assert.equal(existsSync(root), false);
  console.log("cleanup-confirmed");
});
