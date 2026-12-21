import test from "node:test";
import assert from "node:assert/strict";
import { CodexDriver } from "../src/drivers/index.mjs";
import { resolveCommandLaunch } from "../src/exec-resolve.mjs";
import { normalizePromptBlocks } from "../src/conductor/prompt.mjs";

test("CodexDriver reports a drain timeout only after exit when close is missing", async (t) => {
  const launchPlan = resolveCommandLaunch({
    command: process.execPath,
    args: ["-e", 'setTimeout(() => console.log(JSON.stringify({type:"turn.completed"})), 150)', "--"]
  });
  const driver = new CodexDriver({ launchPlan, requestTimeoutMs: 50 });
  t.after(() => driver.close());
  // Simulate a pipe held open by a descendant on platforms that close inherited handles.
  await assert.rejects(driver.runTurn({
    cwd: process.cwd(), promptBlocks: normalizePromptBlocks("test"), permissionMode: "readonly",
    onChildSpawned() { driver._child.removeAllListeners("close"); }
  }), { code: "request_timeout", details: { phase: "stdio_drain", reason: "drain_timeout", exit_code: 0,
    signal: null, stderr_summary: "", timeout_ms: 50, warnings: [] } });
});

for (const [name, message, missingClose] of [
  ["auth after a long prefix", "x".repeat(1100) + " 401 Unauthorized", false],
  ["unterminated auth failure before drain timeout", "401 Unauthorized", true]
]) {
  test("CodexDriver retains " + name, async (t) => {
    const event = JSON.stringify({ type: "turn.failed", error: { message } });
    const launchPlan = resolveCommandLaunch({
      command: process.execPath,
      args: ["-e", "process.stdout.write(process.argv[1])", "--", event]
    });
    const driver = new CodexDriver({ launchPlan, requestTimeoutMs: 100 });
    t.after(() => driver.close());
    await assert.rejects(driver.runTurn({
      cwd: process.cwd(), promptBlocks: normalizePromptBlocks("test"), permissionMode: "readonly",
      onChildSpawned() { if (missingClose) driver._child.removeAllListeners("close"); }
    }), { code: "auth_required" });
  });
}
