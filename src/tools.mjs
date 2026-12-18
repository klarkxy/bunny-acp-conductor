import { Buffer } from "node:buffer";
import { ERROR_CODES, createError, invalidParams, isPlainObject } from "./errors.mjs";
import { PROMPT_MAX_BYTES, TOOL_BY_NAME } from "./tool-schemas.mjs";
import { validateAgainstSchema } from "./validation.mjs";

function validatePromptSemantics(prompt) {
  if (!Array.isArray(prompt)) return { ok: true };
  for (let index = 0; index < prompt.length; index += 1) {
    const block = prompt[index];
    if (isPlainObject(block) && Object.prototype.hasOwnProperty.call(block, "type") && block.type !== "text") {
      return {
        ok: false,
        error: createError(
          ERROR_CODES.UNSUPPORTED_CONTENT_BLOCK,
          `Prompt block at index ${index} uses an unsupported content type; only "text" blocks are supported.`,
          { retryable: false, details: { index, type: block.type ?? null, supported: ["text"] } }
        )
      };
    }
  }
  return { ok: true };
}

export function validateToolInput(name, rawArgs) {
  const tool = TOOL_BY_NAME.get(name);
  if (!tool) {
    return {
      ok: false,
      error: createError(ERROR_CODES.INVALID_PARAMS, `Unknown tool: ${name}`, {
        retryable: false,
        details: { tool: name }
      })
    };
  }

  const args = rawArgs === undefined ? {} : rawArgs;
  if (!isPlainObject(args)) {
    return {
      ok: false,
      error: invalidParams(`Arguments for ${name} must be a JSON object.`, [{ path: "$", message: "must be an object" }])
    };
  }

  const hasPromptProperty = Object.prototype.hasOwnProperty.call(tool.inputSchema.properties, "prompt");
  if (hasPromptProperty && args.prompt !== undefined) {
    const promptCheck = validatePromptSemantics(args.prompt);
    if (!promptCheck.ok) return promptCheck;
  }

  const errors = validateAgainstSchema(tool.inputSchema, args);
  if (errors.length > 0) {
    return { ok: false, error: invalidParams(`Invalid arguments for ${name}.`, errors) };
  }

  if (hasPromptProperty && args.prompt !== undefined) {
    const hasNonEmptyBlock = args.prompt.some((block) => block.text.trim().length > 0);
    if (!hasNonEmptyBlock) {
      return {
        ok: false,
        error: invalidParams(`Invalid arguments for ${name}.`, [
          { path: "$.prompt", message: "must contain at least one non-empty text block" }
        ])
      };
    }
    const totalBytes = args.prompt.reduce((sum, block) => sum + Buffer.byteLength(block.text, "utf8"), 0);
    if (totalBytes > PROMPT_MAX_BYTES) {
      return {
        ok: false,
        error: createError(
          ERROR_CODES.PROMPT_TOO_LARGE,
          `Prompt exceeds the ${PROMPT_MAX_BYTES}-byte limit.`,
          { retryable: false, details: { max_bytes: PROMPT_MAX_BYTES, actual_bytes: totalBytes } }
        )
      };
    }
  }

  return { ok: true, value: args };
}
