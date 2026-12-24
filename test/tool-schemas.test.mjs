import test from "node:test";
import assert from "node:assert/strict";
import { ERROR_CODES, RETRYABLE_BY_CODE, createError, errorResult, invalidParams, notImplemented } from "../src/errors.mjs";
import { PROMPT_MAX_BYTES, TOOLS, TOOL_BY_NAME, TOOL_NAMES } from "../src/tool-schemas.mjs";
import { validateToolInput } from "../src/tools.mjs";

const EXPECTED_TOOLS = [
  "acp_discover_agents",
  "acp_dispatch",
  "acp_inspect",
  "acp_respond_permission",
  "acp_cancel"
];

const PROMPT_BLOCKS = [
  { type: "text", text: "Implement the requested change." },
  { type: "resource_link", uri: "file:///workspace/notes.txt", name: "notes" }
];

const VALID_INPUTS = {
  acp_discover_agents: [
    {},
    {
      refresh: true,
      custom_agent: {
        id: "my-agent",
        name: "My Agent",
        driver: "acp",
        command: "echo",
        args: ["acp"],
        env: { MY_AGENT_MODE: "test" }
      }
    },
    {
      agent_id: "opencode",
      session_preflight: true,
      cwd: "/workspace"
    },
    {
      custom_agent: { command: "echo", args: ["acp"] },
      session_preflight: true,
      cwd: "/workspace"
    }
  ],
  acp_dispatch: [
    {
      agent_id: "opencode",
      cwd: "/workspace",
      prompt: "hello",
      wait_ms: 0,
      max_chars: 32000,
      metadata: { bunny_item_id: "item-1", bunny_task_id: "task-1", idempotency_key: "dispatch-1" }
    },
    {
      command: "custom-cli",
      args: ["--flag"],
      driver: "codex",
      cwd: "/workspace",
      prompt: PROMPT_BLOCKS,
      permission_mode: "on-request",
      model: "model-x",
      mode: "plan",
      mcp_servers: [{ name: "example", command: "example-mcp" }],
      wait_ms: 90000,
      max_chars: 60000
    },
    {
      task_id: "task-1",
      prompt: "continue",
      force_resume: true,
      permission_mode: "readonly",
      model: null,
      mode: null,
      cwd: "/workspace"
    }
  ],
  acp_inspect: [
    {},
    { list_history: true, limit: 20 },
    {
      task_id: "task-1",
      list_history: true,
      limit: 100,
      wait_ms: 5000,
      include_events: true,
      after_cursor: 3,
      include_result: false,
      result_cursor: "12",
      max_chars: 1000
    }
  ],
  acp_respond_permission: [
    { task_id: "task-1", request_id: "perm_1", decision: "allow_once", wait_ms: 0 },
    { task_id: "task-1", request_id: "perm_2", decision: "cancel" }
  ],
  acp_cancel: [
    { task_id: "task-1" },
    { task_id: "task-1", reason: "user requested" }
  ]
};

function assertUnifiedError(error, expectedCode) {
  assert.deepEqual(Object.keys(error).sort(), ["code", "details", "message", "retryable"]);
  assert.equal(typeof error.code, "string");
  assert.equal(error.code, expectedCode);
  assert.equal(typeof error.message, "string");
  assert.ok(error.message.trim().length > 0);
  assert.equal(typeof error.retryable, "boolean");
  assert.equal(typeof error.details, "object");
  assert.ok(error.details !== null && !Array.isArray(error.details));
}

test("tools/list exposes exactly the five v2 contract tools with strict object schemas", () => {
  assert.deepEqual(TOOL_NAMES, EXPECTED_TOOLS);
  assert.equal(TOOLS.length, 5);
  assert.equal(TOOL_BY_NAME.has("acp_create_task"), false);
  assert.equal(TOOL_BY_NAME.has("acp_get_status"), false);
  for (const tool of TOOLS) {
    assert.equal(typeof tool.description, "string");
    assert.ok(tool.description.trim().length > 0);
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.equal(typeof tool.inputSchema.properties, "object");
  }
});

test("tool schemas require the v2 contract fields", () => {
  assert.deepEqual([...(TOOL_BY_NAME.get("acp_dispatch").inputSchema.required)].sort(), ["prompt"]);
  assert.deepEqual([...(TOOL_BY_NAME.get("acp_respond_permission").inputSchema.required)].sort(), [
    "decision",
    "request_id",
    "task_id"
  ]);
  assert.deepEqual([...(TOOL_BY_NAME.get("acp_cancel").inputSchema.required)].sort(), ["task_id"]);
  assert.deepEqual(TOOL_BY_NAME.get("acp_discover_agents").inputSchema.required ?? [], []);
  assert.deepEqual(TOOL_BY_NAME.get("acp_inspect").inputSchema.required ?? [], []);
  const dispatchProps = TOOL_BY_NAME.get("acp_dispatch").inputSchema.properties;
  for (const field of [
    "task_id", "agent_id", "command", "args", "driver", "resume_session_id", "force_resume",
    "cwd", "prompt", "permission_mode", "model", "mode", "mcp_servers", "wait_ms", "max_chars", "metadata"
  ]) {
    assert.ok(Object.prototype.hasOwnProperty.call(dispatchProps, field), "missing dispatch property " + field);
  }
});

test("valid inputs pass validation for all five tools", () => {
  for (const name of EXPECTED_TOOLS) {
    for (const input of VALID_INPUTS[name]) {
      const result = validateToolInput(name, input);
      assert.equal(result.ok, true, name + " should accept " + JSON.stringify(input) + ": " + JSON.stringify(result.error));
      assert.deepEqual(result.value, input);
    }
  }
  assert.equal(validateToolInput("acp_discover_agents", undefined).ok, true);
  assert.equal(validateToolInput("acp_inspect", undefined).ok, true);
});

test("missing required fields, old tool names and unexpected fields return invalid_params", () => {
  const missing = validateToolInput("acp_dispatch", {});
  assert.equal(missing.ok, false);
  assertUnifiedError(missing.error, ERROR_CODES.INVALID_PARAMS);
  assert.ok(missing.error.details.errors.some((item) => item.path === "$.prompt"));

  const respondMissing = validateToolInput("acp_respond_permission", { task_id: "task-1" });
  assert.equal(respondMissing.ok, false);
  assertUnifiedError(respondMissing.error, ERROR_CODES.INVALID_PARAMS);
  const respondPaths = respondMissing.error.details.errors.map((item) => item.path);
  assert.ok(respondPaths.includes("$.request_id"));
  assert.ok(respondPaths.includes("$.decision"));

  const extra = validateToolInput("acp_cancel", { task_id: "task-1", unknown_field: true });
  assert.equal(extra.ok, false);
  assertUnifiedError(extra.error, ERROR_CODES.INVALID_PARAMS);
  assert.ok(extra.error.details.errors.some((item) => item.path === "$.unknown_field"));

  const legacy = validateToolInput("acp_create_task", {});
  assert.equal(legacy.ok, false);
  assertUnifiedError(legacy.error, ERROR_CODES.INVALID_PARAMS);
  assert.deepEqual(legacy.error.details, { tool: "acp_create_task" });

  const extraMetadata = validateToolInput("acp_dispatch", {
    prompt: "hello",
    metadata: { bunny_item_id: "item-1", unexpected: "x" }
  });
  assert.equal(extraMetadata.ok, false);
  assert.ok(extraMetadata.error.details.errors.some((item) => item.path === "$.metadata.unexpected"));
});

test("ranges, enums, patterns and types are enforced for all v2 parameters", () => {
  const cases = [
    ["acp_discover_agents", { refresh: "yes" }, "$.refresh"],
    ["acp_discover_agents", { custom_agent: {} }, "$.custom_agent.command"],
    ["acp_discover_agents", { custom_agent: { command: "x", extra: 1 } }, "$.custom_agent.extra"],
    ["acp_discover_agents", { agent_id: "opencode", custom_agent: { command: "x" } }, "$.agent_id"],
    ["acp_discover_agents", { session_preflight: true, cwd: "/workspace" }, "$.session_preflight"],
    ["acp_discover_agents", { agent_id: "opencode", session_preflight: true }, "$.cwd"],
    ["acp_discover_agents", { agent_id: "opencode", cwd: "/workspace" }, "$.cwd"],
    ["acp_dispatch", { prompt: "hello", wait_ms: -1 }, "$.wait_ms"],
    ["acp_dispatch", { prompt: "hello", wait_ms: 90001 }, "$.wait_ms"],
    ["acp_dispatch", { prompt: "hello", wait_ms: 1.5 }, "$.wait_ms"],
    ["acp_dispatch", { prompt: "hello", max_chars: 0 }, "$.max_chars"],
    ["acp_dispatch", { prompt: "hello", max_chars: 60001 }, "$.max_chars"],
    ["acp_dispatch", { prompt: "hello", permission_mode: "yolo" }, "$.permission_mode"],
    ["acp_dispatch", { prompt: "hello", driver: "other" }, "$.driver"],
    ["acp_dispatch", { prompt: "hello", metadata: { bunny_item_id: "x".repeat(129) } }, "$.metadata.bunny_item_id"],
    ["acp_dispatch", { prompt: "hello", metadata: { idempotency_key: 5 } }, "$.metadata.idempotency_key"],
    ["acp_inspect", { limit: 0 }, "$.limit"],
    ["acp_inspect", { limit: 101 }, "$.limit"],
    ["acp_inspect", { after_cursor: -1 }, "$.after_cursor"],
    ["acp_inspect", { wait_ms: 90001 }, "$.wait_ms"],
    ["acp_inspect", { result_cursor: "abc" }, "$.result_cursor"],
    ["acp_inspect", { max_chars: 60001 }, "$.max_chars"],
    ["acp_inspect", { task_id: "" }, "$.task_id"],
    ["acp_respond_permission", { task_id: "task-1", request_id: "perm_1", decision: "approve" }, "$.decision"],
    ["acp_respond_permission", { task_id: "task-1", request_id: "perm_1", decision: "allow_once", wait_ms: 90001 }, "$.wait_ms"],
    ["acp_cancel", { task_id: "task-1", reason: "x".repeat(513) }, "$.reason"]
  ];
  for (const [name, input, expectedPath] of cases) {
    const result = validateToolInput(name, input);
    assert.equal(result.ok, false, name + " should reject " + JSON.stringify(input));
    assertUnifiedError(result.error, ERROR_CODES.INVALID_PARAMS);
    assert.ok(
      result.error.details.errors.some((item) => item.path === expectedPath),
      "expected " + expectedPath + " in " + JSON.stringify(result.error.details)
    );
  }
});

test("acp_dispatch enforces task_id mutual exclusion and follow-up-only force_resume", () => {
  for (const field of ["agent_id", "command", "args", "driver", "resume_session_id"]) {
    const value = field === "args" ? ["--x"] : field === "driver" ? "acp" : "x";
    const result = validateToolInput("acp_dispatch", { task_id: "task-1", prompt: "hello", [field]: value });
    assert.equal(result.ok, false, "task_id must conflict with " + field);
    assertUnifiedError(result.error, ERROR_CODES.INVALID_PARAMS);
    assert.ok(result.error.details.errors.some((item) => item.path === "$." + field));
  }
  const forceResume = validateToolInput("acp_dispatch", { prompt: "hello", force_resume: true });
  assert.equal(forceResume.ok, false);
  assert.ok(forceResume.error.details.errors.some((item) => item.path === "$.force_resume"));
});

test("non-object arguments are rejected with invalid_params", () => {
  for (const value of [null, [], "text", 42]) {
    const result = validateToolInput("acp_discover_agents", value);
    assert.equal(result.ok, false);
    assertUnifiedError(result.error, ERROR_CODES.INVALID_PARAMS);
    assert.equal(result.error.details.errors[0].path, "$");
  }
});

test("prompt validation accepts strings and content blocks and rejects invalid payloads", () => {
  const base = { agent_id: "opencode", cwd: "/workspace" };

  const emptyString = validateToolInput("acp_dispatch", { ...base, prompt: "   " });
  assert.equal(emptyString.ok, false);
  assertUnifiedError(emptyString.error, ERROR_CODES.INVALID_PARAMS);

  const emptyArray = validateToolInput("acp_dispatch", { ...base, prompt: [] });
  assert.equal(emptyArray.ok, false);
  assertUnifiedError(emptyArray.error, ERROR_CODES.INVALID_PARAMS);

  const badType = validateToolInput("acp_dispatch", { ...base, prompt: [{ type: "video", uri: "x" }] });
  assert.equal(badType.ok, false);
  assertUnifiedError(badType.error, ERROR_CODES.INVALID_PARAMS);

  const badImage = validateToolInput("acp_dispatch", { ...base, prompt: [{ type: "image", mimeType: "image/png" }] });
  assert.equal(badImage.ok, false);
  assert.equal(badImage.error.code, "unsupported_prompt_block");

  const badResourceLink = validateToolInput("acp_dispatch", { ...base, prompt: [{ type: "resource_link" }] });
  assert.equal(badResourceLink.ok, false);
  assert.equal(badResourceLink.error.code, "unsupported_prompt_block");

  const image = validateToolInput("acp_dispatch", {
    ...base,
    prompt: [{ type: "image", mimeType: "image/png", data: "AAAA" }]
  });
  assert.equal(image.ok, true, JSON.stringify(image.error));

  const oversized = validateToolInput("acp_dispatch", { ...base, prompt: "a".repeat(PROMPT_MAX_BYTES + 1) });
  assert.equal(oversized.ok, false);
  assert.equal(oversized.error.code, ERROR_CODES.PROMPT_TOO_LARGE);
  assert.equal(oversized.error.retryable, false);
  assert.equal(oversized.error.details.max_bytes, PROMPT_MAX_BYTES);
  assert.equal(oversized.error.details.actual_bytes, PROMPT_MAX_BYTES + 1);

  const oversizedBlocks = validateToolInput("acp_dispatch", {
    ...base,
    prompt: [{ type: "text", text: "a".repeat(PROMPT_MAX_BYTES + 1) }]
  });
  assert.equal(oversizedBlocks.ok, false);
  assert.equal(oversizedBlocks.error.code, ERROR_CODES.PROMPT_TOO_LARGE);
});

test("unknown tool names return invalid_params instead of throwing", () => {
  const result = validateToolInput("acp_missing_tool", {});
  assert.equal(result.ok, false);
  assertUnifiedError(result.error, ERROR_CODES.INVALID_PARAMS);
  assert.deepEqual(result.error.details, { tool: "acp_missing_tool" });
});

test("error helpers always produce code, message, retryable and details", () => {
  assert.equal(RETRYABLE_BY_CODE.turn_in_progress, true);
  assert.equal(RETRYABLE_BY_CODE.profile_concurrency_limit, true);
  assert.equal(RETRYABLE_BY_CODE.conductor_instance_locked, true);
  assert.equal(RETRYABLE_BY_CODE.result_not_ready, true);
  assert.equal(RETRYABLE_BY_CODE.invalid_params, false);
  assert.equal(RETRYABLE_BY_CODE.not_implemented, false);

  const defaultRetryable = createError("turn_in_progress", "Wait for the current turn.");
  assert.deepEqual(defaultRetryable, {
    code: "turn_in_progress",
    message: "Wait for the current turn.",
    retryable: true,
    details: {}
  });

  const override = createError("turn_in_progress", "Retry later.", { retryable: false, details: { task_id: "t1" } });
  assert.equal(override.retryable, false);
  assert.deepEqual(override.details, { task_id: "t1" });

  const invalid = invalidParams("Bad input.", [{ path: "$.x", message: "is required" }]);
  assertUnifiedError(invalid, "invalid_params");
  assert.equal(invalid.details.errors.length, 1);

  const notImpl = notImplemented("acp_cancel");
  assert.equal(notImpl.ok, false);
  assertUnifiedError(notImpl.error, "not_implemented");
  assert.deepEqual(notImpl.error.details, { tool: "acp_cancel" });

  assert.deepEqual(errorResult(invalid), { ok: false, error: invalid });
  assert.throws(() => createError("", "x"), TypeError);
  assert.throws(() => createError("invalid_params", ""), TypeError);
  assert.throws(() => createError("invalid_params", "x", { retryable: "no" }), TypeError);
  assert.throws(() => createError("invalid_params", "x", { details: [] }), TypeError);
});
