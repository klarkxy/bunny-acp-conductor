import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createConductorRuntime } from "../src/conductor/runtime.mjs";
import { createLogger } from "../src/log.mjs";
import { openStore } from "../src/store.mjs";
import { computeRequestFingerprint } from "../src/store/domain.mjs";
import { connectAcpAgent } from "../src/acp/index.mjs";
import { PermissionController, PermissionCoordinator } from "../src/permissions.mjs";
import {
  createTempDir,
  removeTempDir,
  makeFakeProfile,
  makeProfile,
  readTrace,
  sleep,
  waitFor
} from "./fixtures/acp-test-helpers.mjs";

const silentLogger = createLogger({ stream: { write() { return true; } } });

function writeConfig(dataDir, profiles, settings = undefined) {
  fs.mkdirSync(dataDir, { recursive: true });
  const config = { schemaVersion: 1, profiles };
  if (settings !== undefined) config.settings = settings;
  fs.writeFileSync(
    path.join(dataDir, "config.json"),
    JSON.stringify(config, null, 2),
    "utf8"
  );
}

function setupRoot(prefix = "bac-perm-int-") {
  const root = createTempDir(prefix);
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  const dataDir = path.join(root, "data");
  return { root, workspace, dataDir };
}

function createArgs(workspace, overrides = {}) {
  return {
    bunny_item_id: "item-1",
    bunny_task_id: "task-1",
    agent_profile_id: "fake-acp",
    cwd: workspace,
    prompt: [{ type: "text", text: "hello" }],
    idempotency_key: "create-1",
    ...overrides
  };
}

function readTaskEvents(store, taskId) {
  const events = [];
  let after = 0;
  for (let pages = 0; pages < 100; pages += 1) {
    const page = store.listEvents(taskId, { after_cursor: after, limit: 500 });
    events.push(...page.events);
    if (!page.has_more || page.events.length === 0 || page.next_cursor === after) break;
    after = page.next_cursor;
  }
  return events;
}

function responseFor(trace, id) {
  return readTrace(trace).find((message) =>
    !message.method &&
    message.id === id &&
    (Object.prototype.hasOwnProperty.call(message, "result") || Object.prototype.hasOwnProperty.call(message, "error")));
}

function initializeParams(trace) {
  const init = readTrace(trace).find((message) => message.method === "initialize");
  return init?.params ?? null;
}

test("runtime enforces the profile allowlist, default deny, and persists redacted permission audits", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "permission-prompt",
    trace,
    allowedCwdRoots: [workspace],
    permission: {
      default: "deny",
      allow: [{ id: "read-workspace", tool_kinds: ["read", "search"], path_prefixes: [workspace] }]
    }
  })]);
  const runtime = createConductorRuntime({ dataDir, logger: silentLogger });
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });

  const created = await runtime.handlers.acp_create_task(createArgs(workspace));
  assert.equal(created.ok, true);
  const store = runtime.store;
  await waitFor(() => store.getTurn(created.turn_id)?.phase === "completed", {
    timeoutMs: 6000,
    description: "permission-prompt turn completion"
  });
  assert.equal(store.getTask(created.task_id).status, "completed");

  const init = initializeParams(trace);
  assert.equal(init.protocolVersion, 1);
  assert.deepEqual(init.clientCapabilities, {});

  const firstResponse = responseFor(trace, 801);
  assert.ok(firstResponse, "permission response 801 must be written");
  assert.deepEqual(firstResponse.result, { outcome: { outcome: "selected", optionId: "allow-once-1" } });
  assert.equal(firstResponse.error, undefined);

  const secondResponse = responseFor(trace, 802);
  assert.ok(secondResponse, "permission response 802 must be written");
  assert.deepEqual(secondResponse.result, { outcome: { outcome: "cancelled" } });

  await waitFor(() => readTaskEvents(runtime.store, created.task_id).filter((event) => event.type === "permission_decision").length === 2, {
    description: "two permission audit events"
  });
  const allEvents = readTaskEvents(runtime.store, created.task_id);
  assert.deepEqual(allEvents.map((event) => event.seq), allEvents.map((_, index) => index + 1));
  assert.ok(allEvents.some((event) => event.type === "tool_call"), "normalized session updates share the same event stream");
  const events = allEvents.filter((event) => event.type === "permission_decision");
  assert.equal(events.length, 2);
  assert.ok(events[0].seq < events[1].seq);
  for (const event of events) {
    assert.equal(event.turn_id, created.turn_id);
    assert.equal(event.payload.task_id, created.task_id);
    assert.equal(event.payload.turn_id, created.turn_id);
    assert.equal(event.payload.delivered, true);
    assert.ok(typeof event.payload.decided_at === "string" && !Number.isNaN(Date.parse(event.payload.decided_at)));
  }

  const allowed = events[0].payload;
  assert.equal(allowed.policy, "allowlist");
  assert.equal(allowed.matched_rule, "read-workspace");
  assert.equal(allowed.decision, "allowed");
  assert.equal(allowed.reason, "allowlist_match");
  assert.equal(allowed.option.option_id, "allow-once-1");
  assert.equal(allowed.option.kind, "allow_once");
  assert.equal(allowed.tool_call.tool_call_id, "call-1");
  assert.equal(allowed.tool_call.kind, "read");
  assert.equal(allowed.tool_call.title, "Read notes.txt");
  assert.equal(path.normalize(allowed.tool_call.locations[0]), path.normalize(path.join(workspace, "notes.txt")));

  const denied = events[1].payload;
  assert.equal(denied.policy, "default_deny");
  assert.equal(denied.matched_rule, null);
  assert.equal(denied.decision, "denied");
  assert.equal(denied.reason, "default_deny");
  assert.deepEqual(denied.outcome, { outcome: "cancelled" });
  assert.equal(denied.option, null);
  assert.equal(denied.tool_call.kind, "execute");
  assert.ok(denied.tool_call.title.includes("[REDACTED]"));
  assert.ok(!JSON.stringify(denied).includes("supersecret123"));
  const toolCallEvent = allEvents.find((event) => event.type === "tool_call" && event.payload?.toolCallId === "call-2");
  assert.ok(toolCallEvent, "business tool_call event must be present");
  assert.equal(toolCallEvent.payload.title, "Run build token=supersecret123");
  for (const event of events) {
    assert.equal(JSON.stringify(event).includes("supersecret123"), false, "permission audit events must redact credentials");
  }
  const storedAuditEvents = readTaskEvents(runtime.store, created.task_id).filter((event) => event.type === "permission_decision");
  assert.equal(storedAuditEvents.length, 2);
  for (const event of storedAuditEvents) {
    assert.equal(JSON.stringify(event).includes("supersecret123"), false, "persisted permission audit events must redact credentials");
  }
});

test("runtime default deny selects reject_once then reject_always and treats uncached tool calls as deny", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "permission-default-deny",
    trace,
    allowedCwdRoots: [workspace],
    permission: { default: "deny", allow: [] }
  })]);
  const runtime = createConductorRuntime({ dataDir, logger: silentLogger });
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });

  const created = await runtime.handlers.acp_create_task(createArgs(workspace));
  assert.equal(created.ok, true);
  await waitFor(() => runtime.store.getTurn(created.turn_id)?.phase === "completed", {
    timeoutMs: 6000,
    description: "permission-default-deny turn completion"
  });

  const firstResponse = responseFor(trace, 811);
  assert.deepEqual(firstResponse.result, { outcome: { outcome: "selected", optionId: "reject-once-d1" } });
  const secondResponse = responseFor(trace, 812);
  assert.deepEqual(secondResponse.result, { outcome: { outcome: "selected", optionId: "reject-always-d2" } });

  await waitFor(() => readTaskEvents(runtime.store, created.task_id).filter((event) => event.type === "permission_decision").length === 2, {
    description: "two default-deny audit events"
  });
  const events = readTaskEvents(runtime.store, created.task_id).filter((event) => event.type === "permission_decision");
  assert.equal(events[0].payload.request_id, 811);
  assert.equal(events[0].payload.policy, "default_deny");
  assert.equal(events[0].payload.reason, "default_deny");
  assert.equal(events[0].payload.matched_rule, null);
  assert.equal(events[0].payload.option.kind, "reject_once");
  assert.equal(events[1].payload.request_id, 812);
  assert.equal(events[1].payload.policy, "default_deny");
  assert.equal(events[1].payload.reason, "cache_miss");
  assert.equal(events[1].payload.matched_rule, null);
  assert.equal(events[1].payload.option.kind, "reject_always");
  assert.equal(runtime.store.getTask(created.task_id).status, "completed");
});

test("pending permission requests receive cancelled on $/cancel_request while other requests continue", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "permission-cancel-pending",
    trace,
    allowedCwdRoots: [workspace],
    permission: {
      default: "deny",
      allow: [{ id: "read-workspace", tool_kinds: ["read"], path_prefixes: [workspace] }]
    }
  })]);
  const runtime = createConductorRuntime({ dataDir, logger: silentLogger });
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });

  const created = await runtime.handlers.acp_create_task(createArgs(workspace));
  assert.equal(created.ok, true);
  await waitFor(() => runtime.store.getTurn(created.turn_id)?.phase === "completed", {
    timeoutMs: 6000,
    description: "permission-cancel-pending turn completion"
  });

  const cancelledResponse = responseFor(trace, 821);
  assert.ok(cancelledResponse, "request 821 must be answered");
  assert.deepEqual(cancelledResponse.result, { outcome: { outcome: "cancelled" } });
  const allowedResponse = responseFor(trace, 822);
  assert.ok(allowedResponse, "request 822 must be answered");
  assert.deepEqual(allowedResponse.result, { outcome: { outcome: "selected", optionId: "allow-once-c2" } });

  await waitFor(() => readTaskEvents(runtime.store, created.task_id).filter((event) => event.type === "permission_decision").length === 2, {
    description: "two cancel-pending audit events"
  });
  const events = readTaskEvents(runtime.store, created.task_id).filter((event) => event.type === "permission_decision");
  const byRequest = new Map(events.map((event) => [event.payload.request_id, event.payload]));
  assert.equal(byRequest.get(821).decision, "cancelled");
  assert.equal(byRequest.get(821).policy, "cancelled");
  assert.equal(byRequest.get(821).reason, "cancel_request");
  assert.equal(byRequest.get(821).matched_rule, null);
  assert.equal(byRequest.get(822).decision, "allowed");
  assert.equal(byRequest.get(822).matched_rule, "read-workspace");
  assert.equal(runtime.store.getTask(created.task_id).status, "completed");
});

test("undeclared client methods return -32601 with one-time events and the turn still completes", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "unsupported-client-requests",
    trace,
    allowedCwdRoots: [workspace],
    permission: { default: "deny", allow: [] }
  })]);
  const runtime = createConductorRuntime({ dataDir, logger: silentLogger });
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });

  const created = await runtime.handlers.acp_create_task(createArgs(workspace));
  assert.equal(created.ok, true, JSON.stringify(created));
  await waitFor(() => runtime.store.getTurn(created.turn_id)?.phase === "completed", {
    timeoutMs: 6000,
    description: "unsupported-client-requests turn completion"
  });
  assert.equal(runtime.store.getTask(created.task_id).status, "completed");

  const init = initializeParams(trace);
  assert.deepEqual(init.clientCapabilities, {});
  await waitFor(
    () => readTrace(trace).filter((message) => !message.method && Object.prototype.hasOwnProperty.call(message, "error")).length === 6,
    { description: "six JSON-RPC error responses" }
  );
  const errorResponses = readTrace(trace).filter((message) => !message.method && Object.prototype.hasOwnProperty.call(message, "error"));
  assert.deepEqual(errorResponses.map((message) => message.id).sort((a, b) => a - b), [901, 902, 903, 904, 905, 906]);
  const expectedMethods = new Map([
    [901, "fs/read_text_file"],
    [902, "fs/write_text_file"],
    [903, "terminal/create"],
    [904, "elicitation/create"],
    [905, "vendor/unknown_method"],
    [906, "fs/read_text_file"]
  ]);
  for (const response of errorResponses) {
    assert.equal(response.error.code, -32601);
    assert.ok(response.error.message.includes(expectedMethods.get(response.id)));
    assert.equal(response.result, undefined);
  }

  await waitFor(
    () => readTaskEvents(runtime.store, created.task_id).filter((event) => event.type === "unsupported_client_request").length === 5,
    { description: "five one-time unsupported request events" }
  );
  const events = readTaskEvents(runtime.store, created.task_id).filter((event) => event.type === "unsupported_client_request");
  assert.deepEqual(events.map((event) => event.payload.method).sort(), [
    "elicitation/create",
    "fs/read_text_file",
    "fs/write_text_file",
    "terminal/create",
    "vendor/unknown_method"
  ]);
  assert.equal(events.filter((event) => event.payload.method === "fs/read_text_file").length, 1);
  const duplicate = events.find((event) => event.payload.method === "fs/read_text_file");
  assert.equal(duplicate.payload.request_id, 901);
  assert.equal(duplicate.turn_id, created.turn_id);
});

test("invalid permission policy fails before any external agent process starts", async (t) => {
  const cases = [
    {
      permission: { default: "allow", allow: [] },
      expectedPath: "$.profiles[0].permission.default"
    },
    {
      permission: { default: "deny", allow: [{ id: "bad-path", tool_kinds: ["read"], path_prefixes: ["relative/path"] }] },
      expectedPath: "$.profiles[0].permission.allow[0].path_prefixes[0]"
    }
  ];
  for (const entry of cases) {
    const { root, workspace, dataDir } = setupRoot();
    const trace = path.join(root, "trace.jsonl");
    writeConfig(dataDir, [makeFakeProfile(workspace, {
      profileId: "fake-acp",
      scenario: "normal",
      trace,
      allowedCwdRoots: [workspace],
      permission: entry.permission
    })]);
    const runtime = createConductorRuntime({ dataDir, logger: silentLogger });
    try {
      const result = await runtime.handlers.acp_create_task(createArgs(workspace));
      assert.equal(result.ok, false);
      assert.equal(result.error.code, "invalid_params");
      assert.equal(result.error.details.reason, "config_invalid");
      assert.ok(result.error.details.errors.some((error) => error.path === entry.expectedPath));
      assert.equal(fs.existsSync(trace), false, "no child process may be spawned");
      assert.equal(runtime.store.listTasksByBunny("item-1", "task-1").length, 0);
    } finally {
      await runtime.close();
      removeTempDir(root);
    }
  }
});

test("adapter.cancel cancels pending permission requests through the session-cancel hook", async (t) => {
  const tempDir = createTempDir("bac-perm-adapter-");
  const trace = path.join(tempDir, "trace.jsonl");
  let adapter = null;
  try {
    const pending = [];
    const hookCalls = [];
    adapter = await connectAcpAgent({
      profile: makeFakeProfile(tempDir, { scenario: "agent-permission-request", trace }),
      cwd: tempDir,
      requestTimeoutMs: 3000,
      onAgentRequest: (method, params, context) => {
        pending.push({ method, params, context });
        return { deferred: true };
      },
      onSessionCancel: (sessionId) => {
        hookCalls.push(sessionId);
        adapter.respondPermission(pending[0].context.requestId, { outcome: "cancelled" });
      }
    });
    const session = await adapter.newSession(tempDir);
    await waitFor(() => pending.length === 1, { description: "deferred permission request" });
    assert.equal(pending[0].method, "session/request_permission");

    adapter.cancel(session.sessionId);
    await waitFor(
      () => readTrace(trace).some((message) => message.method === "session/cancel" && message.params?.sessionId === session.sessionId),
      { description: "session/cancel notification" }
    );
    await waitFor(
      () => readTrace(trace).some((message) => !message.method && message.id === pending[0].context.requestId),
      { description: "cancelled permission response" }
    );
    const response = readTrace(trace).find((message) => !message.method && message.id === pending[0].context.requestId);
    assert.deepEqual(response.result, { outcome: { outcome: "cancelled" } });
    assert.deepEqual(hookCalls, [session.sessionId]);
    await adapter.shutdown();
  } finally {
    if (adapter) {
      try {
        await adapter.shutdown();
      } catch {
        // Best effort teardown.
      }
    }
    removeTempDir(tempDir);
  }
});

test("store.appendEvent allocates monotonic seq, updates task event state, validates input and truncates oversized payloads", async (t) => {
  const dataDir = createTempDir("bac-perm-store-");
  const store = await openStore({
    dataDir,
    logger: silentLogger,
    retention: { max_event_bytes: 512 },
    env: { MINIMAX_DATA_DIR: "C:\\nonexistent-minimax-dir" },
    homedir: path.join(dataDir, "home")
  });
  t.after(async () => {
    await store.close();
    removeTempDir(dataDir);
  });
  const workspace = path.join(dataDir, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  const promptSha = "a".repeat(64);
  const created = await store.createTask({
    bunny_item_id: "item-1",
    bunny_task_id: "task-1",
    agent_profile_id: "fake-acp",
    cwd: workspace,
    idempotency_key: "create-1",
    request_fingerprint: computeRequestFingerprint({
      agent_profile_id: "fake-acp",
      cwd: workspace,
      prompt_sha256: promptSha
    }),
    prompt_sha256: promptSha,
    prompt_bytes: 5,
    prompt_summary: "hello"
  });
  const taskId = created.task.task_id;
  const turnId = created.turn.turn_id;

  const first = await store.appendEvent({
    task_id: taskId,
    turn_id: turnId,
    type: "permission_decision",
    payload: { decision: "denied" }
  });
  assert.equal(first.seq, 1);
  assert.equal(first.turn_id, turnId);
  assert.equal(first.truncated, false);
  assert.equal(first.replay, false);
  assert.equal(first.late, false);
  assert.equal(first.unknown, false);

  const second = await store.appendEvent({
    task_id: taskId,
    turn_id: null,
    type: "permission_decision",
    payload: { data: "x".repeat(2000) }
  });
  assert.equal(second.seq, 2);
  assert.equal(second.truncated, true);
  assert.deepEqual(second.payload, { truncated: true });
  assert.equal(second.turn_id, null);

  const task = store.getTask(taskId);
  assert.equal(task.last_event_seq, 2);
  assert.equal(task.last_event_at, store.getTask(taskId).last_event_at);
  assert.ok(typeof task.last_event_at === "string");
  const events = readTaskEvents(store, taskId);
  assert.deepEqual(events.map((event) => event.seq), [1, 2]);
  assert.deepEqual(events[0].payload, { decision: "denied" });

  await assert.rejects(
    () => store.appendEvent({ task_id: taskId, turn_id: turnId, type: "", payload: {} }),
    (error) => error.code === "store_validation_failed"
  );
  const other = await store.createTask({
    bunny_item_id: "item-2",
    bunny_task_id: "task-2",
    agent_profile_id: "fake-acp",
    cwd: workspace,
    idempotency_key: "create-2",
    request_fingerprint: computeRequestFingerprint({
      agent_profile_id: "fake-acp",
      cwd: workspace,
      prompt_sha256: promptSha
    }),
    prompt_sha256: promptSha,
    prompt_bytes: 5,
    prompt_summary: "hello"
  });
  await assert.rejects(
    () => store.appendEvent({ task_id: taskId, turn_id: other.turn.turn_id, type: "permission_decision", payload: {} }),
    (error) => error.code === "store_validation_failed"
  );
  assert.equal(store.getTask(taskId).last_event_seq, 2);
});

test("runtime redacts agent-controlled optionId, string request_id and unsupported method across the event log", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "permission-secret-fields",
    trace,
    allowedCwdRoots: [workspace],
    envPassthrough: ["AUDIT_CREDENTIAL"],
    env: { AUDIT_NOTE: "audit-note-constant" },
    permission: {
      default: "deny",
      allow: [{ id: "read-workspace", tool_kinds: ["read"], path_prefixes: [workspace] }]
    }
  })]);
  const runtime = createConductorRuntime({ dataDir, env: { ...process.env, AUDIT_CREDENTIAL: "exact-secret-value" }, logger: silentLogger });
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });

  const created = await runtime.handlers.acp_create_task(createArgs(workspace));
  assert.equal(created.ok, true, JSON.stringify(created));
  await waitFor(() => runtime.store.getTurn(created.turn_id)?.phase === "completed", {
    timeoutMs: 6000,
    description: "permission-secret-fields turn completion"
  });

  const rawSecretRequestId = "req-token=promptTokenValue123 exact-secret-value-" + "q".repeat(160);
  const rawSecretOptionId = "token=promptTokenValue123 exact-secret-value-" + "z".repeat(160);
  const response = responseFor(trace, rawSecretRequestId);
  assert.ok(response, "string-id permission response must be written");
  assert.equal(response.result.outcome.outcome, "selected");
  assert.equal(response.result.outcome.optionId, rawSecretOptionId, "protocol response must echo the exact optionId");
  const unsupportedResponse = responseFor(trace, 841);
  assert.ok(unsupportedResponse, "unsupported request must receive a JSON-RPC error");
  assert.equal(unsupportedResponse.error.code, -32601);

  await waitFor(
    () => readTaskEvents(runtime.store, created.task_id).filter((event) => event.type === "permission_decision").length === 1 &&
      readTaskEvents(runtime.store, created.task_id).filter((event) => event.type === "unsupported_client_request").length === 1,
    { description: "permission and unsupported audit events" }
  );
  const events = readTaskEvents(runtime.store, created.task_id);
  const businessToolCall = events.find((event) => event.type === "tool_call" && event.payload?.toolCallId === "call-secret");
  assert.ok(businessToolCall, "business tool_call event must be present");
  assert.equal(businessToolCall.payload.title, "Read token=promptTokenValue123 exact-secret-value");
  const businessMessage = events.find((event) => event.type === "agent_message_chunk");
  assert.ok(businessMessage, "business agent message must be present");
  assert.ok(JSON.stringify(businessMessage.payload).includes(rawSecretOptionId), "business message streams the raw response");
  const auditEvents = events.filter((event) => event.type === "permission_decision" || event.type === "unsupported_client_request");
  assert.equal(auditEvents.length, 2);
  for (const event of auditEvents) {
    const serialized = JSON.stringify(event);
    for (const forbidden of ["promptTokenValue123", "exact-secret-value", rawSecretOptionId, rawSecretRequestId]) {
      assert.ok(!serialized.includes(forbidden), `audit event must not contain ${forbidden.slice(0, 24)}`);
    }
  }
  const storedAuditEvents = readTaskEvents(runtime.store, created.task_id).filter((event) => event.type === "permission_decision" || event.type === "unsupported_client_request");
  assert.equal(storedAuditEvents.length, 2);
  for (const event of storedAuditEvents) {
    const serialized = JSON.stringify(event);
    for (const forbidden of ["promptTokenValue123", "exact-secret-value", rawSecretOptionId, rawSecretRequestId]) {
      assert.ok(!serialized.includes(forbidden), `persisted audit event must not contain ${forbidden.slice(0, 24)}`);
    }
  }
  const permissionEvent = events.find((event) => event.type === "permission_decision");
  assert.equal(permissionEvent.payload.outcome.outcome, "selected");
  assert.equal(permissionEvent.payload.outcome.optionId, permissionEvent.payload.option.option_id);
  assert.ok(Array.from(permissionEvent.payload.outcome.optionId).length <= 129);
  assert.ok(permissionEvent.payload.outcome.optionId.includes("[REDACTED]"));
  assert.ok(Array.from(permissionEvent.payload.request_id).length <= 129);
  assert.ok(permissionEvent.payload.request_id.includes("[REDACTED]"));
  assert.ok(permissionEvent.payload.tool_call.title.includes("[REDACTED]"));
  const unsupportedEvent = events.find((event) => event.type === "unsupported_client_request");
  assert.ok(Array.from(unsupportedEvent.payload.method).length <= 129);
  assert.ok(unsupportedEvent.payload.method.includes("[REDACTED]"));
  assert.equal(unsupportedEvent.payload.request_id, 841);
  assert.ok(!JSON.stringify(permissionEvent).includes("exact-secret-value"));
  assert.ok(!JSON.stringify(unsupportedEvent).includes("exact-secret-value"));
});

test("runtime rejects permission requests for unregistered sessions and keeps the registered session policy working", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "permission-unknown-session",
    trace,
    allowedCwdRoots: [workspace],
    permission: {
      default: "deny",
      allow: [{ id: "read-workspace", tool_kinds: ["read"], path_prefixes: [workspace] }]
    }
  })]);
  const runtime = createConductorRuntime({ dataDir, logger: silentLogger });
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });

  const created = await runtime.handlers.acp_create_task(createArgs(workspace));
  assert.equal(created.ok, true, JSON.stringify(created));
  await waitFor(() => runtime.store.getTurn(created.turn_id)?.phase === "completed", {
    timeoutMs: 6000,
    description: "permission-unknown-session turn completion"
  });

  const unknownSessionResponse = responseFor(trace, 851);
  assert.ok(unknownSessionResponse, "unknown-session permission request must be answered");
  assert.equal(unknownSessionResponse.result, undefined);
  assert.equal(unknownSessionResponse.error.code, -32602);
  const registeredResponse = responseFor(trace, 852);
  assert.ok(registeredResponse, "registered-session permission request must be answered");
  assert.deepEqual(registeredResponse.result, { outcome: { outcome: "selected", optionId: "allow-once-u2" } });

  await waitFor(() => readTaskEvents(runtime.store, created.task_id).filter((event) => event.type === "permission_decision").length === 1, {
    description: "one permission audit event for the registered session"
  });
  const events = readTaskEvents(runtime.store, created.task_id).filter((event) => event.type === "permission_decision");
  assert.equal(events[0].payload.request_id, 852);
  assert.equal(events[0].payload.decision, "allowed");
  assert.equal(events[0].payload.matched_rule, "read-workspace");
});

test("runtime applies config settings max_event_bytes and max_events_per_task on open, create and follow-up", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  const profile = makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "permission-prompt",
    trace,
    allowedCwdRoots: [workspace],
    permission: {
      default: "deny",
      allow: [{ id: "read-workspace", tool_kinds: ["read", "search"], path_prefixes: [workspace] }]
    }
  });
  writeConfig(dataDir, [profile], { max_event_bytes: 512, max_events_per_task: 7 });
  const runtime = createConductorRuntime({ dataDir, logger: silentLogger });
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });

  const opened = await runtime.open();
  assert.equal(opened.getRetentionPolicy().max_event_bytes, 512);
  assert.equal(opened.getRetentionPolicy().max_events_per_task, 7);

  const created = await runtime.handlers.acp_create_task(createArgs(workspace));
  assert.equal(created.ok, true, JSON.stringify(created));
  await waitFor(() => runtime.store.getTurn(created.turn_id)?.phase === "completed", {
    timeoutMs: 6000,
    description: "settings create turn completion"
  });
  assert.equal(fs.existsSync(path.join(dataDir, "store")), false);
  const retentionAfterCreate = runtime.store.getRetentionPolicy();
  assert.equal(retentionAfterCreate.max_event_bytes, 512);
  assert.equal(retentionAfterCreate.max_events_per_task, 7);

  await waitFor(
    () => readTaskEvents(runtime.store, created.task_id).filter((event) => event.type === "permission_decision").length === 2,
    { description: "two truncated permission audit events" }
  );
  const events = readTaskEvents(runtime.store, created.task_id).filter((event) => event.type === "permission_decision");
  for (const event of events) {
    assert.equal(event.truncated, true);
    assert.deepEqual(event.payload, { truncated: true });
  }
  for (const event of readTaskEvents(runtime.store, created.task_id)) {
    assert.ok(Buffer.byteLength(JSON.stringify(event) + "\n", "utf8") <= 512);
  }

  writeConfig(dataDir, [profile], { max_event_bytes: 512, max_events_per_task: 9 });
  const followed = await runtime.handlers.acp_follow_up({
    task_id: created.task_id,
    prompt: [{ type: "text", text: "follow up after settings change" }],
    idempotency_key: "follow-1"
  });
  assert.equal(followed.ok, true, JSON.stringify(followed));
  await waitFor(() => runtime.store.getTurn(followed.turn_id)?.phase === "completed", {
    timeoutMs: 6000,
    description: "settings follow-up turn completion"
  });
  const retentionAfterFollowUp = runtime.store.getRetentionPolicy();
  assert.equal(retentionAfterFollowUp.max_event_bytes, 512);
  assert.equal(retentionAfterFollowUp.max_events_per_task, 9);
  const taskDocument = JSON.parse(fs.readFileSync(runtime.store.paths.taskFile(created.task_id), "utf8"));
  assert.equal(taskDocument.schema_version, 2);
  assert.equal(taskDocument.turns.length, 2);
});

test("runtime rejects out-of-range config settings on open and before creating tasks or spawning agents", async (t) => {
  const cases = [
    { settings: { max_event_bytes: 16 * 1024 * 1024 + 1 }, expectedPath: "$.settings.max_event_bytes" },
    { settings: { max_event_bytes: 511 }, expectedPath: "$.settings.max_event_bytes" },
    { settings: { max_events_per_task: 1000001 }, expectedPath: "$.settings.max_events_per_task" },
    { settings: { max_events_per_task: -1 }, expectedPath: "$.settings.max_events_per_task" }
  ];
  for (const entry of cases) {
    const { root, workspace, dataDir } = setupRoot();
    const trace = path.join(root, "trace.jsonl");
    writeConfig(dataDir, [makeFakeProfile(workspace, {
      profileId: "fake-acp",
      scenario: "normal",
      trace,
      allowedCwdRoots: [workspace]
    })], entry.settings);
    const runtime = createConductorRuntime({ dataDir, logger: silentLogger });
    try {
      await assert.rejects(
        () => runtime.open(),
        (error) => error.code === "invalid_params" &&
          error.details.reason === "config_invalid" &&
          error.details.errors.some((item) => item.path === entry.expectedPath)
      );
      const result = await runtime.handlers.acp_create_task(createArgs(workspace));
      assert.equal(result.ok, false);
      assert.equal(result.error.code, "invalid_params");
      assert.equal(result.error.details.reason, "config_invalid");
      assert.ok(result.error.details.errors.some((item) => item.path === entry.expectedPath));
      assert.equal(fs.existsSync(trace), false, "no child process may be spawned");
      assert.equal(runtime.store.listTasksByBunny("item-1", "task-1").length, 0);
    } finally {
      await runtime.close();
      removeTempDir(root);
    }
  }
});

test("unsupported request events stay once per task per process across follow-ups and reconnect", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "unsupported-requests-each-prompt",
    trace,
    allowedCwdRoots: [workspace],
    permission: { default: "deny", allow: [] }
  })]);
  const runtime1 = createConductorRuntime({ dataDir, logger: silentLogger });
  let runtime2 = null;
  t.after(async () => {
    await runtime1.close();
    if (runtime2) await runtime2.close();
    removeTempDir(root);
  });

  const created = await runtime1.handlers.acp_create_task(createArgs(workspace));
  assert.equal(created.ok, true, JSON.stringify(created));
  await waitFor(() => runtime1.store.getTurn(created.turn_id)?.phase === "completed", {
    timeoutMs: 6000,
    description: "first unsupported-request turn completion"
  });
  await waitFor(
    () => readTaskEvents(runtime1.store, created.task_id).filter((event) => event.type === "unsupported_client_request").length === 1,
    { description: "first unsupported request event" }
  );
  assert.equal(
    readTaskEvents(runtime1.store, created.task_id).filter((event) => event.type === "unsupported_client_request")[0].payload.method,
    "fs/read_text_file"
  );

  const second = await runtime1.handlers.acp_follow_up({
    task_id: created.task_id,
    prompt: [{ type: "text", text: "second turn" }],
    idempotency_key: "follow-1"
  });
  assert.equal(second.ok, true, JSON.stringify(second));
  await waitFor(() => runtime1.store.getTurn(second.turn_id)?.phase === "completed", {
    timeoutMs: 6000,
    description: "second unsupported-request turn completion"
  });
  await sleep(120);
  assert.equal(
    readTaskEvents(runtime1.store, created.task_id).filter((event) => event.type === "unsupported_client_request").length,
    1
  );

  await runtime1.close();
  runtime2 = createConductorRuntime({ dataDir, logger: silentLogger });
  const third = await runtime2.handlers.acp_follow_up({
    task_id: created.task_id,
    prompt: [{ type: "text", text: "third turn after restart" }],
    idempotency_key: "follow-2"
  });
  assert.equal(third.ok, true, JSON.stringify(third));
  await waitFor(() => runtime2.store.getTurn(third.turn_id)?.phase === "completed", {
    timeoutMs: 6000,
    description: "third unsupported-request turn completion"
  });
  await sleep(150);
  // The event buffer resets with the process, so the third turn records its own
  // once-per-task unsupported request event in the restarted runtime.
  const unsupportedEvents = readTaskEvents(runtime2.store, created.task_id).filter((event) => event.type === "unsupported_client_request");
  assert.equal(unsupportedEvents.length, 1);
  assert.equal(unsupportedEvents[0].payload.method, "fs/read_text_file");
  const errorResponses = readTrace(trace).filter((message) =>
    !message.method && message.id === 941 && Object.prototype.hasOwnProperty.call(message, "error"));
  assert.equal(errorResponses.length, 3);
  assert.ok(errorResponses.every((response) => response.error.code === -32601));
});

test("agent exit during a pending permission request disposes it as connection_closed without a response write", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  const trace = path.join(root, "trace.jsonl");
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "permission-then-exit",
    trace,
    allowedCwdRoots: [workspace],
    permission: {
      default: "deny",
      allow: [{ id: "read-workspace", tool_kinds: ["read"], path_prefixes: [workspace] }]
    }
  })]);
  const runtime = createConductorRuntime({ dataDir, logger: silentLogger });
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });

  const created = await runtime.handlers.acp_create_task(createArgs(workspace));
  assert.equal(created.ok, true, JSON.stringify(created));
  await waitFor(() => runtime.store.getTurn(created.turn_id)?.phase === "unknown", {
    timeoutMs: 6000,
    description: "permission-then-exit turn convergence to unknown"
  });
  assert.equal(runtime.store.getTask(created.task_id).status, "unknown");

  await waitFor(
    () => readTaskEvents(runtime.store, created.task_id).filter((event) => event.type === "permission_decision").length === 1,
    { timeoutMs: 3000, description: "connection_closed permission audit event" }
  );
  const events = readTaskEvents(runtime.store, created.task_id).filter((event) => event.type === "permission_decision");
  const payload = events[0].payload;
  assert.equal(payload.decision, "cancelled");
  assert.equal(payload.policy, "cancelled");
  assert.equal(payload.reason, "connection_closed");
  assert.equal(payload.matched_rule, null);
  assert.equal(payload.delivered, false);
  assert.deepEqual(payload.outcome, { outcome: "cancelled" });
  const response = responseFor(trace, 861);
  assert.equal(response, undefined, "no permission response may be written for the exited agent");
});

test("on-request execute permission suspends in PermissionCoordinator, resumes on approval and completes the turn", async (t) => {
  const tempDir = createTempDir("bac-perm-onrequest-int-");
  const trace = path.join(tempDir, "trace.jsonl");
  const activeTimers = new Set();
  const coordinator = new PermissionCoordinator({
    setTimeout: (fn, ms) => {
      const handle = setTimeout(fn, ms);
      activeTimers.add(handle);
      return handle;
    },
    clearTimeout: (handle) => {
      activeTimers.delete(handle);
      clearTimeout(handle);
    }
  });
  const states = [];
  const controller = new PermissionController({
    profile: {},
    taskId: "ct_on_request",
    cwd: tempDir,
    permissionMode: "on-request",
    coordinator,
    onPermissionStateChange: (state, snapshot) => states.push({ state, snapshot }),
    beforeRespond: () => Promise.resolve()
  });
  let adapter = null;
  try {
    adapter = await connectAcpAgent({
      profile: makeFakeProfile(tempDir, { scenario: "permission-prompt", trace }),
      cwd: tempDir,
      requestTimeoutMs: 5000,
      onAgentRequest: (method, params, context) => controller.handleAgentRequest(method, params, context),
      onSessionUpdate: (sessionId, update, meta) => controller.observeSessionUpdate(sessionId, update, meta)
    });
    const session = await adapter.newSession(tempDir);
    const updates = [];
    session.onUpdate((event) => updates.push(event.update));
    const promptPromise = adapter.prompt(session.sessionId, [{ type: "text", text: "run build" }]);

    await waitFor(() => states.some((entry) => entry.state === "waiting_permission"), {
      timeoutMs: 5000,
      description: "waiting_permission coordinator callback"
    });
    const waiting = states.find((entry) => entry.state === "waiting_permission");
    assert.equal(waiting.snapshot.kind, "execute");
    assert.equal(waiting.snapshot.tool_call_id, "call-2");
    assert.match(waiting.snapshot.title, /^Run build/);
    assert.ok(waiting.snapshot.locations.some((location) => location.endsWith("build")));
    assert.deepEqual(waiting.snapshot.available_decisions, [
      { option_id: "allow-always-2", kind: "allow_always", name: "Always allow" }
    ]);
    const pending = coordinator.listPending("ct_on_request");
    assert.equal(pending.length, 1);
    assert.equal(pending[0].request_id, waiting.snapshot.request_id);
    assert.equal(pending[0].tool_call_id, "call-2");
    assert.equal(activeTimers.size, 1);

    const outcome = coordinator.respond({
      taskId: "ct_on_request",
      requestId: pending[0].request_id,
      decision: "allow_always"
    });
    assert.deepEqual(outcome, { outcome: "selected", optionId: "allow-always-2" });

    const result = await promptPromise;
    assert.deepEqual(result, { stop_reason: "end_turn" });
    assert.deepEqual(responseFor(trace, 801).result, { outcome: { outcome: "selected", optionId: "allow-once-1" } });
    assert.deepEqual(responseFor(trace, 802).result, { outcome: { outcome: "selected", optionId: "allow-always-2" } });
    const outputText = updates
      .filter((update) => update.sessionUpdate === "agent_message_chunk")
      .map((update) => update.content?.text ?? "")
      .join("");
    assert.match(outputText, /permissions handled/);
    assert.ok(outputText.includes("allow-always-2"));
    assert.deepEqual(coordinator.listPending("ct_on_request"), []);
    assert.equal(controller.pendingCount, 0);
    assert.equal(activeTimers.size, 0);
    assert.equal(states[0].state, "waiting_permission");
    assert.equal(states[states.length - 1].state, "running");
    await adapter.shutdown();
  } finally {
    if (adapter) {
      try {
        await adapter.shutdown();
      } catch {
        // Best effort teardown.
      }
    }
    removeTempDir(tempDir);
  }
});

test("cancelTaskRequests releases a suspended on-request promise immediately and clears its timer", async (t) => {
  const tempDir = createTempDir("bac-perm-onrequest-cancel-");
  const trace = path.join(tempDir, "trace.jsonl");
  const activeTimers = new Set();
  const clearedTimers = [];
  const coordinator = new PermissionCoordinator({
    setTimeout: (fn, ms) => {
      const handle = setTimeout(fn, ms);
      activeTimers.add(handle);
      return handle;
    },
    clearTimeout: (handle) => {
      if (activeTimers.delete(handle)) clearedTimers.push(handle);
      clearTimeout(handle);
    }
  });
  const states = [];
  const controller = new PermissionController({
    profile: {},
    taskId: "ct_on_request_cancel",
    cwd: tempDir,
    permissionMode: "on-request",
    coordinator,
    onPermissionStateChange: (state, snapshot) => states.push({ state, snapshot }),
    beforeRespond: () => Promise.resolve()
  });
  let adapter = null;
  try {
    adapter = await connectAcpAgent({
      profile: makeFakeProfile(tempDir, { scenario: "permission-prompt", trace }),
      cwd: tempDir,
      requestTimeoutMs: 5000,
      onAgentRequest: (method, params, context) => controller.handleAgentRequest(method, params, context),
      onSessionUpdate: (sessionId, update, meta) => controller.observeSessionUpdate(sessionId, update, meta)
    });
    const session = await adapter.newSession(tempDir);
    const updates = [];
    session.onUpdate((event) => updates.push(event.update));
    const promptPromise = adapter.prompt(session.sessionId, [{ type: "text", text: "run build" }]);

    await waitFor(() => coordinator.listPending("ct_on_request_cancel").length === 1, {
      timeoutMs: 5000,
      description: "pending execute permission request"
    });
    assert.equal(activeTimers.size, 1);
    assert.deepEqual(coordinator.listPending("ct_on_request_cancel").map((entry) => entry.kind), ["execute"]);

    assert.equal(coordinator.cancelTaskRequests("ct_on_request_cancel"), 1);
    assert.equal(activeTimers.size, 0);
    assert.equal(clearedTimers.length, 1);
    assert.deepEqual(coordinator.listPending("ct_on_request_cancel"), []);

    const result = await promptPromise;
    assert.deepEqual(result, { stop_reason: "end_turn" });
    assert.deepEqual(responseFor(trace, 801).result, { outcome: { outcome: "selected", optionId: "allow-once-1" } });
    assert.deepEqual(responseFor(trace, 802).result, { outcome: { outcome: "cancelled" } });
    const outputText = updates
      .filter((update) => update.sessionUpdate === "agent_message_chunk")
      .map((update) => update.content?.text ?? "")
      .join("");
    assert.match(outputText, /permissions handled/);
    assert.ok(outputText.includes("cancelled"));
    assert.equal(controller.pendingCount, 0);
    assert.equal(states.some((entry) => entry.state === "waiting_permission"), true);
    await adapter.shutdown();
  } finally {
    if (adapter) {
      try {
        await adapter.shutdown();
      } catch {
        // Best effort teardown.
      }
    }
    removeTempDir(tempDir);
  }
});
