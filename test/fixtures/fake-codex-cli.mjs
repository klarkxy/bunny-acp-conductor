import fs from "node:fs";
import { spawn } from "node:child_process";

const args = process.argv.slice(2);
const env = process.env;
const scenario = env.FAKE_CODEX_SCENARIO || "normal";
const resumeIndex = args.indexOf("resume");

function fail(message, code = 2) {
  process.stderr.write(`fake-codex-cli: ${message}\n`);
  process.exit(code);
}

function validateArgs() {
  for (const arg of args) {
    if (arg === "--full-auto" || arg === "-a" || String(arg).startsWith("--full-auto=") || String(arg).startsWith("-a=")) {
      fail(`forbidden flag supplied: ${arg}`);
    }
  }
  if (args[0] !== "exec") fail("first argument must be exec");
  if (!args.includes("--json")) fail("--json is required");
  if (!args.includes("--skip-git-repo-check")) fail("--skip-git-repo-check is required");
  if (args[args.length - 1] !== "-") fail("stdin prompt marker - must be last");
  const cIndex = args.indexOf("-C");
  const sandboxIndex = args.indexOf("--sandbox");
  if (cIndex === -1 || typeof args[cIndex + 1] !== "string" || args[cIndex + 1].length === 0) {
    fail("-C requires a cwd value");
  }
  const sandboxValue = typeof args[sandboxIndex + 1] === "string" ? args[sandboxIndex + 1] : "";
  if (sandboxIndex === -1 || !["read-only", "workspace-write", "danger-full-access"].includes(sandboxValue)) {
    fail("--sandbox requires a known sandbox mode");
  }
  if (resumeIndex !== -1) {
    if (resumeIndex < cIndex || resumeIndex < sandboxIndex) {
      fail("global options must appear before resume");
    }
    const threadId = args[resumeIndex + 1];
    if (typeof threadId !== "string" || threadId.length === 0 || threadId === "-") {
      fail("resume requires a thread id");
    }
    if (args[args.length - 1] !== "-") fail("resume must place stdin marker last");
  }
}

validateArgs();

const resumeId = resumeIndex !== -1 ? args[resumeIndex + 1] : null;
const threadId = resumeId || env.FAKE_CODEX_THREAD_ID || "thread_fake_1";
let input = "";

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

function writeRaw(text) {
  return new Promise((resolve) => {
    process.stdout.write(text, () => resolve());
  });
}

function writeLine(value) {
  return writeRaw(`${JSON.stringify(value)}\n`);
}

function writeTrace() {
  const tracePath = env.FAKE_CODEX_TRACE;
  if (!tracePath) return;
  try {
    fs.appendFileSync(tracePath, `${JSON.stringify({
      argv: args,
      stdin: input,
      cwd: process.cwd(),
      pid: process.pid,
      scenario
    })}\n`, "utf8");
  } catch {
    // Trace output is a test-only diagnostic channel.
  }
}

function later(ms) {
  return sleep(ms > 0 ? ms : 0);
}

async function runNormal() {
  const delay = Number(env.FAKE_CODEX_DELAY_MS || "0");
  await writeLine({ type: "thread.started", thread_id: threadId });
  await writeLine({ type: "turn.started" });
  if (env.FAKE_CODEX_NOISE === "1") {
    await writeRaw("non-json noise line before events\n");
  }
  if (env.FAKE_CODEX_SKIP_STARTED !== "1") {
    await writeLine({
      type: "item.started",
      item: { id: "item_cmd_1", type: "command_execution", command: "echo hello", status: "in_progress" }
    });
  }
  await later(delay);
  await writeLine({
    type: "item.completed",
    item: {
      id: "item_cmd_1",
      type: "command_execution",
      command: "echo hello",
      status: "completed",
      exit_code: 0,
      aggregated_output: "hello\n"
    }
  });
  if (env.FAKE_CODEX_REASONING === "1") {
    await writeLine({
      type: "item.updated",
      item: { id: "item_reason_1", type: "reasoning", text: "Think" }
    });
    await writeLine({
      type: "item.completed",
      item: { id: "item_reason_1", type: "reasoning", text: "Think more" }
    });
  }
  await later(delay);
  await writeLine({
    type: "item.updated",
    item: { id: "item_msg_1", type: "agent_message", text: "Hello " }
  });
  await later(delay);
  await writeLine({
    type: "item.completed",
    item: { id: "item_msg_1", type: "agent_message", text: "Hello world" }
  });
  await writeLine({
    type: "turn.completed",
    usage: { input_tokens: 12, cached_input_tokens: 3, output_tokens: 5 }
  });
  process.exitCode = 0;
}

async function runAuth() {
  await writeLine({ type: "thread.started", thread_id: threadId });
  await writeLine({ type: "turn.started" });
  await writeLine({
    type: "turn.failed",
    error: { message: env.FAKE_CODEX_AUTH_MESSAGE || "401 Unauthorized: missing API key" }
  });
  await writeRaw("");
  process.exitCode = 1;
}

async function runNonzero() {
  process.stderr.write(env.FAKE_CODEX_STDERR || "fake codex fatal error\n");
  await writeLine({ type: "thread.started", thread_id: threadId });
  await writeLine({ type: "turn.started" });
  await writeRaw("");
  process.exitCode = Number(env.FAKE_CODEX_EXIT_CODE || "3");
}

async function runSlow() {
  if (env.FAKE_CODEX_GRANDCHILD_PID_FILE) {
    const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
      windowsHide: true
    });
    try {
      fs.writeFileSync(env.FAKE_CODEX_GRANDCHILD_PID_FILE, String(grandchild.pid), "utf8");
    } catch {
      // PID file is a test-only diagnostic channel.
    }
  }
  if (env.FAKE_CODEX_IGNORE_SIGTERM === "1") {
    process.on("SIGTERM", () => {});
    process.on("SIGINT", () => {});
  }
  await writeLine({ type: "thread.started", thread_id: threadId });
  await writeLine({ type: "turn.started" });
  await writeLine({
    type: "item.updated",
    item: { id: "item_slow_msg", type: "agent_message", text: "working " }
  });
  await new Promise(() => {
    setInterval(() => {}, 1000);
  });
}

async function main() {
  writeTrace();
  if (scenario === "auth") return runAuth();
  if (scenario === "nonzero") return runNonzero();
  if (scenario === "slow") return runSlow();
  return runNormal();
}

process.stdin.on("end", () => {
  main().catch((error) => {
    process.stderr.write(`fake-codex-cli internal error: ${String(error)}\n`);
    process.exit(1);
  });
});
