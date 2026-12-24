import { Buffer } from "node:buffer";
import { ERROR_CODES, createError, invalidParams, isPlainObject } from "./errors.mjs";
import { PROMPT_MAX_BYTES, TOOL_BY_NAME } from "./tool-schemas.mjs";
import { validateAgainstSchema } from "./validation.mjs";
import { normalizePromptBlocks } from "./conductor/prompt.mjs";

const DISPATCH_CREATE_ONLY_FIELDS = ["agent_id", "command", "args", "driver", "resume_session_id"];

function validatePromptSemantics(prompt) {
  if (typeof prompt === "string") {
    if (prompt.trim().length === 0) {
      return {
        ok: false,
        error: invalidParams("Invalid prompt.", [{ path: "$.prompt", message: "must be a non-empty string" }])
      };
    }
    const bytes = Buffer.byteLength(prompt, "utf8");
    if (bytes > PROMPT_MAX_BYTES) {
      return {
        ok: false,
        error: createError(
          ERROR_CODES.PROMPT_TOO_LARGE,
          `Prompt exceeds the ${PROMPT_MAX_BYTES}-byte limit.`,
          { retryable: false, details: { max_bytes: PROMPT_MAX_BYTES, actual_bytes: bytes } }
        )
      };
    }
    return { ok: true };
  }
  if (!Array.isArray(prompt) || prompt.length === 0) {
    return {
      ok: false,
      error: invalidParams("Invalid prompt.", [
        { path: "$.prompt", message: "must be a non-empty string or a non-empty array of content blocks" }
      ])
    };
  }
  try {
    normalizePromptBlocks(prompt, { image: true, embeddedContext: true });
  } catch (error) {
    if (isPlainObject(error) && typeof error.code === "string" && typeof error.message === "string") {
      return { ok: false, error };
    }
    return {
      ok: false,
      error: invalidParams("Invalid prompt.", [{ path: "$.prompt", message: "contains an invalid content block" }])
    };
  }
  let bytes = 0;
  for (const block of prompt) {
    if (isPlainObject(block) && block.type === "text" && typeof block.text === "string") {
      bytes += Buffer.byteLength(block.text, "utf8");
    }
  }
  if (bytes > PROMPT_MAX_BYTES) {
    return {
      ok: false,
      error: createError(
        ERROR_CODES.PROMPT_TOO_LARGE,
        `Prompt exceeds the ${PROMPT_MAX_BYTES}-byte limit.`,
        { retryable: false, details: { max_bytes: PROMPT_MAX_BYTES, actual_bytes: bytes } }
      )
    };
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

  const errors = validateAgainstSchema(tool.inputSchema, args);
  if (errors.length > 0) {
    return { ok: false, error: invalidParams(`Invalid arguments for ${name}.`, errors) };
  }

  if (name === "acp_discover_agents") {
    const conflicts = [];
    if (args.agent_id !== undefined && args.custom_agent !== undefined) {
      conflicts.push({ path: "$.agent_id", message: "must not be combined with custom_agent" });
    }
    if (args.session_preflight === true) {
      if (args.agent_id === undefined && args.custom_agent === undefined) {
        conflicts.push({ path: "$.session_preflight", message: "requires agent_id or custom_agent for single-target preflight" });
      }
      if (args.cwd === undefined) {
        conflicts.push({ path: "$.cwd", message: "is required when session_preflight is true" });
      }
    } else if (args.cwd !== undefined) {
      conflicts.push({ path: "$.cwd", message: "requires session_preflight: true" });
    }
    if (conflicts.length > 0) {
      return { ok: false, error: invalidParams("Invalid arguments for acp_discover_agents.", conflicts) };
    }
  }

  if (name === "acp_dispatch") {
    const promptCheck = validatePromptSemantics(args.prompt);
    if (!promptCheck.ok) return promptCheck;
    if (args.task_id !== undefined) {
      const conflicts = [];
      for (const field of DISPATCH_CREATE_ONLY_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(args, field) && args[field] !== undefined) {
          conflicts.push({ path: `$.${field}`, message: "must not be combined with task_id" });
        }
      }
      if (conflicts.length > 0) {
        return { ok: false, error: invalidParams("Invalid arguments for acp_dispatch.", conflicts) };
      }
    } else if (args.force_resume === true) {
      return {
        ok: false,
        error: invalidParams("Invalid arguments for acp_dispatch.", [
          { path: "$.force_resume", message: "requires task_id" }
        ])
      };
    }
  }

  return { ok: true, value: args };
}
