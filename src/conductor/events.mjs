import { isPlainObject } from "../errors.mjs";
import { redactText } from "../log.mjs";

export const KNOWN_SESSION_UPDATE_TYPES = Object.freeze([
  "user_message_chunk",
  "agent_message_chunk",
  "agent_thought_chunk",
  "subagent_update",
  "session_message",
  "session_message_chunk",
  "tool_call",
  "tool_call_update",
  "plan",
  "plan_update",
  "plan_removed",
  "available_commands_update",
  "current_mode_update",
  "config_option_update",
  "session_info_update",
  "usage_update",
  "notice",
  "compaction_update",
  "compaction_summary_chunk"
]);

const KNOWN_TYPE_SET = new Set(KNOWN_SESSION_UPDATE_TYPES);
const TOOL_TYPES = new Set(["tool_call", "tool_call_update"]);
export const TOOL_CALL_CACHE_LIMIT = 512;
const MAX_TITLE_CHARS = 512;
const MAX_OUTPUT_SUMMARY_CHARS = 2048;
const MAX_LOCATIONS = 50;
const MAX_PATH_CHARS = 4096;

function truncateChars(value, maxChars, { ellipsis = false } = {}) {
  const chars = Array.from(value);
  if (chars.length <= maxChars) return value;
  const sliced = chars.slice(0, maxChars).join("");
  return ellipsis ? sliced + "\u2026" : sliced;
}

const SENSITIVE_KEY_PATTERN = /^(?:authorization|proxy-authorization|cookie|set-cookie|token|access_token|refresh_token|id_token|secret|client_secret|passwd|password|password|api[_-]?key|apikey|credential|credentials|private[_-]?key)$/i;

export function redactStructuredValue(value, secrets = [], seen = new WeakSet()) {
  if (typeof value === "string") return redactText(value, secrets);
  if (value === null || value === undefined || typeof value !== "object") return value;
  if (seen.has(value)) return "[REDACTED]";
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => redactStructuredValue(item, secrets, seen));
  }
  if (!isPlainObject(value)) return value;
  const redacted = {};
  for (const [key, item] of Object.entries(value)) {
    redacted[key] = SENSITIVE_KEY_PATTERN.test(key)
      ? "[REDACTED]"
      : redactStructuredValue(item, secrets, seen);
  }
  return redacted;
}

function summarizeLocations(rawLocations) {
  if (!Array.isArray(rawLocations)) return undefined;
  const locations = [];
  for (const rawLocation of rawLocations.slice(0, MAX_LOCATIONS)) {
    if (!isPlainObject(rawLocation)) continue;
    const location = {};
    if (typeof rawLocation.path === "string") {
      location.path = truncateChars(rawLocation.path, MAX_PATH_CHARS);
    }
    if (Number.isInteger(rawLocation.line) && rawLocation.line >= 1) {
      location.line = rawLocation.line;
    }
    if (Object.keys(location).length > 0) locations.push(location);
  }
  return locations;
}

function summarizeOutput(value, secrets) {
  if (value === undefined || value === null) return null;
  let text;
  if (typeof value === "string") {
    text = value;
  } else {
    try {
      text = JSON.stringify(value);
    } catch {
      text = String(value);
    }
  }
  const redacted = redactText(text, secrets);
  return truncateChars(redacted, MAX_OUTPUT_SUMMARY_CHARS, { ellipsis: true });
}

function unknownUpdate(raw, secrets) {
  return {
    type: "unknown_update",
    payload: redactStructuredValue(raw, secrets),
    unknown: true
  };
}

function normalizeToolUpdate(kind, raw, secrets) {
  if (typeof raw.toolCallId !== "string" || raw.toolCallId.trim() === "") {
    return unknownUpdate(raw, secrets);
  }
  const payload = { toolCallId: raw.toolCallId };
  if (typeof raw.kind === "string") payload.kind = raw.kind;
  if (typeof raw.status === "string") payload.status = raw.status;
  if (typeof raw.title === "string") {
    payload.title = truncateChars(raw.title, MAX_TITLE_CHARS);
  }
  const locations = summarizeLocations(raw.locations);
  if (locations !== undefined) payload.locations = locations;
  if (kind === "tool_call_update" && raw.status === "failed") {
    payload.output_summary = summarizeOutput(raw.rawOutput ?? raw.content ?? null, secrets);
  }
  return {
    type: kind,
    payload: redactStructuredValue(payload, secrets),
    unknown: false
  };
}

export function normalizeSessionUpdate(rawUpdate, { secrets = [] } = {}) {
  if (!isPlainObject(rawUpdate)) return unknownUpdate(rawUpdate, secrets);
  const sessionUpdate = rawUpdate.sessionUpdate;
  if (typeof sessionUpdate !== "string" || !KNOWN_TYPE_SET.has(sessionUpdate)) {
    return unknownUpdate(rawUpdate, secrets);
  }
  if (TOOL_TYPES.has(sessionUpdate)) {
    return normalizeToolUpdate(sessionUpdate, rawUpdate, secrets);
  }
  const payload = {};
  for (const [key, value] of Object.entries(rawUpdate)) {
    if (key === "sessionUpdate") continue;
    payload[key] = value;
  }
  return {
    type: sessionUpdate,
    payload: redactStructuredValue(payload, secrets),
    unknown: false
  };
}

export function applyToolCallCache(cache, rawUpdate, { maxEntries = TOOL_CALL_CACHE_LIMIT } = {}) {
  if (!(cache instanceof Map) || !isPlainObject(rawUpdate)) return;
  const kind = rawUpdate.sessionUpdate;
  if (!TOOL_TYPES.has(kind)) return;
  if (typeof rawUpdate.toolCallId !== "string" || rawUpdate.toolCallId.trim() === "") return;
  const previous = cache.get(rawUpdate.toolCallId) ?? {
    toolCallId: rawUpdate.toolCallId,
    kind: null,
    title: null,
    status: null,
    locations: []
  };
  const next = { ...previous, locations: [...previous.locations] };
  if (typeof rawUpdate.kind === "string") next.kind = rawUpdate.kind;
  if (typeof rawUpdate.title === "string") next.title = truncateChars(rawUpdate.title, MAX_TITLE_CHARS);
  if (typeof rawUpdate.status === "string") next.status = rawUpdate.status;
  const locations = summarizeLocations(rawUpdate.locations);
  if (locations !== undefined) next.locations = locations;
  if (cache.has(rawUpdate.toolCallId)) cache.delete(rawUpdate.toolCallId);
  cache.set(rawUpdate.toolCallId, next);
  const limit = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : TOOL_CALL_CACHE_LIMIT;
  while (cache.size > limit) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}
