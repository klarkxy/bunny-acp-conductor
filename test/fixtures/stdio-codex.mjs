import { appendFileSync, existsSync, renameSync, watch, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";

if (process.argv.includes("--version")) {
  console.log("codex-cli 0.172.0-test");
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
if (mode === "long-auth") {
  send({ type: "error", message: "token=hiddenValue " + "x".repeat(600) + " 401 Unauthorized" });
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
if (mode === "hold") {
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
send({ type: "item.completed", item: { id: "msg-1", type: "agent_message", text: "recovered" } });
send({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });
