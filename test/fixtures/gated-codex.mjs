(async () => {
  const fs = await import("node:fs");
  const { join } = await import("node:path");
  const { setTimeout: delay } = await import("node:timers/promises");
  function record(event, text) {
    fs.appendFileSync(join(root, "trace.jsonl"), JSON.stringify({ event, pid: process.pid, text }) + "\n");
  }
  async function wait(name) {
    const deadline = Date.now() + 20000;
    while (!fs.existsSync(join(root, name))) {
      if (!fs.existsSync(root) || Date.now() > deadline) process.exit(2);
      await delay(15);
    }
  }
  if (process.argv.includes("--version")) {
    record("probe");
    await wait("discover");
    const fail = join(root, "fail-once");
    if (fs.existsSync(fail)) {
      fs.unlinkSync(fail);
      process.exit(1);
    }
    console.log("codex-cli 0.172.0");
    return;
  }
  if (process.argv.includes("exec") && process.argv.includes("--help")) {
    console.log("Usage: codex exec [OPTIONS]\n  --json\n  --skip-git-repo-check\n  -s, --sandbox <MODE>\n  -C, --cd <DIR>");
    return;
  }
  record("start");
  let text = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) text += chunk;
  record("prompt", text);
  await wait("finish");
  const send = (event) => console.log(JSON.stringify(event));
  send({ type: "thread.started", thread_id: "thread-test" });
  send({ type: "turn.started" });
  send({ type: "item.completed", item: { id: "msg-1", type: "agent_message", text } });
  send({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });
})();
