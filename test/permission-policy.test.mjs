import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_PERMISSION_MODE,
  PermissionController,
  PermissionCoordinator,
  PermissionPolicy,
  VALID_PERMISSION_MODES,
  cancelledDecision,
  isLocationInsideCwd
} from "../src/permissions.mjs";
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

function makePosixVirtualFs({ dirs = [], files = [], links = {} } = {}) {
  const dirSet = new Set(["/"]);
  const addParents = (target) => {
    let current = path.posix.dirname(target);
    for (;;) {
      dirSet.add(current);
      if (current === "/") break;
      current = path.posix.dirname(current);
    }
  };
  for (const directory of dirs) {
    dirSet.add(directory);
    addParents(directory);
  }
  for (const file of files) addParents(file);
  for (const link of Object.keys(links)) addParents(link);
  const fileSet = new Set(files);
  const linkMap = new Map(Object.entries(links));
  const enoent = () => Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  return {
    lstatSync(candidate) {
      const normalized = path.posix.normalize(candidate);
      if (linkMap.has(normalized)) return { isSymbolicLink: () => true, isDirectory: () => false };
      if (fileSet.has(normalized)) return { isSymbolicLink: () => false, isDirectory: () => false };
      if (dirSet.has(normalized)) return { isSymbolicLink: () => false, isDirectory: () => true };
      throw enoent();
    },
    readlinkSync(candidate) {
      const normalized = path.posix.normalize(candidate);
      if (linkMap.has(normalized)) return linkMap.get(normalized);
      throw Object.assign(new Error("EINVAL"), { code: "EINVAL" });
    }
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
  }, { platform: process.platform });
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
  }, { platform: process.platform });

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
  }, { platform: process.platform });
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
  }, { platform: process.platform }).evaluate({
    cachedToolCall: cached("execute", [inside]),
    requestToolCall: { kind: "execute", locations: [] },
    options: [allowOnce("once-p")]
  });
  assert.equal(pathOnly.decision, "allowed");
  assert.equal(pathOnly.matched_rule, "workspace-only");
});

test("component-wise path resolution denies symlink plus .. escapes and dangling symlinks", () => {
  const vfs = makePosixVirtualFs({
    dirs: ["/workspace", "/workspace/subdir", "/outside", "/outside/dir"],
    files: ["/outside/secret.txt", "/outside/dir/secret.txt"],
    links: {
      "/workspace/link": "../outside/dir",
      "/workspace/dangling": "../outside/created.txt",
      "/workspace/inside-link": "./subdir",
      "/workspace/dangling-inside": "./missing.txt"
    }
  });
  const policy = new PermissionPolicy({
    default: "deny",
    allow: [{ id: "read-ws", tool_kinds: ["read"], path_prefixes: ["/workspace"] }]
  }, { platform: "linux", lstatSync: vfs.lstatSync, readlinkSync: vfs.readlinkSync });
  const evaluateLocation = (location) => policy.evaluate({
    cachedToolCall: { kind: "read", locations: [location], locationsValid: true },
    requestToolCall: { kind: "read", locations: [] },
    options: [allowOnce()]
  });

  // Real POSIX resolution of workspace/link/../secret.txt lands in /outside/secret.txt, not /workspace/secret.txt.
  const escapeViaDotDot = evaluateLocation("/workspace/link/../secret.txt");
  assert.equal(escapeViaDotDot.decision, "denied");
  assert.equal(escapeViaDotDot.reason, "default_deny");

  const escapeViaLink = evaluateLocation("/workspace/link/secret.txt");
  assert.equal(escapeViaLink.decision, "denied");

  const danglingOutside = evaluateLocation("/workspace/dangling");
  assert.equal(danglingOutside.decision, "denied");
  assert.equal(danglingOutside.reason, "default_deny");

  const danglingInside = evaluateLocation("/workspace/dangling-inside");
  assert.equal(danglingInside.decision, "denied");

  const missingAfterDotDot = evaluateLocation("/workspace/newdir/../inside.txt");
  assert.equal(missingAfterDotDot.decision, "denied");

  const insideThroughSymlink = evaluateLocation("/workspace/inside-link/newfile.txt");
  assert.equal(insideThroughSymlink.decision, "allowed");
  assert.equal(insideThroughSymlink.matched_rule, "read-ws");

  const prefixThroughSymlink = new PermissionPolicy({
    default: "deny",
    allow: [{ id: "link-prefix", tool_kinds: ["read"], path_prefixes: ["/workspace/link"] }]
  }, { platform: "linux", lstatSync: vfs.lstatSync, readlinkSync: vfs.readlinkSync });
  const evaluatePrefixLocation = (location) => prefixThroughSymlink.evaluate({
    cachedToolCall: { kind: "read", locations: [location], locationsValid: true },
    requestToolCall: { kind: "read", locations: [] },
    options: [allowOnce()]
  });
  assert.equal(evaluatePrefixLocation("/outside/dir/secret.txt").decision, "allowed");
  assert.equal(evaluatePrefixLocation("/workspace/link/../secret.txt").decision, "denied");

  const danglingPrefix = new PermissionPolicy({
    default: "deny",
    allow: [{ id: "dangling-prefix", tool_kinds: ["read"], path_prefixes: ["/workspace/dangling"] }]
  }, { platform: "linux", lstatSync: vfs.lstatSync, readlinkSync: vfs.readlinkSync });
  assert.equal(danglingPrefix.rules[0].usable, false);
  assert.equal(danglingPrefix.evaluate({
    cachedToolCall: { kind: "read", locations: ["/outside/created.txt"], locationsValid: true },
    requestToolCall: { kind: "read", locations: [] },
    options: [allowOnce()]
  }).decision, "denied");
});

test("platform case sensitivity decides path containment", () => {
  const directoryStats = { isSymbolicLink: () => false, isDirectory: () => true };
  const fsOps = {
    lstatSync: () => directoryStats,
    readlinkSync: () => {
      throw Object.assign(new Error("EINVAL"), { code: "EINVAL" });
    }
  };
  const makePolicy = (platform) => new PermissionPolicy({
    default: "deny",
    allow: [{ id: "case-rule", tool_kinds: ["read"], path_prefixes: ["/Users/Work"] }]
  }, { platform, ...fsOps });
  const evaluateLocation = (policy, location) => policy.evaluate({
    cachedToolCall: { kind: "read", locations: [location], locationsValid: true },
    requestToolCall: { kind: "read", locations: [] },
    options: [allowOnce()]
  });
  assert.equal(evaluateLocation(makePolicy("darwin"), "/users/work/a.txt").decision, "allowed");
  assert.equal(evaluateLocation(makePolicy("linux"), "/users/work/a.txt").decision, "denied");
  assert.equal(evaluateLocation(makePolicy("win32"), "/users/work/a.txt").decision, "allowed");
});

test("POSIX real filesystem: symlink plus .. and dangling symlink cannot escape path_prefixes", {
  skip: process.platform === "win32" && "requires POSIX symlink semantics"
}, (t) => {
  const root = createTempDir("bac-perm-posix-");
  t.after(() => removeTempDir(root));
  const workspace = path.join(root, "workspace");
  const outside = path.join(root, "outside");
  const outsideDir = path.join(outside, "dir");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(outside, "secret.txt"), "OUTSIDE", "utf8");
  fs.writeFileSync(path.join(outsideDir, "secret.txt"), "OUTSIDE", "utf8");
  fs.writeFileSync(path.join(workspace, "inside.txt"), "INSIDE", "utf8");
  fs.symlinkSync("../outside/dir", path.join(workspace, "link"));
  fs.symlinkSync("../outside/created.txt", path.join(workspace, "dangling"));

  const policy = new PermissionPolicy({
    default: "deny",
    allow: [{ id: "read-ws", tool_kinds: ["read"], path_prefixes: [workspace] }]
  }, { platform: process.platform });
  const evaluateLocation = (location) => policy.evaluate({
    cachedToolCall: { kind: "read", locations: [location], locationsValid: true },
    requestToolCall: { kind: "read", locations: [] },
    options: [allowOnce()]
  });

  const dotDotLocation = workspace + "/link/../secret.txt";
  assert.equal(fs.readFileSync(dotDotLocation, "utf8"), "OUTSIDE");
  assert.equal(evaluateLocation(dotDotLocation).decision, "denied");
  assert.equal(evaluateLocation(path.join(workspace, "link", "secret.txt")).decision, "denied");
  assert.equal(evaluateLocation(path.join(workspace, "dangling")).decision, "denied");
  assert.equal(evaluateLocation(path.join(workspace, "inside.txt")).decision, "allowed");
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

test("audit events redact and bound optionId, outcome, string request_id and unsupported method", async () => {
  const root = createTempDir("bac-perm-audit-");
  const workspace = path.join(root, "workspace");
  try {
    const inside = path.join(workspace, "a.txt");
    const events = [];
    const controller = new PermissionController({
      profile: { permission: { default: "deny", allow: [{ id: "read-ws", tool_kinds: ["read"], path_prefixes: [workspace] }] } },
      taskId: "ct_task-audit",
      secrets: ["exact-secret-value"],
      resolveTurnId: () => "trn_turn-audit",
      auditSink: async (event) => { events.push(event); },
      beforeRespond: () => Promise.resolve()
    });
    controller.observeSessionUpdate("sess-a", { sessionUpdate: "tool_call", toolCallId: "call-secret", kind: "read", locations: [{ path: inside }] });
    const rawOptionId = "token=promptTokenValue123 exact-secret-value-" + "z".repeat(200);
    const rawRequestId = "req-token=promptTokenValue123 exact-secret-value-" + "q".repeat(200);
    const ctx = makeContext(rawRequestId);
    await controller.handleAgentRequest("session/request_permission", {
      sessionId: "sess-a",
      toolCall: { toolCallId: "call-secret", kind: "read", title: "Read token=promptTokenValue123 exact-secret-value" },
      options: [{ optionId: rawOptionId, name: "Allow once", kind: "allow_once" }]
    }, ctx.context);
    assert.equal(ctx.outcomes.length, 1);
    assert.equal(ctx.outcomes[0].outcome.outcome, "selected");
    assert.equal(ctx.outcomes[0].outcome.optionId, rawOptionId, "protocol response keeps the original optionId");
    assert.equal(events.length, 1);
    const payload = events[0].payload;
    assert.equal(payload.decision, "allowed");
    assert.equal(payload.outcome.outcome, "selected");
    assert.equal(payload.outcome.optionId, payload.option.option_id);
    assert.ok(Array.from(payload.outcome.optionId).length <= 129);
    assert.ok(payload.outcome.optionId.includes("[REDACTED]"));
    assert.ok(Array.from(payload.request_id).length <= 129);
    assert.ok(payload.request_id.includes("[REDACTED]"));

    const rawMethod = "fs/read_text_file?token=promptTokenValue123&exact-secret-value=" + "m".repeat(200);
    const methodCtx = makeContext(rawRequestId);
    const response = await controller.handleAgentRequest(rawMethod, {}, methodCtx.context);
    assert.equal(response.error.code, -32601);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    const unsupported = events.find((event) => event.type === "unsupported_client_request");
    assert.ok(unsupported, "unsupported request event must be recorded");
    assert.ok(Array.from(unsupported.payload.method).length <= 129);
    assert.ok(unsupported.payload.method.includes("[REDACTED]"));
    assert.ok(Array.from(unsupported.payload.request_id).length <= 129);
    assert.ok(unsupported.payload.request_id.includes("[REDACTED]"));

    const serialized = JSON.stringify(events);
    assert.ok(!serialized.includes("promptTokenValue123"), "serialized audit events must not leak token value");
    assert.ok(!serialized.includes("exact-secret-value"), "serialized audit events must not leak exact secret");
    assert.ok(!serialized.includes("m".repeat(150)), "method must be truncated");
    assert.ok(!serialized.includes("q".repeat(150)), "request_id must be truncated");
  } finally {
    removeTempDir(root);
  }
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
    beforeRespond: () => Promise.resolve()
  });
  fresh.observeSessionUpdate("sess-3", { sessionUpdate: "tool_call", toolCallId: "call-x", kind: "read", locations: [{ path: inside }] });
  fresh.cancelSessionPermissions("sess-3", "session_cancel");
  const afterCancel = makeContext(804);
  await fresh.handleAgentRequest("session/request_permission", permissionParams("sess-3", "call-x"), afterCancel.context);
  assert.deepEqual(afterCancel.outcomes, [{ outcome: { outcome: "cancelled" } }]);
  assert.equal(events[3].payload.reason, "session_cancelling");

  fresh.beginTurn("sess-3");
  // The next turn starts with an empty tool-call cache: an old turn toolCallId alone no longer matches.
  const staleTurn = makeContext(805);
  await fresh.handleAgentRequest("session/request_permission", permissionParams("sess-3", "call-x"), staleTurn.context);
  assert.deepEqual(staleTurn.outcomes, [{ outcome: { outcome: "selected", optionId: "reject-once-1" } }]);
  assert.equal(events[4].payload.reason, "cache_miss");
  assert.equal(events[4].payload.decision, "denied");

  fresh.observeSessionUpdate("sess-3", { sessionUpdate: "tool_call", toolCallId: "call-x", kind: "read", locations: [{ path: inside }] });
  const nextTurn = makeContext(806);
  await fresh.handleAgentRequest("session/request_permission", permissionParams("sess-3", "call-x"), nextTurn.context);
  assert.deepEqual(nextTurn.outcomes, [{ outcome: { outcome: "selected", optionId: "allow-once-1" } }]);
  assert.equal(events[5].payload.matched_rule, "read-ws");
});

test("cache keys are collision-free and permission requests must target registered sessions", async (t) => {
  const root = createTempDir("bac-perm-keys-");
  t.after(() => removeTempDir(root));
  const workspace = path.join(root, "workspace");
  const inside = path.join(workspace, "a.txt");
  const events = [];
  const issues = [];
  const knownSessions = new Set(["sess\u0000x"]);
  const controller = new PermissionController({
    profile: { permission: { default: "deny", allow: [{ id: "read-ws", tool_kinds: ["read"], path_prefixes: [workspace] }] } },
    taskId: "ct_task-keys",
    auditSink: async (event) => { events.push(event); },
    reportIssue: (type, detail) => issues.push({ type, detail }),
    isKnownSession: (sessionId) => knownSessions.has(sessionId),
    beforeRespond: () => Promise.resolve()
  });
  controller.observeSessionUpdate("sess\u0000x", { sessionUpdate: "tool_call", toolCallId: "call-4", kind: "read", locations: [{ path: inside }] });
  const colliding = makeContext(901);
  const collisionResponse = await controller.handleAgentRequest(
    "session/request_permission",
    permissionParams("sess", "x\u0000call-4"),
    colliding.context
  );
  assert.equal(collisionResponse.error.code, -32602);
  assert.equal(colliding.outcomes.length, 0);
  assert.equal(events.length, 0);
  assert.equal(issues.filter((issue) => issue.type === "unknown_session_permission_request").length, 1);

  const unknown = makeContext(902);
  const unknownResponse = await controller.handleAgentRequest(
    "session/request_permission",
    permissionParams("ghost-session", "call-4"),
    unknown.context
  );
  assert.equal(unknownResponse.error.code, -32602);
  assert.equal(unknown.outcomes.length, 0);
  assert.equal(issues.filter((issue) => issue.type === "unknown_session_permission_request").length, 2);

  // Both sessions are registered: the NUL tuple must still miss the other session's cache instead of colliding.
  const permissive = new PermissionController({
    profile: { permission: { default: "deny", allow: [{ id: "read-ws", tool_kinds: ["read"], path_prefixes: [workspace] }] } },
    taskId: "ct_task-keys-2",
    auditSink: async (event) => { events.push(event); },
    isKnownSession: () => true,
    beforeRespond: () => Promise.resolve()
  });
  permissive.observeSessionUpdate("sess\u0000x", { sessionUpdate: "tool_call", toolCallId: "call-4", kind: "read", locations: [{ path: inside }] });
  const otherSession = makeContext(903);
  await permissive.handleAgentRequest("session/request_permission", permissionParams("sess", "x\u0000call-4"), otherSession.context);
  assert.deepEqual(otherSession.outcomes, [{ outcome: { outcome: "selected", optionId: "reject-once-1" } }]);
  assert.equal(events[0].payload.reason, "cache_miss");
});

test("replay updates are ignored and beginTurn clears per-session tool-call cache", async (t) => {
  const root = createTempDir("bac-perm-replay-");
  t.after(() => removeTempDir(root));
  const workspace = path.join(root, "workspace");
  const inside = path.join(workspace, "a.txt");
  const events = [];
  const controller = new PermissionController({
    profile: { permission: { default: "deny", allow: [{ id: "read-ws", tool_kinds: ["read"], path_prefixes: [workspace] }] } },
    taskId: "ct_task-replay",
    auditSink: async (event) => { events.push(event); },
    beforeRespond: () => Promise.resolve()
  });
  controller.observeSessionUpdate("sess-r", {
    sessionUpdate: "tool_call",
    toolCallId: "call-replay",
    kind: "read",
    locations: [{ path: inside }]
  }, { replay: true });
  const replayed = makeContext(911);
  await controller.handleAgentRequest("session/request_permission", permissionParams("sess-r", "call-replay"), replayed.context);
  assert.deepEqual(replayed.outcomes, [{ outcome: { outcome: "selected", optionId: "reject-once-1" } }]);
  assert.equal(events[0].payload.reason, "cache_miss");

  controller.observeSessionUpdate("sess-r", {
    sessionUpdate: "tool_call",
    toolCallId: "call-3",
    kind: "read",
    locations: [{ path: inside }]
  });
  const firstTurn = makeContext(912);
  await controller.handleAgentRequest("session/request_permission", permissionParams("sess-r", "call-3"), firstTurn.context);
  assert.deepEqual(firstTurn.outcomes, [{ outcome: { outcome: "selected", optionId: "allow-once-1" } }]);

  controller.cancelSessionPermissions("sess-r", "session_cancel");
  controller.beginTurn("sess-r");
  const nextTurnStale = makeContext(913);
  await controller.handleAgentRequest("session/request_permission", permissionParams("sess-r", "call-3", { kind: "read", locations: [] }), nextTurnStale.context);
  assert.deepEqual(nextTurnStale.outcomes, [{ outcome: { outcome: "selected", optionId: "reject-once-1" } }]);
  assert.equal(events[2].payload.reason, "cache_miss");

  controller.observeSessionUpdate("sess-r", {
    sessionUpdate: "tool_call",
    toolCallId: "call-3",
    kind: "read",
    locations: [{ path: inside }]
  });
  const nextTurnFresh = makeContext(914);
  await controller.handleAgentRequest("session/request_permission", permissionParams("sess-r", "call-3", { kind: "read", locations: [] }), nextTurnFresh.context);
  assert.deepEqual(nextTurnFresh.outcomes, [{ outcome: { outcome: "selected", optionId: "allow-once-1" } }]);
  assert.equal(events[3].payload.matched_rule, "read-ws");
});

test("non-array locations fail closed in cache updates, requests and policy evaluation", async (t) => {
  const root = createTempDir("bac-perm-loc-");
  t.after(() => removeTempDir(root));
  const workspace = path.join(root, "workspace");
  const inside = path.join(workspace, "a.txt");
  const outside = path.join(root, "outside.txt");
  const policy = new PermissionPolicy({
    default: "deny",
    allow: [{ id: "read-ws", tool_kinds: ["read"], path_prefixes: [workspace] }]
  }, { platform: process.platform });
  const options = [allowOnce("allow-once-1"), rejectOnce("reject-once-1")];
  assert.equal(policy.evaluate({
    cachedToolCall: cached("read", [inside]),
    requestToolCall: { kind: "read", locations: { path: outside } },
    options
  }).decision, "denied");
  assert.equal(policy.evaluate({
    cachedToolCall: { kind: "read", locations: { path: inside }, locationsValid: true },
    requestToolCall: { kind: "read", locations: [] },
    options
  }).decision, "denied");

  const events = [];
  const controller = new PermissionController({
    profile: { permission: { default: "deny", allow: [{ id: "read-ws", tool_kinds: ["read"], path_prefixes: [workspace] }] } },
    taskId: "ct_task-loc",
    auditSink: async (event) => { events.push(event); },
    beforeRespond: () => Promise.resolve()
  });
  controller.observeSessionUpdate("sess-l", {
    sessionUpdate: "tool_call",
    toolCallId: "call-l1",
    kind: "read",
    locations: [{ path: inside }]
  });
  controller.observeSessionUpdate("sess-l", {
    sessionUpdate: "tool_call_update",
    toolCallId: "call-l1",
    locations: { path: outside }
  });
  const cachePoisoned = makeContext(921);
  await controller.handleAgentRequest("session/request_permission", {
    sessionId: "sess-l",
    toolCall: { toolCallId: "call-l1", kind: "read" },
    options
  }, cachePoisoned.context);
  assert.deepEqual(cachePoisoned.outcomes, [{ outcome: { outcome: "selected", optionId: "reject-once-1" } }]);
  assert.equal(events[0].payload.decision, "denied");

  controller.observeSessionUpdate("sess-l", {
    sessionUpdate: "tool_call",
    toolCallId: "call-l2",
    kind: "read",
    locations: [{ path: inside }]
  });
  const requestNonArray = makeContext(922);
  await controller.handleAgentRequest("session/request_permission", {
    sessionId: "sess-l",
    toolCall: { toolCallId: "call-l2", kind: "read", locations: { path: inside } },
    options
  }, requestNonArray.context);
  assert.deepEqual(requestNonArray.outcomes, [{ outcome: { outcome: "selected", optionId: "reject-once-1" } }]);
  assert.equal(events[1].payload.decision, "denied");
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
  assert.equal(ctx.outcomes.length, 0);
  releaseGate();
  await pending;
  assert.equal(events.length, 1);
  assert.equal(events[0].payload.reason, "connection_closed");
  assert.equal(events[0].payload.delivered, false);
  assert.equal(cancelledDecision("x").outcome.outcome, "cancelled");
});

test("explicit invalid toolCall.kind in requests and tool_call_update fails closed", async (t) => {
  const root = createTempDir("bac-perm-kind-");
  t.after(() => removeTempDir(root));
  const workspace = path.join(root, "workspace");
  const inside = path.join(workspace, "a.txt");
  const events = [];
  const controller = new PermissionController({
    profile: { permission: { default: "deny", allow: [{ id: "read-ws", tool_kinds: ["read"], path_prefixes: [workspace] }] } },
    taskId: "ct_task-kind",
    auditSink: async (event) => { events.push(event); },
    beforeRespond: () => Promise.resolve()
  });
  controller.observeSessionUpdate("sess-kind", {
    sessionUpdate: "tool_call",
    toolCallId: "call-read",
    kind: "read",
    locations: [{ path: inside }]
  });
  let nextRequestId = 1100;
  const request = async (toolCall) => {
    const ctx = makeContext(nextRequestId);
    nextRequestId += 1;
    await controller.handleAgentRequest("session/request_permission", {
      sessionId: "sess-kind",
      toolCall,
      options: [allowOnce("allow-once-k"), rejectOnce("reject-once-k")]
    }, ctx.context);
    const event = events.find((entry) => entry.payload.request_id === ctx.context.requestId);
    return { ctx, event };
  };

  const invalidKinds = [123, "", "k".repeat(65), null];
  for (const kind of invalidKinds) {
    const { ctx, event } = await request({ toolCallId: "call-read", kind, locations: [{ path: inside }] });
    assert.deepEqual(ctx.outcomes, [{ outcome: { outcome: "selected", optionId: "reject-once-k" } }]);
    assert.equal(event.payload.decision, "denied");
    assert.equal(event.payload.reason, "invalid_kind");
    assert.equal(event.payload.policy, "default_deny");
    assert.equal(event.payload.matched_rule, null);
    assert.equal(event.payload.tool_call.kind, null);
  }

  const explicitExecute = await request({ toolCallId: "call-read", kind: "execute", locations: [{ path: inside }] });
  assert.equal(explicitExecute.event.payload.decision, "denied");
  assert.equal(explicitExecute.event.payload.reason, "default_deny");

  const absentKind = await request({ toolCallId: "call-read", locations: [{ path: inside }] });
  assert.deepEqual(absentKind.ctx.outcomes, [{ outcome: { outcome: "selected", optionId: "allow-once-k" } }]);
  assert.equal(absentKind.event.payload.matched_rule, "read-ws");

  for (const [index, kind] of invalidKinds.entries()) {
    const toolCallId = `call-update-${index}`;
    controller.observeSessionUpdate("sess-kind", {
      sessionUpdate: "tool_call",
      toolCallId,
      kind: "read",
      locations: [{ path: inside }]
    });
    controller.observeSessionUpdate("sess-kind", {
      sessionUpdate: "tool_call_update",
      toolCallId,
      kind
    });
    const { ctx, event } = await request({ toolCallId });
    assert.deepEqual(ctx.outcomes, [{ outcome: { outcome: "selected", optionId: "reject-once-k" } }]);
    assert.equal(event.payload.decision, "denied");
    assert.equal(event.payload.reason, "invalid_kind");
    assert.equal(event.payload.tool_call.kind, null);
  }

  controller.observeSessionUpdate("sess-kind", {
    sessionUpdate: "tool_call",
    toolCallId: "call-update-valid-execute",
    kind: "read",
    locations: [{ path: inside }]
  });
  controller.observeSessionUpdate("sess-kind", {
    sessionUpdate: "tool_call_update",
    toolCallId: "call-update-valid-execute",
    kind: "execute"
  });
  const updatedExecute = await request({ toolCallId: "call-update-valid-execute" });
  assert.equal(updatedExecute.event.payload.decision, "denied");
  assert.equal(updatedExecute.event.payload.reason, "default_deny");

  controller.observeSessionUpdate("sess-kind", {
    sessionUpdate: "tool_call",
    toolCallId: "call-update-valid-read",
    kind: "read",
    locations: [{ path: inside }]
  });
  controller.observeSessionUpdate("sess-kind", {
    sessionUpdate: "tool_call_update",
    toolCallId: "call-update-valid-read",
    kind: "read"
  });
  const updatedRead = await request({ toolCallId: "call-update-valid-read" });
  assert.deepEqual(updatedRead.ctx.outcomes, [{ outcome: { outcome: "selected", optionId: "allow-once-k" } }]);
  assert.equal(updatedRead.event.payload.matched_rule, "read-ws");

  const policy = new PermissionPolicy({
    default: "deny",
    allow: [{ id: "read-ws", tool_kinds: ["read"], path_prefixes: [workspace] }]
  }, { platform: process.platform });
  const cachedInvalid = policy.evaluate({
    cachedToolCall: { kind: "read", kindValid: false, locations: [inside], locationsValid: true },
    requestToolCall: { kind: "read", locations: [] },
    options: [allowOnce()]
  });
  assert.equal(cachedInvalid.decision, "denied");
  assert.equal(cachedInvalid.reason, "invalid_kind");
});

test("unsupported request events are deduplicated across controller instances using persisted lookup", async () => {
  const events = [];
  const hasRecordedUnsupported = async (method) =>
    events.some((event) => event.type === "unsupported_client_request" && event.payload.method === method);
  const makeController = () => new PermissionController({
    profile: { permission: { default: "deny", allow: [] } },
    taskId: "ct_task-dedupe",
    resolveTurnId: () => "trn_turn-dedupe",
    auditSink: async (event) => { events.push(event); },
    hasRecordedUnsupported,
    beforeRespond: () => Promise.resolve()
  });
  const flush = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  };

  const first = makeController();
  await first.handleAgentRequest("fs/read_text_file", {}, makeContext(1).context);
  await flush();
  assert.equal(events.length, 1);
  assert.equal(events[0].payload.method, "fs/read_text_file");

  const second = makeController();
  await second.handleAgentRequest("fs/read_text_file", {}, makeContext(2).context);
  await flush();
  assert.equal(events.length, 1);

  const third = makeController();
  await third.handleAgentRequest("terminal/create", {}, makeContext(3).context);
  await flush();
  assert.equal(events.length, 2);
  assert.deepEqual(events.map((event) => event.payload.method), ["fs/read_text_file", "terminal/create"]);

  await third.handleAgentRequest("terminal/create", {}, makeContext(4).context);
  await flush();
  assert.equal(events.length, 2);
});

test("dispose and closed transports suppress permission writes and permission_response_failed diagnostics", async () => {
  let releaseA;
  const gateA = new Promise((resolve) => { releaseA = resolve; });
  const eventsA = [];
  const issuesA = [];
  let attemptsA = 0;
  const controllerA = new PermissionController({
    profile: { permission: { default: "deny", allow: [] } },
    taskId: "ct_closed-a",
    auditSink: async (event) => { eventsA.push(event); },
    reportIssue: (type, detail) => issuesA.push({ type, detail }),
    beforeRespond: () => gateA
  });
  const ctxA = {
    requestId: 77,
    respondResult: () => {
      attemptsA += 1;
      throw new Error("transport closed");
    },
    respondError: () => {}
  };
  const pendingA = controllerA.handleAgentRequest("session/request_permission", permissionParams("sess-a", "call-a"), ctxA);
  controllerA.dispose();
  releaseA();
  await pendingA;
  assert.equal(attemptsA, 0);
  assert.equal(issuesA.length, 0);
  assert.equal(eventsA.length, 1);
  assert.equal(eventsA[0].payload.decision, "cancelled");
  assert.equal(eventsA[0].payload.policy, "cancelled");
  assert.equal(eventsA[0].payload.reason, "connection_closed");
  assert.equal(eventsA[0].payload.delivered, false);
  assert.deepEqual(eventsA[0].payload.outcome, { outcome: "cancelled" });

  let releaseB;
  const gateB = new Promise((resolve) => { releaseB = resolve; });
  const eventsB = [];
  const issuesB = [];
  let attemptsB = 0;
  const controllerB = new PermissionController({
    profile: { permission: { default: "deny", allow: [] } },
    taskId: "ct_closed-b",
    auditSink: async (event) => { eventsB.push(event); },
    reportIssue: (type, detail) => issuesB.push({ type, detail }),
    beforeRespond: () => gateB
  });
  const ctxB = {
    requestId: 78,
    respondResult: () => {
      attemptsB += 1;
      const error = new Error("transport closed");
      error.code = "process_exited";
      error.details = { reason: "connection_closed" };
      throw error;
    },
    respondError: () => {}
  };
  const pendingB = controllerB.handleAgentRequest("session/request_permission", permissionParams("sess-b", "call-b"), ctxB);
  controllerB.cancelSessionPermissions("sess-b", "session_cancel");
  releaseB();
  await pendingB;
  assert.equal(attemptsB, 1);
  assert.equal(issuesB.filter((issue) => issue.type === "permission_response_failed").length, 0);
  assert.equal(eventsB.length, 1);
  assert.equal(eventsB[0].payload.decision, "cancelled");
  assert.equal(eventsB[0].payload.reason, "session_cancel");
  assert.equal(eventsB[0].payload.delivered, false);

  const eventsC = [];
  const issuesC = [];
  let attemptsC = 0;
  const controllerC = new PermissionController({
    profile: { permission: { default: "deny", allow: [] } },
    taskId: "ct_closed-c",
    auditSink: async (event) => { eventsC.push(event); },
    reportIssue: (type, detail) => issuesC.push({ type, detail }),
    isConnectionAlive: () => false,
    beforeRespond: () => Promise.resolve()
  });
  const ctxC = {
    requestId: 79,
    respondResult: () => { attemptsC += 1; },
    respondError: () => {}
  };
  await controllerC.handleAgentRequest("session/request_permission", permissionParams("sess-c", "call-c"), ctxC);
  assert.equal(attemptsC, 0);
  assert.equal(issuesC.length, 0);
  assert.equal(eventsC.length, 1);
  assert.equal(eventsC[0].payload.decision, "cancelled");
  assert.equal(eventsC[0].payload.reason, "connection_closed");
  assert.equal(eventsC[0].payload.delivered, false);
});

test("PermissionController keeps the tool-call cache at 512 LRU entries", async (t) => {
  const root = createTempDir("bac-perm-lru-");
  t.after(() => removeTempDir(root));
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  const inside = path.join(workspace, "notes.txt");
  fs.writeFileSync(inside, "hello");
  const controller = new PermissionController({
    profile: { permission: { default: "deny", allow: [{ id: "read-ws", tool_kinds: ["read"], path_prefixes: [workspace] }] } },
    taskId: "ct_task-lru",
    auditSink: async () => {},
    beforeRespond: () => Promise.resolve()
  });
  for (let index = 0; index < 512; index += 1) {
    controller.observeSessionUpdate("sess-lru", {
      sessionUpdate: "tool_call",
      toolCallId: `call-${index}`,
      kind: "read",
      locations: [{ path: inside }]
    });
  }
  controller.observeSessionUpdate("sess-lru", {
    sessionUpdate: "tool_call_update",
    toolCallId: "call-0",
    status: "completed"
  });
  controller.observeSessionUpdate("sess-lru", {
    sessionUpdate: "tool_call",
    toolCallId: "call-512",
    kind: "read",
    locations: [{ path: inside }]
  });
  const recent = makeContext(951);
  await controller.handleAgentRequest("session/request_permission", permissionParams("sess-lru", "call-0"), recent.context);
  assert.deepEqual(recent.outcomes, [{ outcome: { outcome: "selected", optionId: "allow-once-1" } }]);
  const evicted = makeContext(952);
  await controller.handleAgentRequest("session/request_permission", permissionParams("sess-lru", "call-1"), evicted.context);
  assert.deepEqual(evicted.outcomes, [{ outcome: { outcome: "selected", optionId: "reject-once-1" } }]);
  const newest = makeContext(953);
  await controller.handleAgentRequest("session/request_permission", permissionParams("sess-lru", "call-512"), newest.context);
  assert.deepEqual(newest.outcomes, [{ outcome: { outcome: "selected", optionId: "allow-once-1" } }]);
});

function makeTimerHarness() {
  let nextId = 1;
  const timers = new Map();
  const cleared = [];
  return {
    setTimeout(fn, ms) {
      const id = nextId;
      nextId += 1;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
      cleared.push(id);
    },
    fireAll() {
      for (const [id, timer] of [...timers]) {
        timers.delete(id);
        timer.fn();
      }
    },
    activeCount() {
      return timers.size;
    },
    cleared
  };
}

test("permission modes expose the four modes and default to workspace-write", (t) => {
  const root = createTempDir("bac-perm-modes-");
  t.after(() => removeTempDir(root));
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  assert.deepEqual([...VALID_PERMISSION_MODES].sort(), ["full-auto", "on-request", "readonly", "workspace-write"]);
  assert.equal(DEFAULT_PERMISSION_MODE, "workspace-write");

  const defaultPolicy = new PermissionPolicy({}, { cwd: workspace, platform: process.platform });
  assert.equal(defaultPolicy.mode, "workspace-write");
  const controller = new PermissionController({
    profile: {},
    taskId: "ct_default_mode",
    cwd: workspace,
    beforeRespond: () => Promise.resolve()
  });
  assert.equal(controller.permissionMode, "workspace-write");
  assert.throws(
    () => new PermissionPolicy("unsupported-mode", { cwd: workspace }),
    (error) => error.code === "invalid_params" && error.details.reason === "config_invalid"
  );
  assert.throws(
    () => new PermissionController({ profile: {}, permissionMode: "unsupported-mode", cwd: workspace }),
    (error) => error.code === "invalid_params" && error.details.reason === "config_invalid"
  );

  const newFile = path.join(workspace, "src", "new-file.mjs");
  const allowed = defaultPolicy.evaluate({
    cachedToolCall: null,
    requestToolCall: { kind: "edit", locations: [{ path: newFile }] },
    options: [allowOnce("allow-new"), rejectOnce("reject-new")]
  });
  assert.equal(allowed.decision, "allowed");
  assert.deepEqual(allowed.outcome, { outcome: "selected", optionId: "allow-new" });
  assert.equal(allowed.policy, "workspace-write");
});

test("readonly mode allows only read-only kinds and never upgrades automatic rejects", (t) => {
  const root = createTempDir("bac-perm-readonly-");
  t.after(() => removeTempDir(root));
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  const inside = path.join(workspace, "a.txt");
  const policy = new PermissionPolicy("readonly", { cwd: workspace, platform: process.platform });
  const options = [allowAlways("a-always"), allowOnce("a-once"), rejectOnce("r-once"), rejectAlways("r-always")];

  for (const kind of ["read", "search", "think"]) {
    const decision = policy.evaluate({
      requestToolCall: { kind, locations: [{ path: inside }] },
      options
    });
    assert.equal(decision.decision, "allowed");
    assert.deepEqual(decision.outcome, { outcome: "selected", optionId: "a-once" });
  }
  const allowAlwaysOnly = policy.evaluate({
    requestToolCall: { kind: "read", locations: [{ path: inside }] },
    options: [allowAlways("a-always")]
  });
  assert.equal(allowAlwaysOnly.decision, "allowed");
  assert.deepEqual(allowAlwaysOnly.outcome, { outcome: "selected", optionId: "a-always" });

  for (const kind of ["edit", "delete", "move", "execute", "fetch", "other", undefined]) {
    const requestToolCall = { locations: [{ path: inside }] };
    if (kind !== undefined) requestToolCall.kind = kind;
    const decision = policy.evaluate({ requestToolCall, options });
    assert.equal(decision.decision, "denied", `kind=${String(kind)}`);
    assert.deepEqual(decision.outcome, { outcome: "selected", optionId: "r-once" });
  }
  const onlyRejectAlways = policy.evaluate({
    requestToolCall: { kind: "edit", locations: [{ path: inside }] },
    options: [rejectAlways("r-always")]
  });
  assert.equal(onlyRejectAlways.decision, "denied");
  assert.deepEqual(onlyRejectAlways.outcome, { outcome: "cancelled" });
  assert.equal(onlyRejectAlways.option, null);
});

test("full-auto selects allow_once then allow_always without extra checks", (t) => {
  const root = createTempDir("bac-perm-fullauto-");
  t.after(() => removeTempDir(root));
  const workspace = path.join(root, "workspace");
  const outside = path.join(root, "outside");
  fs.mkdirSync(workspace, { recursive: true });
  const policy = new PermissionPolicy("full-auto", { cwd: workspace, platform: process.platform });

  const picked = policy.evaluate({
    requestToolCall: { kind: "execute", locations: [{ path: outside }] },
    options: [allowAlways("a-always"), allowOnce("a-once"), rejectOnce("r-once")]
  });
  assert.equal(picked.decision, "allowed");
  assert.deepEqual(picked.outcome, { outcome: "selected", optionId: "a-once" });
  assert.equal(picked.policy, "full-auto");

  const always = policy.evaluate({
    requestToolCall: { toolCallId: "call-missing-kind" },
    options: [allowAlways("a-always"), rejectOnce("r-once")]
  });
  assert.equal(always.decision, "allowed");
  assert.deepEqual(always.outcome, { outcome: "selected", optionId: "a-always" });

  const noAllow = policy.evaluate({
    requestToolCall: { kind: "edit", locations: [{ path: outside }] },
    options: [rejectOnce("r-once")]
  });
  assert.equal(noAllow.decision, "denied");
  assert.deepEqual(noAllow.outcome, { outcome: "cancelled" });
});

test("workspace-write mode applies cwd boundaries, destructive command checks and sensitive read blocks", (t) => {
  const root = createTempDir("bac-perm-wswrite-");
  t.after(() => removeTempDir(root));
  const workspace = path.join(root, "workspace");
  const outside = path.join(root, "outside");
  const home = path.join(root, "home");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.mkdirSync(path.join(home, ".ssh"), { recursive: true });
  const inside = path.join(workspace, "a.txt");
  const sibling = path.join(workspace + "-evil", "a.txt");
  const policy = new PermissionPolicy({}, {
    cwd: workspace,
    platform: process.platform,
    homeDir: home
  });
  const options = [allowOnce("a-once"), rejectOnce("r-once")];

  const read = policy.evaluate({ requestToolCall: { kind: "read", locations: [{ path: inside }] }, options });
  assert.equal(read.decision, "allowed");
  const readNoLocations = policy.evaluate({ requestToolCall: { kind: "search" }, options });
  assert.equal(readNoLocations.decision, "allowed");
  const sensitiveRead = policy.evaluate({
    requestToolCall: { kind: "read", locations: [{ path: path.join(home, ".ssh", "id_rsa") }] },
    options
  });
  assert.equal(sensitiveRead.decision, "denied");
  assert.equal(sensitiveRead.reason, "sensitive_location");

  for (const kind of ["edit", "delete", "move"]) {
    const insideEdit = policy.evaluate({
      requestToolCall: { kind, locations: [{ path: path.join(workspace, "new", "file.mjs") }] },
      options
    });
    assert.equal(insideEdit.decision, "allowed", `kind=${kind}`);
    const outsideEdit = policy.evaluate({
      requestToolCall: { kind, locations: [{ path: outside }] },
      options
    });
    assert.equal(outsideEdit.decision, "denied");
    assert.deepEqual(outsideEdit.outcome, { outcome: "selected", optionId: "r-once" });
    const siblingEdit = policy.evaluate({
      requestToolCall: { kind, locations: [{ path: sibling }] },
      options
    });
    assert.equal(siblingEdit.decision, "denied");
    const noLocations = policy.evaluate({ requestToolCall: { kind }, options });
    assert.equal(noLocations.decision, "denied");
  }

  const allowedExecute = policy.evaluate({
    requestToolCall: { kind: "execute", title: "Run npm test", rawInput: { command: "npm test" } },
    options
  });
  assert.equal(allowedExecute.decision, "allowed");
  for (const command of ["rm -rf /", "rm -rf ~", "mkfs.ext4 /dev/sda1", "dd if=/dev/zero of=/dev/sda"]) {
    const deniedExecute = policy.evaluate({
      requestToolCall: { kind: "execute", title: command, rawInput: { command } },
      options
    });
    assert.equal(deniedExecute.decision, "denied", command);
    assert.equal(deniedExecute.reason, "destructive_command");
  }

  const fetchInside = policy.evaluate({
    requestToolCall: { kind: "fetch", locations: [{ path: inside }] },
    options
  });
  assert.equal(fetchInside.decision, "allowed");
  const fetchOutside = policy.evaluate({
    requestToolCall: { kind: "fetch", locations: [{ path: outside }] },
    options
  });
  assert.equal(fetchOutside.decision, "denied");
  const otherNoLocations = policy.evaluate({ requestToolCall: { kind: "other" }, options });
  assert.equal(otherNoLocations.decision, "allowed");
  const missingKindNoLocations = policy.evaluate({ requestToolCall: { toolCallId: "call-x" }, options });
  assert.equal(missingKindNoLocations.decision, "allowed");
});

test("on-request auto-allows cwd reads and edits and escalates everything else", (t) => {
  const root = createTempDir("bac-perm-onrequest-");
  t.after(() => removeTempDir(root));
  const workspace = path.join(root, "workspace");
  const outside = path.join(root, "outside");
  fs.mkdirSync(workspace, { recursive: true });
  const inside = path.join(workspace, "a.txt");
  const outsidePath = path.join(outside, "a.txt");
  const policy = new PermissionPolicy({ permission_mode: "on-request", cwd: workspace }, {
    platform: process.platform
  });
  const options = [allowOnce("a-once"), rejectOnce("r-once")];

  const insideRead = policy.evaluate({ requestToolCall: { kind: "read", locations: [{ path: inside }] }, options });
  assert.equal(insideRead.decision, "allowed");
  const noLocationRead = policy.evaluate({ requestToolCall: { kind: "think" }, options });
  assert.equal(noLocationRead.decision, "allowed");
  const outsideRead = policy.evaluate({
    requestToolCall: { kind: "search", locations: [{ path: outsidePath }] },
    options
  });
  assert.equal(outsideRead.decision, "pending");

  const insideEdit = policy.evaluate({
    requestToolCall: { kind: "edit", locations: [{ path: path.join(workspace, "new", "file.js") }] },
    options
  });
  assert.equal(insideEdit.decision, "allowed");
  const outsideEdit = policy.evaluate({
    requestToolCall: { kind: "edit", locations: [{ path: outsidePath }] },
    options
  });
  assert.equal(outsideEdit.decision, "pending");
  const missingLocationsEdit = policy.evaluate({ requestToolCall: { kind: "edit" }, options });
  assert.equal(missingLocationsEdit.decision, "pending");

  for (const kind of ["delete", "move", "execute", "fetch", "other", undefined]) {
    const requestToolCall = { locations: [{ path: inside }] };
    if (kind !== undefined) requestToolCall.kind = kind;
    const decision = policy.evaluate({ requestToolCall, options });
    assert.equal(decision.decision, "pending", `kind=${String(kind)}`);
    assert.equal(decision.outcome, null);
  }
});

function createDirectoryLink(target, linkPath) {
  if (process.platform === "win32") {
    fs.symlinkSync(target, linkPath, "junction");
  } else {
    fs.symlinkSync(target, linkPath, "dir");
  }
}

test("real path boundaries resolve new files and reject symlink escapes in workspace-write and on-request", (t) => {
  const root = createTempDir("bac-perm-realpath-");
  t.after(() => removeTempDir(root));
  const workspace = path.join(root, "workspace");
  const outside = path.join(root, "outside");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, "secret.txt"), "OUTSIDE", "utf8");
  fs.writeFileSync(path.join(workspace, "inside.txt"), "INSIDE", "utf8");
  const linkPath = path.join(workspace, "link");
  createDirectoryLink(outside, linkPath);
  const escapedNewFile = path.join(linkPath, "created-by-agent.mjs");
  const insideNewFile = path.join(workspace, "src", "nested", "new-file.mjs");

  assert.equal(isLocationInsideCwd(escapedNewFile, workspace), false);
  assert.equal(isLocationInsideCwd(insideNewFile, workspace), true);
  assert.equal(isLocationInsideCwd("src/relative-new.mjs", workspace), true);

  const options = [allowOnce("a-once"), rejectOnce("r-once")];
  const workspacePolicy = new PermissionPolicy({}, { cwd: workspace, platform: process.platform });
  const rejected = workspacePolicy.evaluate({
    requestToolCall: { kind: "edit", locations: [{ path: escapedNewFile }] },
    options
  });
  assert.equal(rejected.decision, "denied");
  assert.deepEqual(rejected.outcome, { outcome: "selected", optionId: "r-once" });
  const allowed = workspacePolicy.evaluate({
    requestToolCall: { kind: "edit", locations: [{ path: insideNewFile }] },
    options
  });
  assert.equal(allowed.decision, "allowed");

  const onRequestPolicy = new PermissionPolicy({ permission_mode: "on-request", cwd: workspace }, {
    platform: process.platform
  });
  const escalated = onRequestPolicy.evaluate({
    requestToolCall: { kind: "edit", locations: [{ path: escapedNewFile }] },
    options
  });
  assert.equal(escalated.decision, "pending");
  const insideAuto = onRequestPolicy.evaluate({
    requestToolCall: { kind: "edit", locations: [{ path: insideNewFile }] },
    options
  });
  assert.equal(insideAuto.decision, "allowed");
});

test("PermissionController handles uncached request toolCall metadata and merges cached fields", async (t) => {
  const root = createTempDir("bac-perm-merge-");
  t.after(() => removeTempDir(root));
  const workspace = path.join(root, "workspace");
  const outside = path.join(root, "outside");
  fs.mkdirSync(workspace, { recursive: true });
  const inside = path.join(workspace, "new-file.mjs");
  const outsideFile = path.join(outside, "secret.txt");
  const events = [];
  const controller = new PermissionController({
    profile: {},
    taskId: "ct_merge",
    cwd: workspace,
    platform: process.platform,
    auditSink: async (event) => { events.push(event); },
    resolveTurnId: () => "trn_merge",
    beforeRespond: () => Promise.resolve()
  });

  const first = makeContext(2001);
  await controller.handleAgentRequest("session/request_permission", {
    sessionId: "sess-merge",
    toolCall: { toolCallId: "call-new", kind: "edit", title: "Create new file", locations: [{ path: inside }] },
    options: [allowOnce("allow-new"), rejectOnce("reject-new")]
  }, first.context);
  assert.deepEqual(first.outcomes, [{ outcome: { outcome: "selected", optionId: "allow-new" } }]);
  assert.equal(events[0].payload.decision, "allowed");
  assert.equal(events[0].payload.reason, "workspace_inside_cwd");

  // Request body fields take precedence, while missing fields fall back to the session/update cache.
  controller.observeSessionUpdate("sess-merge", {
    sessionUpdate: "tool_call",
    toolCallId: "call-merged",
    kind: "edit",
    title: "Cached edit",
    locations: [{ path: outsideFile }]
  });
  const second = makeContext(2002);
  await controller.handleAgentRequest("session/request_permission", {
    sessionId: "sess-merge",
    toolCall: { toolCallId: "call-merged" },
    options: [allowOnce("allow-merge"), rejectOnce("reject-merge")]
  }, second.context);
  assert.deepEqual(second.outcomes, [{ outcome: { outcome: "selected", optionId: "reject-merge" } }]);
  assert.equal(events[1].payload.decision, "denied");

  const third = makeContext(2003);
  await controller.handleAgentRequest("session/request_permission", {
    sessionId: "sess-merge",
    toolCall: { toolCallId: "call-merged", kind: "read", locations: [{ path: inside }] },
    options: [allowOnce("allow-merge-read"), rejectOnce("reject-merge-read")]
  }, third.context);
  assert.deepEqual(third.outcomes, [{ outcome: { outcome: "selected", optionId: "allow-merge-read" } }]);
  assert.equal(events[2].payload.decision, "allowed");
  assert.equal(events[2].payload.reason, "workspace_read_allowed");
});

test("PermissionCoordinator queues snapshots, maps manual decisions and clears timers", async (t) => {
  const root = createTempDir("bac-perm-coord-");
  t.after(() => removeTempDir(root));
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  const timers = makeTimerHarness();
  const coordinator = new PermissionCoordinator({
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    now: () => "2026-12-20T00:00:00.000Z"
  });
  const states = [];
  const pending = coordinator.enqueuePendingRequest({
    taskId: "task-1",
    turnId: "turn-1",
    requestId: 41,
    toolCall: { toolCallId: "call-1", kind: "execute", title: "Run build", locations: [path.join(workspace, "build")] },
    options: [allowOnce("allow-1")],
    onStateChange: (state, snapshot) => states.push({ state, snapshot }),
    timeoutMs: 5000
  });
  assert.equal(timers.activeCount(), 1);
  const listed = coordinator.listPending("task-1");
  assert.deepEqual(listed, [{
    request_id: "41",
    task_id: "task-1",
    turn_id: "turn-1",
    tool_call_id: "call-1",
    kind: "execute",
    title: "Run build",
    locations: [path.join(workspace, "build")],
    available_decisions: [{ option_id: "allow-1", kind: "allow_once", name: "Allow once" }],
    created_at: "2026-12-20T00:00:00.000Z"
  }]);
  assert.deepEqual(coordinator.listPending("task-unknown"), []);
  assert.equal(states[0].state, "waiting_permission");
  assert.deepEqual(states[0].snapshot, listed[0]);

  const outcome = coordinator.respond({ taskId: "task-1", requestId: "41", decision: "allow_always" });
  assert.deepEqual(outcome, { outcome: "selected", optionId: "allow-1" });
  assert.deepEqual(await pending, { outcome: { outcome: "selected", optionId: "allow-1" } });
  assert.equal(timers.activeCount(), 0);
  assert.equal(timers.cleared.length, 1);
  assert.deepEqual(coordinator.listPending("task-1"), []);
  assert.deepEqual(states.map((entry) => entry.state), ["waiting_permission", "running"]);
  assert.equal(states[1].snapshot, null);
  assert.throws(
    () => coordinator.respond({ taskId: "task-1", requestId: "41", decision: "allow_once" }),
    (error) => error.code === "permission_request_not_found"
  );

  const rejectFallback = coordinator.enqueuePendingRequest({
    taskId: "task-1",
    turnId: "turn-1",
    requestId: 42,
    toolCall: { toolCallId: "call-2", kind: "execute" },
    options: [rejectOnce("reject-1")],
    timeoutMs: 5000
  });
  assert.deepEqual(
    coordinator.respond({ taskId: "task-1", requestId: 42, decision: "reject_always" }),
    { outcome: "selected", optionId: "reject-1" }
  );
  assert.deepEqual(await rejectFallback, { outcome: { outcome: "selected", optionId: "reject-1" } });

  const noReverseFallback = coordinator.enqueuePendingRequest({
    taskId: "task-1",
    turnId: "turn-1",
    requestId: 43,
    toolCall: { toolCallId: "call-3", kind: "execute" },
    options: [allowAlways("allow-always-3")],
    timeoutMs: 5000
  });
  assert.deepEqual(
    coordinator.respond({ taskId: "task-1", requestId: 43, decision: "allow_once" }),
    { outcome: "cancelled" }
  );
  assert.deepEqual(await noReverseFallback, { outcome: { outcome: "cancelled" } });

  const cancelled = coordinator.enqueuePendingRequest({
    taskId: "task-1",
    turnId: "turn-1",
    requestId: 44,
    toolCall: { toolCallId: "call-4", kind: "execute" },
    options: [allowOnce("allow-4")],
    timeoutMs: 5000
  });
  assert.deepEqual(
    coordinator.respond({ taskId: "task-1", requestId: 44, decision: "cancel" }),
    { outcome: "cancelled" }
  );
  assert.deepEqual(await cancelled, { outcome: { outcome: "cancelled" } });
  assert.equal(timers.activeCount(), 0);
});

test("PermissionCoordinator timeout rejects once and cancelTaskRequests isolates tasks and timers", async (t) => {
  const root = createTempDir("bac-perm-coord-timeout-");
  t.after(() => removeTempDir(root));
  const timers = makeTimerHarness();
  const coordinator = new PermissionCoordinator({
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout
  });
  const states = [];
  const timed = coordinator.enqueuePendingRequest({
    taskId: "task-timeout",
    turnId: "turn-1",
    requestId: 61,
    toolCall: { toolCallId: "call-timeout", kind: "execute" },
    options: [rejectAlways("reject-always"), rejectOnce("reject-once")],
    onStateChange: (state) => states.push(state),
    timeoutMs: 50
  });
  assert.equal(timers.activeCount(), 1);
  timers.fireAll();
  assert.deepEqual(await timed, { outcome: { outcome: "selected", optionId: "reject-once" } });
  assert.deepEqual(coordinator.listPending("task-timeout"), []);
  assert.deepEqual(states, ["waiting_permission", "running"]);
  assert.equal(timers.activeCount(), 0);

  const noReject = coordinator.enqueuePendingRequest({
    taskId: "task-timeout",
    turnId: "turn-1",
    requestId: 62,
    toolCall: { toolCallId: "call-timeout-2", kind: "execute" },
    options: [allowOnce("allow-only")],
    timeoutMs: 50
  });
  timers.fireAll();
  assert.deepEqual(await noReject, { outcome: { outcome: "cancelled" } });

  const first = coordinator.enqueuePendingRequest({
    taskId: "task-a",
    turnId: "turn-a",
    requestId: 71,
    toolCall: { toolCallId: "call-a", kind: "execute" },
    options: [allowOnce("allow-a")],
    timeoutMs: 5000
  });
  const second = coordinator.enqueuePendingRequest({
    taskId: "task-a",
    turnId: "turn-a",
    requestId: 72,
    toolCall: { toolCallId: "call-a-2", kind: "execute" },
    options: [allowOnce("allow-a-2")],
    timeoutMs: 5000
  });
  const third = coordinator.enqueuePendingRequest({
    taskId: "task-b",
    turnId: "turn-b",
    requestId: 73,
    toolCall: { toolCallId: "call-b", kind: "execute" },
    options: [allowOnce("allow-b")],
    timeoutMs: 5000
  });
  assert.equal(timers.activeCount(), 3);
  assert.equal(coordinator.cancelTaskRequests("task-a"), 2);
  assert.deepEqual(await first, { outcome: { outcome: "cancelled" } });
  assert.deepEqual(await second, { outcome: { outcome: "cancelled" } });
  assert.equal(timers.activeCount(), 1);
  assert.deepEqual(coordinator.listPending("task-a"), []);
  assert.equal(coordinator.listPending("task-b").length, 1);
  coordinator.respond({ taskId: "task-b", requestId: 73, decision: "allow_once" });
  assert.deepEqual(await third, { outcome: { outcome: "selected", optionId: "allow-b" } });
  assert.equal(timers.activeCount(), 0);
});
