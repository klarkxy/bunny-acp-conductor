import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { ERROR_CODES, createError, invalidParams, isPlainObject } from "../errors.mjs";
import { redactText } from "../log.mjs";
import { PROMPT_MAX_BYTES } from "../tool-schemas.mjs";
import { truncateTextBytes } from "../acp/text.mjs";

export const TURN_REQUEST_TEXT_MAX_BYTES = 32 * 1024;
export const PROMPT_SUMMARY_MAX_CHARS = 200;

function normalizeWhitespace(text) {
  return text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
}

function clipChars(text, maxChars) {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  return `${chars.slice(0, maxChars).join("")}…`;
}

export function normalizePrompt(prompt) {
  if (!Array.isArray(prompt) || prompt.length === 0) {
    throw invalidParams("Invalid prompt.", [{ path: "$.prompt", message: "must be a non-empty array of text content blocks" }]);
  }
  const blocks = [];
  let hasNonEmptyText = false;
  let totalBytes = 0;
  for (let index = 0; index < prompt.length; index += 1) {
    const block = prompt[index];
    if (!isPlainObject(block) || typeof block.type !== "string") {
      throw invalidParams("Invalid prompt.", [{ path: `$.prompt[${index}]`, message: "must be an object with a string type" }]);
    }
    if (block.type !== "text") {
      throw createError(
        ERROR_CODES.UNSUPPORTED_CONTENT_BLOCK,
        `Prompt block at index ${index} uses an unsupported content type; only "text" blocks are supported.`,
        { retryable: false, details: { index, type: block.type, supported: ["text"] } }
      );
    }
    if (typeof block.text !== "string") {
      throw invalidParams("Invalid prompt.", [{ path: `$.prompt[${index}].text`, message: "must be a string" }]);
    }
    if (block.text.trim().length > 0) hasNonEmptyText = true;
    totalBytes += Buffer.byteLength(block.text, "utf8");
    blocks.push({ type: "text", text: block.text });
  }
  if (!hasNonEmptyText) {
    throw invalidParams("Invalid prompt.", [
      { path: "$.prompt", message: "must contain at least one non-empty text block" }
    ]);
  }
  if (totalBytes > PROMPT_MAX_BYTES) {
    throw createError(
      ERROR_CODES.PROMPT_TOO_LARGE,
      `Prompt exceeds the ${PROMPT_MAX_BYTES}-byte limit.`,
      { retryable: false, details: { max_bytes: PROMPT_MAX_BYTES, actual_bytes: totalBytes } }
    );
  }
  return blocks;
}

export function validatePromptForCapabilities(blocks, promptCapabilities = null) {
  const capabilities = isPlainObject(promptCapabilities) ? promptCapabilities : {};
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index];
    if (isPlainObject(block) && block.type === "text") continue;
    const type = isPlainObject(block) && typeof block.type === "string" ? block.type : null;
    const capability = type === "image"
      ? "image"
      : type === "audio"
        ? "audio"
        : (type === "resource" || type === "resource_link" || type === "embeddedContext")
          ? "embeddedContext"
          : null;
    throw createError(
      ERROR_CODES.UNSUPPORTED_CONTENT_BLOCK,
      `Prompt block at index ${index} uses an unsupported content type; only "text" blocks are supported.`,
      {
        retryable: false,
        details: {
          index,
          type,
          supported: ["text"],
          capability,
          capability_declared: capability !== null && capabilities[capability] === true
        }
      }
    );
  }
  return true;
}

export function computePromptDigest(blocks) {
  const canonical = JSON.stringify(blocks.map((block) => ({ type: block.type, text: block.text })));
  const prompt_sha256 = createHash("sha256").update(canonical, "utf8").digest("hex");
  const prompt_bytes = blocks.reduce((sum, block) => sum + Buffer.byteLength(block.text, "utf8"), 0);
  return { prompt_sha256, prompt_bytes };
}

export function buildPromptSummary(blocks, { secrets = [] } = {}) {
  const joined = blocks.map((block) => block.text).join("\n");
  return clipChars(normalizeWhitespace(redactText(joined, secrets)), PROMPT_SUMMARY_MAX_CHARS);
}

export function buildTurnRequestRecord({
  task,
  turn,
  prompt,
  digest,
  secrets = [],
  external_session_id = null,
  created_at = new Date().toISOString()
}) {
  let remaining = TURN_REQUEST_TEXT_MAX_BYTES;
  let truncated = false;
  const redactedPrompt = prompt.map((block) => {
    if (remaining <= 0) {
      truncated = true;
      return { type: "text", text: "" };
    }
    const redacted = redactText(block.text, secrets);
    const bytes = Buffer.byteLength(redacted, "utf8");
    if (bytes <= remaining) {
      remaining -= bytes;
      return { type: "text", text: redacted };
    }
    truncated = true;
    const clipped = truncateTextBytes(redacted, remaining);
    remaining = 0;
    return { type: "text", text: clipped };
  });
  return {
    task_id: task.task_id,
    turn_id: turn.turn_id,
    seq: turn.seq,
    external_session_id: external_session_id ?? turn.external_session_id ?? null,
    agent_profile_id: task.agent_profile_id,
    cwd: task.cwd,
    idempotency_key: turn.idempotency_key,
    prompt_sha256: digest.prompt_sha256,
    prompt_bytes: digest.prompt_bytes,
    prompt_summary: buildPromptSummary(prompt, { secrets }),
    prompt: redactedPrompt,
    truncated,
    created_at
  };
}
