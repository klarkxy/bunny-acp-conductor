import test from "node:test";
import assert from "node:assert/strict";
import { ERROR_CODES, RETRYABLE_BY_CODE, createError, errorResult, invalidParams, notImplemented } from "../src/errors.mjs";
import { PROMPT_MAX_BYTES, TOOLS, TOOL_BY_NAME, TOOL_NAMES } from "../src/tool-schemas.mjs";
import { validateToolInput } from "../src/tools.mjs";

const EXPECTED_TOOLS = [
  "acp_list_agents",
  "acp_create_task",
  "acp_follow_up",
  "acp_get_status",
  "acp_wait",
  "acp_list_events",
  "acp_get_result",
  "acp_get_transcript",
  "acp_cancel_task"
];

const PROMPT = [{ type: "text", text: "Implement the requested change." }];

const VALID_INPUTS = {
  acp_list_agents: [{}, { include_capabilities: false }],
  acp_create_task: [{
    bunny_item_id: "item-1",
    bunny_task_id: "task-1",
    agent_profile_id: "example-agent",
    cwd: "/absolute/path/to/workspace",
    prompt: PROMPT,
    idempotency_key: "create-1"
  }],
  acp_follow_up: [{
    task_id: "task-1",
    prompt: PROMPT,
    idempotency_key: "follow-1",
    bunny_item_id: "item-1",
    bunny_task_id: "task-1"
  }],
  acp_get_status: [{ task_id: "task-1", bunny_item_id: "item-1", bunny_task_id: "task-1" }],
  acp_wait: [{ task_id: "task-1", after_cursor: 0, timeout_ms: 30000 }],
  acp_list_events: [{ task_id: "task-1", after_cursor: 10, limit: 500 }],
  acp_get_result: [{ task_id: "task-1", turn_id: "turn-1", cursor: "0", max_chars: 60000 }],
  acp_get_transcript: [{ task_id: "task-1", turn_id: "turn-1", cursor: "12", limit: 100 }],
  acp_cancel_task: [{ task_id: "task-1", reason: "user requested" }]
};

function assertUnifiedError(error, expectedCode) {
  assert.deepEqual(Object.keys(error).sort(), ["code", "details", "message", "retryable"]);
  assert.equal(typeof error.code, "string");
  assert.equal(error.code, expectedCode);
  assert.equal(typeof error.message, "string");
  assert.ok(error.message.trim().length > 0);
  assert.equal(typeof error.retryable, "boolean");
  assert.equal(error.retryable, false);
  assert.equal(typeof error.details, "object");
  assert.ok(error.details !== null && !Array.isArray(error.details));
}

test("tools/list exposes exactly the nine contract tools with strict object schemas", () => {
  assert.deepEqual(TOOL_NAMES, EXPECTED_TOOLS);
  assert.equal(TOOLS.length, 9);
  for (const tool of TOOLS) {
    assert.equal(typeof tool.description, "string");
    assert.ok(tool.description.trim().length > 0);
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.equal(typeof tool.inputSchema.properties, "object");
  }
});

test("tool schemas require the contract fields for creation, follow-up, queries and cancellation", () => {
  assert.deepEqual([...(TOOL_BY_NAME.get("acp_create_task").inputSchema.required)].sort(), [
    "agent_profile_id",
    "bunny_item_id",
    "bunny_task_id",
    "cwd",
    "idempotency_key",
    "prompt"
  ]);
  assert.deepEqual([...(TOOL_BY_NAME.get("acp_follow_up").inputSchema.required)].sort(), [
    "idempotency_key",
    "prompt",
    "task_id"
  ]);
  for (const name of ["acp_get_status", "acp_wait", "acp_list_events", "acp_get_result", "acp_get_transcript", "acp_cancel_task"]) {
    const schema = TOOL_BY_NAME.get(name).inputSchema;
    assert.ok(schema.required.includes("task_id"));
    assert.ok(Object.prototype.hasOwnProperty.call(schema.properties, "bunny_item_id"));
    assert.ok(Object.prototype.hasOwnProperty.call(schema.properties, "bunny_task_id"));
  }
  assert.deepEqual(TOOL_BY_NAME.get("acp_list_agents").inputSchema.required ?? [], []);
});

test("valid inputs pass validation for all nine tools", () => {
  for (const name of EXPECTED_TOOLS) {
    for (const input of VALID_INPUTS[name]) {
      const result = validateToolInput(name, input);
      assert.equal(result.ok, true, `${name} should accept ${JSON.stringify(input)}`);
      assert.deepEqual(result.value, input);
    }
  }
});

test("missing required fields and unexpected fields return invalid_params with readable paths", () => {
  const missing = validateToolInput("acp_create_task", {});
  assert.equal(missing.ok, false);
  assertUnifiedError(missing.error, ERROR_CODES.INVALID_PARAMS);
  const paths = missing.error.details.errors.map((item) => item.path);
  for (const field of ["bunny_item_id", "bunny_task_id", "agent_profile_id", "cwd", "prompt", "idempotency_key"]) {
    assert.ok(paths.includes(`$.${field}`), `missing path for ${field}: ${paths.join(",")}`);
  }
  assert.equal(typeof missing.error.details.errors[0].message, "string");

  const extra = validateToolInput("acp_cancel_task", { task_id: "task-1", unknown_field: true });
  assert.equal(extra.ok, false);
  assertUnifiedError(extra.error, ERROR_CODES.INVALID_PARAMS);
  assert.ok(extra.error.details.errors.some((item) => item.path === "$.unknown_field"));

  const followMissingKey = validateToolInput("acp_follow_up", { task_id: "task-1", prompt: PROMPT });
  assert.equal(followMissingKey.ok, false);
  assert.ok(followMissingKey.error.details.errors.some((item) => item.path === "$.idempotency_key"));
});

test("ranges, patterns and types are enforced for query and cancellation parameters", () => {
  const cases = [
    ["acp_get_status", { task_id: "" }, "$.task_id"],
    ["acp_create_task", { ...VALID_INPUTS.acp_create_task[0], agent_profile_id: "Bad_Profile" }, "$.agent_profile_id"],
    ["acp_create_task", { ...VALID_INPUTS.acp_create_task[0], idempotency_key: "x".repeat(129) }, "$.idempotency_key"],
    ["acp_wait", { task_id: "task-1", after_cursor: -1 }, "$.after_cursor"],
    ["acp_wait", { task_id: "task-1", timeout_ms: 30001 }, "$.timeout_ms"],
    ["acp_list_events", { task_id: "task-1", limit: 0 }, "$.limit"],
    ["acp_list_events", { task_id: "task-1", limit: 501 }, "$.limit"],
    ["acp_get_result", { task_id: "task-1", cursor: "abc" }, "$.cursor"],
    ["acp_get_result", { task_id: "task-1", max_chars: 60001 }, "$.max_chars"],
    ["acp_get_transcript", { task_id: "task-1", limit: 100.5 }, "$.limit"],
    ["acp_cancel_task", { task_id: "task-1", reason: "x".repeat(513) }, "$.reason"],
    ["acp_list_agents", { include_capabilities: "yes" }, "$.include_capabilities"]
  ];
  for (const [name, input, expectedPath] of cases) {
    const result = validateToolInput(name, input);
    assert.equal(result.ok, false, `${name} should reject ${JSON.stringify(input)}`);
    assertUnifiedError(result.error, ERROR_CODES.INVALID_PARAMS);
    assert.ok(result.error.details.errors.some((item) => item.path === expectedPath), `expected ${expectedPath} in ${JSON.stringify(result.error.details)}`);
  }
});

test("non-object arguments are rejected with invalid_params", () => {
  for (const value of [null, [], "text", 42]) {
    const result = validateToolInput("acp_list_agents", value);
    assert.equal(result.ok, false);
    assertUnifiedError(result.error, ERROR_CODES.INVALID_PARAMS);
    assert.equal(result.error.details.errors[0].path, "$");
  }
  const undefinedArgs = validateToolInput("acp_list_agents", undefined);
  assert.equal(undefinedArgs.ok, true);
});

test("prompt validation rejects unsupported blocks, empty prompts and oversized prompts with dedicated codes", () => {
  const base = VALID_INPUTS.acp_create_task[0];

  const unsupported = validateToolInput("acp_create_task", {
    ...base,
    prompt: [{ type: "image", data: "AAAA" }]
  });
  assert.equal(unsupported.ok, false);
  assertUnifiedError(unsupported.error, ERROR_CODES.UNSUPPORTED_CONTENT_BLOCK);
  assert.deepEqual(unsupported.error.details, { index: 0, type: "image", supported: ["text"] });

  for (const prompt of [[], [{ type: "text", text: "   " }]]) {
    const empty = validateToolInput("acp_create_task", { ...base, prompt });
    assert.equal(empty.ok, false);
    assertUnifiedError(empty.error, ERROR_CODES.INVALID_PARAMS);
  }

  const oversized = validateToolInput("acp_follow_up", {
    task_id: "task-1",
    idempotency_key: "follow-1",
    prompt: [{ type: "text", text: "a".repeat(PROMPT_MAX_BYTES + 1) }]
  });
  assert.equal(oversized.ok, false);
  assert.equal(oversized.error.code, ERROR_CODES.PROMPT_TOO_LARGE);
  assert.equal(oversized.error.retryable, false);
  assert.equal(oversized.error.details.max_bytes, PROMPT_MAX_BYTES);
  assert.equal(oversized.error.details.actual_bytes, PROMPT_MAX_BYTES + 1);

  const mixed = validateToolInput("acp_create_task", {
    ...base,
    prompt: [{ type: "text", text: "" }, { type: "text", text: "non-empty" }]
  });
  assert.equal(mixed.ok, true);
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

  const notImpl = notImplemented("acp_wait");
  assert.equal(notImpl.ok, false);
  assertUnifiedError(notImpl.error, "not_implemented");
  assert.deepEqual(notImpl.error.details, { tool: "acp_wait" });

  assert.deepEqual(errorResult(invalid), { ok: false, error: invalid });
  assert.throws(() => createError("", "x"), TypeError);
  assert.throws(() => createError("invalid_params", ""), TypeError);
  assert.throws(() => createError("invalid_params", "x", { retryable: "no" }), TypeError);
  assert.throws(() => createError("invalid_params", "x", { details: [] }), TypeError);
});

test("bunny identifiers enforce the 128-character ADR boundary", () => {
  const createSchema = TOOL_BY_NAME.get("acp_create_task").inputSchema;
  assert.equal(createSchema.properties.bunny_item_id.maxLength, 128);
  assert.equal(createSchema.properties.bunny_task_id.maxLength, 128);

  const base = VALID_INPUTS.acp_create_task[0];
  for (const field of ["bunny_item_id", "bunny_task_id"]) {
    const atLimit = validateToolInput("acp_create_task", { ...base, [field]: "x".repeat(128) });
    assert.equal(atLimit.ok, true, field + " at 128 characters should pass");

    const overLimit = validateToolInput("acp_create_task", { ...base, [field]: "x".repeat(129) });
    assert.equal(overLimit.ok, false, field + " at 129 characters should fail");
    assertUnifiedError(overLimit.error, ERROR_CODES.INVALID_PARAMS);
    assert.ok(overLimit.error.details.errors.some((error) => error.path === "$." + field));
  }

  const followOverLimit = validateToolInput("acp_follow_up", {
    ...VALID_INPUTS.acp_follow_up[0],
    bunny_item_id: "i".repeat(129)
  });
  assert.equal(followOverLimit.ok, false);
  assertUnifiedError(followOverLimit.error, ERROR_CODES.INVALID_PARAMS);
  assert.ok(followOverLimit.error.details.errors.some((error) => error.path === "$.bunny_item_id"));
});
