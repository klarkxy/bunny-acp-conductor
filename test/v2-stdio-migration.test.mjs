// Ported from:
// - modelcontextprotocol/typescript-sdk examples/parallel-calls/client.ts @ be37b5cdb5842d3ba256162956489f1fdc06ab3a
//   (see third-party/mcp-typescript-sdk/LICENSE)
// - openclaw/acpx test/conformance-prompt-scopes.test.ts & test/conformance-process-cleanup.test.ts @ efc2088abc49b0cb4fb867b4df9707b5ce90f72e
//   (see third-party/acpx/LICENSE)
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { caseTest } from "./fixtures/stdio.mjs";

const SERVER = fileURLToPath(new URL("../server.mjs", import.meta.url));
const FAKE_AGENT = fileURLToPath(new URL("./fixtures/fake-acp-agent.mjs", import.meta.url));

const V2_TOOL_NAMES = [
  "acp_cancel",
  "acp_discover_agents",
  "acp_dispatch",
  "acp_inspect",
  "acp_respond_permission"
];

function buildServerEnv(dir) {
  const env = {
    HOME: dir,
    USERPROFILE: dir,
    TMP: dir,
    TEMP: dir,
    TMPDIR: dir,
    BUNNY_ACP_DATA_DIR: join(dir, "data"),
    PATH: dir
  };
  if (process.platform === "win32") {
    for (const key of ["SystemRoot", "SystemDrive", "WINDIR", "ComSpec", "PATHEXT"]) {
      if (process.env[key]) env[key] = process.env[key];
    }
    const bin = join(env.SystemRoot, "System32");
    env.PATH = [bin, join(bin, "WindowsPowerShell", "v1.0")].join(delimiter);
  }
  return env;
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === "EPERM");
  }
}

async function waitUntil(predicate, { timeoutMs = 8000, intervalMs = 25, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await delay(intervalMs);
  }
  assert.fail("Timed out waiting for " + label);
}

async function waitFinal(server, taskId, budgetMs = 10000) {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    const remaining = Math.max(100, Math.min(4000, deadline - Date.now()));
    const detail = await server.send("inspect", { task_id: taskId, wait_ms: remaining });
    if (detail.result?.final) return detail;
    await delay(25);
  }
  assert.fail("Timed out waiting for terminal result of " + taskId);
}

function readTrace(tracePath) {
  if (!existsSync(tracePath)) return [];
  return readFileSync(tracePath, "utf8")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function collectDiskChildPids(dir, extraPidFiles = []) {
  const pids = new Set();
  for (const pidFile of extraPidFiles) {
    if (!pidFile || !existsSync(pidFile)) continue;
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    if (Number.isInteger(pid) && pid > 1) pids.add(pid);
  }
  const tasksDir = join(dir, "data", "tasks");
  if (existsSync(tasksDir)) {
    for (const name of readdirSync(tasksDir)) {
      if (!name.endsWith(".json")) continue;
      try {
        const doc = JSON.parse(readFileSync(join(tasksDir, name), "utf8"));
        const pid = doc?.active_child?.pid;
        if (Number.isInteger(pid) && pid > 1) pids.add(pid);
      } catch {
        // Best effort teardown inspection.
      }
    }
  }
  return [...pids];
}

function spawnRawMcpServer(dir) {
  const child = spawn(process.execPath, [SERVER], {
    cwd: dir,
    env: buildServerEnv(dir),
    stdio: ["pipe", "pipe", "inherit"],
    windowsHide: true
  });
  let id = 0;
  let failure = null;
  const pending = new Map();
  const closed = new Promise((resolve) => child.once("close", (code, signal) => resolve({ code, signal })));

  function failAll(error) {
    failure = error;
    for (const settle of pending.values()) settle({ error });
    pending.clear();
  }
  child.on("error", failAll);
  child.stdin.on("error", failAll);
  const lines = createInterface({ input: child.stdout });
  lines.on("error", failAll);
  lines.on("close", () => failAll(new Error("MCP server closed stdout")));
  lines.on("line", (line) => {
    try {
      const msg = JSON.parse(line);
      pending.get(msg.id)?.(msg);
    } catch (error) {
      failAll(error);
    }
  });

  function request(method, params) {
    if (failure) return Promise.reject(failure);
    const reqId = ++id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(reqId);
        reject(new Error("No response for " + method));
      }, 15000);
      pending.set(reqId, ({ error, result }) => {
        clearTimeout(timer);
        pending.delete(reqId);
        if (error) reject(error instanceof Error ? error : new Error(JSON.stringify(error)));
        else resolve(result);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: reqId, method, params }) + "\n");
    });
  }

  function notify(method, params = {}) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  return {
    child,
    closed,
    request,
    notify,
    async callTool(name, args) {
      return request("tools/call", { name, arguments: args });
    },
    async closeByEof(timeoutMs = 8000) {
      child.stdin.end();
      let timer = null;
      try {
        return await Promise.race([
          closed,
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              child.kill("SIGKILL");
              reject(new Error("server.mjs did not exit after stdin EOF"));
            }, timeoutMs);
          })
        ]);
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    }
  };
}

async function cleanupRawServersAndChildren(dir, servers, knownPids = [], pidFiles = []) {
  for (const srv of servers) {
    if (!srv || srv.child.exitCode !== null || srv.child.signalCode !== null) continue;
    try {
      await srv.closeByEof(3000);
    } catch {
      try { srv.child.kill("SIGKILL"); } catch {}
      await srv.closed;
    }
  }
  const pids = new Set([...knownPids, ...collectDiskChildPids(dir, pidFiles)]);
  for (const pid of pids) {
    if (isProcessAlive(pid)) {
      try { process.kill(pid, "SIGKILL"); } catch {}
    }
  }
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}

// 1. Real server.mjs protocol surface: initialize, tools/list, tools/call and EOF process-tree cleanup.
// Adapted from openclaw/acpx test/conformance-process-cleanup.test.ts @ efc2088abc49b0cb4fb867b4df9707b5ce90f72e
// (see third-party/acpx/LICENSE).
test("stdio server.mjs: initialize, tools/list, tools/call envelope and EOF reap active process tree", { timeout: 45000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bunny-v2-proto-"));
  const grandchildFile = join(dir, "grandchild.pid");
  let server = null;
  let childPid = null;
  let grandchildPid = null;
  t.after(async () => {
    await cleanupRawServersAndChildren(dir, [server], [grandchildPid, childPid], [grandchildFile]);
  });

  server = spawnRawMcpServer(dir);
  const init = await server.request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "v2-migration-test", version: "1.0.0" }
  });
  assert.equal(typeof init.protocolVersion, "string");
  assert.ok(init.capabilities?.tools);
  assert.equal(init.serverInfo?.name, "bunny-acp-conductor");
  server.notify("notifications/initialized");

  const list = await server.request("tools/list", {});
  assert.deepEqual(list.tools.map((tool) => tool.name).sort(), V2_TOOL_NAMES);

  // Verify tools/call returns matching structuredContent and JSON text content.
  const dispatched = await server.callTool("acp_dispatch", {
    command: process.execPath,
    args: [FAKE_AGENT, "--scenario", "cancel-ignored", "--grandchild-pid-file", grandchildFile],
    cwd: dir,
    prompt: "hold tree",
    wait_ms: 150
  });
  assert.equal(dispatched.isError, false);
  assert.deepEqual(JSON.parse(dispatched.content[0].text), dispatched.structuredContent);
  const payload = dispatched.structuredContent;
  assert.equal(payload.ok, true);
  assert.ok(payload.state === "starting" || payload.state === "running", JSON.stringify(payload));

  childPid = await waitUntil(async () => {
    const inspected = (await server.callTool("acp_inspect", { task_id: payload.task_id })).structuredContent;
    return inspected.task.state === "running" && inspected.task.active_child?.pid ? inspected.task.active_child.pid : null;
  }, { label: "active child PID after dispatch" });
  assert.ok(isProcessAlive(childPid), "expected active child PID to be alive");
  grandchildPid = await waitUntil(
    () => (existsSync(grandchildFile) ? Number(readFileSync(grandchildFile, "utf8").trim()) : null),
    { label: "grandchild pid file" }
  );
  assert.ok(isProcessAlive(grandchildPid), "expected grandchild PID to be alive");

  // Closing stdin (EOF) must shut down server cleanly before the 4s force-exit timer and reap BOTH child and grandchild.
  const eofStarted = Date.now();
  const exit = await server.closeByEof();
  const eofElapsed = Date.now() - eofStarted;
  assert.equal(exit.code, 0, JSON.stringify(exit));
  assert.ok(eofElapsed < 3500, `expected clean EOF exit before 4s fallback, took ${eofElapsed}ms`);
  await waitUntil(() => !isProcessAlive(childPid) && !isProcessAlive(grandchildPid), {
    timeoutMs: 6000,
    label: "child and grandchild exit after stdin EOF"
  });
});

// 2. Port of modelcontextprotocol/typescript-sdk examples/parallel-calls/client.ts#L15-L56
//    @ be37b5cdb5842d3ba256162956489f1fdc06ab3a (see third-party/mcp-typescript-sdk/LICENSE).
caseTest("parallel calls: single-client and dual-client Promise.all isolate distinct markers over stdio", async ({ dir, start }) => {
  const clientA = await start();
  const makeEcho = (marker, prompt, delayMs) => ({
    command: process.execPath,
    args: [FAKE_AGENT, "--scenario", "echo-prompt", "--marker", marker, "--delay-ms", String(delayMs)],
    cwd: dir,
    prompt,
    wait_ms: 10000
  });

  // Single-client parallel calls with staggered completion times.
  const singleResults = await Promise.all([
    clientA.dispatch(makeEcho("m1", "first-call", 120)),
    clientA.dispatch(makeEcho("m2", "second-call", 20)),
    clientA.dispatch(makeEcho("m3", "third-call", 70))
  ]);
  assert.deepEqual(
    singleResults.map((res) => ({ ok: res.ok, state: res.state, output: res.output_text })),
    [
      { ok: true, state: "completed", output: "m1:first-call" },
      { ok: true, state: "completed", output: "m2:second-call" },
      { ok: true, state: "completed", output: "m3:third-call" }
    ]
  );
  assert.equal(new Set(singleResults.map((res) => res.task_id)).size, 3);
  assert.equal(new Set(singleResults.map((res) => res.turn_id)).size, 3);

  // Dual-client parallel calls sharing only this case's isolated data directory.
  const clientB = await start();
  const [resA, resB] = await Promise.all([
    clientA.dispatch(makeEcho("dual-A", "work-from-A", 80)),
    clientB.dispatch(makeEcho("dual-B", "work-from-B", 40))
  ]);
  assert.equal(resA.ok, true);
  assert.equal(resB.ok, true);
  assert.equal(resA.output_text, "dual-A:work-from-A");
  assert.equal(resB.output_text, "dual-B:work-from-B");
  assert.notEqual(resA.task_id, resB.task_id);

  const histA = await clientA.send("inspect", { list_history: true, limit: 20 });
  const histB = await clientB.send("inspect", { list_history: true, limit: 20 });
  for (const hist of [histA, histB]) {
    const ids = new Set(hist.tasks.map((task) => task.task_id));
    assert.ok(ids.has(resA.task_id));
    assert.ok(ids.has(resB.task_id));
  }
});

// 3. Migration of legacy concurrent create (test/conductor.test.mjs:249-290) to five-tool stdio.
caseTest("concurrent create: same key shares one turn, changed payload conflicts, in-flight follow-up returns task_busy", async ({ dir, start }) => {
  const server = await start();
  const tracePath = join(dir, "concurrent-create.jsonl");
  const baseArgs = {
    command: process.execPath,
    args: [FAKE_AGENT, "--scenario", "echo-prompt", "--delay-ms", "450", "--trace", tracePath],
    cwd: dir,
    prompt: "create-once",
    metadata: { bunny_item_id: "item-c", bunny_task_id: "task-c", idempotency_key: "same-key" },
    wait_ms: 100
  };

  const [first, second] = await Promise.all([
    server.dispatch(baseArgs),
    server.dispatch(baseArgs)
  ]);
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(first.task_id, second.task_id);
  assert.equal(first.turn_id, second.turn_id);
  assert.equal((await server.send("inspect", { list_history: true })).tasks.length, 1);

  // Same key with changed prompt fails with idempotency_conflict.
  const mismatch = await server.dispatch({ ...baseArgs, prompt: "different-prompt" });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.error?.code, "idempotency_conflict");

  // Follow-up with a different key while in-flight fails with retryable task_busy.
  const busy = await server.dispatch({
    task_id: first.task_id,
    prompt: "during-create",
    metadata: { idempotency_key: "during-create" },
    wait_ms: 100
  });
  assert.equal(busy.ok, false);
  assert.equal(busy.error?.code, "task_busy");
  assert.equal(busy.error?.retryable, true);

  const done = await waitFinal(server, first.task_id, 10000);
  assert.equal(done.task.state, "completed");
  assert.equal(done.result.output_text, "create-once");

  // Post-completion retry with same key reuses original turn without re-running agent.
  const retry = await server.dispatch({ ...baseArgs, wait_ms: 1000 });
  assert.equal(retry.ok, true);
  assert.equal(retry.task_id, first.task_id);
  assert.equal(retry.turn_id, first.turn_id);
  assert.equal(retry.state, "completed");
  assert.equal(retry.output_text, "create-once");

  const trace = readTrace(tracePath);
  assert.equal(trace.filter((entry) => entry.message?.method === "session/new").length, 1);
  assert.equal(trace.filter((entry) => entry.message?.method === "session/prompt").length, 1);
});

// 4. Migration of legacy replay (test/conductor-events.test.mjs:344-383) to five-tool stdio.
caseTest("replay: session/load fallback across restart marks replay=true, drops ghost session and isolates output", async ({ dir, start }) => {
  const tracePath = join(dir, "replay.jsonl");
  const server1 = await start();
  const first = await server1.dispatch({
    command: process.execPath,
    args: [FAKE_AGENT, "--scenario", "resume-method-not-found", "--trace", tracePath],
    cwd: dir,
    prompt: "first",
    metadata: { bunny_task_id: "task-replay", idempotency_key: "replay-create" },
    wait_ms: 8000
  });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.state, "completed");
  assert.ok(first.external_session_id);

  // Second server process shares the same dataDir (simulating restart) and follows up.
  const server2 = await start();
  const second = await server2.dispatch({
    task_id: first.task_id,
    prompt: "second",
    metadata: { idempotency_key: "replay-follow" },
    wait_ms: 8000
  });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.state, "completed");
  assert.notEqual(second.turn_id, first.turn_id);
  assert.equal(second.external_session_id, first.external_session_id);
  assert.equal(second.output_text, "hello from fake agent");
  assert.doesNotMatch(second.output_text, /replayed|ghost|post-load/);

  const detail = await server2.send("inspect", {
    task_id: first.task_id,
    include_events: true,
    after_cursor: 0,
    limit: 50
  });
  const events = detail.events.events;
  const replayed = events.find((event) => event.payload?.content?.text === "replayed");
  assert.ok(replayed, "expected replayed event in inspect stream");
  assert.equal(replayed.kind, "agent_message_chunk");
  assert.equal(replayed.replay, true);
  assert.equal(replayed.late, false);
  assert.equal(replayed.turn_id, second.turn_id);
  const postLoad = events.find((event) => event.payload?.content?.text === "post-load");
  assert.ok(postLoad, "expected post-load drain event in inspect stream");
  assert.equal(postLoad.late, true);
  assert.equal(postLoad.replay, false);
  assert.equal(postLoad.turn_id, null);
  assert.equal(events.some((event) => event.payload?.content?.text === "ghost"), false);
  assert.equal(events.filter((event) => event.turn_id === first.turn_id).length, 0);

  // Verify cursor strict monotonicity and paginated cursor progression across small pages.
  const cursors = events.map((event) => event.cursor);
  for (let i = 1; i < cursors.length; i++) {
    assert.ok(cursors[i] > cursors[i - 1], `expected strictly increasing cursors: ${JSON.stringify(cursors)}`);
  }
  const pagedCursors = [];
  let afterCursor = 0;
  for (let hops = 0; hops < 20; hops++) {
    const page = await server2.send("inspect", {
      task_id: first.task_id,
      include_events: true,
      after_cursor: afterCursor,
      limit: 2
    });
    for (const item of page.events.events) pagedCursors.push(item.cursor);
    if (!page.events.has_more) break;
    assert.ok(page.events.next_cursor > afterCursor, "next_cursor must advance when has_more is true");
    afterCursor = page.events.next_cursor;
  }
  assert.deepEqual(pagedCursors, cursors);

  // Verify exact RPC fallback sequence in trace: session/new -> session/prompt -> session/resume -> session/load -> session/prompt.
  const methods = readTrace(tracePath)
    .map((entry) => entry.message?.method)
    .filter((method) => ["session/new", "session/resume", "session/load", "session/prompt"].includes(method));
  assert.deepEqual(methods, ["session/new", "session/prompt", "session/resume", "session/load", "session/prompt"]);
});

// 5. Port of openclaw/acpx test/conformance-prompt-scopes.test.ts#L104-L188 @ efc2088abc49b0cb4fb867b4df9707b5ce90f72e.
caseTest("prompt scopes: interleaved concurrent ACP turns isolate replay, foreign frames and live output", async ({ dir, start }) => {
  const server = await start();
  const makeScopeDispatch = (sessionId, prompt) => ({
    command: process.execPath,
    args: [FAKE_AGENT, "--scenario", "prompt-scopes", "--session-id", sessionId],
    cwd: dir,
    prompt,
    wait_ms: 10000
  });

  const [t1First, t2First] = await Promise.all([
    server.dispatch(makeScopeDispatch("scope-s1", "turn1-A")),
    server.dispatch(makeScopeDispatch("scope-s2", "turn1-B"))
  ]);
  assert.equal(t1First.state, "completed");
  assert.equal(t2First.state, "completed");
  assert.notEqual(t1First.task_id, t2First.task_id);

  // Interleaved follow-ups on both sessions trigger session/load replay + foreign frames + live output simultaneously.
  const [t1Second, t2Second] = await Promise.all([
    server.dispatch({ task_id: t1First.task_id, prompt: "turn2-A", wait_ms: 10000 }),
    server.dispatch({ task_id: t2First.task_id, prompt: "turn2-B", wait_ms: 10000 })
  ]);
  for (const [res, expectedOutput, forbiddenOther] of [
    [t1Second, "scope-s1 tail", /scope-s2|replayed|foreign|ghost|late/],
    [t2Second, "scope-s2 tail", /scope-s1|replayed|foreign|ghost|late/]
  ]) {
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.state, "completed");
    assert.equal(res.output_text, expectedOutput);
    assert.doesNotMatch(res.output_text, forbiddenOther);
  }
  const [i1, i2] = await Promise.all([
    server.send("inspect", { task_id: t1First.task_id, include_events: true, after_cursor: 0, limit: 100 }),
    server.send("inspect", { task_id: t2First.task_id, include_events: true, after_cursor: 0, limit: 100 })
  ]);
  assert.ok(i1.events.events.some((event) => event.replay === true && event.turn_id === t1Second.turn_id));
  assert.ok(i2.events.events.some((event) => event.replay === true && event.turn_id === t2Second.turn_id));
  assert.equal(i1.events.events.some((event) => event.turn_id === t2Second.turn_id), false);
  assert.equal(i2.events.events.some((event) => event.turn_id === t1Second.turn_id), false);
});

// 6. Concurrent permissions and permission-mode isolation via real server.mjs.
caseTest("permissions: readonly denies execute, concurrent on-request approvals settle independently across requests and tasks", async ({ dir, start }) => {
  const server = await start();

  // readonly auto-allows read (id 801 -> allow-once-1) and auto-denies execute (id 802 -> cancelled) without hanging.
  const denied = await server.dispatch({
    command: process.execPath,
    args: [FAKE_AGENT, "--scenario", "permission-prompt"],
    cwd: dir,
    prompt: "try execute in readonly",
    permission_mode: "readonly",
    wait_ms: 8000
  });
  assert.equal(denied.ok, true, JSON.stringify(denied));
  assert.equal(denied.state, "completed");
  assert.ok(denied.output_text.startsWith("permissions handled "), denied.output_text);
  const readonlyOutcomes = JSON.parse(denied.output_text.slice("permissions handled ".length));
  assert.equal(readonlyOutcomes.length, 2);
  assert.deepEqual(readonlyOutcomes[0]?.result?.outcome, { outcome: "selected", optionId: "allow-once-1" });
  assert.deepEqual(readonlyOutcomes[1]?.result?.outcome, { outcome: "cancelled" });

  // Two concurrent permission requests within one turn + a second concurrent on-request task on the same server.
  const [taskA, taskB] = await Promise.all([
    server.dispatch({
      command: process.execPath,
      args: [FAKE_AGENT, "--scenario", "concurrent-permissions"],
      cwd: dir,
      prompt: "two approvals",
      permission_mode: "on-request",
      wait_ms: 8000
    }),
    server.dispatch({
      command: process.execPath,
      args: [FAKE_AGENT, "--scenario", "permission-prompt"],
      cwd: dir,
      prompt: "single approval",
      permission_mode: "on-request",
      wait_ms: 8000
    })
  ]);
  assert.equal(taskA.state, "waiting_permission");
  assert.equal(taskB.state, "waiting_permission");

  // Wait briefly until both concurrent permission requests on taskA are queued.
  const pendingA = await waitUntil(async () => {
    const detail = await server.send("inspect", { task_id: taskA.task_id });
    return detail.pending_permissions.length === 2 ? detail.pending_permissions : null;
  }, { label: "two concurrent pending permissions on taskA" });
  const pendingB = (await server.send("inspect", { task_id: taskB.task_id })).pending_permissions;
  assert.equal(pendingB.length, 1);

  // Cross-task permission response must be rejected with permission_request_not_found.
  const wrongTask = await server.send("respond_permission", {
    task_id: taskB.task_id,
    request_id: pendingA[0].request_id,
    decision: "allow_once",
    wait_ms: 0
  });
  assert.equal(wrongTask.ok, false);
  assert.equal(wrongTask.error?.code, "permission_request_not_found");

  // Resolve request 1 on taskA -> request 2 stays pending.
  const afterFirst = await server.send("respond_permission", {
    task_id: taskA.task_id,
    request_id: pendingA[0].request_id,
    decision: "allow_once",
    wait_ms: 150
  });
  assert.equal(afterFirst.ok, true);
  assert.equal(afterFirst.state, "waiting_permission");
  assert.equal(afterFirst.pending_permissions.length, 1);
  assert.equal(afterFirst.pending_permissions[0].request_id, pendingA[1].request_id);

  // Resolve request 2 on taskA and request 1 on taskB concurrently.
  const [doneA, doneB] = await Promise.all([
    server.send("respond_permission", {
      task_id: taskA.task_id,
      request_id: pendingA[1].request_id,
      decision: "reject_once",
      wait_ms: 8000
    }),
    server.send("respond_permission", {
      task_id: taskB.task_id,
      request_id: pendingB[0].request_id,
      decision: "allow_always",
      wait_ms: 8000
    })
  ]);
  assert.equal(doneA.state, "completed");
  assert.equal(doneB.state, "completed");
  assert.match(doneA.output_text, /allow-once-a/);
  assert.match(doneA.output_text, /reject-once-b/);
});

// 7. Port of openclaw/acpx test/conformance-process-cleanup.test.ts#L619-L667 @ efc2088abc49b0cb4fb867b4df9707b5ce90f72e:
//    silence timeout (stalled), overall turn timeout (timed_out), early stderr exit diagnostics,
//    and forced cancel reaping child + grandchild process tree.
caseTest("cleanup matrix: silence timeout, turn timeout, early stderr exit and forced cancel process-tree reap", async ({ dir, start, acp, waitReady }) => {
  const dataDir = join(dir, "data");
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, "config.json"), JSON.stringify({
    schemaVersion: 1,
    profiles: [],
    settings: {
      stall_timeout_ms: 450,
      turn_timeout_ms: 0
    }
  }));
  const stallServer = await start();

  // 7a. Silence timeout (stalled) reaps silent prompt-hang process cleanly.
  const hung = await stallServer.dispatch(acp("prompt-hang"));
  assert.equal(hung.ok, true);
  const hungPid = await waitReady("acp");
  assert.ok(isProcessAlive(hungPid));
  const stalled = await waitFinal(stallServer, hung.task_id, 10000);
  assert.equal(stalled.task.state, "failed");
  assert.equal(stalled.result.error?.code, "stalled");
  assert.equal(stalled.task.active_child, null);
  await waitUntil(() => !isProcessAlive(hungPid), { timeoutMs: 5000, label: "stalled child exit" });

  // 7b. Overall turn timeout (timed_out) stops long-running turn.
  writeFileSync(join(dataDir, "config.json"), JSON.stringify({
    schemaVersion: 1,
    profiles: [],
    settings: {
      stall_timeout_ms: 0,
      turn_timeout_ms: 450
    }
  }));
  const timeoutServer = await start();
  const slow = await timeoutServer.dispatch({
    command: process.execPath,
    args: [FAKE_AGENT, "--scenario", "slow-prompt", "--delay-ms", "15000"],
    cwd: dir,
    prompt: "too slow",
    wait_ms: 8000
  });
  assert.equal(slow.ok, true);
  assert.equal(slow.state, "failed");
  assert.equal(slow.error?.code, "timed_out");

  // 7c. Early process exit after prompt write captures stderr diagnostics and marks unknown.
  writeFileSync(join(dataDir, "config.json"), JSON.stringify({
    schemaVersion: 1,
    profiles: [],
    settings: { stall_timeout_ms: 0, turn_timeout_ms: 0 }
  }));
  const exitServer = await start();
  const exited = await exitServer.dispatch({
    command: process.execPath,
    args: [FAKE_AGENT, "--scenario", "exit-on-prompt", "--stderr-bytes", "600"],
    cwd: dir,
    prompt: "crash on prompt",
    wait_ms: 8000
  });
  assert.equal(exited.ok, true);
  assert.equal(exited.state, "unknown");
  assert.equal(exited.error?.code, "agent_process_exited");
  assert.equal(exited.diagnostics.exit_code, 7);
  assert.equal(exited.diagnostics.prompt_delivered, "unknown");
  assert.equal(typeof exited.diagnostics.stderr_summary, "object");
  assert.ok(exited.diagnostics.stderr_summary?.text?.length > 0, "expected non-empty stderr summary");
  assert.match(exited.diagnostics.stderr_summary.text, /\[REDACTED\]/);
  assert.doesNotMatch(JSON.stringify(exited), /seededCredentialValue123|fakeTokenValue/);

  // 7d. Forced cancel reaps both ignoring child and its grandchild across Windows/POSIX process trees.
  const grandchildFile = join(dir, "cancel-grandchild.pid");
  const stubborn = await exitServer.dispatch({
    command: process.execPath,
    args: [FAKE_AGENT, "--scenario", "cancel-ignored", "--grandchild-pid-file", grandchildFile],
    cwd: dir,
    prompt: "ignore cancel",
    wait_ms: 150
  });
  assert.ok(stubborn.state === "starting" || stubborn.state === "running", JSON.stringify(stubborn));
  const stubbornPid = await waitUntil(async () => {
    const detail = await exitServer.inspect(stubborn.task_id);
    return detail.task.state === "running" && detail.task.active_child?.pid ? detail.task.active_child.pid : null;
  }, { label: "stubborn child PID" });
  assert.ok(isProcessAlive(stubbornPid));
  const grandchildPid = await waitUntil(
    () => (existsSync(grandchildFile) ? Number(readFileSync(grandchildFile, "utf8").trim()) : null),
    { label: "cancel grandchild pid" }
  );
  assert.ok(isProcessAlive(grandchildPid));

  const cancelled = await exitServer.send("cancel", { task_id: stubborn.task_id, reason: "abort tree" });
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.accepted, true);
  assert.equal(cancelled.state, "cancelling");

  const finalCancel = await waitFinal(exitServer, stubborn.task_id, 12000);
  assert.equal(finalCancel.task.state, "cancelled");
  assert.equal(finalCancel.task.forced_cancel, true);
  assert.equal(finalCancel.task.active_child, null);
  await waitUntil(() => !isProcessAlive(stubbornPid) && !isProcessAlive(grandchildPid), {
    timeoutMs: 6000,
    label: "forced-cancel child and grandchild exit"
  });

  // Forced-cancel task requires explicit force_resume before follow-up.
  const gated = await exitServer.dispatch({ task_id: stubborn.task_id, prompt: "after forced cancel", wait_ms: 1000 });
  assert.equal(gated.ok, false);
  assert.equal(gated.error?.code, "task_resume_confirmation_required");
});

// 8. Host crash recovery via real server.mjs: SIGKILL server 1 -> server 2 reaps orphan, marks interrupted, gates force_resume.
test("stdio server.mjs: host crash recovery reaps orphan child, marks interrupted and resumes with force_resume", { timeout: 45000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bunny-v2-crash-"));
  const readyFile = join(dir, "acp.ready");
  let server1 = null;
  let server2 = null;
  let orphanPid = null;
  let resumedPid = null;
  t.after(async () => {
    await cleanupRawServersAndChildren(dir, [server2, server1], [resumedPid, orphanPid], [readyFile]);
  });

  server1 = spawnRawMcpServer(dir);
  await server1.request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "crash-test-1", version: "1.0.0" }
  });
  server1.notify("notifications/initialized");

  const started = (await server1.callTool("acp_dispatch", {
    command: process.execPath,
    args: [FAKE_AGENT, "--scenario", "prompt-hang", "--ready", readyFile],
    cwd: dir,
    prompt: "will crash host",
    wait_ms: 0
  })).structuredContent;
  assert.equal(started.ok, true);
  orphanPid = await waitUntil(
    () => (existsSync(readyFile) ? Number(readFileSync(readyFile, "utf8").trim()) : null),
    { label: "ready pid file" }
  );
  assert.ok(isProcessAlive(orphanPid));

  // Wait until active_child.process_started_at is persisted before simulating sudden host crash.
  const taskFile = join(dir, "data", "tasks", started.task_id + ".json");
  await waitUntil(() => {
    if (!existsSync(taskFile)) return false;
    const doc = JSON.parse(readFileSync(taskFile, "utf8"));
    return doc.active_child?.pid === orphanPid && typeof doc.active_child?.process_started_at === "string";
  }, { timeoutMs: 8000, label: "persisted active_child identity" });

  // Simulate abrupt host crash (SIGKILL).
  server1.child.kill("SIGKILL");
  await server1.closed;

  // Restarted server 2 opens the shared dataDir, recovers interrupted state and reaps orphan child.
  server2 = spawnRawMcpServer(dir);
  await server2.request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "crash-test-2", version: "1.0.0" }
  });
  server2.notify("notifications/initialized");

  const recovered = (await server2.callTool("acp_inspect", { task_id: started.task_id })).structuredContent;
  assert.equal(recovered.ok, true);
  assert.equal(recovered.task.state, "interrupted");
  assert.equal(recovered.task.active_child, null);
  assert.ok(recovered.task.external_session_id);
  await waitUntil(() => !isProcessAlive(orphanPid), { timeoutMs: 5000, label: "orphan child reaped on restart" });

  // Follow-up without force_resume is rejected with task_resume_confirmation_required.
  const gated = (await server2.callTool("acp_dispatch", {
    task_id: started.task_id,
    prompt: "resume without flag",
    wait_ms: 1000
  })).structuredContent;
  assert.equal(gated.ok, false);
  assert.equal(gated.error?.code, "task_resume_confirmation_required");

  // Explicit force_resume reuses the saved external_session_id and starts turn 2 cleanly.
  const resumed = (await server2.callTool("acp_dispatch", {
    task_id: started.task_id,
    prompt: "resume with force_resume",
    force_resume: true,
    wait_ms: 150
  })).structuredContent;
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.notEqual(resumed.turn_id, started.turn_id);
  assert.equal(resumed.external_session_id, recovered.task.external_session_id);
  resumedPid = await waitUntil(async () => {
    const detail = (await server2.callTool("acp_inspect", { task_id: started.task_id })).structuredContent;
    return detail.task.active_child?.pid ?? null;
  }, { label: "resumed turn active_child PID" });
  assert.ok(isProcessAlive(resumedPid), "expected resumed child PID to be alive before EOF");

  const eofStarted = Date.now();
  const exit = await server2.closeByEof();
  const eofElapsed = Date.now() - eofStarted;
  assert.equal(exit.code, 0);
  assert.ok(eofElapsed < 3500, `expected clean EOF exit before 4s fallback, took ${eofElapsed}ms`);
  await waitUntil(() => !isProcessAlive(resumedPid), { timeoutMs: 5000, label: "resumed child exit on EOF" });
  const afterClose = JSON.parse(readFileSync(taskFile, "utf8"));
  assert.equal(afterClose.active_child, null);
  assert.ok(["cancelled", "interrupted", "failed", "unknown", "completed"].includes(afterClose.lifecycle_state), afterClose.lifecycle_state);
});

// 9. Non-BMP Unicode code-point result pagination via real server.mjs.
caseTest("pagination: acp_inspect paginates non-BMP unicode by code point and rejects invalid cursors", async ({ dir, start }) => {
  const server = await start();
  const res = await server.dispatch({
    command: process.execPath,
    args: [FAKE_AGENT, "--scenario", "unicode-output"],
    cwd: dir,
    prompt: "emoji",
    wait_ms: 8000
  });
  assert.equal(res.ok, true);
  assert.equal(res.state, "completed");
  assert.equal(res.output_text, "\u{1F600}a\u{1F600}b\u{1F600}");

  const chunks = [];
  let cursor = "0";
  while (true) {
    const page = await server.send("inspect", {
      task_id: res.task_id,
      result_cursor: cursor,
      max_chars: 2
    });
    assert.equal(page.ok, true);
    chunks.push(page.result.output_text);
    if (!page.result.has_more) break;
    cursor = page.result.next_result_cursor;
  }
  assert.deepEqual(chunks, ["\u{1F600}a", "\u{1F600}b", "\u{1F600}"]);
  assert.equal(chunks.join(""), "\u{1F600}a\u{1F600}b\u{1F600}");

  const badCursor = await server.send("inspect", { task_id: res.task_id, result_cursor: "bad-cursor" });
  assert.equal(badCursor.ok, false);
  assert.equal(badCursor.error?.code, "invalid_params");
});
