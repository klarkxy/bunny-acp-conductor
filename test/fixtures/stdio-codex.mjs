import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { appendFileSync, existsSync, renameSync, watch, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";

if (process.argv.includes("--version")) {
  console.log("codex-cli 0.172.0-test");
  process.exit(0);
}
if (process.argv.includes("exec") && process.argv.includes("--help")) {
  console.log("Usage: codex exec [OPTIONS]\n  --json\n  --skip-git-repo-check\n  -s, --sandbox <MODE>\n  -C, --cd <DIR>");
  process.exit(0);
}

const [, , mode, dir] = process.argv;
const send = (event) => console.log(JSON.stringify(event));
// Adapted from Agent-Bridge tests/fake_codex.py. See ../Agent-Bridge.LICENSE.
const trace = join(dir, "codex.trace");
appendFileSync(trace, "exec\n");
if (mode === "early-exit") {
  writeSync(2, "error: unexpected argument '--bogus'\n");
  process.exit(2);
}
let bytes = 0;
for await (const chunk of process.stdin) bytes += chunk.length;
appendFileSync(trace, "stdin " + bytes + "\n");
appendFileSync(join(dir, "exec.log"), mode + "\n");
if (mode === "startup" || mode === "auth") {
  console.error(mode === "auth" ? "401 Unauthorized" : "codex startup failed: invalid config");
  process.exit(2);
}
if (mode === "long-auth") {
  send({ type: "error", message: "token=hiddenValue " + "x".repeat(1100) + " 401 Unauthorized" });
  await new Promise(resolve => process.stdout.end(resolve));
  process.exit(1);
} else if (mode === "heartbeat") {
  send({ type: "log", message: "heartbeat" });
  await new Promise(resolve => process.stdout.end(resolve));
  process.exit(1);
} else if (mode === "stderr-fail") {
  writeSync(2, "codex startup failed: invalid config\n");
  process.exit(2);
} else if (mode === "code-error") {
  send({ type: "error", message: "Render failed: const token = readToken(); const secret = cfg.value;" });
  await new Promise((resolve) => process.stdout.end(resolve));
  process.exit(1);
} else if (mode === "late-exit-after-stdout") {
  await new Promise((resolve) => process.stdout.end(resolve));
  await new Promise((resolve) => setTimeout(resolve, 300));
  writeSync(2, "fatal late error after stdout closed\n");
  process.exit(7);
}
send({ type: "thread.started", thread_id: "thread-test" });
send({ type: "turn.started" });
if (mode === "started-exit") {
  await new Promise((resolve) => process.stdout.end(resolve));
  process.exit(3);
}
if (mode === "retry") send({ type: "error", message: "retryable" });
const message = (id, text, phase) => ({ type: "item.completed", item: { id, type: "agent_message", text, phase } });
const recovered = message("msg-1", "recovered");
const completed = { type: "turn.completed", usage: { input_tokens: 3, output_tokens: 1 } };
const warning = { type: "error", message: "retryable" };
if (mode === "draft" || mode === "hold") {
  if (mode === "draft") send(message("draft", "first draft longer than the final answer"));
  const ready = join(dir, "codex.ready");
  const finish = join(dir, "finish");
  await new Promise((resolve, reject) => {
    const watcher = watch(dir, check).on("error", reject);
    function check() {
      if (!existsSync(finish)) return;
      watcher.close();
      resolve();
    }
    setTimeout(() => process.exit(4), 30000).unref();
    setInterval(() => {
      if (existsSync(ready + ".stop") || !existsSync(ready)) process.exit(4);
    }, 50).unref();
    writeFileSync(ready + ".tmp", String(process.pid));
    renameSync(ready + ".tmp", ready);
    check();
  });
}
switch (mode) {
  case "batch":
  case "split": {
    const data = [warning, recovered, completed].map(event => JSON.stringify(event)).join("\n");
    if (mode === "batch") process.stdout.write(data + "\n");
    else {
      const cut = data.indexOf("recovered") + 3;
      process.stdout.write(data.slice(0, cut));
      await delay(50);
      process.stdout.write(data.slice(cut));
    }
    break;
  }
  case "delayed":
    send(warning);
    // Windows closes Node's named pipe with the parent even when inherited.
    if (process.platform === "win32") {
      await delay(200);
      send(recovered);
      process.stdout.write(JSON.stringify(completed));
      break;
    }
    // Keep the stdout pipe open past the CLI's exit and omit the final newline.
    spawn(process.execPath, ["-e", "setTimeout(() => process.stdout.write(process.argv[1]), 200)",
      JSON.stringify(recovered) + "\n" + JSON.stringify(completed)], {
      stdio: ["ignore", "inherit", "ignore"], windowsHide: true
    }).unref();
    break;
  case "double":
  case "explicit":
    send(message("1", "first draft", mode === "explicit" ? "final_answer" : undefined));
    send({ type: "item.completed", item: { id: "2", type: "file_change", changes: [{ path: "a.py", kind: "add" }] } });
    send({ ...message("3", "tw"), type: "item.updated" });
    send(message("3", "two"));
    send(message("3", "two"));
    send(message("1", "first draft"));
    send(completed);
    break;
  case "completed-alive":
    send(warning);
    send(recovered);
    send(completed);
    await delay(20000);
    break;
  case "failed-alive":
    send({ type: "turn.failed", error: { message: "401 Unauthorized" } });
    await delay(20000);
    break;
  case "failed":
    send({ type: "turn.failed", error: { message: "quota exceeded" } });
    send({ type: "error", message: "boom" });
    send(completed);
    process.exitCode = 1;
    break;
  case "error":
    send({ type: "error", message: "boom" });
    break;
  case "incomplete":
    send(recovered);
    break;
  case "warnings":
    for (let i = 0; i < 20; i++) send({ type: "error", message: i + " https://example.invalid/?access_token=DEMO_MARKER Bearer abcdef1234567890 " + "x".repeat(2000) });
    send(recovered);
    send(completed);
    break;
  default:
    send(recovered);
    send(completed);
}
