export const PROMPT_MAX_BYTES = 256 * 1024;

const nonEmptyStringPattern = "^[^\\u0000-\\u001f\\u007f]+$";
const profileIdPattern = "^[a-z][a-z0-9._-]{0,63}$";
const resultCursorPattern = "^(?:turn_[0-9a-f-]{36}:)?[0-9]+$";
const permissionModeSchema = {
  type: "string",
  enum: ["readonly", "workspace-write", "full-auto", "on-request"],
  description: "Task permission mode: readonly, workspace-write, full-auto or on-request."
};
const driverSchema = {
  type: "string",
  enum: ["acp", "codex"],
  description: "Agent driver: standard ACP or non-standard Codex CLI."
};

const taskIdSchema = {
  type: "string",
  minLength: 1,
  maxLength: 256,
  pattern: nonEmptyStringPattern,
  description: "Conductor task identifier."
};

const promptSchema = {
  type: ["string", "array"],
  description: "Non-empty prompt string or non-empty array of ContentBlock objects (text, image, resource_link or resource).",
  items: {
    type: "object",
    properties: {
      type: { type: "string", enum: ["text", "image", "resource_link", "resource"] },
      text: { type: "string" },
      mimeType: { type: "string" },
      data: { type: "string" },
      uri: { type: "string" },
      name: { type: "string" },
      title: { type: "string" },
      description: { type: "string" },
      size: { type: "number" },
      resource: {
        type: "object",
        properties: {
          uri: { type: "string", minLength: 1 },
          mimeType: { type: "string" },
          text: { type: "string" },
          blob: { type: "string" }
        },
        required: ["uri"],
        additionalProperties: false
      }
    },
    required: ["type"],
    additionalProperties: false
  }
};

const metadataSchema = {
  type: "object",
  properties: {
    bunny_item_id: {
      type: ["string", "null"],
      minLength: 1,
      maxLength: 128,
      pattern: nonEmptyStringPattern,
      description: "Optional Bunny item identifier stored on the task."
    },
    bunny_task_id: {
      type: ["string", "null"],
      minLength: 1,
      maxLength: 128,
      pattern: nonEmptyStringPattern,
      description: "Optional Bunny task identifier stored on the task."
    },
    idempotency_key: {
      type: ["string", "null"],
      minLength: 1,
      maxLength: 128,
      pattern: nonEmptyStringPattern,
      description: "Optional in-process idempotency key; never persisted to the task file."
    }
  },
  additionalProperties: false
};

const customAgentSchema = {
  type: "object",
  properties: {
    id: { type: "string", pattern: profileIdPattern },
    name: { type: "string", minLength: 1, maxLength: 128 },
    driver: driverSchema,
    command: { type: "string", minLength: 1, maxLength: 4096, pattern: nonEmptyStringPattern },
    args: { type: "array", items: { type: "string" } },
    env: { type: "object", additionalProperties: { type: "string" } }
  },
  required: ["command"],
  additionalProperties: false
};

const waitMsSchema = {
  type: "integer",
  minimum: 0,
  maximum: 90000,
  description: "Bounded synchronous wait in milliseconds, 0-90000."
};

const maxCharsSchema = {
  type: "integer",
  minimum: 1,
  maximum: 60000,
  description: "Maximum characters of output_text to return inline, 1-60000."
};

const TOOL_LIST = [
  {
    name: "acp_discover_agents",
    description: "Discover locally installed ACP and Codex agents, optionally refreshing probes, probing a custom command, targeting a single agent_id, or running an explicit single-target session_preflight (which may create an empty native session without sending a prompt).",
    inputSchema: {
      type: "object",
      properties: {
        refresh: { type: "boolean", description: "Force a fresh probe and rewrite the discovery cache when true." },
        custom_agent: customAgentSchema,
        agent_id: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          pattern: profileIdPattern,
          description: "Optional single agent identifier to probe without scanning unrelated agents."
        },
        session_preflight: {
          type: "boolean",
          default: false,
          description: "Explicit single-target session readiness preflight (requires agent_id or custom_agent, plus cwd). Default false. For ACP, verifies initialize + session/new and cleans up without sending a prompt (may create an empty native session); Codex reports preflight unsupported."
        },
        cwd: {
          type: "string",
          minLength: 1,
          maxLength: 4096,
          pattern: nonEmptyStringPattern,
          description: "Existing working directory used by explicit session_preflight (required when session_preflight is true)."
        }
      },
      additionalProperties: false
    }
  },
  {
    name: "acp_dispatch",
    description: "Create a task and dispatch a turn, or continue an existing task with a new turn. Supports bounded wait_ms, on-request permission suspension and explicit force_resume.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: taskIdSchema,
        agent_id: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          pattern: profileIdPattern,
          description: "Discovered or configured agent identifier."
        },
        command: { type: "string", minLength: 1, maxLength: 4096, pattern: nonEmptyStringPattern, description: "Direct custom command to start a new agent." },
        args: { type: "array", items: { type: "string" }, description: "Arguments for a directly supplied command." },
        driver: driverSchema,
        resume_session_id: {
          type: "string",
          minLength: 1,
          maxLength: 1024,
          description: "Known external session_id or thread_id to attach on task creation or follow-up."
        },
        force_resume: { type: "boolean", description: "Explicitly reuse external_session_id for interrupted, unknown or forced-cancel tasks." },
        cwd: { type: "string", minLength: 1, maxLength: 4096, pattern: nonEmptyStringPattern, description: "Existing working directory; defaults to the conductor process cwd for new tasks." },
        prompt: promptSchema,
        permission_mode: permissionModeSchema,
        model: { type: ["string", "null"], maxLength: 256, description: "Optional model override." },
        mode: { type: ["string", "null"], maxLength: 256, description: "Optional agent session mode override." },
        mcp_servers: { type: "array", description: "Opaque mcpServers list forwarded to standard ACP sessions." },
        wait_ms: { ...waitMsSchema, default: 25000 },
        max_chars: { ...maxCharsSchema, default: 32000 },
        metadata: metadataSchema
      },
      required: ["prompt"],
      additionalProperties: false
    }
  },
  {
    name: "acp_inspect",
    description: "Inspect a task (state, snapshot_source, pending permissions, incremental events, paged result) or list recent task history. On external disk snapshots (snapshot_source: \"disk\"), pending_permissions is [] (which does NOT mean approval-free; check task.state === \"waiting_permission\" and handle approval on the owning instance), external events return an empty page with unchanged next_cursor, and non-terminal output_text is \"\".",
    inputSchema: {
      type: "object",
      properties: {
        task_id: taskIdSchema,
        list_history: { type: "boolean", description: "Return recent task summaries; also takes precedence when task_id is supplied." },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 20, description: "History entry limit or event page limit, 1-100." },
        wait_ms: { ...waitMsSchema, default: 0 },
        include_events: { type: "boolean", default: false, description: "Include in-memory events after after_cursor. External disk snapshots return an empty page with next_cursor equal to after_cursor; turns completed on this instance may still return retained local events." },
        after_cursor: { type: "integer", minimum: 0, default: 0, description: "Return events with cursor greater than this value." },
        include_result: { type: "boolean", default: true, description: "Include the latest result or partial output." },
        result_cursor: { type: "string", pattern: resultCursorPattern, default: "0", description: "Pass next_result_cursor unchanged, including any turn prefix." },
        max_chars: { ...maxCharsSchema, default: 32000 }
      },
      additionalProperties: false
    }
  },
  {
    name: "acp_respond_permission",
    description: "Resolve a pending on-request permission prompt and optionally wait for the task to progress.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: taskIdSchema,
        request_id: { type: "string", minLength: 1, maxLength: 256, pattern: nonEmptyStringPattern },
        decision: { type: "string", enum: ["allow_once", "allow_always", "reject_once", "reject_always", "cancel"] },
        wait_ms: { ...waitMsSchema, default: 25000 }
      },
      required: ["task_id", "request_id", "decision"],
      additionalProperties: false
    }
  },
  {
    name: "acp_cancel",
    description: "Request asynchronous cancellation of a task's active turn and clear pending permission prompts.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: taskIdSchema,
        reason: { type: "string", maxLength: 512, description: "Short non-sensitive cancellation reason." }
      },
      required: ["task_id"],
      additionalProperties: false
    }
  }
];

export const TOOLS = Object.freeze(TOOL_LIST.map((tool) => Object.freeze(tool)));
export const TOOL_NAMES = Object.freeze(TOOLS.map((tool) => tool.name));
export const TOOL_BY_NAME = new Map(TOOLS.map((tool) => [tool.name, tool]));
