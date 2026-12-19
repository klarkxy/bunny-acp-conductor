import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { ERROR_CODES, createError, invalidParams, isPlainObject } from "../errors.mjs";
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

export function unsupportedPromptBlock(message, details = {}) {
  return createError("unsupported_prompt_block", message, { retryable: false, details });
}

function normalizePromptBlock(promptBlock, index, capabilities) {
  if (!isPlainObject(promptBlock) || typeof promptBlock.type !== "string" || promptBlock.type.length === 0) {
    throw unsupportedPromptBlock(`Prompt block at index ${index} must be an object with a non-empty string type.`, {
      index,
      type: null,
      reason: "invalid_block"
    });
  }
  const type = promptBlock.type;
  if (type === "text") {
    if (typeof promptBlock.text !== "string") {
      throw unsupportedPromptBlock(`Prompt block at index ${index} (text) must contain a string text field.`, {
        index,
        type,
        reason: "invalid_text_block"
      });
    }
    return { type: "text", text: promptBlock.text };
  }
  if (type === "image") {
    if (capabilities.image !== true) {
      throw unsupportedPromptBlock(`Prompt block at index ${index} uses "image", but the target agent did not declare promptCapabilities.image.`, {
        index,
        type,
        capability: "promptCapabilities.image",
        capability_declared: false
      });
    }
    if (typeof promptBlock.mimeType !== "string" || promptBlock.mimeType.trim() === "") {
      throw unsupportedPromptBlock(`Prompt block at index ${index} (image) must contain a non-empty string mimeType.`, {
        index,
        type,
        reason: "invalid_image_block",
        field: "mimeType"
      });
    }
    if (promptBlock.data !== undefined && typeof promptBlock.data !== "string") {
      throw unsupportedPromptBlock(`Prompt block at index ${index} (image) has a non-string data field.`, {
        index,
        type,
        reason: "invalid_image_block",
        field: "data"
      });
    }
    if (promptBlock.uri !== undefined && typeof promptBlock.uri !== "string") {
      throw unsupportedPromptBlock(`Prompt block at index ${index} (image) has a non-string uri field.`, {
        index,
        type,
        reason: "invalid_image_block",
        field: "uri"
      });
    }
    if (typeof promptBlock.data !== "string" && typeof promptBlock.uri !== "string") {
      throw unsupportedPromptBlock(`Prompt block at index ${index} (image) must contain a string data or uri field.`, {
        index,
        type,
        reason: "invalid_image_block",
        field: "data_or_uri"
      });
    }
    const image = { type: "image", mimeType: promptBlock.mimeType };
    if (promptBlock.data !== undefined) image.data = promptBlock.data;
    if (promptBlock.uri !== undefined) image.uri = promptBlock.uri;
    return image;
  }
  if (type === "resource_link") {
    if (typeof promptBlock.uri !== "string" || promptBlock.uri.length === 0) {
      throw unsupportedPromptBlock(`Prompt block at index ${index} (resource_link) must contain a non-empty string uri.`, {
        index,
        type,
        reason: "invalid_resource_link_block",
        field: "uri"
      });
    }
    const link = { type: "resource_link", uri: promptBlock.uri };
    for (const field of ["name", "title", "description", "mimeType"]) {
      if (promptBlock[field] === undefined) continue;
      if (typeof promptBlock[field] !== "string") {
        throw unsupportedPromptBlock(`Prompt block at index ${index} (resource_link) has a non-string ${field} field.`, {
          index,
          type,
          reason: "invalid_resource_link_block",
          field
        });
      }
      link[field] = promptBlock[field];
    }
    if (promptBlock.size !== undefined) {
      if (typeof promptBlock.size !== "number" || !Number.isFinite(promptBlock.size)) {
        throw unsupportedPromptBlock(`Prompt block at index ${index} (resource_link) has a non-numeric size field.`, {
          index,
          type,
          reason: "invalid_resource_link_block",
          field: "size"
        });
      }
      link.size = promptBlock.size;
    }
    return link;
  }
  if (type === "resource") {
    if (capabilities.embeddedContext !== true) {
      throw unsupportedPromptBlock(`Prompt block at index ${index} uses "resource", but the target agent did not declare promptCapabilities.embeddedContext.`, {
        index,
        type,
        capability: "promptCapabilities.embeddedContext",
        capability_declared: false
      });
    }
    if (!isPlainObject(promptBlock.resource) || typeof promptBlock.resource.uri !== "string" || promptBlock.resource.uri.length === 0) {
      throw unsupportedPromptBlock(`Prompt block at index ${index} (resource) must contain a resource object with a non-empty string uri.`, {
        index,
        type,
        reason: "invalid_resource_block",
        field: "resource.uri"
      });
    }
    const resource = { uri: promptBlock.resource.uri };
    for (const field of ["mimeType", "text", "blob"]) {
      if (promptBlock.resource[field] === undefined) continue;
      if (typeof promptBlock.resource[field] !== "string") {
        throw unsupportedPromptBlock(`Prompt block at index ${index} (resource) has a non-string resource.${field} field.`, {
          index,
          type,
          reason: "invalid_resource_block",
          field: `resource.${field}`
        });
      }
      resource[field] = promptBlock.resource[field];
    }
    return { type: "resource", resource };
  }
  throw unsupportedPromptBlock(`Prompt block at index ${index} uses unsupported content type "${type}".`, {
    index,
    type,
    supported: ["text", "image", "resource_link", "resource"]
  });
}

export function normalizePromptBlocks(promptInput, promptCapabilities = {}) {
  const capabilities = isPlainObject(promptCapabilities) ? promptCapabilities : {};
  if (typeof promptInput === "string") {
    if (promptInput.trim().length === 0) {
      throw invalidParams("Invalid prompt.", [{ path: "$.prompt", message: "must be a non-empty string" }]);
    }
    return [{ type: "text", text: promptInput }];
  }
  if (!Array.isArray(promptInput) || promptInput.length === 0) {
    throw invalidParams("Invalid prompt.", [
      { path: "$.prompt", message: "must be a non-empty string or a non-empty array of content blocks" }
    ]);
  }
  const blocks = [];
  for (let index = 0; index < promptInput.length; index += 1) {
    blocks.push(normalizePromptBlock(promptInput[index], index, capabilities));
  }
  return blocks;
}

export function flattenPromptBlocksToText(blocks) {
  if (typeof blocks === "string") return blocks;
  if (!Array.isArray(blocks)) {
    throw invalidParams("Invalid prompt blocks.", [
      { path: "$.promptBlocks", message: "must be an array of normalized content blocks" }
    ]);
  }
  const parts = [];
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index];
    if (!isPlainObject(block) || typeof block.type !== "string") {
      throw unsupportedPromptBlock(`Prompt block at index ${index} must be an object with a non-empty string type.`, {
        index,
        reason: "invalid_block"
      });
    }
    if (block.type === "text") {
      if (typeof block.text !== "string") {
        throw unsupportedPromptBlock(`Prompt block at index ${index} (text) must contain a string text field.`, {
          index,
          type: "text",
          reason: "invalid_text_block"
        });
      }
      parts.push(block.text);
      continue;
    }
    if (block.type === "resource_link") {
      if (typeof block.uri !== "string" || block.uri.length === 0) {
        throw unsupportedPromptBlock(`Prompt block at index ${index} (resource_link) must contain a non-empty string uri.`, {
          index,
          type: "resource_link",
          reason: "invalid_resource_link_block"
        });
      }
      const label = typeof block.name === "string" && block.name.length > 0 ? block.name : block.uri;
      parts.push(`[Resource: ${label}] (${block.uri})`);
      continue;
    }
    if (block.type === "image" || block.type === "resource") {
      throw unsupportedPromptBlock(`Prompt block at index ${index} uses "${block.type}", which cannot be flattened to plain text input.`, {
        index,
        type: block.type,
        capability: block.type === "image" ? "promptCapabilities.image" : "promptCapabilities.embeddedContext",
        reason: "plain_text_input_unsupported"
      });
    }
    throw unsupportedPromptBlock(`Prompt block at index ${index} uses unsupported content type "${block.type}".`, {
      index,
      type: block.type,
      supported: ["text", "resource_link"]
    });
  }
  return parts.join("\n");
}
export function computePromptDigest(blocks) {
  const canonical = JSON.stringify(blocks.map((block) => ({ type: block.type, text: block.text })));
  const prompt_sha256 = createHash("sha256").update(canonical, "utf8").digest("hex");
  const prompt_bytes = blocks.reduce((sum, block) => sum + Buffer.byteLength(block.text, "utf8"), 0);
  return { prompt_sha256, prompt_bytes };
}

export function buildPromptSummary(blocks) {
  const joined = blocks.map((block) => block.text).join("\n");
  return clipChars(normalizeWhitespace(joined), PROMPT_SUMMARY_MAX_CHARS);
}

export function buildTurnRequestRecord({
  task,
  turn,
  prompt,
  digest,
  external_session_id = null,
  created_at = new Date().toISOString()
}) {
  let remaining = TURN_REQUEST_TEXT_MAX_BYTES;
  let truncated = false;
  const recordedPrompt = prompt.map((block) => {
    if (remaining <= 0) {
      truncated = true;
      return { type: "text", text: "" };
    }
    const bytes = Buffer.byteLength(block.text, "utf8");
    if (bytes <= remaining) {
      remaining -= bytes;
      return { type: "text", text: block.text };
    }
    truncated = true;
    const clipped = truncateTextBytes(block.text, remaining);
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
    prompt_summary: buildPromptSummary(prompt),
    prompt: recordedPrompt,
    truncated,
    created_at
  };
}
