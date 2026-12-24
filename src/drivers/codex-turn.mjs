// Port of CodexTurnState, apply_codex_event and finalize_codex_turn from
// Fei-Craft/Agent-Bridge@50f154f21fb7df37aaf65dfa0883a8b771e91911 src/agent_bridge/codex_exec.py.
// Thread ID, final response and usage from Thread.runStreamedInternal / Thread.run,
// openai/codex@ad29dc197acc3e38c27f01969b6826214825e188 sdk/typescript/src/thread.ts.
// Bunny deduplicates item snapshots, prefers explicit final messages, and seals the
// response at completion while still accepting a later hard failure during drain.
import { isPlainObject } from "../errors.mjs";
import { sanitizeAgentText } from "../acp/errors.mjs";
import { AUTH_FAILURE_PATTERN } from "./types.mjs";

const MAX_WARNINGS = 8;
const MAX_TITLE_CHARS = 512;
const ITEM_KIND_BY_TYPE = Object.freeze({
  command_execution: "execute",
  file_change: "edit",
  mcp_tool_call: "other",
  web_search: "fetch"
});

function clipChars(value, maxChars) {
  const text = String(value);
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars);
}

function toolItemKind(item) {
  if (!isPlainObject(item) || typeof item.type !== "string") return null;
  return Object.hasOwn(ITEM_KIND_BY_TYPE, item.type) ? ITEM_KIND_BY_TYPE[item.type] : null;
}

function toolTitle(item) {
  if (!isPlainObject(item)) return "";
  if (item.type === "command_execution") {
    if (typeof item.command === "string") return clipChars(item.command, MAX_TITLE_CHARS);
    if (Array.isArray(item.command)) {
      return clipChars(item.command.filter((part) => typeof part === "string").join(" "), MAX_TITLE_CHARS);
    }
    return "command_execution";
  }
  if (item.type === "file_change") {
    const paths = [];
    if (typeof item.path === "string") paths.push(item.path);
    if (Array.isArray(item.paths)) {
      for (const entry of item.paths) if (typeof entry === "string") paths.push(entry);
    }
    if (Array.isArray(item.changes)) {
      for (const change of item.changes) {
        if (typeof change === "string") paths.push(change);
        else if (isPlainObject(change) && typeof change.path === "string") paths.push(change.path);
      }
    }
    return clipChars(paths.length > 0 ? paths.join(", ") : "file_change", MAX_TITLE_CHARS);
  }
  if (item.type === "mcp_tool_call") {
    const name = item.tool_name ?? item.name ?? item.tool;
    if (typeof name === "string" && name.length > 0) return clipChars(name, MAX_TITLE_CHARS);
    return "mcp_tool_call";
  }
  if (item.type === "web_search") {
    if (typeof item.query === "string" && item.query.length > 0) return clipChars(item.query, MAX_TITLE_CHARS);
    return "web_search";
  }
  return typeof item.type === "string" ? clipChars(item.type, MAX_TITLE_CHARS) : "";
}

function toolCallIdOf(item, run) {
  if (!isPlainObject(item)) return null;
  if (typeof item.id === "string" && item.id.length > 0) return item.id;
  if (typeof item.id === "number" || typeof item.id === "bigint") return String(item.id);
  run.syntheticToolIds += 1;
  return `codex-item-${run.syntheticToolIds}`;
}

function buildToolCallPayload(item, kind, toolCallId) {
  return {
    toolCallId,
    kind,
    status: "in_progress",
    title: toolTitle(item)
  };
}

function buildToolUpdatePayload(item, kind, toolCallId) {
  const payload = {
    toolCallId,
    kind,
    status: item.status === "failed" ? "failed" : "completed",
    title: toolTitle(item)
  };
  if (Object.prototype.hasOwnProperty.call(item, "exit_code")) {
    if (typeof item.exit_code === "number" || item.exit_code === null) payload.exit_code = item.exit_code;
  }
  if (typeof item.aggregated_output === "string") payload.aggregated_output = item.aggregated_output;
  if (Array.isArray(item.changes)) payload.changes = item.changes;
  return payload;
}

function messageOf(value, secrets = []) {
  const text = typeof value === "string" ? value : value?.message;
  const message = sanitizeAgentText(text, { maxChars: 1023, secrets });
  if (!message) return null;
  const rawMessage = typeof text === "string" && text.trim().length > 0 ? text.trim() : null;
  return {
    auth: AUTH_FAILURE_PATTERN.test(text),
    rawMessage,
    message: message.length <= 1024 ? message : message.slice(0, 1023).replace(/[\uD800-\uDBFF]$/, "") + "…"
  };
}

export class CodexTurnState {
  usage = null;
  completed = false;
  failure = null;
  lastError = null;
  warnings = [];
  finalText = "";
  explicitFinal = false;
  pending = new Map();
  finished = new Set();
  lastCompletedText = new Map();
  startedToolIds = new Set();
  syntheticToolIds = 0;

  constructor(threadId, emit, onSessionId, secrets = []) {
    this.threadId = threadId;
    this.emit = emit;
    this.onSessionId = onSessionId;
    this.secrets = secrets;
  }

  warn(message) {
    if (this.warnings.length >= MAX_WARNINGS || this.warnings.includes(message)) return;
    this.warnings.push(message);
    this.emit({ type: "codex_warning", payload: { message }, unknown: false });
  }

  apply(event) {
    if (!isPlainObject(event) || this.failure) return;
    if (this.completed && event.type !== "turn.failed" && event.type !== "error") return;
    switch (event.type) {
      case "thread.started":
        if (typeof event.thread_id === "string" && event.thread_id.trim()) {
          this.threadId = event.thread_id;
          this.onSessionId(this.threadId);
        }
        break;
      case "turn.started":
        this.finalText = "";
        this.explicitFinal = false;
        this.completed = false;
        this.pending.clear();
        this.finished.clear();
        this.lastCompletedText.clear();
        this.startedToolIds.clear();
        break;
      case "error":
        this.lastError = messageOf(event.message, this.secrets) || messageOf(event.error, this.secrets) || { message: "Codex exec failed without an error message." };
        this.warn(this.lastError.message);
        break;
      case "turn.failed":
        this.failure = messageOf(event.error, this.secrets) || messageOf(event.message, this.secrets) || this.lastError || { message: "Codex turn failed." };
        break;
      case "turn.completed":
        this.completed = true;
        this.usage ??= { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 };
        for (const key of ["input_tokens", "cached_input_tokens", "output_tokens", "cache_write_input_tokens", "reasoning_output_tokens"]) {
          const count = event.usage?.[key];
          if (Number.isFinite(count)) this.usage[key] = (this.usage[key] ?? 0) + count;
        }
        this.emit({ type: "usage_update", payload: { ...this.usage }, unknown: false });
        break;
      case "item.started":
      case "item.updated":
      case "item.completed":
        if (isPlainObject(event.item) && typeof event.item.type === "string") this.applyItem(event);
        break;
    }
  }

  applyItem({ type, item }) {
    const done = type === "item.completed";
    const id = typeof item.id === "number" || (typeof item.id === "string" && item.id) ? String(item.id) : null;
    const key = id === null ? item.type : item.type + ":" + id;
    if (this.finished.has(key)) return;
    if (item.type === "agent_message" || item.type === "reasoning") {
      if (typeof item.text !== "string") return;
      const previous = this.pending.get(key) ?? "";
      const duplicateAnonymous = done && id === null && !this.pending.has(key) && this.lastCompletedText.get(key) === item.text;
      if (duplicateAnonymous) return;
      const text = item.text.startsWith(previous) ? item.text.slice(previous.length) : item.text;
      if (done) {
        this.pending.delete(key);
        if (id !== null) this.finished.add(key);
        else this.lastCompletedText.set(key, item.text);
        const final = item.phase === "final_answer" || item.phase === "final" || item.final === true || item.is_final === true;
        if (item.type === "agent_message" && (final || !this.explicitFinal)) {
          this.finalText = item.text;
          this.explicitFinal = final;
        }
      } else {
        this.pending.set(key, item.text);
      }
      if (text) this.emit({
        type: item.type === "agent_message" ? "agent_message_chunk" : "agent_thought_chunk",
        payload: { content: { type: "text", text } },
        unknown: false
      });
      return;
    }
    const kind = toolItemKind(item);
    if (!kind || type === "item.updated") return;
    const toolCallId = toolCallIdOf(item, this);
    if (!this.startedToolIds.has(toolCallId)) {
      this.startedToolIds.add(toolCallId);
      this.emit({ type: "tool_call", payload: buildToolCallPayload(item, kind, toolCallId), unknown: false });
    }
    if (done) {
      if (id !== null) this.finished.add(key);
      this.emit({ type: "tool_call_update", payload: buildToolUpdatePayload(item, kind, toolCallId), unknown: false });
    }
  }

  finalize(code, signal, stderr, rawStderr) {
    if (signal) this.warn(`Codex exited on signal ${signal}`);
    else if (code !== null && code !== 0) this.warn(`Codex exited with code ${code}`);
    if (!this.failure && this.completed) return { stopReason: "end_turn", finalText: this.finalText };
    const failure = this.failure || this.lastError;
    const message = failure?.message || stderr || "Codex process exited before completing the turn.";
    const rawMessage = failure?.rawMessage ?? message;
    const auth = failure?.auth || AUTH_FAILURE_PATTERN.test(rawStderr ?? stderr);
    const processExit = !this.failure && !this.lastError && code !== 0;
    return { stopReason: "error", message, rawMessage, auth, processExit };
  }
}
