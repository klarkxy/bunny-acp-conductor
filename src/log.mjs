export const ALLOWED_LOG_FIELDS = Object.freeze([
  "task_id",
  "turn_id",
  "profile_id",
  "tool",
  "error_code",
  "count",
  "duration_ms"
]);

const SENSITIVE_KEY_PATTERN = "(?:access[_-]?|refresh[_-]?|id[_-]?)?token|secret|passwd|password|api[_-]?key";

const REDACTION_PATTERNS = [
  [/Authorization\s*[:=]\s*(?:Bearer\s+)?[^\s,;]+/gi, "Authorization: [REDACTED]"],
  [/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]"],
  [/([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+(?::[^/\s@]*)?@/gi, "$1[REDACTED]@"],
  [/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]"],
  [new RegExp(`("(?:${SENSITIVE_KEY_PATTERN})"\\s*:\\s*)"(?:[^"\\\\]|\\\\.)*"`, "gi"), '$1"[REDACTED]"'],
  [new RegExp(`('(?:${SENSITIVE_KEY_PATTERN})'\\s*:\\s*)'(?:[^'\\\\]|\\\\.)*'`, "gi"), "$1'[REDACTED]'"],
  [new RegExp(`(\\\\"(?:${SENSITIVE_KEY_PATTERN})\\\\"\\s*:\\s*)\\\\"(?:[^"\\\\]|\\\\\\\\(?:\\\\"|.)|\\\\(?!"))*\\\\"`, "gi"), '$1\\"[REDACTED]\\"'],
  [new RegExp(`\\b(${SENSITIVE_KEY_PATTERN})\\b(\\s*[:=]\\s*)([^\\s,;]+)`, "gi"), "$1$2[REDACTED]"]
];

export function redactText(value, secrets = []) {
  let text = typeof value === "string" ? value : String(value);
  const exactSecrets = Array.from(new Set(secrets.filter((item) => typeof item === "string" && item.length > 0)))
    .sort((a, b) => b.length - a.length);
  for (const secret of exactSecrets) {
    text = text.split(secret).join("[REDACTED]");
  }
  for (const [pattern, replacement] of REDACTION_PATTERNS) {
    text = text.replace(pattern, replacement);
  }
  return text;
}

export function createLogger({ stream = process.stderr, now = () => new Date().toISOString(), secrets = [] } = {}) {
  function write(level, event, fields = {}) {
    if (typeof event !== "string" || event.length === 0) return;
    const record = { ts: now(), level, event: redactText(event, secrets) };
    for (const key of ALLOWED_LOG_FIELDS) {
      if (!Object.prototype.hasOwnProperty.call(fields, key)) continue;
      const value = fields[key];
      if (typeof value === "string") {
        record[key] = redactText(value, secrets);
      } else if (typeof value === "number" || typeof value === "boolean") {
        record[key] = value;
      }
    }
    try {
      stream.write(`${JSON.stringify(record)}\n`);
    } catch {
      // Logging must never break the MCP protocol stream.
    }
  }
  return {
    info: (event, fields) => write("info", event, fields),
    warn: (event, fields) => write("warn", event, fields),
    error: (event, fields) => write("error", event, fields),
    redact: (value) => redactText(value, secrets)
  };
}
