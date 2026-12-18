import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { PermissionPolicy, PermissionController, cancelledDecision } from "../src/permissions.mjs";
import { createTempDir, removeTempDir } from "./fixtures/acp-test-helpers.mjs";

const allowOnce = (optionId = "allow-once") => ({ optionId, name: "Allow once", kind: "allow_once" });
const rejectOnce = (optionId = "reject-once") => ({ optionId, name: "Reject once", kind: "reject_once" });
const rejectAlways = (optionId = "reject-always") => ({ optionId, name: "Reject always", kind: "reject_always" });
const allowAlways = (optionId = "allow-always") => ({ optionId, name: "Allow always", kind: "allow_always" });

function toolCall(kind, locations = []) {
  return {
    kind,
    locations: locations.map((locationPath) => ({ path: locationPath }))
  };
}

function cached(kind, locations = []) {
  return {
    kind,
    locations: [...locations],
    locationsValid: true
  };
}

test("default deny picks reject_once then reject_always and never allow_always", (t) => {
  const root = createTempDir("bac-perm-policy-");
  t.after(() => removeTempDir(root));
  const inside = path.join(root, "workspace", "notes.txt");
  const policy = new PermissionPolicy({ default: "deny", allow: [] }, { platform: process.platform });
  const req = toolCall("read", [inside]);
  const cache = cached("read", [inside]);

  const first = policy.evaluate({
    cachedToolCall: cache,
    requestToolCall: req,
    options: [allowAlways("a-always"), allowOnce("a-once"), rejectOnce("r-once"), rejectAlways("r-always")]
  });
  assert.equal(first.decision, "denied");
  assert.equal(first.policy, "default_deny");
  assert.equal(first.reason, "default_deny");
  assert.equal(first.matched_rule, null);
  assert.deepEqual(first.outcome, { outcome: "selected", optionId: "r-once" });
  assert.equal(first.option.kind, "reject_once");

  const second = policy.evaluate({
    cachedToolCall: cache,
    requestToolCall: req,
    options: [allowAlways("a-always"), rejectAlways("r-always")]
  });
  assert.equal(second.decision, "denied");
  assert.deepEqual(second.outcome, { outcome: "selected", optionId: "r-always" });
  assert.equal(second.option.kind, "reject_always");

  const third = policy.evaluate({
    cachedToolCall: cache,
    requestToolCall: req,
    options: [allowAlways("a-always"), allowOnce("a-once")]
  });
  assert.equal(third.decision, "denied");
  assert.deepEqual(third.outcome, { outcome: "cancelled" });
  assert.equal(third.option, null);
});

test("allowlist matches tool kinds and canonical path prefixes with AND semantics", (t) => {
  const root = createTempDir("bac-perm-policy-");
  t.after(() => removeTempDir(root));
  const workspace = path.join(root, "workspace");
  const inside = path.join(workspace, "src", "a.txt");
  const sibling = path.join(root, "workspace-evil", "a.txt");
  const policy = new PermissionPolicy({
    default: "deny",
    allow: [{ id: "read-workspace", tool_kinds: ["read", "search"], path_prefixes: [workspace] }]
  }, { platform: process.platform, realpathSync: (value) => value });
  const options = [allowAlways("always-1"), allowOnce("once-1"), allowOnce("once-2"), rejectOnce("reject-1")];

  const allowed = policy.evaluate({
    cachedToolCall: cached("read", [inside]),
    requestToolCall: toolCall("read", [inside]),
    options
  });
  assert.equal(allowed.decision, "allowed");
  assert.equal(allowed.policy, "allowlist");
  assert.equal(allowed.reason, "allowlist_match");
  assert.equal(allowed.matched_rule, "read-workspace");
  assert.deepEqual(allowed.outcome, { outcome: "selected", optionId: "once-1" });
  assert.equal(allowed.option.kind, "allow_once");

  const wrongKind = policy.evaluate({
    cachedToolCall: cached("execute", [inside]),
    requestToolCall: toolCall("execute", [inside]),
    options
  });
  assert.equal(wrongKind.decision, "denied");
  assert.equal(wrongKind.reason, "default_deny");

  const missingLocations = policy.evaluate({
    cachedToolCall: cached("read", []),
    requestToolCall: { kind: "read", locations: [] },
    options
  });
  assert.equal(missingLocations.decision, "denied");

  const partlyOutside = policy.evaluate({
    cachedToolCall: cached("read", [inside]),
    requestToolCall: toolCall("read", [inside, sibling]),
    options
  });
  assert.equal(partlyOutside.decision, "denied");
  assert.equal(partlyOutside.reason, "default_deny");

  const outsideOnly = policy.evaluate({
    cachedToolCall: cached("read", [sibling]),
    requestToolCall: toolCall("read", [sibling]),
    options
  });
  assert.equal(outsideOnly.decision, "denied");
  assert.equal(outsideOnly.reason, "default_deny");

  const relativeLocation = policy.evaluate({
    cachedToolCall: cached("read", ["relative/path.txt"]),
    requestToolCall: { kind: "read", locations: [] },
    options
  });
  assert.equal(relativeLocation.decision, "denied");

  const malformedLocation = policy.evaluate({
    cachedToolCall: cached("read", [inside]),
    requestToolCall: { kind: "read", locations: [{ path: inside }, { path: "" }] },
    options
  });
  assert.equal(malformedLocation.decision, "denied");
});

test("permission requests without a cached toolCall are fail-closed and never auto-select allow_always", (t) => {
  const root = createTempDir("bac-perm-policy-");
  t.after(() => removeTempDir(root));
  const workspace = path.join(root, "workspace");
  const inside = path.join(workspace, "a.txt");
  const policy = new PermissionPolicy({
    default: "deny",
    allow: [{ tool_kinds: ["read"], path_prefixes: [workspace] }]
  }, { platform: process.platform, realpathSync: (value) => value });

  const cacheMiss = policy.evaluate({
    cachedToolCall: null,
    requestToolCall: toolCall("read", [inside]),
    options: [allowOnce("once-1")]
  });
  assert.equal(cacheMiss.decision, "denied");
  assert.equal(cacheMiss.reason, "cache_miss");
  assert.equal(cacheMiss.matched_rule, null);
  assert.deepEqual(cacheMiss.outcome, { outcome: "cancelled" });

  const cachedEntry = cached("read", [inside]);
  const onlyAlways = policy.evaluate({
    cachedToolCall: cachedEntry,
    requestToolCall: toolCall("read", [inside]),
    options: [allowAlways("always-1"), rejectOnce("reject-1")]
  });
  assert.equal(onlyAlways.decision, "denied");
  assert.equal(onlyAlways.policy, "allowlist");
  assert.equal(onlyAlways.reason, "no_allow_once_option");
  assert.equal(onlyAlways.matched_rule, "allow[0]");
  assert.deepEqual(onlyAlways.outcome, { outcome: "selected", optionId: "reject-1" });

  const onlyAlwaysNoReject = policy.evaluate({
    cachedToolCall: cachedEntry,
    requestToolCall: toolCall("read", [inside]),
    options: [allowAlways("always-1")]
  });
  assert.equal(onlyAlwaysNoReject.decision, "denied");
  assert.deepEqual(onlyAlwaysNoReject.outcome, { outcome: "cancelled" });
});

test("single-dimension rules, first-match wins, and title/name are not matching inputs", (t) => {
  const root = createTempDir("bac-perm-policy-");
  t.after(() => removeTempDir(root));
  const workspace = path.join(root, "workspace");
  const inside = path.join(workspace, "a.txt");
  const firstMatch = new PermissionPolicy({
    default: "deny",
    allow: [
      { tool_kinds: ["search"] },
      { id: "read-rule", tool_kinds: ["read"], path_prefixes: [workspace] }
    ]
  }, { platform: process.platform, realpathSync: (value) => value });
  const search = firstMatch.evaluate({
    cachedToolCall: cached("search", []),
    requestToolCall: { kind: "search", locations: [] },
    options: [allowOnce("once-s")]
  });
  assert.equal(search.decision, "allowed");
  assert.equal(search.matched_rule, "allow[0]");

  const read = firstMatch.evaluate({
    cachedToolCall: cached("read", [inside]),
    requestToolCall: toolCall("read", [inside]),
    options: [allowOnce("once-r")]
  });
  assert.equal(read.matched_rule, "read-rule");

  const titleOnly = firstMatch.evaluate({
    cachedToolCall: { kind: "execute", title: "read file", locations: [inside], locationsValid: true },
    requestToolCall: { kind: null, title: "read file", locations: [] },
    options: [allowOnce("once-t")]
  });
  assert.equal(titleOnly.decision, "denied");

  const pathOnly = new PermissionPolicy({
    default: "deny",
    allow: [{ id: "workspace-only", path_prefixes: [workspace] }]
  }, { platform: process.platform, realpathSync: (value) => value }).evaluate({
    cachedToolCall: cached("execute", [inside]),
    requestToolCall: { kind: "execute", locations: [] },
    options: [allowOnce("once-p")]
  });
  assert.equal(pathOnly.decision, "allowed");
  assert.equal(pathOnly.matched_rule, "workspace-only");
});

test("symlink resolution and platform case sensitivity decide path containment", (t) => {
  const root = createTempDir("bac-perm-policy-");
  t.after(() => removeTempDir(root));
  const realWorkspace = path.join(root, "real-workspace");
  const linkWorkspace = path.join(root, "link-workspace");
  const realpathSync = (target) => {
    const resolved = path.resolve(target);
    if (resolved === linkWorkspace || resolved === realWorkspace) return realWorkspace;
    if (resolved.startsWith(linkWorkspace + path.sep)) {
      return path.join(realWorkspace, resolved.slice(linkWorkspace.length + 1));
    }
    if (resolved.startsWith(realWorkspace + path.sep)) return resolved;
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  };
  const policy = new PermissionPolicy({
    default: "deny",
    allow: [{ id: "link-rule", tool_kinds: ["read"], path_prefixes: [linkWorkspace] }]
  }, { platform: process.platform, realpathSync });
  const viaReal = path.join(realWorkspace, "nested", "file.txt");
  const viaLink = path.join(linkWorkspace, "nested", "file.txt");
  const allowedViaReal = policy.evaluate({
    cachedToolCall: cached("read", [viaReal]),
    requestToolCall: toolCall("read", [viaReal]),
    options: [allowOnce()]
  });
  assert.equal(allowedViaReal.decision, "allowed");
  const allowedViaLink = policy.evaluate({
    cachedToolCall: cached("read", [viaLink]),
    requestToolCall: toolCall("read", [viaLink]),
    options: [allowOnce()]
  });
  assert.equal(allowedViaLink.decision, "allowed");
  const outside = path.join(root, "outside", "file.txt");
  const deniedOutside = policy.evaluate({
    cachedToolCall: cached("read", [outside]),
    requestToolCall: toolCall("read", [outside]),
    options: [allowOnce()]
  });
  assert.equal(deniedOutside.decision, "denied");

  const identity = (value) => value;
  const mixedCasePrefix = path.join(root, "Workspace").toUpperCase();
  const mixedCaseLocation = path.join(root, "Workspace", "file.txt").toLowerCase();
  const insensitivePlatform = process.platform === "win32" ? "win32" : "darwin";
  const sensitivePlatform = process.platform === "win32" ? "linux" : "linux";
  const makePolicy = (platform) => new PermissionPolicy({
    default: "deny",
    allow: [{ id: "case-rule", tool_kinds: ["read"], path_prefixes: [mixedCasePrefix] }]
  }, { platform, realpathSync: identity });
  assert.equal(makePolicy(insensitivePlatform).evaluate({
    cachedToolCall: cached("read", [mixedCaseLocation]),
    requestToolCall: { kind: "read", locations: [] },
    options: [allowOnce()]
  }).decision, "allowed");
  assert.equal(makePolicy(sensitivePlatform).evaluate({
    cachedToolCall: cached("read", [mixedCaseLocation]),
    requestToolCall: { kind: "read", locations: [] },
    options: [allowOnce()]
  }).decision, "denied");
});

test("PermissionController rejects invalid permission configuration before use", () => {
  assert.throws(
    () => new PermissionController({ profile: { permission: { default: "allow", allow: [] } }, taskId: "ct_test" }),
    (error) => error.code === "invalid_params" && error.details.reason === "config_invalid" &&
      error.details.errors.some((entry) => entry.path === "$.permission.default")
  );
  assert.throws(
    () => new PermissionController({ profile: { permission: { default: "deny", allow: [{}] } }, taskId: "ct_test" }),
    (error) => error.code === "invalid_params" &&
      error.details.errors.some((entry) => entry.path === "$.permission.allow[0]")
  );
  assert.throws(
    () => new PermissionPolicy({ default: "deny", allow: [{ tool_kinds: ["bogus"] }] }),
    (error) => error.code === "invalid_params" &&
      error.details.errors.some((entry) => entry.path === "$.permission.allow[0].tool_kinds[0]")
  );
});

function makeContext(requestId) {
  const outcomes = [];
  return {
    context: {
      requestId,
      respondResult: (result) => outcomes.push(result),
      respondError: () => {}
    },
    outcomes
  };
}

function permissionParams(sessionId, toolCallId, { kind = "read", title = null, locations = [], options = null } = {}) {
  const toolCall = { toolCallId };
  if (kind !== null) toolCall.kind = kind;
  if (title !== null) toolCall.title = title;
  if (locations.length > 0) toolCall.locations = locations.map((locationPath) => ({ path: locationPath }));
  return {
    sessionId,
    toolCall,
    options: options ?? [allowOnce("allow-once-1"), rejectOnce("reject-once-1")]
  };
}

test("PermissionController audits decisions with redacted summaries and task/turn context", async (t) => {
  const root = createTempDir("bac-perm-ctrl-");
  t.after(() => removeTempDir(root));
  const workspace = path.join(root, "workspace");
  const inside = path.join(workspace, "secret-file.txt");
  const events = [];
  const reportIssue = [];
  const controller = new PermissionController({
    profile: { permission: { default: "deny", allow: [{ id: "read-ws", tool_kinds: ["read"], path_prefixes: [workspace] }] } },
    taskId: "ct_task-1",
    secrets: ["exact-secret-value"],
    now: () => "2026-12-19T00:00:00.000Z",
    resolveTurnId: () => "trn_turn-1",
    auditSink: async (event) => { events.push(event); },
    reportIssue: (...args) => reportIssue.push(args),
    realpathSync: (value) => value,
    beforeRespond: () => Promise.resolve()
  });
  controller.observeSessionUpdate("sess-1", {
    sessionUpdate: "tool_call",
    toolCallId: "call-1",
    kind: "read",
    title: "Read file token=promptTokenValue123 exact-secret-value",
    locations: [{ path: inside }]
  });
  const first = makeContext(701);
  const result = await controller.handleAgentRequest("session/request_permission", permissionParams("sess-1", "call-1", {
    kind: "edit",
    title: "Edit token=promptTokenValue123 exact-secret-value\nwith newline",
    locations: [inside],
    options: [allowAlways("always-1"), allowOnce("allow-once-1"), rejectOnce("reject-once-1")]
  }), first.context);
  assert.equal(result.deferred, true);
  assert.deepEqual(first.outcomes, [{ outcome: { outcome: "selected", optionId: "reject-once-1" } }]);
  assert.equal(events.length, 1);
  const event = events[0];
  assert.equal(event.type, "permission_decision");
  assert.equal(event.task_id, "ct_task-1");
  assert.equal(event.turn_id, "trn_turn-1");
  assert.equal(event.payload.task_id, "ct_task-1");
  assert.equal(event.payload.turn_id, "trn_turn-1");
  assert.equal(event.payload.request_id, 701);
  assert.equal(event.payload.tool_call.tool_call_id, "call-1");
  assert.equal(event.payload.tool_call.kind, "edit");
  assert.ok(!event.payload.tool_call.title.includes("promptTokenValue123"));
  assert.ok(!event.payload.tool_call.title.includes("exact-secret-value"));
  assert.ok(event.payload.tool_call.title.includes("[REDACTED]"));
  assert.deepEqual(event.payload.tool_call.locations, [inside]);
  assert.equal(event.payload.policy, "default_deny");
  assert.equal(event.payload.matched_rule, null);
  assert.equal(event.payload.decision, "denied");
  assert.equal(event.payload.reason, "default_deny");
  assert.deepEqual(event.payload.outcome, { outcome: "selected", optionId: "reject-once-1" });
  assert.deepEqual(event.payload.option, { option_id: "reject-once-1", kind: "reject_once" });
  assert.equal(event.payload.delivered, true);
  assert.equal(event.payload.decided_at, "2026-12-19T00:00:00.000Z");

  controller.observeSessionUpdate("sess-1", {
    sessionUpdate: "tool_call_update",
    toolCallId: "call-1",
    kind: "read",
    title: "Read file",
    locations: [{ path: inside }]
  });
  const second = makeContext(702);
  await controller.handleAgentRequest("session/request_permission", permissionParams("sess-1", "call-1", {
    kind: "read",
    title: "Read file",
    locations: [inside]
  }), second.context);
  assert.deepEqual(second.outcomes, [{ outcome: { outcome: "selected", optionId: "allow-once-1" } }]);
  assert.equal(events.length, 2);
  assert.equal(events[1].payload.policy, "allowlist");
  assert.equal(events[1].payload.matched_rule, "read-ws");
  assert.equal(events[1].payload.decision, "allowed");

  // Cache miss stays denied even when the request itself claims an allowlisted kind and location.
  const third = makeContext(703);
  await controller.handleAgentRequest("session/request_permission", permissionParams("sess-1", "unknown-call", {
    kind: "read",
    locations: [inside],
    options: [allowOnce("allow-once-3")]
  }), third.context);
  assert.deepEqual(third.outcomes, [{ outcome: { outcome: "cancelled" } }]);
  assert.equal(events[2].payload.reason, "cache_miss");
  assert.equal(events[2].payload.policy, "default_deny");
  assert.equal(reportIssue.length, 0);
});

test("concurrent permission requests are answered independently and all pending are cancelled together", async (t) => {
  const root = createTempDir("bac-perm-ctrl-");
  t.after(() => removeTempDir(root));
  const workspace = path.join(root, "workspace");
  const inside = path.join(workspace, "a.txt");
  const events = [];
  let releaseGate;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  const controller = new PermissionController({
    profile: { permission: { default: "deny", allow: [{ id: "read-ws", tool_kinds: ["read"], path_prefixes: [workspace] }] } },
    taskId: "ct_task-2",
    resolveTurnId: () => "trn_turn-2",
    auditSink: async (event) => { events.push(event); },
    realpathSync: (value) => value,
    beforeRespond: () => gate
  });
  controller.observeSessionUpdate("sess-2", { sessionUpdate: "tool_call", toolCallId: "call-a", kind: "read", locations: [{ path: inside }] });
  controller.observeSessionUpdate("sess-2", { sessionUpdate: "tool_call", toolCallId: "call-b", kind: "read", locations: [{ path: inside }] });
  controller.observeSessionUpdate("sess-2", { sessionUpdate: "tool_call", toolCallId: "call-c", kind: "edit", locations: [{ path: inside }] });

  const a = makeContext(801);
  const b = makeContext(802);
  const c = makeContext(803);
  const pa = controller.handleAgentRequest("session/request_permission", permissionParams("sess-2", "call-a"), a.context);
  const pb = controller.handleAgentRequest("session/request_permission", permissionParams("sess-2", "call-b"), b.context);
  const pc = controller.handleAgentRequest("session/request_permission", permissionParams("sess-2", "call-c", { kind: "edit" }), c.context);
  assert.equal(controller.pendingCount, 3);

  // Cancel while requests are pending: every pending request receives cancelled before any policy decision runs.
  const cancelled = controller.cancelSessionPermissions("sess-2", "session_cancel");
  assert.equal(cancelled, 3);
  assert.equal(controller.pendingCount, 0);
  for (const entry of [a, b, c]) {
    assert.deepEqual(entry.outcomes, [{ outcome: { outcome: "cancelled" } }]);
  }
  releaseGate();
  await Promise.all([pa, pb, pc]);
  assert.equal(events.length, 3);
  for (const event of events) {
    assert.equal(event.payload.decision, "cancelled");
    assert.equal(event.payload.policy, "cancelled");
    assert.equal(event.payload.reason, "session_cancel");
    assert.deepEqual(event.payload.outcome, { outcome: "cancelled" });
  }

  // New requests in a cancelling session are fail-closed until the next turn begins.
  const fresh = new PermissionController({
    profile: { permission: { default: "deny", allow: [{ id: "read-ws", tool_kinds: ["read"], path_prefixes: [workspace] }] } },
    taskId: "ct_task-3",
    auditSink: async (event) => { events.push(event); },
    realpathSync: (value) => value,
    beforeRespond: () => Promise.resolve()
  });
  fresh.observeSessionUpdate("sess-3", { sessionUpdate: "tool_call", toolCallId: "call-x", kind: "read", locations: [{ path: inside }] });
  fresh.cancelSessionPermissions("sess-3", "session_cancel");
  const afterCancel = makeContext(804);
  await fresh.handleAgentRequest("session/request_permission", permissionParams("sess-3", "call-x"), afterCancel.context);
  assert.deepEqual(afterCancel.outcomes, [{ outcome: { outcome: "cancelled" } }]);
  assert.equal(events[3].payload.reason, "session_cancelling");

  fresh.beginTurn("sess-3");
  const nextTurn = makeContext(805);
  await fresh.handleAgentRequest("session/request_permission", permissionParams("sess-3", "call-x"), nextTurn.context);
  assert.deepEqual(nextTurn.outcomes, [{ outcome: { outcome: "selected", optionId: "allow-once-1" } }]);
  assert.equal(events[4].payload.matched_rule, "read-ws");
});

test("cancelPendingByRequestId cancels only the targeted pending request", async (t) => {
  const root = createTempDir("bac-perm-ctrl-");
  t.after(() => removeTempDir(root));
  const workspace = path.join(root, "workspace");
  const inside = path.join(workspace, "a.txt");
  let releaseGate;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  const events = [];
  const controller = new PermissionController({
    profile: { permission: { default: "deny", allow: [{ id: "read-ws", tool_kinds: ["read"], path_prefixes: [workspace] }] } },
    taskId: "ct_task-4",
    auditSink: async (event) => { events.push(event); },
    realpathSync: (value) => value,
    beforeRespond: () => gate
  });
  controller.observeSessionUpdate("sess-4", { sessionUpdate: "tool_call", toolCallId: "call-1", kind: "read", locations: [{ path: inside }] });
  controller.observeSessionUpdate("sess-4", { sessionUpdate: "tool_call", toolCallId: "call-2", kind: "read", locations: [{ path: inside }] });
  const first = makeContext(901);
  const second = makeContext(902);
  const p1 = controller.handleAgentRequest("session/request_permission", permissionParams("sess-4", "call-1"), first.context);
  const p2 = controller.handleAgentRequest("session/request_permission", permissionParams("sess-4", "call-2"), second.context);
  assert.equal(controller.cancelPendingByRequestId(901, "cancel_request"), true);
  assert.equal(controller.cancelPendingByRequestId(999, "cancel_request"), false);
  assert.deepEqual(first.outcomes, [{ outcome: { outcome: "cancelled" } }]);
  assert.equal(second.outcomes.length, 0);
  releaseGate();
  await Promise.all([p1, p2]);
  assert.deepEqual(second.outcomes, [{ outcome: { outcome: "selected", optionId: "allow-once-1" } }]);
  assert.equal(events.length, 2);
  const byRequest = new Map(events.map((event) => [event.payload.request_id, event.payload]));
  assert.equal(byRequest.get(901).decision, "cancelled");
  assert.equal(byRequest.get(901).reason, "cancel_request");
  assert.equal(byRequest.get(902).decision, "allowed");
});

test("unsupported methods get -32601 with one-time events, and malformed permission params get -32602", async () => {
  const events = [];
  const issues = [];
  const controller = new PermissionController({
    profile: { permission: { default: "deny", allow: [] } },
    taskId: "ct_task-5",
    resolveTurnId: () => "trn_turn-5",
    auditSink: async (event) => { events.push(event); },
    reportIssue: (type, detail, options) => issues.push({ type, detail, options }),
    beforeRespond: () => Promise.resolve()
  });
  const ctx = makeContext(1);
  for (const method of ["fs/read_text_file", "fs/read_text_file", "fs/write_text_file", "terminal/create", "elicitation/create", "vendor/unknown"]) {
    const response = await controller.handleAgentRequest(method, { sessionId: "sess-5" }, ctx.context);
    assert.equal(response.error.code, -32601);
    assert.ok(response.error.message.includes(method));
  }
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(events.length, 5);
  assert.deepEqual(events.map((event) => event.payload.method), [
    "fs/read_text_file",
    "fs/write_text_file",
    "terminal/create",
    "elicitation/create",
    "vendor/unknown"
  ]);
  assert.ok(events.every((event) => event.type === "unsupported_client_request"));
  assert.ok(events.every((event) => event.task_id === "ct_task-5" && event.turn_id === "trn_turn-5"));
  assert.equal(issues.filter((issue) => issue.type === "unsupported_request").length, 6);

  const before = events.length;
  for (const bad of [null, {}, { sessionId: "sess-5", toolCall: "x", options: [] }, { sessionId: "sess-5", toolCall: {}, options: "x" }]) {
    const response = await controller.handleAgentRequest("session/request_permission", bad, ctx.context);
    assert.equal(response.error.code, -32602);
  }
  assert.equal(events.length, before);
  assert.equal(issues.filter((issue) => issue.type === "invalid_permission_request").length, 4);
  assert.equal(ctx.outcomes.length, 0);
});

test("dispose cancels pending permission requests", async () => {
  const events = [];
  let releaseGate;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  const controller = new PermissionController({
    profile: { permission: { default: "deny", allow: [] } },
    taskId: "ct_task-6",
    auditSink: async (event) => { events.push(event); },
    beforeRespond: () => gate
  });
  const ctx = makeContext(42);
  const pending = controller.handleAgentRequest("session/request_permission", permissionParams("sess-6", "call-1"), ctx.context);
  controller.dispose();
  assert.deepEqual(ctx.outcomes, [{ outcome: { outcome: "cancelled" } }]);
  releaseGate();
  await pending;
  assert.equal(events.length, 1);
  assert.equal(events[0].payload.reason, "connection_closed");
  assert.equal(cancelledDecision("x").outcome.outcome, "cancelled");
});
