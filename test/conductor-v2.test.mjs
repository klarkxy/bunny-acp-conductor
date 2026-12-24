import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createConductorRuntime } from "../src/conductor/runtime.mjs";
import { TaskStore } from "../src/task-store.mjs";
import { createLogger } from "../src/log.mjs";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const FAKE_AGENT = path.join(ROOT, "test", "fixtures", "fake-acp-agent.mjs");
const FAKE_CODEX = path.join(ROOT, "test", "fixtures", "fake-codex-cli.mjs");
const LF = String.fromCharCode(10);
const CRLF = String.fromCharCode(13, 10);
const BS = String.fromCharCode(92);
const silentLogger = createLogger({ stream: { write() { return true; } } });
const TERMINAL = new Set(["completed", "cancelled", "failed", "interrupted", "unknown"]);

function tempDir(t, prefix = "bac-v2-") {
  const dir = fs.mkdtempSync(path.join(process.env.TEMP || process.env.TMP || "/tmp", prefix));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Temporary test directory cleanup is best effort.
    }
  });
  return dir;
}

function isolatedEnv(overrides = {}) {
  const env = {};
  for (const key of ["SystemRoot", "SystemDrive", "WINDIR", "ComSpec", "PATHEXT", "TEMP", "TMP"]) {
    if (typeof process.env[key] === "string") env[key] = process.env[key];
  }
  return { ...env, ...overrides };
}

function windowsNodeShim(binDir, name, source) {
  const pkgDir = path.join(binDir, "node_modules", name + "-cli");
  fs.mkdirSync(pkgDir, { recursive: true });
  const entry = path.join(pkgDir, "bin.mjs");
  fs.writeFileSync(entry, source, "utf8");
  const cmdPath = path.join(binDir, name + ".cmd");
  const cmdLine = "@ECHO off" + CRLF + '"%~dp0' + BS + "node_modules" + BS + name + "-cli" + BS + 'bin.mjs" %*' + CRLF;
  fs.writeFileSync(cmdPath, cmdLine, "utf8");
  return cmdPath;
}

function installFakeCli(binDir, name, source) {
  fs.mkdirSync(binDir, { recursive: true });
  if (process.platform === "win32") {
    return windowsNodeShim(binDir, name, source);
  }
  const scriptPath = path.join(binDir, name);
  fs.writeFileSync(scriptPath, "#!" + process.execPath + LF + source, "utf8");
  fs.chmodSync(scriptPath, 0o755);
  return scriptPath;
}

function echoAgentSource() {
  return [
    'import { createInterface } from "node:readline";',
    'const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });',
    'function send(value) { process.stdout.write(JSON.stringify(value) + String.fromCharCode(10)); }',
    'rl.on("line", (line) => {',
    '  let message;',
    '  try { message = JSON.parse(line); } catch { return; }',
    '  if (!message || typeof message !== "object" || typeof message.method !== "string") return;',
    '  const { id, method, params } = message;',
    '  if (method === "initialize") {',
    '    send({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: false, audio: false, embeddedContext: false }, mcpCapabilities: { http: false, sse: false } }, agentInfo: { name: "echo-agent", title: "Echo ACP", version: "1.0.0" }, authMethods: [] } });',
    '    return;',
    '  }',
    '  if (method === "session/new") { send({ jsonrpc: "2.0", id, result: { sessionId: "echo-session-1" } }); return; }',
    '  if (method === "session/load") { send({ jsonrpc: "2.0", id, result: {} }); return; }',
    '  if (method === "session/prompt") {',
    '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "const token = 1;" + String.fromCharCode(10) + "const apiKey = cfg.apiKey;" } } } });',
    '    send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });',
    '    return;',
    '  }',
    '  if (method === "session/cancel") return;',
    '  if (method === "session/set_mode" || method === "session/set_config_option") { send({ jsonrpc: "2.0", id, result: {} }); }',
    '});',
    'rl.on("close", () => process.exit(0));'
  ].join(LF);
}

function codexWrapperSource() {
  return [
    'import { spawn } from "node:child_process";',
    'const args = process.argv.slice(2);',
    'if (args.includes("--version")) { process.stdout.write("codex-cli 0.172.0" + String.fromCharCode(10)); process.exit(0); }',
    'if (args.includes("exec") && args.includes("--help")) { process.stdout.write("Usage: codex exec [OPTIONS]\\n  --json\\n  --skip-git-repo-check\\n  -s, --sandbox <MODE>\\n  -C, --cd <DIR>\\n"); process.exit(0); }',
    'const child = spawn(process.execPath, [' + JSON.stringify(FAKE_CODEX) + ', ...args], { stdio: "inherit" });',
    'child.on("exit", (code, signal) => { if (signal) { process.kill(process.pid, signal); return; } process.exit(code ?? 0); });'
  ].join(LF);
}

function gatedCodex(t) {
  const root = tempDir(t);
  const dataDir = path.join(root, "data");
  const bin = path.join(root, "bin");
  const trace = path.join(root, "trace.jsonl");
  installFakeCli(bin, "codex",
    'const root = ' + JSON.stringify(root) + ';\n' +
    fs.readFileSync(path.join(ROOT, "test/fixtures/gated-codex.mjs"), "utf8"));
  const runtime = createConductorRuntime({
    dataDir, env: isolatedEnv({ PATH: bin }), logger: silentLogger, probeTimeoutMs: 15000, cacheTtlMs: 0
  });
  const release = (name) => fs.writeFileSync(path.join(root, name), "ok");
  t.after(() => runtime.close());
  const events = () => readJsonLines(trace);
  async function waitFor(event, text) {
    const deadline = Date.now() + 8000;
    while (!events().some((entry) => entry.event === event && (text === undefined || entry.text === text))) {
      assert.ok(Date.now() < deadline, "Timed out waiting for " + event);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  const request = { agent_id: "codex", cwd: root, prompt: "first", metadata: { idempotency_key: "private-key-45" }, wait_ms: 8000 };
  return { runtime, request, dataDir, dispatch: runtime.handlers.acp_dispatch, release, events, waitFor };
}

test("idempotency: 20 callers share one slow discovery and execution with independent budgets", async (t) => {
  const { runtime, request, dispatch, waitFor, release, events, dataDir } = gatedCodex(t);
  const calls = Array.from({ length: 20 }, (_, i) => dispatch({
    ...request, wait_ms: i === 0 ? 0 : 8000 + i, max_chars: i === 1 ? 2 : 100
  }));
  await waitFor("probe");
  const conflict = await dispatch({ ...request, prompt: "different", wait_ms: 0 });
  assert.equal(conflict.error?.code, "idempotency_conflict");
  release("discover");
  const first = await calls[0];
  assert.ok(first.task_id && first.turn_id, JSON.stringify(first));
  assert.ok(["starting", "running"].includes(first.state));
  await waitFor("prompt");
  release("finish");
  const replies = await Promise.all(calls);
  for (const [i, reply] of replies.entries()) {
    assert.equal(reply.task_id, first.task_id);
    assert.equal(reply.turn_id, first.turn_id);
    if (i === 0) continue;
    assert.equal(reply.state, "completed");
    assert.equal(reply.output_text, i === 1 ? "fi" : "first");
    assert.equal(reply.truncated, i === 1);
  }
  assert.deepEqual(events().map(({ event }) => event), ["probe", "start", "prompt"]);
  assert.equal(events()[2].text, "first");
  assert.equal((await runtime.handlers.acp_inspect({ list_history: true })).tasks.length, 1);
  const history = fs.readFileSync(path.join(dataDir, "tasks", first.task_id + ".json"), "utf8");
  assert.doesNotMatch(history, /private-key-45/);
});

test("idempotency: follow-up retries precede busy and replay the original output after later turns", async (t) => {
  const { runtime, request, dispatch, release, events } = gatedCodex(t);
  release("discover");
  release("finish");
  const first = await dispatch(request);
  assert.equal(first.state, "completed", JSON.stringify(first));
  for (const change of [{ model: "other" }, { mode: "other" }, { permission_mode: "readonly" },
    { agent_id: "opencode" }, { cwd: path.join(request.cwd, "bin") }, { mcp_servers: [{ name: "local", command: "node", args: [] }] }]) {
    const reply = await dispatch({ ...request, ...change });
    assert.equal(reply.error?.code, "idempotency_conflict", JSON.stringify({ change, reply }));
  }
  const next = { task_id: first.task_id, prompt: "second", metadata: request.metadata, wait_ms: 0 };
  const started = await dispatch(next);
  assert.ok(started.turn_id);
  assert.notEqual(started.turn_id, first.turn_id);
  const conflict = await dispatch({ ...next, prompt: "changed" });
  assert.equal(conflict.error?.code, "idempotency_conflict");
  const second = await dispatch({ ...next, wait_ms: 8000 });
  assert.equal(second.turn_id, started.turn_id);
  assert.equal(second.state, "completed");
  assert.equal(second.output_text, "second");
  const third = await dispatch({ task_id: first.task_id, prompt: "third", wait_ms: 8000 });
  assert.equal(third.output_text, "third");
  for (const [args, original] of [[request, first], [next, second]]) {
    const replay = await dispatch(args);
    assert.equal(replay.turn_id, original.turn_id);
    assert.equal(replay.output_text, original.output_text);
    assert.equal(replay.state, "completed");
    const page = await dispatch({ ...args, max_chars: 2 });
    let text = page.output_text;
    let cursor = page.next_result_cursor;
    while (cursor) {
      const { result } = await runtime.handlers.acp_inspect({
        task_id: first.task_id, result_cursor: cursor, max_chars: 2
      });
      assert.equal(result.turn_id, original.turn_id);
      text += result.output_text;
      assert.ok(text.length <= original.output_text.length);
      cursor = result.has_more ? result.next_result_cursor : null;
    }
    assert.equal(text, original.output_text);
  }
  assert.deepEqual(events().filter(({ event }) => event === "prompt").map(({ text }) => text), ["first", "second", "third"]);
});

test("idempotency: historical pages preserve current task timeout and event waits", async (t) => {
  const { runtime, request, dispatch, waitFor, release } = gatedCodex(t);
  release("discover");
  release("finish");
  const first = await dispatch({ ...request, max_chars: 2 });
  assert.equal(first.output_text, "fi");
  const foreign = await dispatch({
    command: process.execPath, args: [FAKE_AGENT, "--scenario", "normal"],
    cwd: request.cwd, prompt: "foreign", metadata: { idempotency_key: "foreign-key" }, wait_ms: 8000
  });
  assert.equal(foreign.state, "completed");
  fs.unlinkSync(path.join(request.cwd, "finish"));
  const active = await dispatch({ task_id: first.task_id, prompt: "second", wait_ms: 0 });
  await waitFor("prompt", "second");
  const inspect = runtime.handlers.acp_inspect;
  for (const invalid of [
    { result_cursor: "turn_00000000-0000-0000-0000-000000000000:0" },
    { result_cursor: foreign.turn_id + ":0" },
    { result_cursor: "turn_00000000-0000-0000-0000-000000000000:0", include_result: false },
    { result_cursor: "999999999999999999999999" }
  ]) {
    const startedAt = Date.now();
    const rejected = await inspect({ task_id: first.task_id, wait_ms: 15000, ...invalid });
    assert.ok(Date.now() - startedAt < 2000, "invalid result_cursor should fail before waiting: " + JSON.stringify(invalid));
    assert.equal(rejected.ok, false);
    assert.equal(rejected.error?.code, "invalid_params");
    assert.equal(rejected.error?.details?.reason, "invalid_cursor");
  }
  const page = { task_id: first.task_id, result_cursor: first.next_result_cursor, include_events: true };
  const baseline = await inspect(page);
  const timeout = await inspect({ ...page, after_cursor: baseline.events.next_cursor, wait_ms: 100 });
  assert.equal(timeout.timed_out, true);
  assert.deepEqual(timeout.events.events, []);
  const waiting = inspect({ ...page, after_cursor: timeout.events.next_cursor, wait_ms: 8000 });
  await new Promise(resolve => setImmediate(resolve));
  release("finish");
  const changed = await waiting;
  assert.equal(changed.timed_out, false);
  assert.ok(changed.events.events.some(event => event.turn_id === active.turn_id));
  for (const reply of [timeout, changed]) {
    assert.equal(reply.result.turn_id, first.turn_id);
    assert.equal(reply.result.output_text, "rst");
  }
});

test("idempotency: failed discovery permits retry of the same request", async (t) => {
  const { request, dispatch, release, events, dataDir } = gatedCodex(t);
  release("discover");
  release("finish");
  release("fail-once");
  assert.equal((await dispatch(request)).error?.code, "agent_not_available");
  // A zero-TTL negative discovery entry is still fresh within the same millisecond.
  fs.unlinkSync(path.join(dataDir, "discovery-cache.json"));
  assert.equal((await dispatch(request)).output_text, "first");
  assert.deepEqual(events().map(({ event }) => event), ["probe", "probe", "start", "prompt"]);
});

test("idempotency: a different key completes while discovery is blocked", async (t) => {
  const { request, dispatch, release, waitFor } = gatedCodex(t);
  const slow = dispatch(request);
  await waitFor("probe");
  const fast = await dispatch({ command: process.execPath, args: [FAKE_AGENT, "--scenario", "normal"],
    cwd: request.cwd, prompt: "other", metadata: { idempotency_key: "other" }, wait_ms: 8000 });
  assert.equal(fast.state, "completed", JSON.stringify(fast));
  release("discover");
  release("finish");
  assert.equal((await slow).state, "completed");
});

test("idempotency: close releases both callers before discovery finishes", { timeout: 12000 }, async (t) => {
  const { runtime, request, dispatch, waitFor, events, release, dataDir } = gatedCodex(t);
  const pending = Promise.all([dispatch(request), dispatch(request)]);
  await waitFor("probe");
  await runtime.close();
  for (const reply of await pending) assert.equal(reply.error?.details?.reason, "runtime_closing");
  release("discover");
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(path.join(dataDir, "discovery-cache.json"))) {
    assert.ok(Date.now() < deadline, "Discovery did not finish after close");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.deepEqual(events().map(({ event }) => event), ["probe"]);
  assert.deepEqual(fs.readdirSync(path.join(dataDir, "tasks")), []);
});

test("idempotency: close after admission unblocks waiting callers and blocks subsequent retries", { timeout: 12000 }, async (t) => {
  const { runtime, request, dispatch, waitFor, events, release } = gatedCodex(t);
  release("discover");
  const pending = Promise.all([dispatch({ ...request, wait_ms: 15000 }), dispatch({ ...request, wait_ms: 15000 })]);
  await waitFor("prompt");
  const closingAt = Date.now();
  await runtime.close();
  const replies = await pending;
  assert.ok(Date.now() - closingAt < 5000, "waiting callers should unblock promptly on close");
  assert.equal(replies[0].ok, true);
  assert.equal(replies[1].ok, true);
  assert.equal(replies[0].task_id, replies[1].task_id);
  assert.equal(replies[0].turn_id, replies[1].turn_id);
  const afterClose = await dispatch(request);
  assert.equal(afterClose.ok, false);
  assert.equal(afterClose.error?.details?.reason, "runtime_closing");
  assert.deepEqual(events().map(({ event }) => event), ["probe", "start", "prompt"]);
});

function readJsonLines(filePath) {
  if (!fs.existsSync(filePath)) return [];
  return fs.readFileSync(filePath, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line));
}

function taskDocument({ taskId, workspace, state, externalSessionId, launch, updatedAt, createdAt, turns }) {
  const launchDef = launch ?? { command: process.execPath, args: [FAKE_AGENT, "--scenario", "normal"] };
  return {
    schema_version: 2,
    task_id: taskId,
    agent_id: "resume-agent",
    profile_id: "resume-agent",
    driver: "acp",
    launch: launchDef,
    cwd: workspace,
    external_session_id: externalSessionId,
    lifecycle_state: state,
    permission_mode: "workspace-write",
    model: null,
    mode: null,
    forced_cancel: false,
    metadata: { bunny_item_id: "item-old", bunny_task_id: "task-old" },
    active_child: null,
    active_turn_id: null,
    latest_turn_id: turns[turns.length - 1].turn_id,
    last_error: null,
    created_at: createdAt ?? updatedAt ?? "2026-12-19T00:00:00.000Z",
    updated_at: updatedAt ?? "2026-12-19T00:00:05.000Z",
    turns
  };
}

function writeTaskFile(dataDir, document) {
  fs.mkdirSync(path.join(dataDir, "tasks"), { recursive: true });
  fs.writeFileSync(path.join(dataDir, "tasks", document.task_id + ".json"), JSON.stringify(document, null, 2), "utf8");
}

test("zero-config discovery dispatches through a PATH opencode shim and returns lossless code in one call", async (t) => {
  const root = tempDir(t, "bac-v2-zero-");
  const workspace = path.join(root, "workspace");
  const dataDir = path.join(root, "data");
  const binDir = path.join(root, "bin");
  fs.mkdirSync(workspace, { recursive: true });
  installFakeCli(binDir, "opencode", echoAgentSource());
  const env = isolatedEnv({
    PATH: binDir,
    PATHEXT: process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD"
  });
  const runtime = createConductorRuntime({ dataDir, env, logger: silentLogger });
  t.after(async () => {
    await runtime.close();
  });

  const dispatched = await runtime.handlers.acp_dispatch({
    agent_id: "opencode",
    cwd: workspace,
    prompt: "写一段含 const token = 1 的代码",
    wait_ms: 8000
  });
  assert.equal(dispatched.ok, true, JSON.stringify(dispatched));
  assert.equal(dispatched.state, "completed");
  assert.equal(dispatched.stop_reason, "end_turn");
  assert.equal(dispatched.output_text, "const token = 1;" + LF + "const apiKey = cfg.apiKey;");
  assert.equal(dispatched.truncated, false);
  assert.deepEqual(dispatched.pending_permissions, []);
  assert.equal(typeof dispatched.external_session_id, "string");
  assert.ok(Number.isInteger(dispatched.next_cursor));
  assert.equal(dispatched.next_result_cursor, null);

  const inspected = await runtime.handlers.acp_inspect({ task_id: dispatched.task_id });
  assert.equal(inspected.ok, true, JSON.stringify(inspected));
  assert.equal(inspected.task.state, "completed");
  assert.equal(inspected.task.active_child, null);
  assert.equal(inspected.task.external_session_id, dispatched.external_session_id);
  assert.equal(inspected.pending_permissions.length, 0);
  assert.equal(inspected.result.final, true);
  assert.equal(inspected.result.output_text, dispatched.output_text);

  const discovered = await runtime.handlers.acp_discover_agents({ refresh: true });
  assert.equal(discovered.ok, true, JSON.stringify(discovered));
  assert.ok(discovered.available_ids.includes("opencode"));
  const opencode = discovered.agents.find((agent) => agent.id === "opencode");
  assert.ok(opencode);
  assert.equal(opencode.driver, "acp");
  assert.equal(opencode.available, true);

  const custom = await runtime.handlers.acp_discover_agents({
    custom_agent: { id: "echo-custom", name: "Echo Custom", driver: "acp", command: "opencode", args: ["acp"], env: {} }
  });
  assert.equal(custom.ok, true, JSON.stringify(custom));
  const echoAgent = custom.agents.find((agent) => agent.id === "echo-custom");
  assert.ok(echoAgent);
  assert.equal(echoAgent.source, "custom");
  assert.equal(echoAgent.available, true);
});

test("long running dispatch transitions to running and finishes through acp_inspect with events", async (t) => {
  const root = tempDir(t, "bac-v2-slow-");
  const workspace = path.join(root, "workspace");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(workspace, { recursive: true });
  const runtime = createConductorRuntime({ dataDir, logger: silentLogger });
  t.after(async () => {
    await runtime.close();
  });

  const started = await runtime.handlers.acp_dispatch({
    agent_id: "slow-agent",
    command: process.execPath,
    args: [FAKE_AGENT, "--scenario", "slow-prompt", "--delay-ms", "300"],
    cwd: workspace,
    prompt: "slow task",
    wait_ms: 80
  });
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.equal(started.state, "running");
  assert.equal(typeof started.partial_output_text, "string");
  assert.equal(typeof started.task_id, "string");

  const busy = await runtime.handlers.acp_dispatch({ task_id: started.task_id, prompt: "too early" });
  assert.equal(busy.ok, false);
  assert.equal(busy.error.code, "task_busy");
  assert.equal(busy.error.retryable, true);
  assert.equal(busy.error.details.task_id, started.task_id);
  assert.equal(busy.error.details.turn_id, started.turn_id);
  assert.deepEqual(busy.error.details.pending_permissions, []);

  const earlyTimeout = await runtime.handlers.acp_inspect({
    task_id: started.task_id,
    wait_ms: 30,
    include_result: false
  });
  assert.equal(earlyTimeout.ok, true, JSON.stringify(earlyTimeout));
  assert.equal(earlyTimeout.timed_out, true);
  assert.equal(earlyTimeout.task.state, "running");
  assert.equal(Object.prototype.hasOwnProperty.call(earlyTimeout, "result"), false);

  const inspected = await runtime.handlers.acp_inspect({
    task_id: started.task_id,
    wait_ms: 8000,
    include_events: true,
    limit: 50
  });
  assert.equal(inspected.ok, true, JSON.stringify(inspected));
  assert.equal(inspected.timed_out, false);
  assert.equal(inspected.task.state, "completed");
  assert.equal(inspected.result.final, true);
  assert.equal(inspected.result.output_text, "");
  assert.equal(inspected.result.has_more, false);
  assert.ok(inspected.events.events.length >= 1);
  const kinds = inspected.events.events.map((event) => event.kind);
  assert.ok(kinds.includes("end_turn"));
  for (const event of inspected.events.events) {
    assert.ok(Number.isInteger(event.cursor));
    assert.ok(Number.isInteger(event.seq));
    assert.equal(typeof event.created_at, "string");
  }
});

test("on-request permission suspends dispatch, wakes early and completes after acp_respond_permission", async (t) => {
  const root = tempDir(t, "bac-v2-perm-");
  const workspace = path.join(root, "workspace");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(workspace, { recursive: true });
  const runtime = createConductorRuntime({ dataDir, logger: silentLogger });
  t.after(async () => {
    await runtime.close();
  });

  const waiting = await runtime.handlers.acp_dispatch({
    command: process.execPath,
    args: [FAKE_AGENT, "--scenario", "permission-prompt"],
    cwd: workspace,
    prompt: "needs approval",
    permission_mode: "on-request",
    wait_ms: 6000
  });
  assert.equal(waiting.ok, true, JSON.stringify(waiting));
  assert.equal(waiting.state, "waiting_permission");
  assert.equal(waiting.pending_permissions.length, 1);
  const pending = waiting.pending_permissions[0];
  assert.equal(pending.task_id, waiting.task_id);
  assert.equal(typeof pending.request_id, "string");
  assert.equal(pending.kind, "execute");
  assert.ok(Array.isArray(pending.available_decisions));
  assert.ok(pending.available_decisions.some((decision) => decision.kind === "allow_always"));

  const inspected = await runtime.handlers.acp_inspect({ task_id: waiting.task_id });
  assert.equal(inspected.task.state, "waiting_permission");
  assert.equal(inspected.pending_permissions.length, 1);
  assert.equal(inspected.pending_permissions[0].request_id, pending.request_id);

  const responded = await runtime.handlers.acp_respond_permission({
    task_id: waiting.task_id,
    request_id: pending.request_id,
    decision: "allow_once",
    wait_ms: 6000
  });
  assert.equal(responded.ok, true, JSON.stringify(responded));
  assert.equal(responded.applied, true);
  assert.equal(responded.state, "completed");
  assert.equal(responded.timed_out, false);
  assert.deepEqual(responded.pending_permissions, []);
  assert.match(responded.output_text, /permissions handled/);

  const duplicate = await runtime.handlers.acp_respond_permission({
    task_id: waiting.task_id,
    request_id: pending.request_id,
    decision: "allow_once",
    wait_ms: 0
  });
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.error.code, "permission_request_not_found");
});

test("Codex non-standard CLI creates a task with thread_id and resumes by task_id", async (t) => {
  const root = tempDir(t, "bac-v2-codex-");
  const workspace = path.join(root, "workspace");
  const dataDir = path.join(root, "data");
  const binDir = path.join(root, "bin");
  const tracePath = path.join(root, "codex-trace.jsonl");
  fs.mkdirSync(workspace, { recursive: true });
  installFakeCli(binDir, "codex", codexWrapperSource());
  const env = isolatedEnv({
    PATH: binDir,
    PATHEXT: process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD",
    FAKE_CODEX_TRACE: tracePath,
    FAKE_CODEX_THREAD_ID: "thread_e2e_1"
  });
  const runtime = createConductorRuntime({ dataDir, env, logger: silentLogger });
  t.after(async () => {
    await runtime.close();
  });

  const first = await runtime.handlers.acp_dispatch({
    agent_id: "codex",
    cwd: workspace,
    prompt: "first codex turn",
    wait_ms: 8000
  });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.state, "completed");
  assert.equal(first.external_session_id, "thread_e2e_1");
  assert.equal(first.output_text, "Hello world");

  const second = await runtime.handlers.acp_dispatch({
    task_id: first.task_id,
    prompt: [
      { type: "text", text: "继续修改" },
      { type: "resource_link", uri: "file:///workspace/spec.md", name: "spec" }
    ],
    wait_ms: 8000
  });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.state, "completed");
  assert.equal(second.external_session_id, "thread_e2e_1");
  assert.notEqual(second.turn_id, first.turn_id);
  assert.equal(second.output_text, "Hello world");

  const trace = readJsonLines(tracePath);
  assert.equal(trace.length, 2);
  assert.deepEqual(trace[0].argv, [
    "exec", "--json", "--skip-git-repo-check", "-C", workspace, "--sandbox", "workspace-write", "-"
  ]);
  assert.deepEqual(trace[1].argv, [
    "exec", "--json", "--skip-git-repo-check", "-C", workspace, "--sandbox", "workspace-write",
    "resume", "thread_e2e_1", "-"
  ]);
  assert.equal(trace[1].stdin, "继续修改" + LF + "[Resource: spec] (file:///workspace/spec.md)");

  const inspected = await runtime.handlers.acp_inspect({ task_id: first.task_id });
  assert.equal(inspected.task.driver, "codex");
  assert.equal(inspected.task.turns.length, 2);
  assert.deepEqual(inspected.task.turns.map((turn) => turn.turn_index), [1, 2]);
  assert.ok(inspected.task.turns.every((turn) => turn.state === "completed"));
});

test("interrupted and forced-cancel tasks require force_resume and then resume the external session", async (t) => {
  const root = tempDir(t, "bac-v2-resume-");
  const workspace = path.join(root, "workspace");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(workspace, { recursive: true });
  const interruptedDoc = taskDocument({
    taskId: "task_interrupted_1",
    workspace,
    state: "interrupted",
    externalSessionId: "fake-session-1",
    updatedAt: "2026-12-19T00:00:05.000Z",
    turns: [{
      turn_id: "turn_old_1",
      turn_index: 1,
      prompt: "old interrupted prompt",
      state: "interrupted",
      stop_reason: null,
      output_text: "previous output",
      tool_calls_summary: [],
      usage: null,
      error: null,
      diagnostics: { interrupted_reason: "host_restarted" },
      forced_cancel: false,
      started_at: "2026-12-19T00:00:00.000Z",
      completed_at: "2026-12-19T00:00:05.000Z"
    }]
  });
  const forcedCancelDoc = taskDocument({
    taskId: "task_forced_cancel_1",
    workspace,
    state: "cancelled",
    externalSessionId: "fake-session-2",
    updatedAt: "2026-12-19T00:01:05.000Z",
    turns: [{
      turn_id: "turn_old_2",
      turn_index: 1,
      prompt: "old forced cancel prompt",
      state: "cancelled",
      stop_reason: "cancelled",
      output_text: "",
      tool_calls_summary: [],
      usage: null,
      error: null,
      diagnostics: { forced_cancel: true },
      forced_cancel: true,
      started_at: "2026-12-19T00:01:00.000Z",
      completed_at: "2026-12-19T00:01:05.000Z"
    }]
  });
  forcedCancelDoc.forced_cancel = true;
  const missingSessionDoc = taskDocument({
    taskId: "task_interrupted_nosession",
    workspace,
    state: "interrupted",
    externalSessionId: null,
    updatedAt: "2026-12-19T00:02:05.000Z",
    turns: [{
      turn_id: "turn_old_3",
      turn_index: 1,
      prompt: "old no session",
      state: "interrupted",
      stop_reason: null,
      output_text: "",
      tool_calls_summary: [],
      usage: null,
      error: null,
      diagnostics: { interrupted_reason: "host_restarted" },
      forced_cancel: false,
      started_at: "2026-12-19T00:02:00.000Z",
      completed_at: "2026-12-19T00:02:05.000Z"
    }]
  });
  const stale = { ...interruptedDoc, task_id: 'task_stale_launch',
    last_error: { code: 'agent_error', message: 'preserve me' },
    launch: { ...interruptedDoc.launch, source: 'direct', signature: 'changed' } };
  writeTaskFile(dataDir, stale);
  writeTaskFile(dataDir, interruptedDoc);
  writeTaskFile(dataDir, forcedCancelDoc);
  writeTaskFile(dataDir, missingSessionDoc);
  const runtime = createConductorRuntime({ dataDir, logger: silentLogger });
  t.after(async () => {
    await runtime.close();
  });

  const confirmInterrupted = await runtime.handlers.acp_dispatch({
    task_id: "task_interrupted_1",
    prompt: "resume after interrupt"
  });
  const stalePath = path.join(dataDir, 'tasks', stale.task_id + '.json');
  const before = fs.readFileSync(stalePath, 'utf8');
  const rejected = await runtime.handlers.acp_dispatch({ task_id: stale.task_id, prompt: 'again', force_resume: true });
  assert.equal(rejected.error.code, 'agent_not_available');
  assert.equal(fs.readFileSync(stalePath, 'utf8'), before);
  assert.equal(confirmInterrupted.ok, false);
  assert.equal(confirmInterrupted.error.code, "task_resume_confirmation_required");
  assert.equal(confirmInterrupted.error.details.task_id, "task_interrupted_1");
  assert.equal(confirmInterrupted.error.details.external_session_id, "fake-session-1");
  assert.equal(confirmInterrupted.error.details.lifecycle_state, "interrupted");
  assert.equal(confirmInterrupted.error.details.forced_cancel, false);
  assert.equal(confirmInterrupted.error.details.last_turn_summary.turn_id, "turn_old_1");

  const resumed = await runtime.handlers.acp_dispatch({
    task_id: "task_interrupted_1",
    prompt: "resume after interrupt",
    force_resume: true,
    wait_ms: 8000
  });
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.equal(resumed.state, "completed");
  assert.equal(resumed.external_session_id, "fake-session-1");
  assert.match(resumed.output_text, /hello from fake agent/);

  const confirmForced = await runtime.handlers.acp_dispatch({
    task_id: "task_forced_cancel_1",
    prompt: "resume after forced cancel"
  });
  assert.equal(confirmForced.ok, false);
  assert.equal(confirmForced.error.code, "task_resume_confirmation_required");
  assert.equal(confirmForced.error.details.forced_cancel, true);
  assert.equal(confirmForced.error.details.lifecycle_state, "cancelled");
  assert.equal(confirmForced.error.details.external_session_id, "fake-session-2");

  const resumedForced = await runtime.handlers.acp_dispatch({
    task_id: "task_forced_cancel_1",
    prompt: "resume after forced cancel",
    force_resume: true,
    wait_ms: 8000
  });
  assert.equal(resumedForced.ok, true, JSON.stringify(resumedForced));
  assert.equal(resumedForced.state, "completed");
  assert.equal(resumedForced.external_session_id, "fake-session-2");

  const missingSession = await runtime.handlers.acp_dispatch({
    task_id: "task_interrupted_nosession",
    prompt: "resume without session",
    force_resume: true
  });
  assert.equal(missingSession.ok, false);
  assert.equal(missingSession.error.code, "external_session_id_missing");
  assert.equal(missingSession.error.details.task_id, "task_interrupted_nosession");

  const doc = JSON.parse(fs.readFileSync(path.join(dataDir, "tasks", "task_interrupted_1.json"), "utf8"));
  assert.equal(doc.lifecycle_state, "completed");

  // Force-resume persist failure must leave disk and in-memory state intact (no cleared last_error or task_busy).
  const persistFailDoc = {
    ...interruptedDoc,
    task_id: "task_persist_fail_1",
    last_error: { code: "agent_error", message: "keep original error" }
  };
  writeTaskFile(dataDir, persistFailDoc);
  const persistFailRuntime = createConductorRuntime({ dataDir, logger: silentLogger });
  t.after(async () => {
    await persistFailRuntime.close();
  });
  const persistFailPath = path.join(dataDir, "tasks", "task_persist_fail_1.json");
  const persistFailBefore = fs.readFileSync(persistFailPath, "utf8");
  const initialInspect = await persistFailRuntime.handlers.acp_inspect({ task_id: "task_persist_fail_1" });
  assert.equal(initialInspect.ok, true);
  assert.equal(initialInspect.task.state, "interrupted");
  const originalPersist = TaskStore.prototype.persistRecord;
  let failOnce = true;
  TaskStore.prototype.persistRecord = function patchedPersistRecord(record) {
    if (failOnce && record?.task_id === "task_persist_fail_1") {
      failOnce = false;
      throw new Error("simulated disk full");
    }
    return originalPersist.call(this, record);
  };
  let failedResume;
  try {
    failedResume = await persistFailRuntime.handlers.acp_dispatch({
      task_id: "task_persist_fail_1",
      prompt: "resume when disk fails",
      force_resume: true,
      wait_ms: 8000
    });
  } finally {
    TaskStore.prototype.persistRecord = originalPersist;
  }
  assert.equal(failedResume.ok, false);
  assert.equal(fs.readFileSync(persistFailPath, "utf8"), persistFailBefore);
  const inspectedAfterFail = await persistFailRuntime.handlers.acp_inspect({ task_id: "task_persist_fail_1" });
  assert.equal(inspectedAfterFail.ok, true);
  assert.equal(inspectedAfterFail.task.state, "interrupted");
  assert.equal(inspectedAfterFail.task.last_error.message, "keep original error");

  const recoveredResume = await persistFailRuntime.handlers.acp_dispatch({
    task_id: "task_persist_fail_1",
    prompt: "resume after disk recovers",
    force_resume: true,
    wait_ms: 8000
  });
  assert.equal(recoveredResume.ok, true, JSON.stringify(recoveredResume));
  assert.equal(recoveredResume.state, "completed");
  assert.equal(doc.turns.length, 2);
  assert.equal(doc.turns[1].turn_index, 2);
});

test("acp_inspect list_history returns persisted task files ordered by updated_at and skips corrupt files", async (t) => {
  const root = tempDir(t, "bac-v2-history-");
  const workspace = path.join(root, "workspace");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(workspace, { recursive: true });
  for (const [taskId, updatedAt] of [
    ["task_hist_a", "2026-12-19T00:00:01.000Z"],
    ["task_hist_b", "2026-12-19T00:00:03.000Z"],
    ["task_hist_c", "2026-12-19T00:00:02.000Z"]
  ]) {
    writeTaskFile(dataDir, taskDocument({
      taskId,
      workspace,
      state: "completed",
      externalSessionId: "session-" + taskId,
      updatedAt,
      turns: [{
        turn_id: "turn_" + taskId,
        turn_index: 1,
        prompt: "done",
        state: "completed",
        stop_reason: "end_turn",
        output_text: "output-" + taskId,
        tool_calls_summary: [],
        usage: null,
        error: null,
        diagnostics: null,
        forced_cancel: false,
        started_at: updatedAt,
        completed_at: updatedAt
      }]
    }));
  }
  fs.writeFileSync(path.join(dataDir, "tasks", "corrupt-task.json"), "{not valid json", "utf8");
  const runtime = createConductorRuntime({ dataDir, logger: silentLogger });
  t.after(async () => {
    await runtime.close();
  });

  const listed = await runtime.handlers.acp_inspect({ list_history: true, limit: 2 });
  assert.equal(listed.ok, true, JSON.stringify(listed));
  assert.deepEqual(listed.tasks.map((task) => task.task_id), ["task_hist_b", "task_hist_c"]);
  for (const task of listed.tasks) {
    assert.equal(task.state, "completed");
    assert.equal(typeof task.updated_at, "string");
  }

  const implicitList = await runtime.handlers.acp_inspect({ limit: 10 });
  assert.equal(implicitList.ok, true, JSON.stringify(implicitList));
  assert.deepEqual(implicitList.tasks.map((task) => task.task_id), ["task_hist_b", "task_hist_c", "task_hist_a"]);

  const listWithTaskId = await runtime.handlers.acp_inspect({ task_id: "task_hist_a", list_history: true });
  assert.equal(listWithTaskId.ok, true);
  assert.ok(Array.isArray(listWithTaskId.tasks));

  const detail = await runtime.handlers.acp_inspect({ task_id: "task_hist_a", include_result: true });
  assert.equal(detail.ok, true, JSON.stringify(detail));
  assert.equal(detail.task.task_id, "task_hist_a");
  assert.equal(detail.result.output_text, "output-task_hist_a");

  const missing = await runtime.handlers.acp_inspect({ task_id: "task_missing_1" });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, "task_not_found");
});

test("acp_cancel settles pending permissions, stays cancelling until terminal and never reverts to running", async (t) => {
  const root = tempDir(t, "bac-v2-cancel-");
  const workspace = path.join(root, "workspace");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(workspace, { recursive: true });
  const runtime = createConductorRuntime({ dataDir, logger: silentLogger });
  t.after(async () => {
    await runtime.close();
  });

  const waiting = await runtime.handlers.acp_dispatch({
    command: process.execPath,
    args: [FAKE_AGENT, "--scenario", "permission-prompt"],
    cwd: workspace,
    prompt: "cancel while waiting",
    permission_mode: "on-request",
    wait_ms: 6000
  });
  assert.equal(waiting.state, "waiting_permission", JSON.stringify(waiting));
  assert.equal(waiting.pending_permissions.length, 1);

  const cancelled = await runtime.handlers.acp_cancel({ task_id: waiting.task_id, reason: "stop now" });
  assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
  assert.equal(cancelled.accepted, true);
  assert.equal(cancelled.already_terminal, false);
  assert.equal(cancelled.state, "cancelling");

  const repeat = await runtime.handlers.acp_cancel({ task_id: waiting.task_id });
  assert.equal(repeat.ok, true);
  assert.equal(repeat.accepted, true);
  assert.equal(repeat.state, "cancelling");

  const observedStates = new Set();
  const deadline = Date.now() + 9000;
  let finalState = null;
  while (Date.now() < deadline) {
    const inspected = await runtime.handlers.acp_inspect({ task_id: waiting.task_id, wait_ms: 500, include_result: false });
    assert.equal(inspected.ok, true, JSON.stringify(inspected));
    observedStates.add(inspected.task.state);
    if (TERMINAL.has(inspected.task.state)) {
      finalState = inspected.task.state;
      assert.deepEqual(inspected.pending_permissions, []);
      break;
    }
    assert.equal(inspected.task.state === "running", false, "cancelled task must not report running");
    if (inspected.timed_out === false && inspected.task.state !== "cancelling" && TERMINAL.has(inspected.task.state) === false) {
      assert.fail("unexpected state during cancel: " + inspected.task.state);
    }
  }
  assert.ok(finalState === "cancelled" || finalState === "unknown", "unexpected final cancel state: " + String(finalState));
  assert.equal(observedStates.has("running"), false);

  const terminalAgain = await runtime.handlers.acp_cancel({ task_id: waiting.task_id });
  assert.equal(terminalAgain.ok, true);
  assert.equal(terminalAgain.accepted, false);
  assert.equal(terminalAgain.already_terminal, true);
});

for (const stage of ["write", "finalize", "persistent"]) {
  test("delivery: storage fault at " + stage + " is visible to dispatch and inspect", async (t) => {
    const root = tempDir(t);
    const trace = path.join(root, "requests.jsonl");
    const runtime = createConductorRuntime({ dataDir: path.join(root, "data"), logger: silentLogger });
    t.after(() => runtime.close());
    const persist = TaskStore.prototype.persistRecord;
    let faults = 0;
    t.mock.method(TaskStore.prototype, "persistRecord", function (record) {
      const turn = record.turns.at(-1);
      const block = stage === "write" ? turn.diagnostics?.prompt_delivered === "unknown"
        : turn.state === "completed" || (stage === "persistent" && turn.state === "failed");
      if (block) {
        faults++;
        throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      }
      return persist.call(this, record);
    });
    const result = await runtime.handlers.acp_dispatch({
      command: process.execPath, args: [FAKE_AGENT, "--scenario", "normal", "--trace", trace],
      cwd: root, prompt: "send once", wait_ms: 8000
    });
    assert.equal(faults, stage === "persistent" ? 2 : 1, JSON.stringify(result));
    assert.equal(result.ok, true);
    assert.equal(result.state, "failed");
    assert.equal(result.stop_reason, null);
    assert.equal(result.error.code, "task_persist_failed");
    assert.equal(result.error.details.reason, stage === "write" ? "delivery_persist_failed" : "finalization_failed");
    assert.equal(result.diagnostics.prompt_delivered, stage !== "write");
    assert.equal(result.diagnostics.retry_safe, stage === "write");
    assert.equal(result.diagnostics.method, "session/prompt");
    assert.equal(result.phase, stage === "write" ? "write" : "finalize");
    const methods = readJsonLines(trace).map(entry => entry.message.method);
    assert.equal(methods.filter(method => method === "session/prompt").length, stage === "write" ? 0 : 1);
    const detail = await runtime.handlers.acp_inspect({ task_id: result.task_id });
    assert.deepEqual(detail.result.diagnostics, result.diagnostics);
    assert.deepEqual(detail.result.error, result.error);
    const history = await runtime.handlers.acp_inspect({ list_history: true });
    assert.equal(history.tasks[0].state, "failed");
    assert.deepEqual(history.tasks[0].turns[0].diagnostics, result.diagnostics);
  });
}

test("delivery: legacy inferred success lacks protocol evidence", async (t) => {
  const root = tempDir(t);
  const taskId = "task_legacy_delivery";
  writeTaskFile(root, taskDocument({
    taskId, workspace: root, state: "failed", externalSessionId: null,
    turns: [{ turn_id: "turn_legacy_delivery", state: "failed", turn_index: 1,
      diagnostics: { phase: "session_new", prompt_delivered: true, retry_safe: false } }]
  }));
  writeTaskFile(root, taskDocument({
    taskId: "task_legacy_null_diag", workspace: root, state: "completed", externalSessionId: "sess_legacy",
    turns: [{ turn_id: "turn_legacy_null_diag", state: "completed", turn_index: 1, diagnostics: null }]
  }));
  writeTaskFile(root, taskDocument({
    taskId: "task_legacy_false_no_retry", workspace: root, state: "interrupted", externalSessionId: null,
    turns: [{ turn_id: "turn_legacy_false_no_retry", state: "interrupted", turn_index: 1,
      diagnostics: { phase: "initialize", prompt_delivered: false } }]
  }));
  const runtime = createConductorRuntime({ dataDir: root, logger: silentLogger });
  t.after(() => runtime.close());
  const detail = await runtime.handlers.acp_inspect({ task_id: taskId });
  assert.equal(detail.result.diagnostics.prompt_delivered, "unknown");
  assert.equal(detail.result.diagnostics.retry_safe, false);
  const nullDetail = await runtime.handlers.acp_inspect({ task_id: "task_legacy_null_diag" });
  assert.equal(nullDetail.result.diagnostics.prompt_delivered, "unknown");
  assert.equal(nullDetail.result.diagnostics.retry_safe, false);
  assert.equal(nullDetail.task.phase, null);
  const falseDetail = await runtime.handlers.acp_inspect({ task_id: "task_legacy_false_no_retry" });
  assert.equal(falseDetail.result.diagnostics.prompt_delivered, false);
  assert.equal(falseDetail.result.diagnostics.retry_safe, true);
  assert.equal(falseDetail.result.diagnostics.elapsed_ms, null);
});

test("delivery: finalize storage fault on unknown turn preserves unknown state and force_resume gate", async (t) => {
  const root = tempDir(t);
  const runtime = createConductorRuntime({ dataDir: path.join(root, "data"), logger: silentLogger });
  t.after(() => runtime.close());
  const persist = TaskStore.prototype.persistRecord;
  let blocked = false;
  t.mock.method(TaskStore.prototype, "persistRecord", function (record) {
    const turn = record.turns.at(-1);
    if (!blocked && turn.state === "unknown") {
      blocked = true;
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    }
    return persist.call(this, record);
  });
  const result = await runtime.handlers.acp_dispatch({
    command: process.execPath,
    args: [FAKE_AGENT, "--scenario", "prompt-disconnect"],
    cwd: root,
    prompt: "disconnect",
    wait_ms: 8000
  });
  assert.equal(blocked, true);
  assert.equal(result.ok, true);
  assert.equal(result.state, "unknown");
  assert.equal(result.error.code, "task_persist_failed");
  const followUp = await runtime.handlers.acp_dispatch({ task_id: result.task_id, prompt: "retry", wait_ms: 8000 });
  assert.equal(followUp.ok, false);
  assert.equal(followUp.error.code, "task_resume_confirmation_required");
});

test("delivery: startup recovery on running task with null diagnostics stays consistent across reopen", async (t) => {
  const root = tempDir(t);
  const doc = taskDocument({
    taskId: "task_legacy_running_null",
    workspace: root,
    state: "running",
    externalSessionId: "sess_running",
    turns: [{
      turn_id: "turn_legacy_running_null",
      state: "running",
      turn_index: 1,
      diagnostics: null,
      completed_at: null
    }]
  });
  doc.owner = { instance_id: "dead-owner", pid: 999999, process_started_at: "2026-12-20T00:00:00.000Z" };
  writeTaskFile(root, doc);
  const probe = { isAlive: () => false, getStartTime: () => null };
  const first = createConductorRuntime({ dataDir: root, logger: silentLogger, processProbe: probe });
  t.after(() => first.close());
  const recoveredFirst = await first.handlers.acp_inspect({ task_id: "task_legacy_running_null" });
  assert.equal(recoveredFirst.task.state, "interrupted");
  assert.equal(recoveredFirst.result.diagnostics.interrupted_reason, "host_restarted");
  assert.equal(recoveredFirst.result.diagnostics.prompt_delivered, "unknown");
  assert.equal(recoveredFirst.result.diagnostics.retry_safe, false);
  const second = createConductorRuntime({ dataDir: root, logger: silentLogger, processProbe: probe });
  t.after(() => second.close());
  const recoveredSecond = await second.handlers.acp_inspect({ task_id: "task_legacy_running_null" });
  assert.deepEqual(recoveredSecond.result.diagnostics, recoveredFirst.result.diagnostics);
});

test("dispatch and inspect retain local output when both terminal commits fail", async (t) => {
  const dataDir = tempDir(t);
  const runtime = createConductorRuntime({ dataDir, logger: silentLogger });
  t.after(() => runtime.close());
  const rename = fs.renameSync;
  const attempts = [];
  let before;
  t.mock.method(fs, "renameSync", (src, dest) => {
    if (path.dirname(dest) === path.join(dataDir, "tasks")) {
      const doc = JSON.parse(fs.readFileSync(src, "utf8"));
      if (TERMINAL.has(doc.lifecycle_state)) {
        attempts.push(doc.lifecycle_state);
        before ??= fs.readFileSync(dest, "utf8");
        throw Object.assign(new Error("injected write failure"), { code: "EIO" });
      }
    }
    return rename(src, dest);
  });
  const sent = await runtime.handlers.acp_dispatch({
    command: process.execPath, args: [FAKE_AGENT, "--scenario", "normal"], driver: "acp",
    cwd: dataDir, prompt: "hello", wait_ms: 8000
  });
  assert.deepEqual(attempts, ["completed", "failed"]);
  assert.equal(sent.state, "failed");
  assert.equal(sent.error.code, "task_persist_failed");
  assert.match(sent.output_text, /hello from fake agent/);
  const detail = await runtime.handlers.acp_inspect({ task_id: sent.task_id, wait_ms: 1000 });
  assert.equal(detail.task.state, "failed");
  assert.equal(detail.timed_out, false);
  assert.equal(detail.result.final, true);
  assert.equal(detail.result.error.code, "task_persist_failed");
  assert.equal(detail.result.output_text, sent.output_text);
  sent.error.code = "mutated";
  const history = await runtime.handlers.acp_inspect({ list_history: true });
  assert.equal(history.tasks[0].state, "failed");
  assert.equal(history.tasks[0].last_error.code, "task_persist_failed");
  assert.equal(fs.readFileSync(path.join(dataDir, "tasks", sent.task_id + ".json"), "utf8"), before);

  // acp_cancel must recognize the uncommitted local terminal state rather than throwing task_owner_unknown.
  const cancelled = await runtime.handlers.acp_cancel({ task_id: sent.task_id });
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.accepted, false);
  assert.equal(cancelled.already_terminal, true);
  assert.equal(cancelled.state, "failed");

  // Once disk writes recover, follow-up dispatch must not be stuck on task_busy.
  t.mock.restoreAll();
  const resumed = await runtime.handlers.acp_dispatch({
    task_id: sent.task_id,
    prompt: "follow up after persist recovery",
    wait_ms: 8000
  });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.state, "completed");
  assert.notEqual(resumed.turn_id, sent.turn_id);
});

test("v2 child identity capture retries transient null, falls back to probe and persists after finalize", async (t) => {
  const dataDir = tempDir(t);
  const childBirth = "2026-12-20T01:02:03.456Z";
  let captureCalls = 0;
  let releaseLateCapture = null;
  const runtime = createConductorRuntime({
    dataDir,
    logger: silentLogger,
    childIdentityRetryDelayMs: 5,
    processProbe: {
      timeoutMs: 600,
      isAlive: () => true,
      getStartTime: () => null
    },
    processStartTimeAsync: async () => {
      captureCalls += 1;
      if (captureCalls === 1) return null;
      if (captureCalls === 2) {
        return new Promise((resolve) => {
          releaseLateCapture = () => resolve(childBirth);
        });
      }
      return null;
    }
  });
  t.after(() => runtime.close());
  const sent = await runtime.handlers.acp_dispatch({
    command: process.execPath,
    args: [FAKE_AGENT, "--scenario", "normal"],
    driver: "acp",
    cwd: dataDir,
    prompt: "hello",
    wait_ms: 8000
  });
  assert.equal(sent.state, "completed");
  const taskFile = path.join(dataDir, "tasks", sent.task_id + ".json");
  const beforeLate = JSON.parse(fs.readFileSync(taskFile, "utf8"));
  assert.ok(beforeLate.active_child, "unconfirmed child stays tracked on terminal record");
  assert.equal(beforeLate.active_child.process_started_at, null);
  assert.ok(typeof releaseLateCapture === "function", "retry capture should be pending");
  releaseLateCapture();

  const deadline = Date.now() + 2000;
  let afterLate = beforeLate;
  while (Date.now() < deadline) {
    afterLate = JSON.parse(fs.readFileSync(taskFile, "utf8"));
    if (afterLate.active_child?.process_started_at === childBirth) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(afterLate.active_child.process_started_at, childBirth);
});

test("v2 child identity fallback respects timeout and persists in-flight capture during runtime.close()", async (t) => {
  // 1. A hanging async processProbe.getStartTime fallback must time out cleanly instead of hanging finalize/close.
  const hangDir = tempDir(t);
  const hangRuntime = createConductorRuntime({
    dataDir: hangDir,
    logger: silentLogger,
    childIdentityRetryDelayMs: 5,
    processProbe: {
      timeoutMs: 40,
      isAlive: () => true,
      getStartTime: () => new Promise(() => {})
    },
    processStartTimeAsync: async () => null
  });
  const hung = await hangRuntime.handlers.acp_dispatch({
    command: process.execPath,
    args: [FAKE_AGENT, "--scenario", "normal"],
    driver: "acp",
    cwd: hangDir,
    prompt: "hello",
    wait_ms: 8000
  });
  assert.equal(hung.state, "completed");
  await hangRuntime.close();

  // 2. An in-flight capture that completes while runtime.close() is draining #background must still persist.
  const dataDir = tempDir(t);
  const childBirth = "2026-12-20T02:03:04.567Z";
  let releaseCapture = null;
  let calls = 0;
  const runtime = createConductorRuntime({
    dataDir,
    logger: silentLogger,
    childIdentityRetryDelayMs: 5,
    processProbe: {
      timeoutMs: 2000,
      isAlive: () => true,
      getStartTime: () => null
    },
    processStartTimeAsync: async () => {
      if (++calls === 1) {
        return new Promise((resolve) => {
          releaseCapture = () => resolve(childBirth);
        });
      }
      return null;
    }
  });
  const sent = await runtime.handlers.acp_dispatch({
    command: process.execPath,
    args: [FAKE_AGENT, "--scenario", "normal"],
    driver: "acp",
    cwd: dataDir,
    prompt: "hello",
    wait_ms: 8000
  });
  assert.equal(sent.state, "completed");
  assert.ok(typeof releaseCapture === "function");
  const closing = runtime.close();
  releaseCapture();
  await closing;
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, "tasks", sent.task_id + ".json"), "utf8"));
  assert.equal(saved.active_child?.process_started_at, childBirth);
});

test("external inspect wait discards stale gone probe when revision advances and exits early when owner departs", async (t) => {
  const dataDir = tempDir(t);
  const taskId = "task_ext_double_read";
  const taskFile = path.join(dataDir, "tasks", taskId + ".json");
  const now = "2026-12-20T00:00:00.000Z";
  const baseDoc = {
    schema_version: 2,
    task_id: taskId,
    revision: 1,
    owner: { instance_id: "owner-a", pid: 2123456789, process_started_at: now },
    agent_id: "opencode",
    profile_id: "opencode",
    driver: "acp",
    launch: { command: "opencode", args: ["acp"] },
    cwd: dataDir,
    external_session_id: "sess-ext",
    lifecycle_state: "running",
    permission_mode: "workspace-write",
    model: null,
    mode: null,
    forced_cancel: false,
    metadata: { bunny_item_id: null, bunny_task_id: null },
    active_child: null,
    active_turn_id: "turn_1",
    latest_turn_id: "turn_1",
    last_error: null,
    created_at: now,
    updated_at: now,
    turns: [{
      turn_id: "turn_1",
      turn_index: 1,
      prompt: "work",
      state: "running",
      stop_reason: null,
      output_text: "",
      tool_calls_summary: [],
      usage: null,
      error: null,
      diagnostics: null,
      forced_cancel: false,
      started_at: now,
      completed_at: null
    }]
  };
  fs.mkdirSync(path.dirname(taskFile), { recursive: true });
  fs.writeFileSync(taskFile, JSON.stringify(baseDoc, null, 2));

  // 1. Stale "gone" probe during revision change: owner commits completed while probe runs -> inspect returns completed!
  let commitDuringProbe = true;
  const reader = createConductorRuntime({
    dataDir,
    logger: silentLogger,
    recoverOnOpen: false,
    processProbe: {
      isAlive: (pid) => {
        if (pid === 2123456789 && commitDuringProbe) {
          commitDuringProbe = false;
          const completed = structuredClone(baseDoc);
          completed.revision = 2;
          completed.owner = null;
          completed.lifecycle_state = "completed";
          completed.active_turn_id = null;
          completed.turns[0].state = "completed";
          completed.turns[0].stop_reason = "end_turn";
          completed.turns[0].output_text = "committed before exit";
          completed.turns[0].completed_at = now;
          fs.writeFileSync(taskFile, JSON.stringify(completed, null, 2));
        }
        return false;
      },
      getStartTime: () => now
    }
  });
  t.after(() => reader.close());
  const detail = await reader.handlers.acp_inspect({ task_id: taskId, wait_ms: 4000 });
  assert.equal(detail.timed_out, false);
  assert.equal(detail.task.state, "completed");
  assert.equal(detail.task.snapshot_source, "disk");
  assert.equal(detail.result.output_text, "committed before exit");

  // 2. Owner exits without committing: wait stops early (well under 5000ms) and does not mutate disk.
  const crashedId = "task_ext_owner_gone";
  const crashedFile = path.join(dataDir, "tasks", crashedId + ".json");
  const crashedDoc = { ...baseDoc, task_id: crashedId };
  const crashedRaw = JSON.stringify(crashedDoc, null, 2);
  fs.writeFileSync(crashedFile, crashedRaw);
  const started = Date.now();
  const crashedDetail = await reader.handlers.acp_inspect({ task_id: crashedId, wait_ms: 5000 });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 2500, `expected early return on gone owner, took ${elapsed}ms`);
  assert.equal(crashedDetail.timed_out, false);
  assert.equal(crashedDetail.task.state, "running");
  assert.equal(crashedDetail.task.snapshot_source, "disk");
  assert.equal(fs.readFileSync(crashedFile, "utf8"), crashedRaw);

  // 2b. Even a short wait_ms (150ms < 375ms) probes a departed owner and returns early with timed_out=false.
  const shortDetail = await reader.handlers.acp_inspect({ task_id: crashedId, wait_ms: 150 });
  assert.equal(shortDetail.timed_out, false);
  assert.equal(shortDetail.task.state, "running");
  assert.equal(shortDetail.task.snapshot_source, "disk");
  assert.equal(fs.readFileSync(crashedFile, "utf8"), crashedRaw);

  // 2c. Explicit force_resume on a task whose owner departed triggers on-demand recovery (never stuck in foreign_owner).
  const departedNoSessId = "task_ext_departed_recover";
  const departedNoSessFile = path.join(dataDir, "tasks", departedNoSessId + ".json");
  fs.writeFileSync(departedNoSessFile, JSON.stringify({ ...baseDoc, task_id: departedNoSessId, external_session_id: null }, null, 2));
  const resumeDead = await reader.handlers.acp_dispatch({ task_id: departedNoSessId, prompt: "recover", force_resume: true, wait_ms: 0 });
  assert.equal(resumeDead.ok, false);
  assert.equal(resumeDead.error.code, "external_session_id_missing");
  const recoveredOnDisk = JSON.parse(fs.readFileSync(departedNoSessFile, "utf8"));
  assert.equal(recoveredOnDisk.lifecycle_state, "interrupted");
  assert.equal(recoveredOnDisk.owner, null);

  // 3. wait_ms=0 with include_events=true reads disk once, and waiting on an external task does not block concurrent inspect of another task.
  const liveId = "task_ext_live_nonblock";
  const liveFile = path.join(dataDir, "tasks", liveId + ".json");
  const liveDoc = { ...baseDoc, task_id: liveId, owner: { instance_id: "owner-live", pid: process.pid, process_started_at: now } };
  fs.writeFileSync(liveFile, JSON.stringify(liveDoc, null, 2));
  const otherId = "task_ext_other";
  const otherFile = path.join(dataDir, "tasks", otherId + ".json");
  fs.writeFileSync(otherFile, JSON.stringify({ ...baseDoc, task_id: otherId, owner: null, lifecycle_state: "completed" }, null, 2));
  const liveReader = createConductorRuntime({
    dataDir,
    logger: silentLogger,
    recoverOnOpen: false,
    processProbe: { isAlive: () => true, getStartTime: () => now }
  });
  t.after(() => liveReader.close());
  const origReadFileSync = fs.readFileSync;
  let zeroReads = 0;
  t.mock.method(fs, "readFileSync", (target, ...rest) => {
    if (target === liveFile) zeroReads += 1;
    return origReadFileSync(target, ...rest);
  });
  const zeroRes = await liveReader.handlers.acp_inspect({ task_id: liveId, wait_ms: 0, include_events: true, after_cursor: 3 });
  assert.equal(zeroRes.timed_out, false);
  assert.equal(zeroRes.task.snapshot_source, "disk");
  assert.deepEqual(zeroRes.events.events, []);
  assert.equal(zeroRes.events.next_cursor, 3);
  assert.equal(zeroReads, 1);
  t.mock.restoreAll();

  // Live foreign owner still rejects force_resume without mutating disk.
  const liveBefore = fs.readFileSync(liveFile, "utf8");
  const liveResume = await liveReader.handlers.acp_dispatch({ task_id: liveId, prompt: "steal", force_resume: true, wait_ms: 0 });
  assert.equal(liveResume.ok, false);
  assert.equal(liveResume.error.code, "task_owner_conflict");
  assert.equal(liveResume.error.details.reason, "foreign_owner");
  assert.equal(fs.readFileSync(liveFile, "utf8"), liveBefore);

  const waitPromise = liveReader.handlers.acp_inspect({ task_id: liveId, wait_ms: 600 });
  const t0 = Date.now();
  const otherRes = await liveReader.handlers.acp_inspect({ task_id: otherId, wait_ms: 0 });
  assert.equal(otherRes.task.state, "completed");
  assert.ok(Date.now() - t0 < 300, "other inspect must not be blocked by external wait");
  const waited = await waitPromise;
  assert.equal(waited.timed_out, true);
  assert.equal(waited.task.snapshot_source, "disk");

  // 4. Closing runtime during an in-flight external owner probe returns cleanly without internal_error.
  let probeEntered;
  const probeEnteredPromise = new Promise((resolve) => { probeEntered = resolve; });
  let releaseProbe;
  const probeGate = new Promise((resolve) => { releaseProbe = resolve; });
  const closingReader = createConductorRuntime({
    dataDir,
    logger: silentLogger,
    recoverOnOpen: false,
    processProbe: {
      isAlive: () => true,
      getStartTime: async () => {
        probeEntered();
        await probeGate;
        return now;
      }
    }
  });
  const inflightInspect = closingReader.handlers.acp_inspect({ task_id: liveId, wait_ms: 5000, include_events: true, after_cursor: 2 });
  await probeEnteredPromise;
  await closingReader.close();
  releaseProbe();
  const closeResult = await inflightInspect;
  assert.equal(closeResult.ok, true);
  assert.equal(closeResult.task.snapshot_source, "disk");
  assert.deepEqual(closeResult.events.events, []);
  assert.equal(closeResult.events.next_cursor, 2);
});
