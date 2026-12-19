import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const fixtureDir = path.dirname(fileURLToPath(import.meta.url));
export const fakeAgentPath = path.join(fixtureDir, "fake-acp-agent.mjs");
export const exitCleanupHelperPath = path.join(fixtureDir, "exit-cleanup-helper.mjs");

export function createTempDir(prefix = "bac-acp-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function removeTempDir(directory) {
  try {
    fs.rmSync(directory, { recursive: true, force: true });
  } catch {
    // Temporary directory cleanup is best effort.
  }
}

export function buildFakeAgentArgs({ scenario = "normal", trace = null, delayMs = null, stderrBytes = null, stopReason = null, uniqueSessions = false, eventBytes = null, grandchildPidFile = null, crashMarker = null } = {}) {
  const args = [fakeAgentPath, "--scenario", scenario];
  if (trace !== null) args.push("--trace", trace);
  if (delayMs !== null) args.push("--delay-ms", String(delayMs));
  if (stderrBytes !== null) args.push("--stderr-bytes", String(stderrBytes));
  if (eventBytes !== null) args.push("--event-bytes", String(eventBytes));
  if (stopReason !== null) args.push("--stop-reason", stopReason);
  if (uniqueSessions) args.push("--unique-sessions");
  if (grandchildPidFile !== null) args.push("--grandchild-pid-file", grandchildPidFile);
  if (crashMarker !== null) args.push("--crash-marker", crashMarker);
  return args;
}

export function makeProfile(tempDir, {
  profileId = "fake-acp",
  command = process.execPath,
  args = [],
  envPassthrough = [],
  env = {},
  allowedCwdRoots = [tempDir],
  ...overrides
} = {}) {
  return {
    profile_id: profileId,
    display_name: "Fake ACP Agent",
    command,
    args,
    env_passthrough: envPassthrough,
    env,
    allowed_cwd_roots: allowedCwdRoots,
    permission: { default: "deny", allow: [] },
    cancel_grace_ms: 10000,
    setup_timeout_ms: 30000,
    max_concurrent_turns: 4,
    ...overrides
  };
}

export function makeFakeProfile(tempDir, {
  scenario = "normal",
  trace = null,
  delayMs = null,
  stderrBytes = null,
  stopReason = null,
  uniqueSessions = false,
  eventBytes = null,
  grandchildPidFile = null,
  crashMarker = null,
  envPassthrough = [],
  env = {},
  ...overrides
} = {}) {
  return makeProfile(tempDir, {
    args: buildFakeAgentArgs({ scenario, trace, delayMs, stderrBytes, stopReason, uniqueSessions, eventBytes, grandchildPidFile, crashMarker }),
    envPassthrough,
    env,
    ...overrides
  });
}

export function readTrace(tracePath) {
  if (!fs.existsSync(tracePath)) return [];
  const lines = fs.readFileSync(tracePath, "utf8").split(/\r?\n/).filter((line) => line.trim() !== "");
  const messages = [];
  for (const line of lines) {
    try {
      const entry = JSON.parse(line);
      if (entry && typeof entry === "object" && entry.message !== undefined) messages.push(entry.message);
    } catch {
      // Ignore partial trace lines.
    }
  }
  return messages;
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor(predicate, { timeoutMs = 2000, intervalMs = 20, description = "condition" } = {}) {
  const started = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`Timed out waiting for ${description}`);
    }
    await sleep(intervalMs);
  }
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

export function createLogCapture() {
  const chunks = [];
  const stream = {
    write(chunk) {
      chunks.push(String(chunk));
      return true;
    }
  };
  const lines = () => chunks.join("").split(/\r?\n/).filter((line) => line.trim() !== "");
  return {
    stream,
    lines,
    records() {
      return lines().map((line) => JSON.parse(line));
    }
  };
}
