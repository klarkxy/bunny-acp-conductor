import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  AcpError,
  AcpV1Adapter,
  connectAcpAgent,
  createProtocolAdapter,
  getTrackedProcessCount,
  launchAcpConnection
} from "../src/acp/index.mjs";
import { ALLOWED_LOG_FIELDS, createLogger } from "../src/log.mjs";
import { discoverAgents } from "../src/discovery.mjs";
import {
  createLogCapture,
  createTempDir,
  exitCleanupHelperPath,
  fakeAgentPath,
  isProcessAlive,
  makeFakeProfile,
  readTrace,
  removeTempDir,
  waitFor
} from "./fixtures/acp-test-helpers.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function closeSafely(adapter) {
  if (!adapter?.connection) return;
  try {
    await adapter.connection.close({ gracefulMs: 100, killTimeoutMs: 500 });
  } catch {
    // Test cleanup is best effort.
  }
}

function createFakeChild(pid = 4343) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdin.on("data", () => {});
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    return true;
  };
  return child;
}

test("initialize negotiates ACP v1, records clientInfo and parses agent capabilities", async () => {
  const tempDir = createTempDir();
  const trace = path.join(tempDir, "trace.jsonl");
  let adapter = null;
  try {
    const logs = createLogCapture();
    adapter = await connectAcpAgent({
      profile: makeFakeProfile(tempDir, { trace }),
      cwd: tempDir,
      logger: createLogger({ stream: logs.stream }),
      requestTimeoutMs: 3000
    });
    const pid = adapter.connection.pid;
    assert.equal(adapter.protocolVersion, 1);
    assert.deepEqual(adapter.capabilities, {
      loadSession: true,
      promptCapabilities: { image: false, audio: false, embeddedContext: false },
      mcpCapabilities: { http: false, sse: false },
      sessionCapabilities: { resume: true, list: true }
    });
    assert.deepEqual(adapter.agentInfo, {
      name: "fake-acp-agent",
      title: "Fake ACP Agent",
      version: "1.2.3"
    });
    assert.deepEqual(adapter.authMethods, [
      { id: "agent-login", name: "Agent CLI login", description: "Sign in with the agent CLI" }
    ]);

    const messages = readTrace(trace);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].method, "initialize");
    assert.deepEqual(messages[0].params, {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: {
        name: "bunny-acp-conductor",
        title: "Bunny ACP Conductor",
        version: "0.1.0"
      }
    });
    assert.equal(Object.keys(messages[0].params.clientCapabilities).length, 0);

    await adapter.shutdown();
    assert.equal(adapter.connection.exitInfo.spawned, true);
    assert.equal(adapter.connection.exitInfo.code, 0);
    await waitFor(() => !isProcessAlive(pid), { timeoutMs: 3000, description: "fake agent exit" });
  } finally {
    await closeSafely(adapter);
    removeTempDir(tempDir);
  }
});

test("rejects protocol version 2 with protocol_version_unsupported and terminates the owned child process", async () => {
  const tempDir = createTempDir();
  const trace = path.join(tempDir, "trace.jsonl");
  let adapter = null;
  try {
    const connection = launchAcpConnection({
      profile: makeFakeProfile(tempDir, { scenario: "v2", trace }),
      cwd: tempDir,
      requestTimeoutMs: 3000
    });
    adapter = new AcpV1Adapter(connection);
    const pid = connection.pid;
    await assert.rejects(adapter.initialize(), (error) => {
      assert.ok(error instanceof AcpError);
      assert.equal(error.code, "protocol_version_unsupported");
      assert.equal(error.retryable, false);
      assert.equal(error.details.requested, 1);
      assert.equal(error.details.returned, 2);
      return true;
    });
    await waitFor(() => !isProcessAlive(pid), { timeoutMs: 3000, description: "v2 agent termination" });
    assert.ok(connection.exitInfo);
    assert.notEqual(connection.exitInfo.kind, "spawn_failed");
    assert.deepEqual(readTrace(trace).map((message) => message.method), ["initialize"]);
    await adapter.shutdown();
  } finally {
    await closeSafely(adapter);
    removeTempDir(tempDir);
  }
});

test("maps initialize authentication errors to auth_required and closes the process", async () => {
  const tempDir = createTempDir();
  const trace = path.join(tempDir, "trace.jsonl");
  try {
    await assert.rejects(
      connectAcpAgent({
        profile: makeFakeProfile(tempDir, { scenario: "init-auth-error", trace }),
        cwd: tempDir,
        requestTimeoutMs: 3000
      }),
      (error) => {
        assert.ok(error instanceof AcpError);
        assert.equal(error.code, "auth_required");
        assert.equal(error.retryable, false);
        assert.equal(error.details.phase, "initialize");
        assert.equal(error.details.method, "initialize");
        assert.equal(error.details.jsonrpc_code, -32000);
        assert.equal(error.details.agent_message, "Authentication required");
        return true;
      }
    );
    await waitFor(() => getTrackedProcessCount() === 0, { timeoutMs: 3000, description: "handshake failure cleanup" });
  } finally {
    removeTempDir(tempDir);
  }
});

test("maps generic initialize errors to redacted handshake_failed and version errors to protocol_version_unsupported", async () => {
  const tempDir = createTempDir();
  try {
    await assert.rejects(
      connectAcpAgent({
        profile: makeFakeProfile(tempDir, { scenario: "init-error", trace: path.join(tempDir, "init-error.jsonl") }),
        cwd: tempDir,
        requestTimeoutMs: 3000
      }),
      (error) => {
        assert.ok(error instanceof AcpError);
        assert.equal(error.code, "handshake_failed");
        assert.equal(error.retryable, false);
        assert.equal(error.details.phase, "initialize");
        assert.equal(error.details.method, "initialize");
        assert.equal(error.details.jsonrpc_code, -32603);
        assert.equal(error.details.agent_message.includes("initSecretValue"), false);
        assert.ok(error.details.agent_message.includes("token=[REDACTED]"));
        assert.equal(error.message.includes("initSecretValue"), false);
        return true;
      }
    );
    await assert.rejects(
      connectAcpAgent({
        profile: makeFakeProfile(tempDir, { scenario: "init-version-error", trace: path.join(tempDir, "init-version.jsonl") }),
        cwd: tempDir,
        requestTimeoutMs: 3000
      }),
      (error) => {
        assert.ok(error instanceof AcpError);
        assert.equal(error.code, "protocol_version_unsupported");
        assert.equal(error.retryable, false);
        assert.equal(error.details.requested, 1);
        assert.equal(error.details.returned, 2);
        assert.equal(error.details.jsonrpc_code, -32022);
        return true;
      }
    );
    await waitFor(() => getTrackedProcessCount() === 0, { timeoutMs: 3000, description: "failed handshake cleanup" });
  } finally {
    removeTempDir(tempDir);
  }
});

test("invalid JSON lines on stdout are recorded as bounded redacted diagnostics without breaking handshake", async () => {
  const tempDir = createTempDir();
  const trace = path.join(tempDir, "trace.jsonl");
  let adapter = null;
  const secret = "invalidLineSecretValue";
  try {
    const issues = [];
    const logs = createLogCapture();
    adapter = await connectAcpAgent({
      profile: makeFakeProfile(tempDir, {
        scenario: "invalid-json",
        trace,
        envPassthrough: ["FAKE_ACP_SECRET"]
      }),
      cwd: tempDir,
      env: { ...process.env, FAKE_ACP_SECRET: secret },
      logger: createLogger({ stream: logs.stream, secrets: [secret] }),
      onDiagnostic: (issue) => issues.push(issue),
      requestTimeoutMs: 3000
    });
    assert.equal(adapter.protocolVersion, 1);
    const issue = issues.find((item) => item.type === "invalid_json");
    assert.ok(issue);
    assert.ok(issue.detail.length <= 257);
    assert.equal(issue.detail.includes(secret), false);
    assert.equal(issue.detail.includes("stdout-secret"), false);
    assert.ok(issue.detail.includes("[REDACTED]"));
    const logText = logs.lines().join("\n");
    assert.equal(logText.includes(secret), false);
    assert.equal(logText.includes("stdout-secret"), false);
    await adapter.shutdown();
  } finally {
    await closeSafely(adapter);
    removeTempDir(tempDir);
  }
});

test("launch and spawn failures map to structured errors without touching unrelated processes", async () => {
  const tempDir = createTempDir();
  const otherDir = createTempDir();
  try {
    assert.throws(
      () => launchAcpConnection({
        profile: makeFakeProfile(tempDir, { allowedCwdRoots: [otherDir] }),
        cwd: tempDir
      }),
      (error) => error instanceof AcpError && error.code === "cwd_not_allowed" && error.retryable === false
    );

    assert.throws(
      () => launchAcpConnection({
        profile: makeFakeProfile(tempDir, { command: "bac-definitely-missing-agent-binary" }),
        cwd: tempDir
      }),
      (error) => error instanceof AcpError && error.code === "agent_unavailable" && error.details.reason === "command_not_found"
    );

    assert.throws(
      () => launchAcpConnection({
        profile: makeFakeProfile(tempDir),
        cwd: tempDir,
        spawnImpl: () => {
          const failure = new Error("access denied");
          failure.code = "EACCES";
          throw failure;
        }
      }),
      (error) => {
        assert.ok(error instanceof AcpError);
        assert.equal(error.code, "spawn_failed");
        assert.equal(error.retryable, false);
        assert.equal(error.details.phase, "spawn");
        assert.equal(error.details.reason, "spawn_threw");
        assert.equal(error.details.os_error, "EACCES");
        return true;
      }
    );

    const fakeChild = new EventEmitter();
    fakeChild.stdin = new PassThrough();
    fakeChild.stdout = new PassThrough();
    fakeChild.stderr = new PassThrough();
    fakeChild.kill = () => true;
    fakeChild.pid = undefined;
    fakeChild.exitCode = null;
    fakeChild.signalCode = null;
    setImmediate(() => {
      const failure = new Error("spawn ENOENT");
      failure.code = "ENOENT";
      fakeChild.emit("error", failure);
    });
    const connection = launchAcpConnection({
      profile: makeFakeProfile(tempDir),
      cwd: tempDir,
      spawnImpl: () => fakeChild,
      requestTimeoutMs: 1000
    });
    await assert.rejects(connection.request("initialize", {}, { phase: "initialize" }), (error) => {
      assert.ok(error instanceof AcpError);
      assert.equal(error.code, "spawn_failed");
      assert.equal(error.details.reason, "spawn_error");
      assert.equal(error.details.os_error, "ENOENT");
      return true;
    });
    assert.equal(connection.exitInfo.kind, "spawn_failed");
    assert.equal(connection.exitInfo.spawned, false);
    await connection.close();
    assert.equal(getTrackedProcessCount(), 0);
  } finally {
    removeTempDir(tempDir);
    removeTempDir(otherDir);
  }
});

test("invalid transport options and post-spawn construction failures do not leak child processes", () => {
  const tempDir = createTempDir();
  const trace = path.join(tempDir, "trace.jsonl");
  try {
    const baseline = getTrackedProcessCount();
    for (const options of [{ requestTimeoutMs: 0 }, { requestTimeoutMs: "30" }, { maxLineBytes: 0 }, { maxLineBytes: 1.5 }]) {
      assert.throws(
        () => launchAcpConnection({ profile: makeFakeProfile(tempDir, { trace }), cwd: tempDir, ...options }),
        (error) => error instanceof TypeError
      );
      assert.equal(getTrackedProcessCount(), baseline);
    }
    assert.equal(fs.existsSync(trace), false);

    let killed = false;
    const fakeChild = new EventEmitter();
    fakeChild.stdin = {};
    fakeChild.stdout = new PassThrough();
    fakeChild.stderr = new PassThrough();
    fakeChild.pid = 4242;
    fakeChild.exitCode = null;
    fakeChild.signalCode = null;
    fakeChild.kill = () => {
      killed = true;
      return true;
    };
    assert.throws(
      () => launchAcpConnection({ profile: makeFakeProfile(tempDir), cwd: tempDir, spawnImpl: () => fakeChild }),
      (error) => error instanceof TypeError && error.message.includes("output must be a writable stream")
    );
    assert.equal(killed, true);
    assert.equal(getTrackedProcessCount(), baseline);
  } finally {
    removeTempDir(tempDir);
  }
});

test("session new, prompt, update routing, prompt validation and cancel behave through the v1 adapter", async () => {
  const tempDir = createTempDir();
  const trace = path.join(tempDir, "trace.jsonl");
  let adapter = null;
  try {
    const issues = [];
    const logs = createLogCapture();
    adapter = await connectAcpAgent({
      profile: makeFakeProfile(tempDir, { trace }),
      cwd: tempDir,
      logger: createLogger({ stream: logs.stream }),
      onDiagnostic: (issue) => issues.push(issue),
      requestTimeoutMs: 3000
    });
    const session = await adapter.newSession(tempDir);
    assert.equal(session.sessionId, "fake-session-1");
    assert.equal(session.cwd, tempDir);
    assert.equal(session.replaying, false);
    assert.equal(adapter.getSession(session.sessionId), session);
    const newMessage = readTrace(trace).find((message) => message.method === "session/new");
    assert.deepEqual(newMessage.params, { cwd: tempDir, mcpServers: [] });

    const events = [];
    const unsubscribe = session.onUpdate((event) => events.push(event));
    const promptText = "hello prompt SECRET_PROMPT_TEXT should stay out of logs";
    const outcome = await adapter.prompt(session.sessionId, [{ type: "text", text: promptText }]);
    assert.deepEqual(outcome, { stop_reason: "end_turn" });
    assert.equal(events.length, 2);
    for (const event of events) {
      assert.equal(event.sessionId, session.sessionId);
      assert.equal(event.replay, false);
    }
    assert.equal(events[0].update.sessionUpdate, "agent_message_chunk");
    assert.equal(events[0].update.content.text, "hello from fake agent");
    assert.equal(events[1].update.sessionUpdate, "tool_call");
    assert.equal(events[1].update.toolCallId, "call-1");

    assert.equal(issues.filter((issue) => issue.type === "unknown_session_update").length, 1);
    assert.equal(issues.find((issue) => issue.type === "unknown_session_update").detail, "ghost-session");
    assert.equal(issues.filter((issue) => issue.type === "unknown_notification").length, 1);
    assert.equal(issues.find((issue) => issue.type === "unknown_notification").detail, "x/unknown_notification");

    const promptMessage = readTrace(trace).find((message) => message.method === "session/prompt");
    assert.deepEqual(promptMessage.params, {
      sessionId: session.sessionId,
      prompt: [{ type: "text", text: promptText }]
    });
    const logText = logs.lines().join("\n");
    assert.equal(logText.includes(promptText), false);
    assert.equal(logText.includes("SECRET_PROMPT_TEXT"), false);

    const traceCountBefore = readTrace(trace).length;
    await assert.rejects(
      adapter.prompt(session.sessionId, [{ type: "image", data: "abc" }]),
      (error) => {
        assert.ok(error instanceof AcpError);
        assert.equal(error.code, "unsupported_content_block");
        assert.equal(error.details.index, 0);
        assert.equal(error.details.type, "image");
        return true;
      }
    );
    await assert.rejects(adapter.prompt(session.sessionId, []), (error) => error.code === "invalid_params");
    await assert.rejects(
      adapter.prompt(session.sessionId, [{ type: "text", text: "   " }]),
      (error) => error.code === "invalid_params"
    );
    await assert.rejects(
      adapter.prompt("unknown-session", [{ type: "text", text: "hi" }]),
      (error) => error.code === "protocol_error" && error.details.reason === "unknown_session"
    );
    assert.equal(readTrace(trace).length, traceCountBefore);

    adapter.cancel(session.sessionId);
    await waitFor(
      () => readTrace(trace).some((message) => message.method === "session/cancel" && message.params?.sessionId === session.sessionId),
      { description: "session/cancel trace" }
    );
    assert.throws(
      () => adapter.cancel("unknown-session"),
      (error) => error instanceof AcpError && error.code === "protocol_error" && error.details.reason === "unknown_session"
    );
    unsubscribe();
    await adapter.shutdown();
    assert.equal(adapter.connection.exitInfo.code, 0);
  } finally {
    await closeSafely(adapter);
    removeTempDir(tempDir);
  }
});

test("agent-to-client requests receive -32601, diagnostics deduplicate and permission responses validate input", async () => {
  const tempDir = createTempDir();
  const trace = path.join(tempDir, "trace.jsonl");
  let adapter = null;
  try {
    const issues = [];
    adapter = await connectAcpAgent({
      profile: makeFakeProfile(tempDir, { scenario: "agent-request-after-new", trace }),
      cwd: tempDir,
      onDiagnostic: (issue) => issues.push(issue),
      requestTimeoutMs: 3000
    });
    await adapter.newSession(tempDir);
    await waitFor(
      () => readTrace(trace).filter((message) => !message.method && Object.prototype.hasOwnProperty.call(message, "error")).length === 2,
      { description: "two -32601 responses in trace" }
    );
    const responses = readTrace(trace).filter((message) => !message.method && Object.prototype.hasOwnProperty.call(message, "error"));
    const requestIds = responses.map((response) => response.id);
    assert.equal(new Set(requestIds).size, 2);
    for (const response of responses) {
      assert.equal(response.result, undefined);
      assert.equal(response.error.code, -32601);
      assert.ok(response.error.message.includes("fs/read_text_file"));
    }
    const unsupported = issues.filter((issue) => issue.type === "unsupported_request");
    assert.equal(unsupported.length, 1);
    assert.equal(unsupported[0].detail, "fs/read_text_file");

    assert.throws(
      () => adapter.respondPermission(requestIds[0], { outcome: "cancelled" }),
      (error) => error instanceof AcpError && error.code === "protocol_error" && error.details.reason === "unknown_request_id"
    );
    assert.throws(
      () => adapter.respondPermission(requestIds[0], { outcome: "bogus" }),
      (error) => error instanceof AcpError && error.code === "invalid_params"
    );
    assert.throws(
      () => adapter.respondPermission(requestIds[0], { outcome: "selected" }),
      (error) => error instanceof AcpError && error.code === "invalid_params"
    );
    assert.throws(
      () => adapter.respondPermission({}, { outcome: "cancelled" }),
      (error) => error instanceof AcpError && error.code === "invalid_params"
    );
    await adapter.shutdown();
  } finally {
    await closeSafely(adapter);
    removeTempDir(tempDir);
  }
});

test("adapter passes the real requestId to deferred agent request handlers and respondPermission responds with it", async () => {
  const tempDir = createTempDir();
  const trace = path.join(tempDir, "trace.jsonl");
  let adapter = null;
  try {
    const deferred = [];
    adapter = await connectAcpAgent({
      profile: makeFakeProfile(tempDir, { scenario: "agent-permission-request", trace }),
      cwd: tempDir,
      requestTimeoutMs: 3000,
      onAgentRequest: (method, params, context) => {
        deferred.push({ method, params, requestId: context.requestId, context });
        return { deferred: true };
      }
    });
    await adapter.newSession(tempDir);
    await waitFor(() => deferred.length === 1, { description: "deferred permission request via adapter" });
    assert.equal(deferred[0].method, "session/request_permission");
    assert.ok(typeof deferred[0].requestId === "number" || typeof deferred[0].requestId === "string");
    assert.equal(typeof deferred[0].context.respondResult, "function");

    adapter.respondPermission(deferred[0].requestId, { outcome: "selected", optionId: "allow_once" });
    await waitFor(
      () => readTrace(trace).some((message) => !message.method && message.id === deferred[0].requestId && Object.prototype.hasOwnProperty.call(message, "result")),
      { description: "permission response written with the real requestId" }
    );
    const response = readTrace(trace).find((message) => !message.method && message.id === deferred[0].requestId && Object.prototype.hasOwnProperty.call(message, "result"));
    assert.deepEqual(response.result, { outcome: { outcome: "selected", optionId: "allow_once" } });
    assert.throws(
      () => adapter.respondPermission(deferred[0].requestId, { outcome: "cancelled" }),
      (error) => error instanceof AcpError && error.code === "protocol_error" && error.details.reason === "unknown_request_id"
    );
    await adapter.shutdown();
  } finally {
    await closeSafely(adapter);
    removeTempDir(tempDir);
  }
});

test("undeclared loadSession and resume capabilities are never called", async () => {
  const tempDir = createTempDir();
  const trace = path.join(tempDir, "trace.jsonl");
  let adapter = null;
  try {
    adapter = await connectAcpAgent({
      profile: makeFakeProfile(tempDir, { scenario: "no-capabilities", trace }),
      cwd: tempDir,
      requestTimeoutMs: 3000
    });
    assert.deepEqual(adapter.capabilities, {
      loadSession: false,
      promptCapabilities: { image: false, audio: false, embeddedContext: false },
      mcpCapabilities: { http: false, sse: false },
      sessionCapabilities: { resume: false, list: false }
    });
    await assert.rejects(adapter.loadSession("sess-x", tempDir), (error) => {
      assert.ok(error instanceof AcpError);
      assert.equal(error.code, "session_unresumable");
      assert.equal(error.details.reason, "capability_not_declared");
      assert.equal(error.details.capability, "loadSession");
      assert.equal(error.details.method, "session/load");
      return true;
    });
    await assert.rejects(adapter.resumeSession("sess-x", tempDir), (error) => {
      assert.ok(error instanceof AcpError);
      assert.equal(error.code, "session_unresumable");
      assert.equal(error.details.reason, "capability_not_declared");
      assert.deepEqual(error.details.capabilities, { loadSession: false, resume: false });
      return true;
    });
    assert.equal(adapter.getSession("sess-x"), null);
    assert.deepEqual(readTrace(trace).map((message) => message.method), ["initialize"]);
    await adapter.shutdown();
  } finally {
    await closeSafely(adapter);
    removeTempDir(tempDir);
  }
});

test("loadSession replays updates with replay=true and resumeSession prefers session/resume when declared", async () => {
  const tempDir = createTempDir();
  const trace = path.join(tempDir, "trace.jsonl");
  let adapter = null;
  try {
    const issues = [];
    const observedUpdates = [];
    adapter = await connectAcpAgent({
      profile: makeFakeProfile(tempDir, { trace }),
      cwd: tempDir,
      onDiagnostic: (issue) => issues.push(issue),
      onSessionUpdate: (sessionId, update, meta) => observedUpdates.push({ sessionId, update, meta }),
      requestTimeoutMs: 3000
    });
    const loadEvents = [];
    const loaded = await adapter.loadSession("sess-load", tempDir, {
      onUpdate: (event) => loadEvents.push(event)
    });
    assert.equal(loaded.sessionId, "sess-load");
    assert.equal(loaded.replaying, false);
    const loadMessage = readTrace(trace).find((message) => message.method === "session/load");
    assert.deepEqual(loadMessage.params, { sessionId: "sess-load", cwd: tempDir, mcpServers: [] });
    const replayEvent = loadEvents.find((event) => event.update.content?.text === "replayed");
    assert.ok(replayEvent);
    assert.equal(replayEvent.replay, true);
    assert.equal(replayEvent.sessionId, "sess-load");
    await waitFor(() => loadEvents.some((event) => event.update.content?.text === "post-load"), {
      description: "post-load update delivery"
    });
    const postLoad = loadEvents.find((event) => event.update.content?.text === "post-load");
    assert.equal(postLoad.replay, false);
    const observedReplay = observedUpdates.find((entry) => entry.update.content?.text === "replayed");
    assert.ok(observedReplay);
    assert.equal(observedReplay.sessionId, "sess-load");
    assert.equal(observedReplay.meta.replay, true);
    const observedPostLoad = observedUpdates.find((entry) => entry.update.content?.text === "post-load");
    assert.ok(observedPostLoad);
    assert.equal(observedPostLoad.meta.replay, false);
    const ghost = issues.find((issue) => issue.type === "unknown_session_update");
    assert.ok(ghost);
    assert.equal(ghost.detail, "ghost-session-load");

    const resumed = await adapter.resumeSession("sess-resume", tempDir);
    assert.equal(resumed.sessionId, "sess-resume");
    const messages = readTrace(trace);
    const resumeMessage = messages.find((message) => message.method === "session/resume");
    assert.deepEqual(resumeMessage.params, { sessionId: "sess-resume", cwd: tempDir, mcpServers: [] });
    assert.equal(
      messages.filter((message) => message.method === "session/load" && message.params?.sessionId === "sess-resume").length,
      0
    );
    await adapter.shutdown();
  } finally {
    await closeSafely(adapter);
    removeTempDir(tempDir);
  }
});

test("resumeSession falls back to session/load when session/resume returns -32601 and loadSession is declared", async () => {
  const tempDir = createTempDir();
  const trace = path.join(tempDir, "trace.jsonl");
  let adapter = null;
  try {
    const issues = [];
    adapter = await connectAcpAgent({
      profile: makeFakeProfile(tempDir, { scenario: "resume-method-not-found", trace }),
      cwd: tempDir,
      onDiagnostic: (issue) => issues.push(issue),
      requestTimeoutMs: 3000
    });
    const events = [];
    const session = await adapter.resumeSession("sess-fb", tempDir, {
      onUpdate: (event) => events.push(event)
    });
    assert.equal(session.sessionId, "sess-fb");
    const messages = readTrace(trace);
    assert.deepEqual(messages.map((message) => message.method), ["initialize", "session/resume", "session/load"]);
    assert.deepEqual(messages[1].params, { sessionId: "sess-fb", cwd: tempDir, mcpServers: [] });
    assert.deepEqual(messages[2].params, { sessionId: "sess-fb", cwd: tempDir, mcpServers: [] });
    const replayed = events.find((event) => event.update.content?.text === "replayed");
    assert.ok(replayed);
    assert.equal(replayed.replay, true);
    assert.ok(issues.some((issue) => issue.type === "unknown_session_update" && issue.detail === "ghost-session-load"));
    await adapter.shutdown();
  } finally {
    await closeSafely(adapter);
    removeTempDir(tempDir);
  }
});

test("resumeSession maps missing sessions to session_unresumable without creating a new session", async () => {
  const tempDir = createTempDir();
  const trace = path.join(tempDir, "trace.jsonl");
  let adapter = null;
  try {
    adapter = await connectAcpAgent({
      profile: makeFakeProfile(tempDir, { scenario: "resume-not-found", trace }),
      cwd: tempDir,
      requestTimeoutMs: 3000
    });
    await assert.rejects(adapter.resumeSession("sess-missing", tempDir), (error) => {
      assert.ok(error instanceof AcpError);
      assert.equal(error.code, "session_unresumable");
      assert.equal(error.retryable, false);
      assert.equal(error.details.phase, "session_resume");
      assert.equal(error.details.reason, "resume_failed");
      assert.equal(error.details.jsonrpc_code, -32002);
      assert.equal(error.details.session_id, "sess-missing");
      return true;
    });
    assert.deepEqual(readTrace(trace).map((message) => message.method), ["initialize", "session/resume"]);
    assert.equal(adapter.getSession("sess-missing"), null);
    await adapter.shutdown();
  } finally {
    await closeSafely(adapter);
    removeTempDir(tempDir);
  }
});

test("resumeSession uses session/load directly when only loadSession is declared", async () => {
  const tempDir = createTempDir();
  const trace = path.join(tempDir, "trace.jsonl");
  let adapter = null;
  try {
    adapter = await connectAcpAgent({
      profile: makeFakeProfile(tempDir, { scenario: "load-only", trace }),
      cwd: tempDir,
      requestTimeoutMs: 3000
    });
    assert.equal(adapter.capabilities.loadSession, true);
    assert.equal(adapter.capabilities.sessionCapabilities.resume, false);
    const events = [];
    const session = await adapter.resumeSession("sess-load-only", tempDir, {
      onUpdate: (event) => events.push(event)
    });
    assert.equal(session.sessionId, "sess-load-only");
    assert.deepEqual(readTrace(trace).map((message) => message.method), ["initialize", "session/load"]);
    const replayed = events.find((event) => event.update.content?.text === "replayed");
    assert.ok(replayed);
    assert.equal(replayed.replay, true);
    await adapter.shutdown();
  } finally {
    await closeSafely(adapter);
    removeTempDir(tempDir);
  }
});

test("authentication errors from session/new and session/prompt map to auth_required", async () => {
  const tempDir = createTempDir();
  let adapter = null;
  try {
    adapter = await connectAcpAgent({
      profile: makeFakeProfile(tempDir, { scenario: "auth-required-session-new" }),
      cwd: tempDir,
      requestTimeoutMs: 3000
    });
    assert.ok(adapter.authMethods.length > 0);
    await assert.rejects(adapter.newSession(tempDir), (error) => {
      assert.ok(error instanceof AcpError);
      assert.equal(error.code, "auth_required");
      assert.equal(error.retryable, false);
      assert.equal(error.details.phase, "session_new");
      assert.equal(error.details.method, "session/new");
      assert.equal(error.details.jsonrpc_code, -32000);
      return true;
    });
    await adapter.shutdown();
    adapter = null;

    adapter = await connectAcpAgent({
      profile: makeFakeProfile(tempDir, { scenario: "prompt-auth-error" }),
      cwd: tempDir,
      requestTimeoutMs: 3000
    });
    const session = await adapter.newSession(tempDir);
    await assert.rejects(adapter.prompt(session.sessionId, [{ type: "text", text: "hello" }]), (error) => {
      assert.ok(error instanceof AcpError);
      assert.equal(error.code, "auth_required");
      assert.equal(error.details.phase, "turn_running");
      assert.equal(error.details.method, "session/prompt");
      assert.equal(error.details.jsonrpc_code, -32000);
      return true;
    });
    await adapter.shutdown();
  } finally {
    await closeSafely(adapter);
    removeTempDir(tempDir);
  }
});

test("JSON-RPC errors from session methods map to agent_error with redacted agent messages", async () => {
  const tempDir = createTempDir();
  let adapter = null;
  try {
    const cases = [
      ["prompt-error", -32602],
      ["prompt-error-internal", -32603]
    ];
    for (const [scenario, jsonrpcCode] of cases) {
      adapter = await connectAcpAgent({
        profile: makeFakeProfile(tempDir, { scenario }),
        cwd: tempDir,
        requestTimeoutMs: 3000
      });
      const session = await adapter.newSession(tempDir);
      await assert.rejects(adapter.prompt(session.sessionId, [{ type: "text", text: "hello" }]), (error) => {
        assert.ok(error instanceof AcpError);
        assert.equal(error.code, "agent_error");
        assert.equal(error.retryable, false);
        assert.equal(error.details.phase, "turn_running");
        assert.equal(error.details.method, "session/prompt");
        assert.equal(error.details.jsonrpc_code, jsonrpcCode);
        if (jsonrpcCode === -32602) {
          assert.equal(error.details.agent_message.includes("promptSecretValue"), false);
          assert.ok(error.details.agent_message.includes("token=[REDACTED]"));
          assert.equal(error.message.includes("promptSecretValue"), false);
        } else {
          assert.equal(error.details.agent_message, "Internal agent failure");
        }
        return true;
      });
      await adapter.shutdown();
      adapter = null;
    }
  } finally {
    await closeSafely(adapter);
    removeTempDir(tempDir);
  }
});

test("session/prompt has no wall-clock timeout and a late stopReason still resolves", async () => {
  const tempDir = createTempDir();
  const trace = path.join(tempDir, "trace.jsonl");
  let adapter = null;
  try {
    adapter = await connectAcpAgent({
      profile: makeFakeProfile(tempDir, {
        scenario: "slow-prompt",
        trace,
        delayMs: 200,
        stopReason: "refusal"
      }),
      cwd: tempDir,
      requestTimeoutMs: 60,
      initializeTimeoutMs: 5000,
      sessionSetupTimeoutMs: 5000
    });
    const session = await adapter.newSession(tempDir);
    const started = Date.now();
    const outcome = await adapter.prompt(session.sessionId, [{ type: "text", text: "slow turn" }]);
    assert.deepEqual(outcome, { stop_reason: "refusal" });
    assert.ok(Date.now() - started >= 150);
    assert.equal(adapter.connection.transport.pendingCount, 0);
    await adapter.shutdown();
    assert.equal(adapter.connection.exitInfo.code, 0);
  } finally {
    await closeSafely(adapter);
    removeTempDir(tempDir);
  }
});

test("session new, load and resume enforce the profile absolute cwd whitelist", async () => {
  const dirA = createTempDir("bac-acp-a-");
  const dirB = createTempDir("bac-acp-b-");
  const trace = path.join(dirA, "trace.jsonl");
  let adapter = null;
  try {
    adapter = await connectAcpAgent({
      profile: makeFakeProfile(dirA, { trace }),
      cwd: dirA,
      requestTimeoutMs: 3000
    });
    const outsideCalls = [
      ["newSession", () => adapter.newSession(dirB)],
      ["loadSession", () => adapter.loadSession("sess-x", dirB)],
      ["resumeSession", () => adapter.resumeSession("sess-x", dirB)]
    ];
    for (const [label, call] of outsideCalls) {
      await assert.rejects(call(), (error) => {
        assert.ok(error instanceof AcpError, label);
        assert.equal(error.code, "cwd_not_allowed", label);
        assert.equal(error.retryable, false, label);
        assert.equal(error.details.reason, "outside_allowed_roots", label);
        return true;
      });
    }
    const relativeCalls = [
      ["newSession", () => adapter.newSession("relative/path")],
      ["loadSession", () => adapter.loadSession("sess-x", "relative/path")],
      ["resumeSession", () => adapter.resumeSession("sess-x", "relative/path")]
    ];
    for (const [label, call] of relativeCalls) {
      await assert.rejects(call(), (error) => {
        assert.ok(error instanceof AcpError, label);
        assert.equal(error.code, "cwd_not_allowed", label);
        assert.equal(error.details.reason, "cwd_not_absolute", label);
        return true;
      });
    }
    assert.deepEqual(readTrace(trace).map((message) => message.method), ["initialize"]);
    assert.equal(adapter.getSession("sess-x"), null);
    await adapter.shutdown();
  } finally {
    await closeSafely(adapter);
    removeTempDir(dirA);
    removeTempDir(dirB);
  }
});

test("session restore keeps request_timeout and process_exited instead of session_unresumable", async () => {
  const tempDir = createTempDir();
  let adapter = null;
  try {
    adapter = await connectAcpAgent({
      profile: makeFakeProfile(tempDir, { scenario: "resume-no-response" }),
      cwd: tempDir,
      requestTimeoutMs: 3000,
      sessionSetupTimeoutMs: 30
    });
    await assert.rejects(adapter.resumeSession("sess-resume-timeout", tempDir), (error) => {
      assert.ok(error instanceof AcpError);
      assert.equal(error.code, "request_timeout");
      assert.equal(error.retryable, false);
      assert.equal(error.details.phase, "session_resume");
      assert.equal(error.details.method, "session/resume");
      assert.equal(error.details.timeout_ms, 30);
      assert.ok(Number.isInteger(error.details.request_id));
      assert.equal(error.details.session_id, "sess-resume-timeout");
      return true;
    });
    assert.equal(adapter.getSession("sess-resume-timeout"), null);
    await adapter.shutdown();
    adapter = null;

    adapter = await connectAcpAgent({
      profile: makeFakeProfile(tempDir, { scenario: "load-no-response" }),
      cwd: tempDir,
      requestTimeoutMs: 3000,
      sessionSetupTimeoutMs: 30
    });
    await assert.rejects(adapter.loadSession("sess-load-timeout", tempDir), (error) => {
      assert.ok(error instanceof AcpError);
      assert.equal(error.code, "request_timeout");
      assert.equal(error.retryable, false);
      assert.equal(error.details.phase, "session_load");
      assert.equal(error.details.method, "session/load");
      assert.equal(error.details.timeout_ms, 30);
      assert.ok(Number.isInteger(error.details.request_id));
      assert.equal(error.details.session_id, "sess-load-timeout");
      return true;
    });
    assert.equal(adapter.getSession("sess-load-timeout"), null);
    await adapter.shutdown();
    adapter = null;

    adapter = await connectAcpAgent({
      profile: makeFakeProfile(tempDir, { scenario: "resume-exit" }),
      cwd: tempDir,
      requestTimeoutMs: 3000,
      sessionSetupTimeoutMs: 5000
    });
    await assert.rejects(adapter.resumeSession("sess-resume-exit", tempDir), (error) => {
      assert.ok(error instanceof AcpError);
      assert.equal(error.code, "process_exited");
      assert.equal(error.details.phase, "session_resume");
      assert.equal(error.details.method, "session/resume");
      assert.equal(error.details.session_id, "sess-resume-exit");
      return true;
    });
    assert.equal(adapter.getSession("sess-resume-exit"), null);
    await adapter.shutdown();
  } finally {
    await closeSafely(adapter);
    removeTempDir(tempDir);
  }
});

test("session resume authentication errors keep auth_required and include session_id", async () => {
  const tempDir = createTempDir();
  let adapter = null;
  try {
    adapter = await connectAcpAgent({
      profile: makeFakeProfile(tempDir, { scenario: "resume-auth-error" }),
      cwd: tempDir,
      requestTimeoutMs: 3000
    });
    await assert.rejects(adapter.resumeSession("sess-resume-auth", tempDir), (error) => {
      assert.ok(error instanceof AcpError);
      assert.equal(error.code, "auth_required");
      assert.equal(error.retryable, false);
      assert.equal(error.details.phase, "session_resume");
      assert.equal(error.details.method, "session/resume");
      assert.equal(error.details.jsonrpc_code, -32000);
      assert.equal(error.details.agent_message, "Authentication required");
      assert.equal(error.details.session_id, "sess-resume-auth");
      return true;
    });
    assert.equal(adapter.getSession("sess-resume-auth"), null);
    await adapter.shutdown();
  } finally {
    await closeSafely(adapter);
    removeTempDir(tempDir);
  }
});

test("agent exit during a pending prompt rejects with process_exited and notifies exit listeners", async () => {
  const tempDir = createTempDir();
  let adapter = null;
  try {
    adapter = await connectAcpAgent({
      profile: makeFakeProfile(tempDir, { scenario: "exit-on-prompt" }),
      cwd: tempDir,
      requestTimeoutMs: 3000
    });
    const session = await adapter.newSession(tempDir);
    const exits = [];
    adapter.connection.onExit((info) => exits.push(info));
    const pid = adapter.connection.pid;
    await assert.rejects(
      adapter.prompt(session.sessionId, [{ type: "text", text: "bye" }]),
      (error) => {
        assert.ok(error instanceof AcpError);
        assert.equal(error.code, "process_exited");
        assert.equal(error.retryable, false);
        return true;
      }
    );
    await waitFor(() => adapter.connection.exitInfo !== null && !isProcessAlive(pid), {
      timeoutMs: 3000,
      description: "agent process exit"
    });
    assert.equal(adapter.connection.exitInfo.code, 7);
    assert.equal(adapter.connection.exitInfo.spawned, true);
    assert.equal(exits.length, 1);
    assert.equal(exits[0].code, 7);
    await assert.rejects(adapter.newSession(tempDir), (error) => {
      assert.ok(error instanceof AcpError);
      assert.equal(error.code, "process_exited");
      assert.equal(error.details.reason, "connection_closed");
      return true;
    });
    await adapter.shutdown();
  } finally {
    await closeSafely(adapter);
    removeTempDir(tempDir);
  }
});

test("process exit convergence waits for trailing stdout responses and stderr after the exit event", { timeout: 10000 }, async () => {
  const tempDir = createTempDir();
  try {
    const runCase = async ({ method, params, requestOptions, responseMessage, expect }) => {
      const child = createFakeChild();
      const connection = launchAcpConnection({
        profile: makeFakeProfile(tempDir),
        cwd: tempDir,
        spawnImpl: () => child,
        requestTimeoutMs: 1000,
        exitStreamDrainMs: 500
      });
      try {
        child.emit("spawn");
        const pending = connection.request(method, params, requestOptions);
        let settled = false;
        pending.then(() => { settled = true; }, () => { settled = true; });
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(settled, false);
        child.emit("exit", 0, null);
        assert.equal(connection.state, "exiting");
        assert.equal(connection.exitInfo, null);
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(settled, false);
        child.stderr.write("trailing stderr token=stTsSecretValue\n");
        child.stdout.write(`${JSON.stringify(responseMessage)}\n`);
        child.stdout.end();
        child.stderr.end();
        await expect(pending);
        await waitFor(() => connection.exitInfo !== null, { timeoutMs: 1500, description: "exit convergence after stream drain" });
        assert.equal(connection.exitInfo.kind, "exit");
        assert.equal(connection.exitInfo.code, 0);
        assert.equal(connection.exitInfo.spawned, true);
        const summary = connection.stderrSummary;
        assert.ok(summary.text.includes("trailing stderr"));
        assert.equal(summary.text.includes("stTsSecretValue"), false);
        assert.ok(summary.text.includes("token=[REDACTED]"));
      } finally {
        await connection.close({ gracefulMs: 50, killTimeoutMs: 100 }).catch(() => {});
      }
    };

    await runCase({
      method: "initialize",
      params: { protocolVersion: 1 },
      requestOptions: { phase: "initialize" },
      responseMessage: { jsonrpc: "2.0", id: 1, result: { protocolVersion: 1, agentCapabilities: {} } },
      expect: async (pending) => assert.deepEqual(await pending, { protocolVersion: 1, agentCapabilities: {} })
    });
    await runCase({
      method: "initialize",
      params: { protocolVersion: 1 },
      requestOptions: { phase: "initialize" },
      responseMessage: { jsonrpc: "2.0", id: 1, error: { code: -32000, message: "Authentication required" } },
      expect: async (pending) => {
        await assert.rejects(pending, (error) => {
          assert.ok(error instanceof AcpError);
          assert.equal(error.code, "auth_required");
          assert.equal(error.details.jsonrpc_code, -32000);
          assert.equal(error.details.phase, "initialize");
          return true;
        });
      }
    });
    await runCase({
      method: "initialize",
      params: { protocolVersion: 1 },
      requestOptions: { phase: "initialize" },
      responseMessage: { jsonrpc: "2.0", id: 1, error: { code: -32022, message: "Unsupported version", data: { requested: 1, returned: 2 } } },
      expect: async (pending) => {
        await assert.rejects(pending, (error) => {
          assert.ok(error instanceof AcpError);
          assert.equal(error.code, "protocol_version_unsupported");
          assert.equal(error.details.returned, 2);
          return true;
        });
      }
    });
    await runCase({
      method: "session/prompt",
      params: { sessionId: "s-1", prompt: [{ type: "text", text: "late" }] },
      requestOptions: { phase: "turn_running", timeoutMs: null },
      responseMessage: { jsonrpc: "2.0", id: 1, result: { stopReason: "end_turn" } },
      expect: async (pending) => assert.deepEqual(await pending, { stopReason: "end_turn" })
    });
  } finally {
    removeTempDir(tempDir);
  }
});

test("stream drain fallback finalizes exit without EOF on either pipe", async () => {
  const tempDir = createTempDir();
  const child = createFakeChild();
  const connection = launchAcpConnection({
    profile: makeFakeProfile(tempDir), cwd: tempDir,
    spawnImpl: () => child, exitStreamDrainMs: 80
  });
  try {
    child.emit("spawn");
    const exitedAt = performance.now();
    child.emit("exit", 0, null);
    assert.equal(connection.state, "exiting");
    assert.equal(connection.exitInfo, null);
    await waitFor(() => connection.exitInfo !== null, { timeoutMs: 1000, description: "drain timeout without EOF" });
    assert.ok(performance.now() - exitedAt < 400, "drain exceeded 400 ms without EOF");
    assert.equal(connection.exitInfo.kind, "exit");
    assert.equal(connection.exitInfo.code, 0);
  } finally {
    child.stdout.end();
    child.stderr.end();
    await connection.close();
    removeTempDir(tempDir);
  }
});

test("stream drain fallback converges when a grandchild keeps stdout and stderr open", { timeout: 5000 }, async () => {
  const tempDir = createTempDir();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let deadline;
  let expired = false;
  let adapter = null;
  try {
    let exited = false;
    adapter = await connectAcpAgent({
      profile: makeFakeProfile(tempDir, { scenario: "grandchild-holds-pipes" }),
      spawnImpl(...args) {
        const child = spawn(...args);
        // Windows can deliver EOF before the grandchild exits. Hold both forwarding streams open.
        child.stdout = child.stdout.pipe(stdout, { end: false });
        child.stderr = child.stderr.pipe(stderr, { end: false });
        child.once("exit", () => {
          exited = true;
          deadline = setTimeout(() => { expired = true; }, 400);
        });
        return child;
      },
      cwd: tempDir,
      requestTimeoutMs: 2000,
      initializeTimeoutMs: 2000,
      exitStreamDrainMs: 80
    });
    assert.equal(adapter.protocolVersion, 1);
    adapter.connection.onExit(() => clearTimeout(deadline));
    await waitFor(() => adapter.connection.exitInfo !== null, {
      timeoutMs: 1200,
      description: "grandchild pipe fallback convergence"
    });
    assert.equal(adapter.connection.exitInfo.kind, "exit");
    assert.equal(adapter.connection.exitInfo.code, 0);
    assert.equal(exited, true);
    assert.equal(expired, false, "drain exceeded 400 ms with inherited pipes");
    await adapter.shutdown();
  } finally {
    clearTimeout(deadline);
    stdout.destroy();
    stderr.destroy();
    await closeSafely(adapter);
    removeTempDir(tempDir);
  }
});

test("real process exit does not drop trailing initialize, auth/version errors, terminal responses or stderr", { timeout: 30000 }, async () => {
  const tempDir = createTempDir();
  const silentLogger = { info() {}, warn() {}, error() {}, redact: (value) => value };
  try {
    for (let i = 0; i < 8; i += 1) {
      let adapter = null;
      const secret = `stressSecretValue${i}`;
      try {
        adapter = await connectAcpAgent({
          profile: makeFakeProfile(tempDir, {
            scenario: "exit-after-init-response",
            stderrBytes: 2048,
            envPassthrough: ["FAKE_ACP_SECRET"]
          }),
          cwd: tempDir,
          env: { ...process.env, FAKE_ACP_SECRET: secret },
          logger: silentLogger,
          requestTimeoutMs: 3000
        });
        assert.equal(adapter.protocolVersion, 1);
        await waitFor(() => adapter.connection.exitInfo !== null, {
          timeoutMs: 2000,
          description: "stress initialize exit convergence"
        });
        assert.equal(adapter.connection.exitInfo.code, 0);
        const summary = adapter.connection.stderrSummary;
        assert.ok(summary.total_bytes > 2048);
        assert.equal(summary.text.includes(secret), false);
        assert.ok(summary.text.includes("[REDACTED]"));
        await adapter.shutdown();
        adapter = null;
      } finally {
        await closeSafely(adapter);
      }
    }

    for (let i = 0; i < 5; i += 1) {
      await assert.rejects(
        connectAcpAgent({
          profile: makeFakeProfile(tempDir, { scenario: "exit-after-auth-error" }),
          cwd: tempDir,
          logger: silentLogger,
          requestTimeoutMs: 3000
        }),
        (error) => error instanceof AcpError && error.code === "auth_required" && error.details.jsonrpc_code === -32000
      );
      await waitFor(() => getTrackedProcessCount() === 0, {
        timeoutMs: 2000,
        description: "auth error process cleanup"
      });
    }

    for (let i = 0; i < 5; i += 1) {
      await assert.rejects(
        connectAcpAgent({
          profile: makeFakeProfile(tempDir, { scenario: "exit-after-version-error" }),
          cwd: tempDir,
          logger: silentLogger,
          requestTimeoutMs: 3000
        }),
        (error) => error instanceof AcpError && error.code === "protocol_version_unsupported" && error.details.returned === 2
      );
      await waitFor(() => getTrackedProcessCount() === 0, {
        timeoutMs: 2000,
        description: "version error process cleanup"
      });
    }

    for (let i = 0; i < 6; i += 1) {
      let adapter = null;
      try {
        adapter = await connectAcpAgent({
          profile: makeFakeProfile(tempDir, { scenario: "exit-after-prompt-response" }),
          cwd: tempDir,
          logger: silentLogger,
          requestTimeoutMs: 3000,
          sessionSetupTimeoutMs: 3000
        });
        const session = await adapter.newSession(tempDir);
        const outcome = await adapter.prompt(session.sessionId, [{ type: "text", text: "bye" }]);
        assert.deepEqual(outcome, { stop_reason: "end_turn" });
        await waitFor(() => adapter.connection.exitInfo !== null, {
          timeoutMs: 2000,
          description: "stress prompt exit convergence"
        });
        assert.equal(adapter.connection.exitInfo.code, 0);
        await adapter.shutdown();
        adapter = null;
      } finally {
        await closeSafely(adapter);
      }
    }
  } finally {
    removeTempDir(tempDir);
  }
});

test("abnormal exit shortly after initialize is detected and closes the adapter", async () => {
  const tempDir = createTempDir();
  let adapter = null;
  try {
    const connection = launchAcpConnection({
      profile: makeFakeProfile(tempDir, { scenario: "exit-after-init" }),
      cwd: tempDir,
      requestTimeoutMs: 3000
    });
    adapter = new AcpV1Adapter(connection);
    await adapter.initialize();
    await waitFor(() => connection.exitInfo !== null, { timeoutMs: 3000, description: "abnormal exit detection" });
    assert.equal(connection.exitInfo.code, 3);
    assert.equal(connection.exitInfo.spawned, true);
    assert.equal(connection.state, "closed");
    await assert.rejects(adapter.newSession(tempDir), (error) => {
      assert.ok(error instanceof AcpError);
      assert.equal(error.code, "process_exited");
      assert.equal(error.details.reason, "connection_closed");
      return true;
    });
    await adapter.shutdown();
  } finally {
    await closeSafely(adapter);
    removeTempDir(tempDir);
  }
});

test("graceful shutdown ends stdin, terminates the owned process and is idempotent", async () => {
  const tempDir = createTempDir();
  let adapter = null;
  try {
    adapter = await connectAcpAgent({
      profile: makeFakeProfile(tempDir),
      cwd: tempDir,
      requestTimeoutMs: 3000
    });
    const pid = adapter.connection.pid;
    assert.equal(adapter.connection.state, "open");
    assert.equal(isProcessAlive(pid), true);
    await adapter.shutdown();
    assert.equal(adapter.connection.state, "closed");
    assert.ok(adapter.connection.exitInfo);
    assert.equal(adapter.connection.exitInfo.code, 0);
    assert.equal(adapter.connection.exitInfo.spawned, true);
    await waitFor(() => !isProcessAlive(pid), { timeoutMs: 3000, description: "graceful process exit" });
    await adapter.shutdown();
    await assert.rejects(adapter.newSession(tempDir), (error) => {
      assert.ok(error instanceof AcpError);
      assert.equal(error.code, "process_exited");
      return true;
    });
  } finally {
    await closeSafely(adapter);
    removeTempDir(tempDir);
  }
});

test("stderr capture is bounded and redacted and logs omit prompts and secrets", async () => {
  const tempDir = createTempDir();
  let adapter = null;
  const secret = "stderrSecretValue123";
  const promptText = "PROMPT_SECRET_SHOULD_NOT_APPEAR_IN_LOGS";
  try {
    const logs = createLogCapture();
    adapter = await connectAcpAgent({
      profile: makeFakeProfile(tempDir, {
        stderrBytes: 40000,
        envPassthrough: ["FAKE_ACP_SECRET"]
      }),
      cwd: tempDir,
      env: { ...process.env, FAKE_ACP_SECRET: secret },
      stderrLimitBytes: 4096,
      logger: createLogger({ stream: logs.stream, secrets: [secret] }),
      requestTimeoutMs: 3000
    });
    const session = await adapter.newSession(tempDir);
    await adapter.prompt(session.sessionId, [{ type: "text", text: promptText }]);
    await adapter.shutdown();

    const summary = adapter.connection.stderrSummary;
    assert.equal(summary.max_bytes, 4096);
    assert.ok(summary.retained_bytes <= 4096);
    assert.ok(summary.bytes <= 4096);
    assert.ok(summary.total_bytes > 40000);
    assert.equal(summary.truncated, true);
    assert.ok(summary.text.includes("[REDACTED]"));

    const forbidden = [secret, "seededCredentialValue123", "fakeTokenValue", promptText, "PROMPT_SECRET_SHOULD_NOT_APPEAR_IN_LOGS"];
    for (const value of forbidden) {
      assert.equal(summary.text.includes(value), false, `stderr summary leaked ${value}`);
    }
    const logText = logs.lines().join("\n");
    for (const value of forbidden) {
      assert.equal(logText.includes(value), false, `logs leaked ${value}`);
    }
    const records = logs.records();
    assert.ok(records.length >= 1);
    for (const record of records) {
      for (const key of Object.keys(record)) {
        assert.ok(["ts", "level", "event", ...ALLOWED_LOG_FIELDS].includes(key), `unexpected log field ${key}`);
      }
    }
  } finally {
    await closeSafely(adapter);
    removeTempDir(tempDir);
  }
});

test("process exit hook terminates owned child processes when the plugin process exits", async () => {
  const tempDir = createTempDir();
  const pidFile = path.join(tempDir, "child.pid");
  let pid = null;
  try {
    const helper = spawn(process.execPath, [exitCleanupHelperPath, repoRoot, tempDir, pidFile], {
      stdio: "ignore",
      windowsHide: true
    });
    const exitCode = await new Promise((resolve, reject) => {
      helper.once("error", reject);
      helper.once("exit", (code) => resolve(code));
    });
    assert.equal(exitCode, 0);
    await waitFor(() => fs.existsSync(pidFile), { description: "pid file written" });
    pid = Number(fs.readFileSync(pidFile, "utf8").trim());
    assert.ok(Number.isInteger(pid) && pid > 0);
    await waitFor(() => !isProcessAlive(pid), {
      timeoutMs: 4000,
      description: "owned child termination after parent exit"
    });
  } finally {
    if (pid !== null && isProcessAlive(pid)) {
      try {
        process.kill(pid);
      } catch {
        // Best effort cleanup if the assertion failed.
      }
    }
    removeTempDir(tempDir);
  }
});

test("connection layer sources do not reference Bunny matter files or MiniMax Code state paths", () => {
  const acpDir = path.join(repoRoot, "src", "acp");
  const files = fs.readdirSync(acpDir).filter((name) => name.endsWith(".mjs"));
  assert.ok(files.length >= 7);
  const forbidden = [".minimax", "bunny.sqlite", "context.md", "meta.json", "BUNNY_ACP_DATA_DIR"];
  for (const file of files) {
    const content = fs.readFileSync(path.join(acpDir, file), "utf8");
    for (const token of forbidden) {
      assert.equal(content.includes(token), false, `${file} references forbidden state path token ${token}`);
    }
  }
});

test("AcpConnection forwards plan spawnOptions to spawnImpl for Windows cmd wrappers", () => {
  const tempDir = createTempDir();
  try {
    const spacedDir = path.join(tempDir, "space dir");
    fs.mkdirSync(spacedDir, { recursive: true });
    const cmdPath = path.join(spacedDir, "wrapper.cmd");
    fs.writeFileSync(cmdPath, "@echo off\r\necho wrapper\r\n", "utf8");
    const profile = makeFakeProfile(tempDir, { command: cmdPath, args: ["hello world"] });
    const env = {
      ComSpec: "C:" + String.fromCharCode(92) + "Windows" + String.fromCharCode(92) + "System32" + String.fromCharCode(92) + "cmd.exe",
      PATH: spacedDir,
      PATHEXT: ".COM;.EXE;.BAT;.CMD"
    };
    let captured = null;
    assert.throws(
      () => launchAcpConnection({
        profile,
        cwd: tempDir,
        env,
        platform: "win32",
        spawnImpl: (command, args, options) => {
          captured = { command, args, options };
          const failure = new Error("stop after capture");
          failure.code = "EACCES";
          throw failure;
        }
      }),
      (error) => error instanceof AcpError && error.code === "spawn_failed"
    );
    assert.ok(captured);
    assert.equal(captured.command, env.ComSpec);
    assert.deepEqual(captured.args.slice(0, 3), ["/d", "/s", "/c"]);
    assert.equal(captured.options.shell, false);
    assert.equal(captured.options.windowsVerbatimArguments, true);
    const expectedCwd = typeof fs.realpathSync.native === "function" ? fs.realpathSync.native(tempDir) : fs.realpathSync(tempDir);
    assert.equal(
      process.platform === "win32" ? captured.options.cwd.toLowerCase() : captured.options.cwd,
      process.platform === "win32" ? expectedCwd.toLowerCase() : expectedCwd
    );
  } finally {
    removeTempDir(tempDir);
  }
});

test("AcpConnection starts a discovered generic .cmd agent from a spaced path through production spawn options", { skip: process.platform !== "win32" && "requires Windows command wrappers" }, async () => {
  const tempDir = createTempDir();
  const trace = path.join(tempDir, "trace.jsonl");
  let adapter = null;
  try {
    const spacedBin = path.join(tempDir, "bin dir");
    fs.mkdirSync(spacedBin, { recursive: true });
    const cmdPath = path.join(spacedBin, "opencode.cmd");
    const batchLine = "@echo off" + String.fromCharCode(13, 10)
      + '"' + process.execPath + '" "' + fakeAgentPath + '" --trace "' + trace + '" %*'
      + String.fromCharCode(13, 10);
    fs.writeFileSync(cmdPath, batchLine, "utf8");
    const env = {
      SystemRoot: process.env.SystemRoot,
      SystemDrive: process.env.SystemDrive,
      ComSpec: process.env.ComSpec || "cmd.exe",
      PATHEXT: process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD",
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      PATH: spacedBin
    };
    const discovery = await discoverAgents({ dataDir: path.join(tempDir, "data"), env, probeTimeoutMs: 5000 });
    const snapshot = discovery.agents.find((agent) => agent.id === "opencode");
    assert.ok(snapshot);
    assert.equal(snapshot.available, true, JSON.stringify(snapshot));
    assert.equal(snapshot.shim_type, "cmd-wrapper");
    assert.equal(snapshot.resolved_path, cmdPath);
    assert.ok(snapshot.resolved_path.includes(" "));
    const profile = makeFakeProfile(tempDir, {
      command: snapshot.resolved_path,
      args: snapshot.args,
      envPassthrough: [],
      env: {}
    });
    adapter = await connectAcpAgent({
      profile,
      cwd: tempDir,
      env,
      logger: createLogger({ stream: createLogCapture().stream }),
      requestTimeoutMs: 5000
    });
    assert.equal(adapter.protocolVersion, 1);
    assert.equal(adapter.agentInfo.name, "fake-acp-agent");
    const messages = readTrace(trace);
    assert.ok(messages.filter((message) => message.method === "initialize").length >= 2);
    await adapter.shutdown();
    await waitFor(() => !isProcessAlive(adapter.connection.pid), {
      timeoutMs: 3000,
      description: "generic cmd agent exit"
    });
  } finally {
    await closeSafely(adapter);
    removeTempDir(tempDir);
  }
});

test("AcpConnection keeps npm .cmd shims launching node directly", { skip: process.platform !== "win32" && "requires Windows command wrappers" }, async () => {
  const tempDir = createTempDir();
  const trace = path.join(tempDir, "trace.jsonl");
  let adapter = null;
  try {
    const binDir = path.join(tempDir, "bin dir");
    const pkgDir = path.join(binDir, "node_modules", "fake-acp", "bin");
    fs.mkdirSync(pkgDir, { recursive: true });
    const entry = path.join(pkgDir, "cli.mjs");
    fs.writeFileSync(entry, "import " + JSON.stringify(pathToFileURL(fakeAgentPath).href) + ";" + String.fromCharCode(10), "utf8");
    const cmdPath = path.join(binDir, "fake-acp.cmd");
    const BS = String.fromCharCode(92);
    const cmdLine = "@ECHO off" + String.fromCharCode(13, 10)
      + '"%~dp0' + BS + 'node.exe" "%~dp0' + BS + 'node_modules' + BS + 'fake-acp' + BS + 'bin' + BS + 'cli.mjs" %*'
      + String.fromCharCode(13, 10);
    fs.writeFileSync(cmdPath, cmdLine, "utf8");
    const profile = makeFakeProfile(tempDir, {
      command: cmdPath,
      args: ["--trace", trace],
      envPassthrough: [],
      env: {}
    });
    adapter = await connectAcpAgent({
      profile,
      cwd: tempDir,
      logger: createLogger({ stream: createLogCapture().stream }),
      requestTimeoutMs: 5000
    });
    assert.equal(adapter.protocolVersion, 1);
    assert.equal(adapter.agentInfo.name, "fake-acp-agent");
    assert.ok(readTrace(trace).some((message) => message.method === "initialize"));
    await adapter.shutdown();
    await waitFor(() => !isProcessAlive(adapter.connection.pid), {
      timeoutMs: 3000,
      description: "npm shim agent exit"
    });
  } finally {
    await closeSafely(adapter);
    removeTempDir(tempDir);
  }
});
