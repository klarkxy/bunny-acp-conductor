import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveCommandLaunch } from "../src/exec-resolve.mjs";
import { createAgentDriver, AcpDriver, CodexDriver } from "../src/drivers/index.mjs";
import { normalizePromptBlocks } from "../src/conductor/prompt.mjs";
import {
  createLogCapture,
  createTempDir,
  isProcessAlive,
  removeTempDir,
  waitFor
} from "./fixtures/acp-test-helpers.mjs";
import { createLogger } from "../src/log.mjs";

const fixtureDir = path.dirname(fileURLToPath(import.meta.url));
const fakeCodexPath = path.join(fixtureDir, "fixtures", "fake-codex-cli.mjs");

function makeLogger() {
  const logs = createLogCapture();
  return { logs, logger: createLogger({ stream: logs.stream }) };
}

function readJsonLines(filePath) {
  if (!fs.existsSync(filePath)) return [];
  return fs.readFileSync(filePath, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line));
}

function mergeEnv(extra = {}) {
  return { ...process.env, ...extra };
}

function makeCodexDriver(env = {}) {
  const launchPlan = resolveCommandLaunch({
    command: process.execPath,
    args: [fakeCodexPath]
  });
  launchPlan.env = mergeEnv(env);
  const { logger } = makeLogger();
  return createAgentDriver({ driver: "codex", launchPlan, logger });
}

function makeFakeAcpPath(dir) {
  const target = path.join(dir, "fake-acp-driver.mjs");
  fs.writeFileSync(target, "import fs from \"node:fs\";\nimport { createInterface } from \"node:readline\";\nconst tracePath = process.env.FAKE_ACP_TRACE;\nfunction trace(message) {\n  if (!tracePath) return;\n  try { fs.appendFileSync(tracePath, JSON.stringify({ message }) + \"\\n\", \"utf8\"); } catch {}\n}\nfunction send(message) { trace(message); process.stdout.write(JSON.stringify(message) + \"\\n\"); }\nfunction result(id, value) { send({ jsonrpc: \"2.0\", id, result: value }); }\nfunction error(id, code, message) { send({ jsonrpc: \"2.0\", id, error: { code, message } }); }\nfunction notify(method, params) { send({ jsonrpc: \"2.0\", method, params }); }\nconst rl = createInterface({ input: process.stdin, crlfDelay: Infinity });\nlet pendingPrompt = null;\nlet pendingPermissionResolve = null;\nlet sessionCounter = 0;\nlet slowPrompt = false;\nfunction permissionDecision() {\n  return new Promise((resolve) => { pendingPermissionResolve = resolve; });\n}\nasync function handle(message) {\n  if (message && typeof message === \"object\" && typeof message.method !== \"string\") {\n    trace(message);\n    if (message.id === 900 && pendingPermissionResolve) {\n      const resolve = pendingPermissionResolve;\n      pendingPermissionResolve = null;\n      resolve(message.error ? { error: message.error } : message.result);\n    }\n    return;\n  }\n  if (!message || typeof message.method !== \"string\") return;\n  trace(message);\n  const { id, method, params } = message;\n  if (method === \"initialize\") {\n    result(id, {\n      protocolVersion: 1,\n      agentCapabilities: {\n        loadSession: true,\n        promptCapabilities: {\n          image: process.env.FAKE_ACP_IMAGE === \"1\",\n          audio: false,\n          embeddedContext: process.env.FAKE_ACP_EMBEDDED === \"1\"\n        },\n        mcpCapabilities: { http: false, sse: false }\n      },\n      agentInfo: { name: \"fake-acp-driver\", title: \"Fake ACP Driver\", version: \"1.0.0\" },\n      authMethods: []\n    });\n    return;\n  }\n  if (method === \"session/new\") {\n    sessionCounter += 1;\n    result(id, { sessionId: \"acp-session-\" + sessionCounter });\n    return;\n  }\n  if (method === \"session/load\") {\n    if (process.env.FAKE_ACP_LOAD_UNSUPPORTED === \"1\") {\n      error(id, -32601, \"Method not found\");\n      return;\n    }\n    notify(\"session/update\", {\n      sessionId: params.sessionId,\n      update: { sessionUpdate: \"agent_message_chunk\", content: { type: \"text\", text: \"replayed \" } }\n    });\n    result(id, {});\n    return;\n  }\n  if (method === \"session/set_mode\") {\n    if (process.env.FAKE_ACP_NO_MODE === \"1\") { error(id, -32601, \"Method not found\"); return; }\n    result(id, {});\n    return;\n  }\n  if (method === \"session/set_config_option\") {\n    if (process.env.FAKE_ACP_NO_MODEL === \"1\") { error(id, -32601, \"Method not found\"); return; }\n    result(id, {});\n    return;\n  }\n  if (method === \"session/prompt\") {\n    if (process.env.FAKE_ACP_SLOW_PROMPT === \"1\") {\n      slowPrompt = true;\n      pendingPrompt = { id, sessionId: params.sessionId };\n      notify(\"session/update\", {\n        sessionId: params.sessionId,\n        update: { sessionUpdate: \"tool_call\", toolCallId: \"slow-tool\", kind: \"read\", status: \"in_progress\", title: \"Slow read\" }\n      });\n      return;\n    }\n    if (process.env.FAKE_ACP_PERMISSION === \"1\") {\n      notify(\"session/update\", {\n        sessionId: params.sessionId,\n        update: { sessionUpdate: \"agent_message_chunk\", content: { type: \"text\", text: \"acp says hello\" } }\n      });\n      send({\n        jsonrpc: \"2.0\",\n        id: 900,\n        method: \"session/request_permission\",\n        params: {\n          sessionId: params.sessionId,\n          toolCall: { toolCallId: \"tool-1\", kind: \"edit\", title: \"Edit file\" },\n          options: [\n            { optionId: \"allow_once\", name: \"Allow once\", kind: \"allow_once\" },\n            { optionId: \"reject_once\", name: \"Reject once\", kind: \"reject_once\" }\n          ]\n        }\n      });\n      const decision = await permissionDecision();\n      notify(\"session/update\", {\n        sessionId: params.sessionId,\n        update: { sessionUpdate: \"agent_message_chunk\", content: { type: \"text\", text: \" decision=\" + JSON.stringify(decision) } }\n      });\n      result(id, { stopReason: \"end_turn\" });\n      return;\n    }\n    notify(\"session/update\", {\n      sessionId: params.sessionId,\n      update: { sessionUpdate: \"agent_message_chunk\", content: { type: \"text\", text: \"acp says hello\" } }\n    });\n    result(id, { stopReason: process.env.FAKE_ACP_STOP_REASON || \"end_turn\" });\n    return;\n  }\n}\nlet chain = Promise.resolve();\nrl.on(\"line\", (line) => {\n  const trimmed = line.trim();\n  if (!trimmed) return;\n  let message;\n  try { message = JSON.parse(trimmed); } catch { return; }\n  if (message && message.method === \"session/cancel\") {\n    trace(message);\n    if (pendingPrompt && process.env.FAKE_ACP_CANCEL_RESPOND === \"1\") {\n      const current = pendingPrompt;\n      pendingPrompt = null;\n      result(current.id, { stopReason: process.env.FAKE_ACP_CANCEL_STOP_REASON || \"cancelled\" });\n    }\n    return;\n  }\n  if (message && typeof message === \"object\" && typeof message.method !== \"string\") {\n    handle(message);\n    return;\n  }\n  chain = chain.then(() => handle(message)).catch(() => {});\n});\nrl.on(\"close\", () => {\n  if (slowPrompt) return;\n  process.stdout.write(\"\", () => process.exit(0));\n});\n", "utf8");
  return target;
}

function makeAcpDriver(dir, env = {}) {
  const fakePath = dir.mockAcpPath ?? path.join(dir, "fake-acp-driver.mjs");
  if (!fs.existsSync(fakePath)) fs.writeFileSync(fakePath, "import fs from \"node:fs\";\nimport { createInterface } from \"node:readline\";\nconst tracePath = process.env.FAKE_ACP_TRACE;\nfunction trace(message) {\n  if (!tracePath) return;\n  try { fs.appendFileSync(tracePath, JSON.stringify({ message }) + \"\\n\", \"utf8\"); } catch {}\n}\nfunction send(message) { trace(message); process.stdout.write(JSON.stringify(message) + \"\\n\"); }\nfunction result(id, value) { send({ jsonrpc: \"2.0\", id, result: value }); }\nfunction error(id, code, message) { send({ jsonrpc: \"2.0\", id, error: { code, message } }); }\nfunction notify(method, params) { send({ jsonrpc: \"2.0\", method, params }); }\nconst rl = createInterface({ input: process.stdin, crlfDelay: Infinity });\nlet pendingPrompt = null;\nlet pendingPermissionResolve = null;\nlet sessionCounter = 0;\nlet slowPrompt = false;\nfunction permissionDecision() {\n  return new Promise((resolve) => { pendingPermissionResolve = resolve; });\n}\nasync function handle(message) {\n  if (message && typeof message === \"object\" && typeof message.method !== \"string\") {\n    trace(message);\n    if (message.id === 900 && pendingPermissionResolve) {\n      const resolve = pendingPermissionResolve;\n      pendingPermissionResolve = null;\n      resolve(message.error ? { error: message.error } : message.result);\n    }\n    return;\n  }\n  if (!message || typeof message.method !== \"string\") return;\n  trace(message);\n  const { id, method, params } = message;\n  if (method === \"initialize\") {\n    result(id, {\n      protocolVersion: 1,\n      agentCapabilities: {\n        loadSession: true,\n        promptCapabilities: {\n          image: process.env.FAKE_ACP_IMAGE === \"1\",\n          audio: false,\n          embeddedContext: process.env.FAKE_ACP_EMBEDDED === \"1\"\n        },\n        mcpCapabilities: { http: false, sse: false }\n      },\n      agentInfo: { name: \"fake-acp-driver\", title: \"Fake ACP Driver\", version: \"1.0.0\" },\n      authMethods: []\n    });\n    return;\n  }\n  if (method === \"session/new\") {\n    sessionCounter += 1;\n    result(id, { sessionId: \"acp-session-\" + sessionCounter });\n    return;\n  }\n  if (method === \"session/load\") {\n    if (process.env.FAKE_ACP_LOAD_UNSUPPORTED === \"1\") {\n      error(id, -32601, \"Method not found\");\n      return;\n    }\n    notify(\"session/update\", {\n      sessionId: params.sessionId,\n      update: { sessionUpdate: \"agent_message_chunk\", content: { type: \"text\", text: \"replayed \" } }\n    });\n    result(id, {});\n    return;\n  }\n  if (method === \"session/set_mode\") {\n    if (process.env.FAKE_ACP_NO_MODE === \"1\") { error(id, -32601, \"Method not found\"); return; }\n    result(id, {});\n    return;\n  }\n  if (method === \"session/set_config_option\") {\n    if (process.env.FAKE_ACP_NO_MODEL === \"1\") { error(id, -32601, \"Method not found\"); return; }\n    result(id, {});\n    return;\n  }\n  if (method === \"session/prompt\") {\n    if (process.env.FAKE_ACP_SLOW_PROMPT === \"1\") {\n      slowPrompt = true;\n      pendingPrompt = { id, sessionId: params.sessionId };\n      notify(\"session/update\", {\n        sessionId: params.sessionId,\n        update: { sessionUpdate: \"tool_call\", toolCallId: \"slow-tool\", kind: \"read\", status: \"in_progress\", title: \"Slow read\" }\n      });\n      return;\n    }\n    if (process.env.FAKE_ACP_PERMISSION === \"1\") {\n      notify(\"session/update\", {\n        sessionId: params.sessionId,\n        update: { sessionUpdate: \"agent_message_chunk\", content: { type: \"text\", text: \"acp says hello\" } }\n      });\n      send({\n        jsonrpc: \"2.0\",\n        id: 900,\n        method: \"session/request_permission\",\n        params: {\n          sessionId: params.sessionId,\n          toolCall: { toolCallId: \"tool-1\", kind: \"edit\", title: \"Edit file\" },\n          options: [\n            { optionId: \"allow_once\", name: \"Allow once\", kind: \"allow_once\" },\n            { optionId: \"reject_once\", name: \"Reject once\", kind: \"reject_once\" }\n          ]\n        }\n      });\n      const decision = await permissionDecision();\n      notify(\"session/update\", {\n        sessionId: params.sessionId,\n        update: { sessionUpdate: \"agent_message_chunk\", content: { type: \"text\", text: \" decision=\" + JSON.stringify(decision) } }\n      });\n      result(id, { stopReason: \"end_turn\" });\n      return;\n    }\n    notify(\"session/update\", {\n      sessionId: params.sessionId,\n      update: { sessionUpdate: \"agent_message_chunk\", content: { type: \"text\", text: \"acp says hello\" } }\n    });\n    result(id, { stopReason: process.env.FAKE_ACP_STOP_REASON || \"end_turn\" });\n    return;\n  }\n}\nlet chain = Promise.resolve();\nrl.on(\"line\", (line) => {\n  const trimmed = line.trim();\n  if (!trimmed) return;\n  let message;\n  try { message = JSON.parse(trimmed); } catch { return; }\n  if (message && message.method === \"session/cancel\") {\n    trace(message);\n    if (pendingPrompt && process.env.FAKE_ACP_CANCEL_RESPOND === \"1\") {\n      const current = pendingPrompt;\n      pendingPrompt = null;\n      result(current.id, { stopReason: process.env.FAKE_ACP_CANCEL_STOP_REASON || \"cancelled\" });\n    }\n    return;\n  }\n  if (message && typeof message === \"object\" && typeof message.method !== \"string\") {\n    handle(message);\n    return;\n  }\n  chain = chain.then(() => handle(message)).catch(() => {});\n});\nrl.on(\"close\", () => {\n  if (slowPrompt) return;\n  process.stdout.write(\"\", () => process.exit(0));\n});\n", "utf8");
  const launchPlan = resolveCommandLaunch({
    command: process.execPath,
    args: [fakePath]
  });
  launchPlan.env = mergeEnv(env);
  const { logger } = makeLogger();
  return createAgentDriver({ driver: "acp", launchPlan, logger });
}

test("createAgentDriver dispatches acp/codex and rejects unknown drivers", async () => {
  assert.throws(
    () => createAgentDriver({ driver: "unknown", launchPlan: {} }),
    (error) => error.code === "unsupported_driver" && error.retryable === false
  );
  const acp = createAgentDriver({ driver: "acp", launchPlan: { spawnCommand: process.execPath, spawnArgs: [], spawnOptions: {} } });
  const codex = createAgentDriver({ driver: "codex", launchPlan: { spawnCommand: process.execPath, spawnArgs: [], spawnOptions: {} } });
  assert.ok(acp instanceof AcpDriver);
  assert.ok(codex instanceof CodexDriver);
  await acp.close();
  await codex.close();
});

test("CodexDriver first turn builds exact args, maps JSONL with incremental text, usage and tool events", async () => {
  const dir = createTempDir("bac-codex-first-");
  const tracePath = path.join(dir, "codex-trace.jsonl");
  const events = [];
  const sessionIds = [];
  let spawned = null;
  let driver = null;
  try {
    driver = makeCodexDriver({ FAKE_CODEX_TRACE: tracePath });
    const blocks = normalizePromptBlocks("say hi");
    const result = await driver.runTurn({
      cwd: dir,
      promptBlocks: blocks,
      externalSessionId: null,
      permissionMode: "workspace-write",
      model: "gpt-test",
      mode: null,
      onChildSpawned: (info) => { spawned = info; },
      onSessionId: (id) => sessionIds.push(id),
      onSessionUpdate: (event) => events.push(event)
    });
    assert.equal(result.externalSessionId, "thread_fake_1");
    assert.equal(result.stopReason, "end_turn");
    assert.deepEqual(result.usage, { input_tokens: 12, cached_input_tokens: 3, output_tokens: 5 });
    assert.equal(result.capabilities.loadSession, true);
    assert.deepEqual(result.capabilities.promptCapabilities, { image: false, embeddedContext: false });
    assert.deepEqual(sessionIds, ["thread_fake_1"]);
    assert.ok(spawned);
    assert.ok(Number.isInteger(spawned.pid) && spawned.pid > 0);
    assert.equal(typeof spawned.startedAt, "string");
    assert.equal(spawned.command, process.execPath);

    const trace = readJsonLines(tracePath);
    assert.equal(trace.length, 1);
    const argv = trace[0].argv;
    assert.deepEqual(argv, [
      "exec", "--json", "--skip-git-repo-check", "-C", dir, "--sandbox", "workspace-write",
      "-m", "gpt-test", "-"
    ]);
    assert.equal(argv.includes("--full-auto"), false);
    assert.equal(argv.includes("-a"), false);
    assert.equal(trace[0].stdin, "say hi");

    const toolCalls = events.filter((event) => event.type === "tool_call");
    assert.equal(toolCalls.length, 1);
    assert.equal(toolCalls[0].payload.toolCallId, "item_cmd_1");
    assert.equal(toolCalls[0].payload.kind, "execute");
    assert.equal(toolCalls[0].payload.status, "in_progress");
    assert.equal(toolCalls[0].payload.title, "echo hello");
    const toolUpdates = events.filter((event) => event.type === "tool_call_update");
    assert.equal(toolUpdates.length, 1);
    assert.equal(toolUpdates[0].payload.status, "completed");
    assert.equal(toolUpdates[0].payload.exit_code, 0);
    assert.equal(toolUpdates[0].payload.aggregated_output, "hello\n");

    const messageEvents = events.filter((event) => event.type === "agent_message_chunk");
    assert.equal(messageEvents.length, 2);
    assert.deepEqual(messageEvents.map((event) => event.payload.content.text), ["Hello ", "world"]);
    assert.equal(messageEvents.map((event) => event.payload.content.text).join(""), "Hello world");
    assert.equal(events.filter((event) => event.type === "usage_update").length, 1);
    assert.deepEqual(events.at(-1), { type: "end_turn", payload: { stopReason: "end_turn" }, unknown: false });
  } finally {
    if (driver) await driver.close();
    removeTempDir(dir);
  }
});

test("CodexDriver resume places every global option before resume and forwards thread id", async () => {
  const dir = createTempDir("bac-codex-resume-");
  const tracePath = path.join(dir, "codex-trace.jsonl");
  const sessionIds = [];
  let driver = null;
  try {
    driver = makeCodexDriver({ FAKE_CODEX_TRACE: tracePath });
    const result = await driver.runTurn({
      cwd: dir,
      promptBlocks: normalizePromptBlocks("continue"),
      externalSessionId: "thread_existing_42",
      permissionMode: "readonly",
      model: "model-x",
      onSessionId: (id) => sessionIds.push(id),
      onSessionUpdate: () => {}
    });
    assert.equal(result.externalSessionId, "thread_existing_42");
    assert.deepEqual(sessionIds, ["thread_existing_42"]);
    const trace = readJsonLines(tracePath);
    const argv = trace[0].argv;
    const resumeIndex = argv.indexOf("resume");
    assert.ok(resumeIndex > 0);
    assert.ok(argv.indexOf("--json") < resumeIndex);
    assert.ok(argv.indexOf("--skip-git-repo-check") < resumeIndex);
    assert.ok(argv.indexOf("-C") < resumeIndex);
    assert.ok(argv.indexOf("--sandbox") < resumeIndex);
    assert.ok(argv.indexOf("-m") < resumeIndex);
    assert.deepEqual(argv, [
      "exec", "--json", "--skip-git-repo-check", "-C", dir, "--sandbox", "read-only",
      "-m", "model-x", "resume", "thread_existing_42", "-"
    ]);
  } finally {
    if (driver) await driver.close();
    removeTempDir(dir);
  }
});

test("CodexDriver maps permission modes, reports on-request fallback and mode_ignored diagnostics", async () => {
  const cases = [
    ["readonly", "read-only"],
    ["workspace-write", "workspace-write"],
    ["full-auto", "danger-full-access"],
    ["on-request", "workspace-write"]
  ];
  for (const [permissionMode, expectedSandbox] of cases) {
    const dir = createTempDir("bac-codex-mode-");
    const tracePath = path.join(dir, "trace.jsonl");
    let driver = null;
    try {
      driver = makeCodexDriver({ FAKE_CODEX_TRACE: tracePath });
      const result = await driver.runTurn({
        cwd: dir,
        promptBlocks: normalizePromptBlocks("mode check"),
        externalSessionId: null,
        permissionMode,
        mode: "plan",
        onSessionUpdate: () => {}
      });
      const argv = readJsonLines(tracePath)[0].argv;
      const sandboxIndex = argv.indexOf("--sandbox");
      assert.equal(argv[sandboxIndex + 1], expectedSandbox, permissionMode);
      assert.equal(argv.includes("--full-auto"), false);
      assert.equal(argv.includes("-a"), false);
      assert.equal(result.diagnostics.mode_ignored, true);
      if (permissionMode === "on-request") {
        assert.equal(
          result.diagnostics.permission_mode_fallback,
          "codex exec runs non-interactively; downgraded on-request to workspace-write"
        );
      } else {
        assert.equal(Object.prototype.hasOwnProperty.call(result.diagnostics, "permission_mode_fallback"), false);
      }
    } finally {
      if (driver) await driver.close();
      removeTempDir(dir);
    }
  }
});

test("CodexDriver recognizes auth failures from turn.failed and emits auth_required", async () => {
  const dir = createTempDir("bac-codex-auth-");
  const events = [];
  let driver = null;
  try {
    driver = makeCodexDriver({ FAKE_CODEX_SCENARIO: "auth" });
    await assert.rejects(
      driver.runTurn({
        cwd: dir,
        promptBlocks: normalizePromptBlocks("hello"),
        externalSessionId: null,
        permissionMode: "workspace-write",
        onSessionUpdate: (event) => events.push(event)
      }),
      (error) => {
        assert.equal(error.code, "auth_required");
        assert.equal(error.retryable, false);
        assert.match(error.message, /authentication|401/i);
        assert.equal(error.details.reason, "auth_required");
        return true;
      }
    );
    assert.ok(events.some((event) => event.type === "auth_required"));
    assert.equal(events.some((event) => event.type === "end_turn"), false);
  } finally {
    if (driver) await driver.close();
    removeTempDir(dir);
  }
});

test("CodexDriver maps non-zero exit without turn.completed to agent_process_exited with stderr summary", async () => {
  const dir = createTempDir("bac-codex-exit-");
  let driver = null;
  try {
    driver = makeCodexDriver({ FAKE_CODEX_SCENARIO: "nonzero", FAKE_CODEX_STDERR: "fatal boom token=secret-value\n", FAKE_CODEX_EXIT_CODE: "7" });
    await assert.rejects(
      driver.runTurn({
        cwd: dir,
        promptBlocks: normalizePromptBlocks("hello"),
        externalSessionId: null,
        permissionMode: "workspace-write",
        onSessionUpdate: () => {}
      }),
      (error) => {
        assert.equal(error.code, "agent_process_exited");
        assert.equal(error.details.exit_code, 7);
        assert.match(error.details.stderr_summary, /fatal boom/);
        assert.equal(error.details.stderr_summary.includes("secret-value"), false);
        return true;
      }
    );
  } finally {
    if (driver) await driver.close();
    removeTempDir(dir);
  }
});

test("CodexDriver ignores non-JSON noise, dedupes reasoning text and backfills tool_call when started is missing", async () => {
  const dir = createTempDir("bac-codex-noise-");
  const events = [];
  let driver = null;
  try {
    driver = makeCodexDriver({
      FAKE_CODEX_TRACE: path.join(dir, "trace.jsonl"),
      FAKE_CODEX_NOISE: "1",
      FAKE_CODEX_REASONING: "1",
      FAKE_CODEX_SKIP_STARTED: "1"
    });
    const result = await driver.runTurn({
      cwd: dir,
      promptBlocks: normalizePromptBlocks("noise"),
      externalSessionId: null,
      permissionMode: "workspace-write",
      onSessionUpdate: (event) => events.push(event)
    });
    assert.equal(result.stopReason, "end_turn");
    const thoughts = events.filter((event) => event.type === "agent_thought_chunk");
    assert.deepEqual(thoughts.map((event) => event.payload.content.text), ["Think", " more"]);
    const toolCallIndex = events.findIndex((event) => event.type === "tool_call");
    const toolUpdateIndex = events.findIndex((event) => event.type === "tool_call_update");
    assert.ok(toolCallIndex >= 0 && toolUpdateIndex > toolCallIndex);
    assert.equal(events[toolCallIndex].payload.toolCallId, "item_cmd_1");
    assert.equal(events[toolUpdateIndex].payload.status, "completed");
  } finally {
    if (driver) await driver.close();
    removeTempDir(dir);
  }
});

test("CodexDriver cancel forces process-tree termination after grace and resolves cancelled", async () => {
  const dir = createTempDir("bac-codex-cancel-");
  const grandchildPidFile = path.join(dir, "grandchild.pid");
  const events = [];
  let spawned = null;
  let driver = null;
  let runPromise = null;
  try {
    driver = makeCodexDriver({
      FAKE_CODEX_SCENARIO: "slow",
      FAKE_CODEX_GRANDCHILD_PID_FILE: grandchildPidFile,
      FAKE_CODEX_IGNORE_SIGTERM: "1"
    });
    runPromise = driver.runTurn({
      cwd: dir,
      promptBlocks: normalizePromptBlocks("slow work"),
      externalSessionId: null,
      permissionMode: "workspace-write",
      onChildSpawned: (info) => { spawned = info; },
      onSessionUpdate: (event) => events.push(event)
    });
    await waitFor(() => spawned && fs.existsSync(grandchildPidFile) && events.some((event) => event.type === "agent_message_chunk"), {
      timeoutMs: 5000,
      description: "slow codex child and grandchild"
    });
    const grandchildPid = Number(fs.readFileSync(grandchildPidFile, "utf8").trim());
    assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
    const cancelResult = await driver.cancel({ reason: "test_cancel", graceMs: 0 });
    assert.deepEqual(cancelResult, { cancelled: true, forcedCancel: true });
    const result = await runPromise;
    assert.equal(result.stopReason, "cancelled");
    assert.equal(result.diagnostics.forced_cancel, true);
    await waitFor(() => !isProcessAlive(spawned.pid) && !isProcessAlive(grandchildPid), {
      timeoutMs: 5000,
      description: "codex process tree cleanup"
    });
  } finally {
    if (driver) await driver.close();
    if (runPromise) await runPromise.catch(() => {});
    removeTempDir(dir);
  }
});

test("AcpDriver creates session with mcpServers and forwards mode/model/config before prompt", async () => {
  const dir = createTempDir("bac-acp-driver-");
  const tracePath = path.join(dir, "acp-trace.jsonl");
  const events = [];
  const sessionIds = [];
  let spawned = null;
  let driver = null;
  try {
    driver = makeAcpDriver(dir, { FAKE_ACP_TRACE: tracePath });
    const mcpServers = [{ name: "ctx", type: "stdio", command: "node", args: ["server.mjs"] }];
    const result = await driver.runTurn({
      cwd: dir,
      promptBlocks: normalizePromptBlocks("hello acp"),
      externalSessionId: null,
      permissionMode: "workspace-write",
      model: "acp-model",
      mode: "plan",
      mcpServers,
      onChildSpawned: (info) => { spawned = info; },
      onSessionId: (id) => sessionIds.push(id),
      onSessionUpdate: (event) => events.push(event)
    });
    assert.equal(result.externalSessionId, "acp-session-1");
    assert.equal(result.stopReason, "end_turn");
    assert.deepEqual(sessionIds, ["acp-session-1"]);
    assert.ok(spawned && spawned.pid > 0);
    assert.equal(spawned.command, process.execPath);
    assert.equal(result.capabilities.promptCapabilities.image, false);
    assert.ok(events.some((event) => event.type === "agent_message_chunk" && event.payload.content.text === "acp says hello"));
    const methods = readJsonLines(tracePath).map((entry) => entry.message).filter((message) => typeof message.id !== "undefined" && typeof message.method === "string").map((message) => message.method);
    assert.deepEqual(methods, ["initialize", "session/new", "session/set_mode", "session/set_config_option", "session/prompt"]);
    const messages = readJsonLines(tracePath).map((entry) => entry.message);
    const newParams = messages.find((message) => message.method === "session/new").params;
    assert.deepEqual(newParams.mcpServers, mcpServers);
    assert.equal(newParams.cwd, dir);
    const setMode = messages.find((message) => message.method === "session/set_mode").params;
    assert.deepEqual(setMode, { sessionId: "acp-session-1", modeId: "plan" });
    const setModel = messages.find((message) => message.method === "session/set_config_option").params;
    assert.deepEqual(setModel, { sessionId: "acp-session-1", configId: "model", value: "acp-model" });
    const prompt = messages.find((message) => message.method === "session/prompt").params;
    assert.deepEqual(prompt, { sessionId: "acp-session-1", prompt: [{ type: "text", text: "hello acp" }] });
  } finally {
    if (driver) await driver.close();
    removeTempDir(dir);
  }
});

test("AcpDriver resumes with session/load and mcpServers, maps method-not-found to session_resume_unsupported", async () => {
  const dir = createTempDir("bac-acp-resume-");
  const tracePath = path.join(dir, "acp-trace.jsonl");
  let driver = null;
  try {
    const mcpServers = [{ name: "ctx", type: "sse", url: "http://127.0.0.1:1/sse" }];
    driver = makeAcpDriver(dir, { FAKE_ACP_TRACE: tracePath });
    const result = await driver.runTurn({
      cwd: dir,
      promptBlocks: normalizePromptBlocks("resume"),
      externalSessionId: "existing-session-9",
      permissionMode: "workspace-write",
      mcpServers,
      onSessionUpdate: () => {}
    });
    assert.equal(result.externalSessionId, "existing-session-9");
    assert.equal(result.stopReason, "end_turn");
    const messages = readJsonLines(tracePath).map((entry) => entry.message);
    assert.equal(messages.some((message) => message.method === "session/new"), false);
    const load = messages.find((message) => message.method === "session/load");
    assert.deepEqual(load.params, { sessionId: "existing-session-9", cwd: dir, mcpServers });
    await driver.close();
    driver = null;

    const trace2 = path.join(dir, "acp-trace-2.jsonl");
    driver = makeAcpDriver(dir, { FAKE_ACP_TRACE: trace2, FAKE_ACP_LOAD_UNSUPPORTED: "1" });
    await assert.rejects(
      driver.runTurn({
        cwd: dir,
        promptBlocks: normalizePromptBlocks("resume"),
        externalSessionId: "existing-session-9",
        permissionMode: "workspace-write",
        onSessionUpdate: () => {}
      }),
      (error) => {
        assert.equal(error.code, "session_resume_unsupported");
        assert.equal(error.details.session_id, "existing-session-9");
        assert.equal(error.details.method, "session/load");
        assert.equal(error.details.jsonrpc_code, -32601);
        assert.equal(error.details.declared_load_session, true);
        return true;
      }
    );
  } finally {
    if (driver) await driver.close();
    removeTempDir(dir);
  }
});

test("AcpDriver records non-fatal diagnostics when mode/model methods are unsupported", async () => {
  const dir = createTempDir("bac-acp-diag-");
  const tracePath = path.join(dir, "acp-trace.jsonl");
  let driver = null;
  try {
    driver = makeAcpDriver(dir, {
      FAKE_ACP_TRACE: tracePath,
      FAKE_ACP_NO_MODE: "1",
      FAKE_ACP_NO_MODEL: "1"
    });
    const result = await driver.runTurn({
      cwd: dir,
      promptBlocks: normalizePromptBlocks("still works"),
      externalSessionId: null,
      permissionMode: "workspace-write",
      model: "some-model",
      mode: "plan",
      onSessionUpdate: () => {}
    });
    assert.equal(result.stopReason, "end_turn");
    assert.equal(result.diagnostics.mode_not_supported, true);
    assert.equal(result.diagnostics.model_not_supported, true);
    const messages = readJsonLines(tracePath).map((entry) => entry.message);
    assert.ok(messages.some((message) => message.method === "session/prompt"));
  } finally {
    if (driver) await driver.close();
    removeTempDir(dir);
  }
});

test("AcpDriver rejects image/resource blocks when promptCapabilities are undeclared and allows them when declared", async () => {
  const dir = createTempDir("bac-acp-cap-");
  const imageBlocks = normalizePromptBlocks([{ type: "image", mimeType: "image/png", data: "aGVsbG8=" }], { image: true });
  const resourceBlocks = normalizePromptBlocks([
    { type: "resource", resource: { uri: "file:///tmp/doc.md", text: "doc" } }
  ], { embeddedContext: true });
  let driver = null;
  try {
    const tracePath = path.join(dir, "acp-trace-deny.jsonl");
    driver = makeAcpDriver(dir, { FAKE_ACP_TRACE: tracePath });
    await assert.rejects(
      driver.runTurn({
        cwd: dir,
        promptBlocks: imageBlocks,
        externalSessionId: null,
        permissionMode: "workspace-write",
        onSessionUpdate: () => {}
      }),
      (error) => {
        assert.equal(error.code, "unsupported_prompt_block");
        assert.match(error.message, /promptCapabilities\.image/);
        return true;
      }
    );
    let messages = readJsonLines(tracePath).map((entry) => entry.message);
    assert.equal(messages.some((message) => message.method === "session/new"), false);
    assert.equal(messages.some((message) => message.method === "session/prompt"), false);
    await driver.close();
    driver = null;

    const trace2 = path.join(dir, "acp-trace-deny-resource.jsonl");
    driver = makeAcpDriver(dir, { FAKE_ACP_TRACE: trace2 });
    await assert.rejects(
      driver.runTurn({
        cwd: dir,
        promptBlocks: resourceBlocks,
        externalSessionId: null,
        permissionMode: "workspace-write",
        onSessionUpdate: () => {}
      }),
      (error) => error.code === "unsupported_prompt_block" && /embeddedContext/.test(error.message)
    );
    await driver.close();
    driver = null;

    const trace3 = path.join(dir, "acp-trace-allow.jsonl");
    driver = makeAcpDriver(dir, { FAKE_ACP_TRACE: trace3, FAKE_ACP_IMAGE: "1", FAKE_ACP_EMBEDDED: "1" });
    const result = await driver.runTurn({
      cwd: dir,
      promptBlocks: [...imageBlocks, ...resourceBlocks],
      externalSessionId: null,
      permissionMode: "workspace-write",
      onSessionUpdate: () => {}
    });
    assert.equal(result.stopReason, "end_turn");
    messages = readJsonLines(trace3).map((entry) => entry.message);
    const prompt = messages.find((message) => message.method === "session/prompt").params;
    assert.deepEqual(prompt.prompt, [...imageBlocks, ...resourceBlocks]);
  } finally {
    if (driver) await driver.close();
    removeTempDir(dir);
  }
});

test("AcpDriver forwards session/request_permission to onPermissionRequest and replies with the outcome", async () => {
  const dir = createTempDir("bac-acp-perm-");
  const tracePath = path.join(dir, "acp-trace.jsonl");
  const events = [];
  let seen = null;
  let driver = null;
  try {
    driver = makeAcpDriver(dir, { FAKE_ACP_TRACE: tracePath, FAKE_ACP_PERMISSION: "1" });
    const result = await driver.runTurn({
      cwd: dir,
      promptBlocks: normalizePromptBlocks("needs permission"),
      externalSessionId: null,
      permissionMode: "workspace-write",
      onSessionUpdate: (event) => events.push(event),
      onPermissionRequest: async (request) => {
        seen = request;
        return { outcome: "selected", optionId: "allow_once" };
      }
    });
    assert.equal(result.stopReason, "end_turn");
    assert.ok(seen);
    assert.equal(seen.toolCall.toolCallId, "tool-1");
    const messages = readJsonLines(tracePath).map((entry) => entry.message);
    const response = messages.find((message) => message.id === 900 && message.result);
    assert.deepEqual(response.result, { outcome: { outcome: "selected", optionId: "allow_once" } });
    assert.ok(events.some((event) => event.type === "agent_message_chunk" && event.payload.content.text.includes("allow_once")));
  } finally {
    if (driver) await driver.close();
    removeTempDir(dir);
  }
});

test("AcpDriver cancel premarks unfinished tool calls, confirms graceful cancellation and force-kills unresponsive agents", async () => {
  const dir = createTempDir("bac-acp-cancel-");
  let driver = null;
  let runPromise = null;
  try {
    const tracePath = path.join(dir, "acp-trace-grace.jsonl");
    const events = [];
    driver = makeAcpDriver(dir, {
      FAKE_ACP_TRACE: tracePath,
      FAKE_ACP_SLOW_PROMPT: "1",
      FAKE_ACP_CANCEL_RESPOND: "1"
    });
    runPromise = driver.runTurn({
      cwd: dir,
      promptBlocks: normalizePromptBlocks("slow acp"),
      externalSessionId: null,
      permissionMode: "workspace-write",
      onSessionUpdate: (event) => events.push(event)
    });
    await waitFor(() => events.some((event) => event.type === "tool_call"), {
      timeoutMs: 5000,
      description: "AcpDriver tool_call before cancel"
    });
    const cancelResult = await driver.cancel({ reason: "graceful", graceMs: 1000 });
    assert.deepEqual(cancelResult, { cancelled: true, forcedCancel: false });
    const result = await runPromise;
    assert.equal(result.stopReason, "cancelled");
    runPromise = null;
    assert.ok(events.some((event) => event.type === "tool_call_update" && event.payload.premarked === true && event.payload.status === "cancelled"));
    const messages = readJsonLines(tracePath).map((entry) => entry.message);
    assert.ok(messages.some((message) => message.method === "session/cancel"));
    await driver.close();
    driver = null;

    const tracePath2 = path.join(dir, "acp-trace-forced.jsonl");
    const events2 = [];
    let spawned = null;
    driver = makeAcpDriver(dir, { FAKE_ACP_TRACE: tracePath2, FAKE_ACP_SLOW_PROMPT: "1" });
    runPromise = driver.runTurn({
      cwd: dir,
      promptBlocks: normalizePromptBlocks("slow acp ignored"),
      externalSessionId: null,
      permissionMode: "workspace-write",
      onChildSpawned: (info) => { spawned = info; },
      onSessionUpdate: (event) => events2.push(event)
    });
    await waitFor(() => spawned && events2.some((event) => event.type === "tool_call"), {
      timeoutMs: 5000,
      description: "AcpDriver tool_call before forced cancel"
    });
    const forced = await driver.cancel({ reason: "forced", graceMs: 0 });
    assert.deepEqual(forced, { cancelled: true, forcedCancel: true });
    const forcedResult = await runPromise;
    assert.equal(forcedResult.stopReason, "cancelled");
    assert.equal(forcedResult.diagnostics.forced_cancel, true);
    runPromise = null;
    await waitFor(() => !isProcessAlive(spawned.pid), {
      timeoutMs: 5000,
      description: "AcpDriver process cleanup after forced cancel"
    });
  } finally {
    if (driver) await driver.close();
    if (runPromise) await runPromise.catch(() => {});
    removeTempDir(dir);
  }
});


test("CodexDriver preserves multibyte UTF-8 and JSON lines split across stdout chunks", async () => {
  const dir = createTempDir("bac-codex-utf8-");
  const events = [];
  const sessionIds = [];
  let driver = null;
  try {
    driver = makeCodexDriver({ FAKE_CODEX_SCENARIO: "utf8-split" });
    const result = await driver.runTurn({
      cwd: dir,
      promptBlocks: normalizePromptBlocks("utf8 split"),
      externalSessionId: null,
      permissionMode: "workspace-write",
      onSessionId: (id) => sessionIds.push(id),
      onSessionUpdate: (event) => events.push(event)
    });
    assert.equal(result.externalSessionId, "thread_fake_1");
    assert.equal(result.stopReason, "end_turn");
    assert.deepEqual(sessionIds, ["thread_fake_1"]);
    const chunks = events
      .filter((event) => event.type === "agent_message_chunk")
      .map((event) => event.payload.content.text);
    assert.equal(chunks.join(""), "前缀🙂中文");
    assert.equal(chunks.some((chunk) => chunk.includes("\uFFFD")), false);
  } finally {
    if (driver) await driver.close();
    removeTempDir(dir);
  }
});

test("AcpDriver cancel force-terminates the process tree when grace receives a non-cancelled stopReason", async () => {
  const dir = createTempDir("bac-acp-noncancel-");
  const tracePath = path.join(dir, "acp-trace.jsonl");
  const events = [];
  let spawned = null;
  let driver = null;
  let runPromise = null;
  try {
    driver = makeAcpDriver(dir, {
      FAKE_ACP_TRACE: tracePath,
      FAKE_ACP_SLOW_PROMPT: "1",
      FAKE_ACP_CANCEL_RESPOND: "1",
      FAKE_ACP_CANCEL_STOP_REASON: "end_turn"
    });
    runPromise = driver.runTurn({
      cwd: dir,
      promptBlocks: normalizePromptBlocks("slow acp end turn"),
      externalSessionId: null,
      permissionMode: "workspace-write",
      onChildSpawned: (info) => { spawned = info; },
      onSessionUpdate: (event) => events.push(event)
    });
    await waitFor(() => spawned && events.some((event) => event.type === "tool_call"), {
      timeoutMs: 5000,
      description: "AcpDriver tool_call before cancelling an agent that answers end_turn"
    });
    const cancelResult = await driver.cancel({ reason: "non_cancelled_response", graceMs: 1000 });
    assert.deepEqual(cancelResult, { cancelled: true, forcedCancel: true });
    const runResult = await runPromise;
    runPromise = null;
    assert.equal(runResult.stopReason, "end_turn");
    await waitFor(() => !isProcessAlive(spawned.pid), {
      timeoutMs: 5000,
      description: "AcpDriver process cleanup after non-cancelled response during cancel"
    });
    const messages = readJsonLines(tracePath).map((entry) => entry.message);
    assert.ok(messages.some((message) => message.method === "session/cancel"));
  } finally {
    if (driver) await driver.close();
    if (runPromise) await runPromise.catch(() => {});
    removeTempDir(dir);
  }
});

test("CodexDriver rejects forbidden flags from caller base args and final spawn args before spawning", async () => {
  const dir = createTempDir("bac-codex-forbidden-");
  const forms = [
    ["commandArgs full-auto", (trace) => ({ command: process.execPath, args: [fakeCodexPath, "--full-auto"], env: mergeEnv({ FAKE_CODEX_TRACE: trace }) })],
    ["commandArgs full-auto=always", (trace) => ({ command: process.execPath, args: [fakeCodexPath, "--full-auto=always"], env: mergeEnv({ FAKE_CODEX_TRACE: trace }) })],
    ["commandArgs -a", (trace) => ({ command: process.execPath, args: [fakeCodexPath, "-a", "never"], env: mergeEnv({ FAKE_CODEX_TRACE: trace }) })],
    ["spawnArgs -a=never", (trace) => ({ spawnCommand: process.execPath, spawnArgs: [fakeCodexPath, "-a=never"], spawnOptions: {}, env: mergeEnv({ FAKE_CODEX_TRACE: trace }) })],
    ["spawnArgs -anever", (trace) => ({ spawnCommand: process.execPath, spawnArgs: [fakeCodexPath, "-anever"], spawnOptions: {}, env: mergeEnv({ FAKE_CODEX_TRACE: trace }) })],
    ["cmdWrapper token", (trace) => ({
      spawnCommand: "cmd.exe",
      spawnArgs: ["/d", "/s", "/c", "\"C:\\fake\\codex.cmd\" \"-a\""],
      spawnOptions: { windowsVerbatimArguments: true },
      resolvedPath: path.join(dir, "nonexistent.cmd"),
      shimType: "cmd-wrapper",
      env: mergeEnv({ FAKE_CODEX_TRACE: trace })
    })]
  ];
  try {
    for (const [label, makePlan] of forms) {
      const tracePath = path.join(dir, label.replace(/[^a-z0-9]+/gi, "_") + ".jsonl");
      const launchPlan = makePlan(tracePath);
      const driver = createAgentDriver({ driver: "codex", launchPlan });
      let spawned = false;
      try {
        await assert.rejects(
          driver.runTurn({
            cwd: dir,
            promptBlocks: normalizePromptBlocks("forbidden"),
            externalSessionId: null,
            permissionMode: "readonly",
            onChildSpawned: () => { spawned = true; }
          }),
          (error) => {
            assert.equal(error.code, "invalid_params", label);
            assert.equal(error.details.reason, "forbidden_flag", label);
            assert.match(error.details.flag, /full-auto|^-a/, label);
            return true;
          }
        );
        assert.equal(spawned, false, label);
        assert.equal(fs.existsSync(tracePath), false, label);
      } finally {
        await driver.close();
      }
    }
  } finally {
    removeTempDir(dir);
  }
});

test("CodexDriver preserves caller base args for generic cmd wrappers and appends dynamic codex args", { skip: process.platform !== "win32" && "requires Windows command wrappers" }, async () => {
  const dir = createTempDir("bac-codex-cmdshim-");
  let driver = null;
  try {
    const scriptPath = path.join(dir, "generic-codex.mjs");
    const cmdPath = path.join(dir, "generic codex.cmd");
    const tracePath = path.join(dir, "cmd-trace.json");
    fs.writeFileSync(scriptPath, [
      "import fs from \"node:fs\";",
      "let input = \"\";",
      "process.stdin.setEncoding(\"utf8\");",
      "process.stdin.on(\"data\", (chunk) => { input += chunk; });",
      "process.stdin.on(\"end\", () => {",
      "  fs.writeFileSync(process.env.VERIFY_TRACE, JSON.stringify({ argv: process.argv.slice(2), stdin: input }), \"utf8\");",
      "  const out = JSON.stringify({ type: \"thread.started\", thread_id: \"shim-thread\" }) + \"\\n\"",
      "    + JSON.stringify({ type: \"turn.completed\", usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 } }) + \"\\n\";",
      "  process.stdout.write(out, () => process.exit(0));",
      "});",
      ""
    ].join("\n"), "utf8");
    fs.writeFileSync(cmdPath, "@echo off\r\n\"" + process.execPath + "\" \"" + scriptPath + "\" %*\r\n", "utf8");
    const safeConfig = 'notify = ["python", "-a"]';
    const launchPlan = resolveCommandLaunch({
      command: cmdPath,
      args: ["--base-marker", "--config", safeConfig],
      env: process.env,
      cwd: dir,
      platform: process.platform
    });
    launchPlan.env = mergeEnv({ VERIFY_TRACE: tracePath });
    assert.equal(launchPlan.shimType, "cmd-wrapper");
    driver = createAgentDriver({ driver: "codex", launchPlan });
    const result = await driver.runTurn({
      cwd: dir,
      promptBlocks: normalizePromptBlocks("shim prompt"),
      externalSessionId: null,
      permissionMode: "readonly",
      model: "model-shim",
      onSessionUpdate: () => {}
    });
    assert.equal(result.stopReason, "end_turn");
    assert.equal(result.externalSessionId, "shim-thread");
    const trace = JSON.parse(fs.readFileSync(tracePath, "utf8"));
    assert.ok(trace.argv.includes("--base-marker"));
    assert.ok(trace.argv.includes("--config"));
    assert.ok(trace.argv.includes(safeConfig));
    assert.ok(trace.argv.includes("exec"));
    assert.ok(trace.argv.includes("--json"));
    assert.ok(trace.argv.includes("-m"));
    assert.ok(trace.argv.includes("model-shim"));
    assert.equal(trace.argv[trace.argv.length - 1], "-");
    assert.equal(trace.stdin, "shim prompt");

    const rejectedTrace = path.join(dir, "cmd-rejected-trace.json");
    const rejectedPlan = resolveCommandLaunch({
      command: cmdPath,
      args: ["--base-marker", "--config", safeConfig, "--full-auto"],
      env: process.env,
      cwd: dir,
      platform: process.platform
    });
    rejectedPlan.env = mergeEnv({ VERIFY_TRACE: rejectedTrace });
    const rejectedDriver = createAgentDriver({ driver: "codex", launchPlan: rejectedPlan });
    try {
      await assert.rejects(
        rejectedDriver.runTurn({
          cwd: dir,
          promptBlocks: normalizePromptBlocks("rejected shim"),
          externalSessionId: null,
          permissionMode: "readonly"
        }),
        (error) => error.code === "invalid_params" && error.details.reason === "forbidden_flag" && error.details.flag === "--full-auto"
      );
      assert.equal(fs.existsSync(rejectedTrace), false);
    } finally {
      await rejectedDriver.close();
    }
  } finally {
    if (driver) await driver.close();
    removeTempDir(dir);
  }
});

test("CodexDriver preserves caller base args for generic ps1 wrappers and appends dynamic codex args", { skip: process.platform !== "win32" && "requires Windows command wrappers" }, async () => {
  const dir = createTempDir("bac-codex-ps1shim-");
  let driver = null;
  try {
    const ps1Path = path.join(dir, "generic-codex.ps1");
    const tracePath = path.join(dir, "ps1-trace.json");
    fs.writeFileSync(ps1Path, [
      "$null = [Console]::In.ReadToEnd()",
      "$argv = @($args)",
      "$json = @{ argv = $argv } | ConvertTo-Json -Compress",
      "[System.IO.File]::WriteAllText($env:VERIFY_TRACE_PS1, $json, (New-Object System.Text.UTF8Encoding($false)))",
      "[Console]::Out.WriteLine('{\"type\":\"thread.started\",\"thread_id\":\"ps1-thread\"}')",
      "[Console]::Out.WriteLine('{\"type\":\"turn.completed\",\"usage\":{\"input_tokens\":0,\"cached_input_tokens\":0,\"output_tokens\":0}}')",
      ""
    ].join("\r\n"), "utf8");
    const safeConfig = 'notify = ["python", "-a"]';
    const launchPlan = resolveCommandLaunch({
      command: ps1Path,
      args: ["--base-marker", "--config", safeConfig],
      env: process.env,
      cwd: dir,
      platform: process.platform
    });
    launchPlan.env = mergeEnv({ VERIFY_TRACE_PS1: tracePath });
    assert.equal(launchPlan.shimType, "ps1-wrapper");
    driver = createAgentDriver({ driver: "codex", launchPlan });
    const result = await driver.runTurn({
      cwd: dir,
      promptBlocks: normalizePromptBlocks("ps1 prompt"),
      externalSessionId: null,
      permissionMode: "readonly",
      model: "model-ps1",
      onSessionUpdate: () => {}
    });
    assert.equal(result.stopReason, "end_turn");
    assert.equal(result.externalSessionId, "ps1-thread");
    const trace = JSON.parse(fs.readFileSync(tracePath, "utf8").replace(/^\uFEFF/, ""));
    const argv = Array.isArray(trace.argv) ? trace.argv : [trace.argv];
    assert.ok(argv.includes("--base-marker"));
    assert.ok(argv.includes("--config"));
    assert.ok(argv.includes(safeConfig));
    assert.ok(argv.includes("exec"));
    assert.ok(argv.includes("--json"));
    assert.ok(argv.includes("-m"));
    assert.ok(argv.includes("model-ps1"));
    assert.equal(argv[argv.length - 1], "-");
  } finally {
    if (driver) await driver.close();
    removeTempDir(dir);
  }
});


test("CodexDriver accepts safe TOML config values containing -a or --full-auto text", async () => {
  const dir = createTempDir("bac-codex-safe-config-");
  const values = [
    'notify = ["python", "-a"]',
    'notify = ["python", "--full-auto"]',
    'notify = ["python", "-a", "--full-auto"]'
  ];
  try {
    for (let index = 0; index < values.length; index += 1) {
      const safeConfig = values[index];
      const tracePath = path.join(dir, `safe-config-${index}.jsonl`);
      const launchPlan = {
        command: process.execPath,
        args: [fakeCodexPath, "--config", safeConfig],
        env: mergeEnv({ FAKE_CODEX_TRACE: tracePath })
      };
      const driver = createAgentDriver({ driver: "codex", launchPlan });
      let spawned = null;
      try {
        const result = await driver.runTurn({
          cwd: dir,
          promptBlocks: normalizePromptBlocks("safe config"),
          externalSessionId: null,
          permissionMode: "readonly",
          onChildSpawned: (info) => { spawned = info; },
          onSessionUpdate: () => {}
        });
        assert.equal(result.stopReason, "end_turn", safeConfig);
        assert.ok(spawned && spawned.pid > 0, safeConfig);
        const trace = readJsonLines(tracePath);
        assert.equal(trace.length, 1, safeConfig);
        assert.deepEqual(trace[0].argv.slice(0, 3), ["--config", safeConfig, "exec"], safeConfig);
      } finally {
        await driver.close();
      }
    }
  } finally {
    removeTempDir(dir);
  }
});

test("CodexDriver still rejects real forbidden flags adjacent to safe config values", async () => {
  const dir = createTempDir("bac-codex-adjacent-flags-");
  const safeConfig = 'notify = ["python", "-a"]';
  const cases = [
    ["after config --full-auto", [fakeCodexPath, "--config", safeConfig, "--full-auto"]],
    ["after config -a", [fakeCodexPath, "--config", safeConfig, "-a", "never"]],
    ["before config --full-auto", [fakeCodexPath, "--full-auto", "--config", safeConfig]],
    ["after config -a=", [fakeCodexPath, "--config", safeConfig, "-a=never"]],
    ["after config -anever", [fakeCodexPath, "--config", safeConfig, "-anever"]]
  ];
  try {
    for (let index = 0; index < cases.length; index += 1) {
      const [label, args] = cases[index];
      const tracePath = path.join(dir, `adjacent-${index}.jsonl`);
      const launchPlan = {
        command: process.execPath,
        args,
        env: mergeEnv({ FAKE_CODEX_TRACE: tracePath })
      };
      const driver = createAgentDriver({ driver: "codex", launchPlan });
      let spawned = false;
      try {
        await assert.rejects(
          driver.runTurn({
            cwd: dir,
            promptBlocks: normalizePromptBlocks("adjacent forbidden"),
            externalSessionId: null,
            permissionMode: "readonly",
            onChildSpawned: () => { spawned = true; }
          }),
          (error) => {
            assert.equal(error.code, "invalid_params", label);
            assert.equal(error.details.reason, "forbidden_flag", label);
            assert.match(error.details.flag, /full-auto|^-a/, label);
            return true;
          }
        );
        assert.equal(spawned, false, label);
        assert.equal(fs.existsSync(tracePath), false, label);
      } finally {
        await driver.close();
      }
    }
  } finally {
    removeTempDir(dir);
  }
});

test("AcpDriver validates replay drain bounds and completes cleanly when requestTimeoutMs is smaller than default quiet window", async () => {
  assert.throws(
    () => new AcpDriver({
      launchPlan: { spawnCommand: process.execPath, spawnArgs: [], spawnOptions: {} },
      replayDrainQuietMs: 300,
      replayDrainMaxMs: 200
    }),
    TypeError
  );
  const dir = createTempDir("bac-acp-drain-short-");
  const fakeAcpAgentPath = path.resolve(path.dirname(fakeCodexPath), "fake-acp-agent.mjs");
  const driver = new AcpDriver({
    launchPlan: {
      command: process.execPath,
      args: [fakeAcpAgentPath, "--scenario", "e2e-multi-turn"],
      env: mergeEnv()
    },
    requestTimeoutMs: 200
  });
  try {
    const events = [];
    const result = await driver.runTurn({
      cwd: dir,
      promptBlocks: normalizePromptBlocks("after short drain"),
      externalSessionId: "short-drain-session",
      permissionMode: "workspace-write",
      onSessionUpdate: (event) => events.push(event)
    });
    assert.equal(result.stopReason, "end_turn");
    const postLoad = events.find((event) => event.payload?.content?.text === "post-load");
    assert.ok(postLoad);
    assert.equal(postLoad.late, true);
    assert.equal(postLoad.replay, false);
  } finally {
    await driver.close();
    removeTempDir(dir);
  }
});
