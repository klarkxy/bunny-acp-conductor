import { existsSync, renameSync, watch, writeFileSync } from "node:fs";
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
for await (const chunk of process.stdin) { /* Drain the prompt through EOF. */ }
send({ type: "thread.started", thread_id: "thread-test" });
send({ type: "turn.started" });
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
