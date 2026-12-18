export const PROMPT_MAX_BYTES = 256 * 1024;

const nonEmptyStringPattern = "^[^\\u0000-\\u001f\\u007f]+$";
const profileIdPattern = "^[a-z][a-z0-9._-]{0,63}$";
const digitsPattern = "^[0-9]+$";

const bunnyItemIdSchema = {
  type: "string",
  minLength: 1,
  maxLength: 256,
  pattern: nonEmptyStringPattern,
  description: "Source item identifier used for the task mapping and idempotency key."
};

const bunnyTaskIdSchema = {
  type: "string",
  minLength: 1,
  maxLength: 256,
  pattern: nonEmptyStringPattern,
  description: "Source task identifier used for the task mapping and idempotency key."
};

const taskIdSchema = {
  type: "string",
  minLength: 1,
  maxLength: 256,
  pattern: nonEmptyStringPattern,
  description: "Conductor task identifier returned by acp_create_task."
};

const turnIdSchema = {
  type: "string",
  minLength: 1,
  maxLength: 256,
  pattern: nonEmptyStringPattern,
  description: "Turn identifier within the conductor task."
};

const optionalBunnyMappingProperties = {
  bunny_item_id: bunnyItemIdSchema,
  bunny_task_id: bunnyTaskIdSchema
};

const promptSchema = {
  type: "array",
  minItems: 1,
  description: "Prompt content blocks. v1 accepts only text blocks with at least one non-empty text block; combined UTF-8 text must be at most 256 KiB.",
  items: {
    type: "object",
    properties: {
      type: { const: "text", description: "Content block type; v1 accepts only text." },
      text: { type: "string", description: "Text content for this block." }
    },
    required: ["type", "text"],
    additionalProperties: false
  }
};

const idempotencyKeySchema = {
  type: "string",
  minLength: 1,
  maxLength: 128,
  pattern: nonEmptyStringPattern,
  description: "Caller-generated opaque idempotency key, 1-128 characters without control characters or sensitive information."
};

const cwdSchema = {
  type: "string",
  minLength: 1,
  maxLength: 4096,
  pattern: nonEmptyStringPattern,
  description: "Absolute working directory inside the selected profile's allowed_cwd_roots."
};

const afterCursorSchema = {
  type: "integer",
  minimum: 0,
  description: "Return events with seq strictly greater than this cursor."
};

const pageCursorSchema = {
  type: "string",
  pattern: digitsPattern,
  default: "0",
  description: "Opaque decimal cursor from a previous page, using event seq coordinates; defaults to 0."
};

const TOOL_LIST = [
  {
    name: "acp_list_agents",
    description: "List configured ACP agent profiles. Read-only and idempotent; never starts a child process and never returns environment values.",
    inputSchema: {
      type: "object",
      properties: {
        include_capabilities: {
          type: "boolean",
          default: true,
          description: "Include cached capability snapshots when available."
        }
      },
      additionalProperties: false
    }
  },
  {
    name: "acp_create_task",
    description: "Create a conductor task for a source item/task mapping, prepare the external ACP session, and dispatch the first prompt turn. Idempotent on (bunny_item_id, bunny_task_id, idempotency_key).",
    inputSchema: {
      type: "object",
      properties: {
        bunny_item_id: bunnyItemIdSchema,
        bunny_task_id: bunnyTaskIdSchema,
        agent_profile_id: {
          type: "string",
          pattern: profileIdPattern,
          description: "Agent profile identifier from acp_list_agents."
        },
        cwd: cwdSchema,
        prompt: promptSchema,
        idempotency_key: idempotencyKeySchema
      },
      required: ["bunny_item_id", "bunny_task_id", "agent_profile_id", "cwd", "prompt", "idempotency_key"],
      additionalProperties: false
    }
  },
  {
    name: "acp_follow_up",
    description: "Dispatch a new turn in the same external ACP session. Idempotent on (task_id, idempotency_key).",
    inputSchema: {
      type: "object",
      properties: {
        task_id: taskIdSchema,
        prompt: promptSchema,
        idempotency_key: idempotencyKeySchema,
        bunny_item_id: { ...bunnyItemIdSchema, description: "Optional mapping check for the conductor task." },
        bunny_task_id: { ...bunnyTaskIdSchema, description: "Optional mapping check for the conductor task." }
      },
      required: ["task_id", "prompt", "idempotency_key"],
      additionalProperties: false
    }
  },
  {
    name: "acp_get_status",
    description: "Read the current task summary, current turn state, and last known error. Read-only and idempotent.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: taskIdSchema,
        bunny_item_id: { ...bunnyItemIdSchema, description: "Optional mapping check for the conductor task." },
        bunny_task_id: { ...bunnyTaskIdSchema, description: "Optional mapping check for the conductor task." }
      },
      required: ["task_id"],
      additionalProperties: false
    }
  },
  {
    name: "acp_wait",
    description: "Wait up to timeout_ms for a status change or new event after after_cursor. Read-only; a timeout returns the current state as a normal result.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: taskIdSchema,
        after_cursor: {
          ...afterCursorSchema,
          description: "Cursor to watch from; defaults to the task's last_event_seq when omitted."
        },
        timeout_ms: {
          type: "integer",
          minimum: 0,
          maximum: 30000,
          default: 15000,
          description: "Maximum wait in milliseconds, 0-30000."
        },
        bunny_item_id: { ...bunnyItemIdSchema, description: "Optional mapping check for the conductor task." },
        bunny_task_id: { ...bunnyTaskIdSchema, description: "Optional mapping check for the conductor task." }
      },
      required: ["task_id"],
      additionalProperties: false
    }
  },
  {
    name: "acp_list_events",
    description: "Read normalized task events incrementally by cursor. Read-only and idempotent.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: taskIdSchema,
        after_cursor: { ...afterCursorSchema, default: 0, description: "Return events with seq strictly greater than this cursor; defaults to 0." },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 500,
          default: 100,
          description: "Maximum events per page, 1-500."
        },
        bunny_item_id: { ...bunnyItemIdSchema, description: "Optional mapping check for the conductor task." },
        bunny_task_id: { ...bunnyTaskIdSchema, description: "Optional mapping check for the conductor task." }
      },
      required: ["task_id"],
      additionalProperties: false
    }
  },
  {
    name: "acp_get_result",
    description: "Read the finalized turn result and diagnostics, with output pagination. Read-only and idempotent.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: taskIdSchema,
        turn_id: { ...turnIdSchema, description: "Turn to read; defaults to the latest finalized turn." },
        cursor: pageCursorSchema,
        max_chars: {
          type: "integer",
          minimum: 1,
          maximum: 60000,
          default: 30000,
          description: "Maximum characters of output_text per page, 1-60000."
        },
        bunny_item_id: { ...bunnyItemIdSchema, description: "Optional mapping check for the conductor task." },
        bunny_task_id: { ...bunnyTaskIdSchema, description: "Optional mapping check for the conductor task." }
      },
      required: ["task_id"],
      additionalProperties: false
    }
  },
  {
    name: "acp_get_transcript",
    description: "Read normalized messages and event summaries page by page using event seq coordinates. Read-only and idempotent.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: taskIdSchema,
        turn_id: { ...turnIdSchema, description: "Optional turn filter." },
        cursor: pageCursorSchema,
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 500,
          default: 100,
          description: "Maximum items per page, 1-500."
        },
        bunny_item_id: { ...bunnyItemIdSchema, description: "Optional mapping check for the conductor task." },
        bunny_task_id: { ...bunnyTaskIdSchema, description: "Optional mapping check for the conductor task." }
      },
      required: ["task_id"],
      additionalProperties: false
    }
  },
  {
    name: "acp_cancel_task",
    description: "Accept an asynchronous cancellation request for the current turn or preparation phase. Idempotent per task_id; returns immediately with the current status.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: taskIdSchema,
        reason: {
          type: "string",
          maxLength: 512,
          description: "Short non-sensitive reason for the cancellation request."
        },
        bunny_item_id: { ...bunnyItemIdSchema, description: "Optional mapping check for the conductor task." },
        bunny_task_id: { ...bunnyTaskIdSchema, description: "Optional mapping check for the conductor task." }
      },
      required: ["task_id"],
      additionalProperties: false
    }
  }
];

export const TOOLS = Object.freeze(TOOL_LIST.map((tool) => Object.freeze(tool)));
export const TOOL_NAMES = Object.freeze(TOOLS.map((tool) => tool.name));
export const TOOL_BY_NAME = new Map(TOOLS.map((tool) => [tool.name, tool]));
