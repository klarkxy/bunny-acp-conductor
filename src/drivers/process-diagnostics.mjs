// Adapted from acpx src/acp/client.ts, see ../acp/acpx-LICENSE.txt.
import { ByteTailBuffer } from "../acp/text.mjs";
import { redactText } from "../log.mjs";

export function watchProcess(child, { tail = new ByteTailBuffer(16384), secrets = [] } = {}) {
  let spawnFailed = false;
  let exitCode = null;
  let exitSignal = null;
  const record = (code, signal) => {
    exitCode ??= code;
    exitSignal ??= signal;
  };
  child.stderr?.on("data", (chunk) => tail.push(chunk));
  child.stderr?.on("error", () => {});
  const closed = new Promise((resolve) => {
    child.once("error", () => {
      spawnFailed = child.pid == null;
      record(child.exitCode, child.signalCode);
    });
    child.once("exit", record);
    child.once("close", (code, signal) => {
      record(code, signal);
      resolve();
    });
  });

  async function collect() {
    // stdout can reach EOF before exit, and descendants can hold stderr open.
    let timer;
    try {
      await Promise.race([closed, new Promise((resolve) => { timer = setTimeout(resolve, 200); })]);
    } finally {
      clearTimeout(timer);
    }
    let text = tail.toString();
    if (tail.truncated) text = text.replace(/^[^\r\n]*/, "");
    const summary = redactText(text, secrets).replace(/[\s\x00-\x1f\x7f]+/gu, " ").trim();
    return {
      exit_code: spawnFailed ? null : exitCode ?? child.exitCode ?? null,
      signal: exitSignal ?? child.signalCode ?? null,
      stderr_summary: summary.slice(-8192) || null
    };
  }
  return { collect };
}
