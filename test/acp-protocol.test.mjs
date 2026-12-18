import test from "node:test";
import assert from "node:assert/strict";
import {
  ACP_PROTOCOL_VERSION,
  CLIENT_CAPABILITIES,
  CLIENT_INFO,
  PACKAGE_VERSION,
  buildInitializeParams,
  parseInitializeResult,
  supportsLoadSession,
  supportsSessionList,
  supportsSessionResume
} from "../src/acp/protocol.mjs";
import {
  AcpError,
  asAcpError,
  classifyJsonRpcError,
  sanitizeAgentText,
  structuredError
} from "../src/acp/errors.mjs";
import { ByteTailBuffer, truncateTextBytes } from "../src/acp/text.mjs";

test("initialize params send protocolVersion 1, clientInfo and minimal empty clientCapabilities", () => {
  assert.equal(ACP_PROTOCOL_VERSION, 1);
  assert.equal(PACKAGE_VERSION, "0.1.0");
  assert.deepEqual(CLIENT_CAPABILITIES, {});
  assert.deepEqual(CLIENT_INFO, {
    name: "bunny-acp-conductor",
    title: "Bunny ACP Conductor",
    version: "0.1.0"
  });
  const params = buildInitializeParams();
  assert.deepEqual(params, {
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: {
      name: "bunny-acp-conductor",
      title: "Bunny ACP Conductor",
      version: "0.1.0"
    }
  });
  assert.equal(Object.keys(params.clientCapabilities).length, 0);
});

test("parseInitializeResult parses agent capabilities, agentInfo and authMethods", () => {
  const parsed = parseInitializeResult({
    protocolVersion: 1,
    agentCapabilities: {
      loadSession: true,
      promptCapabilities: { image: true, audio: false, embeddedContext: true },
      mcpCapabilities: { http: true, sse: false },
      sessionCapabilities: { resume: {}, list: {} },
      unknownFutureCapability: { anything: true }
    },
    agentInfo: { name: "fake-agent", title: "Fake Agent", version: "2.0.0" },
    authMethods: [
      { id: "cli-login", name: "CLI login", description: "Sign in with the agent CLI" }
    ]
  });
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.value, {
    protocolVersion: 1,
    agentCapabilities: {
      loadSession: true,
      promptCapabilities: { image: true, audio: false, embeddedContext: true },
      mcpCapabilities: { http: true, sse: false },
      sessionCapabilities: { resume: true, list: true }
    },
    agentInfo: { name: "fake-agent", title: "Fake Agent", version: "2.0.0" },
    authMethods: [
      { id: "cli-login", name: "CLI login", description: "Sign in with the agent CLI" }
    ]
  });
  assert.equal(supportsLoadSession(parsed.value), true);
  assert.equal(supportsSessionResume(parsed.value), true);
  assert.equal(supportsSessionList(parsed.value), true);
});

test("parseInitializeResult treats undeclared capabilities as unsupported", () => {
  const minimal = parseInitializeResult({ protocolVersion: 1 });
  assert.equal(minimal.ok, true);
  assert.deepEqual(minimal.value.agentCapabilities, {
    loadSession: false,
    promptCapabilities: { image: false, audio: false, embeddedContext: false },
    mcpCapabilities: { http: false, sse: false },
    sessionCapabilities: { resume: false, list: false }
  });
  assert.equal(minimal.value.agentInfo, null);
  assert.deepEqual(minimal.value.authMethods, []);
  assert.equal(supportsLoadSession(minimal.value), false);
  assert.equal(supportsSessionResume(minimal.value), false);
  assert.equal(supportsSessionList(minimal.value), false);

  const truthyButNotTrue = parseInitializeResult({
    protocolVersion: 1,
    agentCapabilities: {
      loadSession: "yes",
      promptCapabilities: { image: 1 },
      sessionCapabilities: { resume: false, list: null }
    }
  });
  assert.equal(truthyButNotTrue.ok, true);
  assert.equal(truthyButNotTrue.value.agentCapabilities.loadSession, false);
  assert.equal(truthyButNotTrue.value.agentCapabilities.promptCapabilities.image, false);
  assert.equal(truthyButNotTrue.value.agentCapabilities.sessionCapabilities.resume, false);
  assert.equal(truthyButNotTrue.value.agentCapabilities.sessionCapabilities.list, false);
});

test("parseInitializeResult rejects unsupported protocol versions without downgrade", () => {
  const v2 = parseInitializeResult({ protocolVersion: 2, agentCapabilities: {} });
  assert.equal(v2.ok, false);
  assert.equal(v2.error.code, "protocol_version_unsupported");
  assert.equal(v2.error.retryable, false);
  assert.deepEqual(v2.error.details, { requested: 1, returned: 2 });

  const v0 = parseInitializeResult({ protocolVersion: 0, agentCapabilities: {} });
  assert.equal(v0.ok, false);
  assert.equal(v0.error.code, "protocol_version_unsupported");
  assert.deepEqual(v0.error.details, { requested: 1, returned: 0 });
});

test("parseInitializeResult rejects malformed initialize responses as handshake_failed", () => {
  const cases = [
    [null, "result_not_object"],
    [[], "result_not_object"],
    [{}, "protocol_version_missing"],
    [{ protocolVersion: "1" }, "protocol_version_missing"],
    [{ protocolVersion: 1, agentCapabilities: [] }, "agent_capabilities_not_object"],
    [{ protocolVersion: 1, agentInfo: "agent" }, "agent_info_not_object"],
    [{ protocolVersion: 1, authMethods: {} }, "auth_methods_not_array"],
    [{ protocolVersion: 1, authMethods: ["cli"] }, "auth_method_invalid"]
  ];
  for (const [input, reason] of cases) {
    const parsed = parseInitializeResult(input);
    assert.equal(parsed.ok, false, `expected failure for ${JSON.stringify(input)}`);
    assert.equal(parsed.error.code, "handshake_failed");
    assert.equal(parsed.error.retryable, false);
    assert.equal(parsed.error.details.phase, "initialize");
    assert.equal(parsed.error.details.reason, reason);
  }
});

test("classifyJsonRpcError maps authentication, version and handshake errors", () => {
  const auth = classifyJsonRpcError(
    { code: -32000, message: "Authentication required for " + "Bearer " + "secretTokenValue123" },
    { phase: "session_new", method: "session/new" }
  );
  assert.equal(auth.code, "auth_required");
  assert.equal(auth.retryable, false);
  assert.equal(auth.details.phase, "session_new");
  assert.equal(auth.details.method, "session/new");
  assert.equal(auth.details.jsonrpc_code, -32000);
  assert.equal(auth.details.agent_message.includes("secretTokenValue123"), false);
  assert.ok(auth.details.agent_message.includes("[REDACTED]"));

  const versionError = classifyJsonRpcError(
    { code: -32022, message: "Unsupported version", data: { requested: 1, returned: 2 } },
    { phase: "initialize", method: "initialize" }
  );
  assert.equal(versionError.code, "protocol_version_unsupported");
  assert.equal(versionError.details.requested, 1);
  assert.equal(versionError.details.returned, 2);
  assert.equal(versionError.details.jsonrpc_code, -32022);

  const versionData = classifyJsonRpcError(
    { code: -32603, message: "Version mismatch", data: { supportedVersions: [2, 3] } },
    { phase: "initialize", method: "initialize" }
  );
  assert.equal(versionData.code, "protocol_version_unsupported");
  assert.equal(versionData.details.returned, 2);

  const handshake = classifyJsonRpcError(
    { code: -32603, message: "initialize exploded token=" + "initSecretValue" },
    { phase: "initialize", method: "initialize" }
  );
  assert.equal(handshake.code, "handshake_failed");
  assert.equal(handshake.retryable, false);
  assert.equal(handshake.details.jsonrpc_code, -32603);
  assert.equal(handshake.details.agent_message.includes("initSecretValue"), false);
  assert.ok(handshake.details.agent_message.includes("token=[REDACTED]"));
  assert.ok(handshake.message.includes("[REDACTED]") || handshake.message.includes("ACP initialize failed"));
  assert.equal(handshake.message.includes("initSecretValue"), false);

  const methodNotFound = classifyJsonRpcError(
    { code: -32601, message: "Method not found" },
    { phase: "session_resume", method: "session/resume" }
  );
  assert.equal(methodNotFound.code, "agent_error");
  assert.equal(methodNotFound.retryable, false);
  assert.equal(methodNotFound.details.phase, "session_resume");
  assert.equal(methodNotFound.details.method, "session/resume");
  assert.equal(methodNotFound.details.jsonrpc_code, -32601);
  assert.equal(methodNotFound.details.agent_message, "Method not found");

  const invalidParams = classifyJsonRpcError(
    { code: -32602, message: "Invalid params token=" + "agentParamSecret" },
    { phase: "turn_running", method: "session/prompt" }
  );
  assert.equal(invalidParams.code, "agent_error");
  assert.equal(invalidParams.retryable, false);
  assert.equal(invalidParams.details.phase, "turn_running");
  assert.equal(invalidParams.details.method, "session/prompt");
  assert.equal(invalidParams.details.jsonrpc_code, -32602);
  assert.equal(invalidParams.details.agent_message.includes("agentParamSecret"), false);
  assert.ok(invalidParams.details.agent_message.includes("token=[REDACTED]"));
  assert.equal(invalidParams.message.includes("agentParamSecret"), false);

  const internalError = classifyJsonRpcError(
    { code: -32603, message: "Internal error" },
    { phase: "session_new", method: "session/new" }
  );
  assert.equal(internalError.code, "agent_error");
  assert.equal(internalError.retryable, false);
  assert.equal(internalError.details.phase, "session_new");
  assert.equal(internalError.details.method, "session/new");
  assert.equal(internalError.details.jsonrpc_code, -32603);
  assert.equal(internalError.details.agent_message, "Internal error");

  const resourceNotFound = classifyJsonRpcError(
    { code: -32002, message: "Resource not found" },
    { phase: "session_load", method: "session/load" }
  );
  assert.equal(resourceNotFound.code, "agent_error");
  assert.equal(resourceNotFound.details.jsonrpc_code, -32002);

  const malformed = classifyJsonRpcError("not-an-object", { phase: "turn_running", method: "session/prompt" });
  assert.equal(malformed.code, "protocol_error");
  assert.equal(malformed.details.jsonrpc_code, null);
  assert.equal(malformed.details.agent_message, null);

  const malformedErrorObject = classifyJsonRpcError({ code: "oops", message: "broken" }, { phase: "turn_running", method: "session/prompt" });
  assert.equal(malformedErrorObject.code, "protocol_error");
  assert.equal(malformedErrorObject.details.jsonrpc_code, null);

  const parseError = classifyJsonRpcError({ code: -32700, message: "Parse error" }, { phase: "turn_running", method: "session/prompt" });
  assert.equal(parseError.code, "protocol_error");
  assert.equal(parseError.details.jsonrpc_code, -32700);

  const invalidRequest = classifyJsonRpcError({ code: -32600, message: "Invalid Request" }, { phase: "session_new", method: "session/new" });
  assert.equal(invalidRequest.code, "protocol_error");
  assert.equal(invalidRequest.details.jsonrpc_code, -32600);
});

test("structured errors round-trip through AcpError without leaking unexpected values", () => {
  const error = asAcpError({
    code: "spawn_failed",
    message: "Failed to start.",
    retryable: false,
    details: { phase: "spawn", reason: "spawn_threw" }
  });
  assert.ok(error instanceof AcpError);
  assert.equal(error.code, "spawn_failed");
  assert.equal(error.retryable, false);
  assert.deepEqual(error.details, { phase: "spawn", reason: "spawn_threw" });
  assert.deepEqual(structuredError(error), {
    code: "spawn_failed",
    message: "Failed to start.",
    retryable: false,
    details: { phase: "spawn", reason: "spawn_threw" }
  });
  assert.deepEqual(error.toJSON(), structuredError(error));

  const fallback = asAcpError(new Error("boom"));
  assert.equal(fallback.code, "internal_error");
  assert.equal(fallback.retryable, false);
  assert.deepEqual(structuredError({ unexpected: true }), {
    code: "internal_error",
    message: "Unexpected internal error in the ACP connection layer.",
    retryable: false,
    details: {}
  });
});

test("sanitizeAgentText redacts secrets, collapses control characters and truncates to a bound", () => {
  const secret = "exact-secret-value";
  const text = sanitizeAgentText(`line1\nline2 secret=${secret}`, { secrets: [secret] });
  assert.equal(text.includes(secret), false);
  assert.equal(text.includes("\n"), false);
  assert.ok(text.includes("[REDACTED]"));
  const longText = sanitizeAgentText("x".repeat(1000), { maxChars: 64 });
  assert.equal(longText.length, 65);
  assert.ok(longText.endsWith("…"));
  assert.equal(sanitizeAgentText(undefined), null);
});

test("ByteTailBuffer keeps a bounded UTF-8 tail and truncateTextBytes respects code point boundaries", () => {
  const tail = new ByteTailBuffer(5);
  const chunk = Buffer.from("你你你", "utf8");
  assert.equal(chunk.length, 9);
  tail.push(chunk);
  assert.equal(tail.totalBytes, 9);
  assert.equal(tail.retainedBytes, 5);
  assert.equal(tail.truncated, true);
  assert.equal(tail.toString(), "你");
  tail.push("ab");
  assert.equal(tail.retainedBytes, 5);
  assert.equal(tail.toString(), "你ab");

  assert.equal(truncateTextBytes("你好", 4), "你");
  assert.equal(truncateTextBytes("你好", 6), "你好");
  assert.equal(truncateTextBytes("abcdef", 3), "abc");
  assert.equal(truncateTextBytes("abc", 0), "");
});
