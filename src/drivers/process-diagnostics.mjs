// Adapted from acpx src/acp/client.ts, see ../acp/acpx-LICENSE.txt.
import { ByteTailBuffer } from "../acp/text.mjs";
import { redactText } from "../log.mjs";

const MAX_STDERR_SUMMARY_CHARS = 8192;
const SENSITIVE_ENV_KEY = /(?:^|[._-])(?:api[._-]?key|apikey|token|secret|passwd|password|credential|credentials|private[._-]?key|access[._-]?key|client[._-]?secret)(?:$|[._-])/i;

export function collectEnvSecrets(env, extraSecrets = []) {
  const collected = [];
  if (Array.isArray(extraSecrets)) {
    for (const value of extraSecrets) {
      if (typeof value === "string" && value.length > 0) collected.push(value);
    }
  }
  if (env && typeof env === "object") {
    for (const [key, value] of Object.entries(env)) {
      if (typeof value === "string" && value.length >= 6 && SENSITIVE_ENV_KEY.test(key)) {
        collected.push(value);
      }
    }
  }
  return Array.from(new Set(collected));
}

export function redactStderrTail(tail, secrets) {
  // Redact first so cross-line credential headers still match values on the next line.
  const redacted = redactText(tail.toString(), secrets);
  if (!tail.truncated) return redacted;
  // A truncated first line may have lost the key identifying a credential.
  if (/[\r\n]/.test(redacted)) {
    const match = redacted.match(/^([^\r\n]*)(\r?\n)([\s\S]*)$/);
    const firstLine = match[1].trim();
    const rest = match[3];
    if (firstLine.length > 0 && (/[=:]$/.test(firstLine) || !/\s/.test(firstLine))) {
      return `[REDACTED]${match[2]}${rest.replace(/^\s*\S+/, "[REDACTED]")}`;
    }
    return `[REDACTED]${match[2]}${rest}`;
  }
  // Single-line truncated stderr: redact the leading fragment (and a following value if it looks like a truncated label).
  return redacted.replace(/^\s*(?:[^\s:=]{1,32}(?:[:=]\s*|\s+))?\S+/, "[REDACTED]");
}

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
      if (spawnFailed) resolve();
    });
    child.once("exit", record);
    child.once("close", (code, signal) => {
      record(code, signal);
      resolve();
    });
  });

  async function settle() {
    // stdout can reach EOF before exit, and descendants can hold stderr open.
    let timer;
    try {
      await Promise.race([closed, new Promise((resolve) => { timer = setTimeout(resolve, 200); })]);
    } finally {
      clearTimeout(timer);
    }
    const summary = redactStderrTail(tail, secrets).replace(/[\s\x00-\x1f\x7f]+/gu, " ").trim();
    const chars = Array.from(summary);
    const clipped = chars.length > MAX_STDERR_SUMMARY_CHARS
      ? chars.slice(-MAX_STDERR_SUMMARY_CHARS).join("")
      : summary;
    const text = clipped || null;
    return {
      exit_code: spawnFailed ? null : exitCode ?? child.exitCode ?? null,
      signal: exitSignal ?? child.signalCode ?? null,
      text,
      truncated: tail.truncated || chars.length > MAX_STDERR_SUMMARY_CHARS
    };
  }

  async function collect() {
    const info = await settle();
    return {
      exit_code: info.exit_code,
      signal: info.signal,
      stderr_summary: info.text
    };
  }

  async function collectSummary() {
    const info = await settle();
    return {
      exit_code: info.exit_code,
      signal: info.signal,
      stderr_summary: info.text
        ? {
            text: info.text,
            bytes: Buffer.byteLength(info.text, "utf8"),
            max_bytes: tail.maxBytes,
            retained_bytes: tail.retainedBytes,
            total_bytes: tail.totalBytes,
            truncated: info.truncated
          }
        : null
    };
  }

  return { collect, collectSummary };
}
