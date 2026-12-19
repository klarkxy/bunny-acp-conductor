#!/usr/bin/env node
// Runs the real-agent compatibility matrix through the conductor runtime.
// Usage: node scripts/run-agent-matrix.mjs --spec <spec.json> --out <results.json> [--only id1,id2]
// The spec holds machine-specific launch details and stays outside the repository.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createConductorRuntime } from "../src/conductor/runtime.mjs";
import { createLogger, redactText } from "../src/log.mjs";
import { getTrackedProcessCount, connectAcpAgent } from "../src/acp/index.mjs";

const TERMINAL = new Set(["completed", "cancelled", "failed", "interrupted", "unknown"]);
const silentLogger = createLogger({ stream: { write() { return true; } } });

function parseArgs(argv) {
  const out = {};
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (key.startsWith("--")) {
      out[key.slice(2)] = argv[index + 1];
      index += 1;
    }
  }
  return out;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sanitize(value, limit = 200) {
  if (typeof value !== "string") return value;
  const home = os.homedir();
  let text = value;
  if (home) text = text.split(home).join("~").split(home.replace(/\\/g, "/")).join("~");
  text = redactText(text, []);
  text = text.replace(/\r?\n/g, " ");
  return text.length > limit ? text.slice(0, limit) + "..." : text;
}

function sanitizeDeep(value, limit = 200) {
  if (typeof value === "string") return sanitize(value, limit);
  if (Array.isArray(value)) return value.map((item) => sanitizeDeep(item, limit));
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
      if (/token|secret|credential|authorization|passwd/i.test(key)) continue;
      out[key] = sanitizeDeep(entry, limit);
    }
    return out;
  }
  return value;
}

function summarizeError(error) {
  if (!error) return null;
  return {
    code: error.code ?? null,
    message: sanitize(error.message ?? String(error)),
    retryable: error.retryable ?? null,
    details: error.details ? sanitizeDeep(error.details, 160) : undefined
  };
}

async function waitTerminal(runtime, taskId, timeoutMs) {
  const started = Date.now();
  const deadline = started + timeoutMs;
  for (;;) {
    const task = runtime.store.getTask(taskId);
    if (task && TERMINAL.has(task.status)) return { timedOut: false, status: task.status, elapsedMs: Date.now() - started };
    if (Date.now() >= deadline) return { timedOut: true, status: task?.status ?? null, elapsedMs: Date.now() - started };
    await sleep(100);
  }
}

async function listAllEvents(runtime, taskId, limit = 200) {
  const events = [];
  let afterCursor = 0;
  for (let pageIndex = 0; pageIndex < 100; pageIndex += 1) {
    const page = await runtime.handlers.acp_list_events({ task_id: taskId, after_cursor: afterCursor, limit });
    if (!page.ok) return { ok: false, error: page.error, events };
    events.push(...page.events);
    if (!page.has_more) break;
    afterCursor = page.next_cursor;
  }
  return { ok: true, events };
}

async function listTranscript(runtime, args) {
  const items = [];
  let cursor = "0";
  for (let pageIndex = 0; pageIndex < 100; pageIndex += 1) {
    const page = await runtime.handlers.acp_get_transcript({ ...args, cursor, limit: 200 });
    if (!page.ok) return { ok: false, error: page.error, items };
    items.push(...page.items);
    if (!page.has_more) break;
    cursor = page.next_cursor;
  }
  return { ok: true, items };
}

function countBy(items, pick) {
  const counts = {};
  for (const item of items) {
    const key = typeof pick === "function" ? pick(item) : item?.[pick];
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

function summarizeResult(result) {
  if (!result || result.ok === false) return { ok: false, error: summarizeError(result?.error) };
  return {
    ok: true,
    status: result.status ?? null,
    outcome: result.outcome ?? null,
    stop_reason: result.stop_reason ?? null,
    prompt_delivered: result.prompt_delivered ?? null,
    forced_cancel: result.forced_cancel ?? null,
    reason: result.reason ?? null,
    output_chars: result.output_chars ?? null,
    output_truncated: result.output_truncated ?? null,
    output_preview: sanitize(String(result.output_text ?? "").slice(0, 160), 160),
    tool_calls_count: Array.isArray(result.tool_calls) ? result.tool_calls.length : null,
    diagnostics: result.diagnostics ? sanitizeDeep({
      uncertain: result.diagnostics.uncertain ?? null,
      phase: result.diagnostics.phase ?? null,
      error_class: result.diagnostics.error_class ?? null,
      retry_safe: result.diagnostics.retry_safe ?? null,
      prompt_delivered: result.diagnostics.prompt_delivered ?? null
    }) : null,
    error: summarizeError(result.error)
  };
}

async function capturePreflight(profile, workspace) {
  try {
    const adapter = await connectAcpAgent({ profile, cwd: workspace, logger: silentLogger });
    const handshake = {
      agent_info: adapter.agentInfo ?? null,
      capabilities: sanitizeDeep(adapter.capabilities ?? null)
    };
    try {
      await adapter.shutdown();
    } catch {
      // Best-effort shutdown of the preflight process.
    }
    return handshake;
  } catch (error) {
    return { error: summarizeError(error) };
  }
}

function summarizeBinding(runtime, taskId) {
  const binding = runtime.store.getBinding(taskId);
  if (!binding) return null;
  return {
    agent_info: binding.agent_info ?? null,
    capabilities: binding.capabilities_snapshot ?? null
  };
}

async function runScenario(record, name, fn) {
  const started = Date.now();
  try {
    record.scenarios[name] = { ok: true, elapsedMs: 0, ...(await fn()) };
  } catch (error) {
    record.scenarios[name] = { ok: false, error: { message: sanitize(error?.message ?? String(error), 240) } };
  }
  record.scenarios[name].elapsedMs = Date.now() - started;
}

async function runAgent(agent) {
  const rawLaunch = [path.basename(agent.profile.command), ...(agent.profile.args ?? [])].join(" ");
  const record = {
    id: agent.id,
    display_name: agent.display_name ?? agent.id,
    display_command: agent.display_command ?? sanitize(rawLaunch),
    launch: sanitize(rawLaunch),
    scenarios: {},
    observed_update_types: []
  };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bac-matrix-"));
  const workspace = path.join(root, "workspace");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(workspace, "notes.txt"), "matrix workspace note\n", "utf8");
  const profile = {
    profile_id: agent.id,
    display_name: agent.display_name ?? agent.id,
    command: agent.profile.command,
    args: [...(agent.profile.args ?? [])],
    env_passthrough: [...(agent.profile.env_passthrough ?? [])],
    env: { ...(agent.profile.env ?? {}) },
    allowed_cwd_roots: [workspace],
    permission: agent.profile.permission ?? { default: "deny", allow: [] },
    cancel_grace_ms: agent.profile.cancel_grace_ms ?? 3000,
    setup_timeout_ms: agent.profile.setup_timeout_ms ?? 30000,
    max_concurrent_turns: agent.profile.max_concurrent_turns ?? 2
  };
  fs.writeFileSync(path.join(dataDir, "config.json"), JSON.stringify({ schemaVersion: 1, profiles: [profile] }, null, 2), "utf8");
  const createArgs = (overrides = {}) => ({
    bunny_item_id: "matrix-item",
    bunny_task_id: "matrix-task-" + agent.id,
    agent_profile_id: agent.id,
    cwd: workspace,
    prompt: [{ type: "text", text: "Reply with exactly: OK" }],
    idempotency_key: "matrix-create-" + agent.id,
    ...overrides
  });

  let runtime = createConductorRuntime({ dataDir, logger: silentLogger });
  await runtime.open();
  const ctx = { lifecycleTaskId: null, lifecycleTurnId: null, restoreTaskId: null, restoreTurnId: null };
  try {
    await runScenario(record, "lifecycle", async () => {
      const created = await runtime.handlers.acp_create_task(createArgs());
      if (!created.ok) {
        record.handshake = await capturePreflight(profile, workspace);
        return { create_ok: false, create_error: summarizeError(created.error), error: summarizeError(created.error) };
      }
      ctx.lifecycleTaskId = created.task_id;
      ctx.lifecycleTurnId = created.turn_id;
      record.handshake = summarizeBinding(runtime, created.task_id);
      const duplicate = await runtime.handlers.acp_create_task(createArgs());
      const terminal = await waitTerminal(runtime, created.task_id, 90000);
      const status = await runtime.handlers.acp_get_status({ task_id: created.task_id });
      const events = await listAllEvents(runtime, created.task_id);
      const result = await runtime.handlers.acp_get_result({ task_id: created.task_id });
      const transcript = await listTranscript(runtime, { task_id: created.task_id, turn_id: created.turn_id });
      const first = {
        create_ok: true,
        create_status: created.status,
        duplicate_reused: duplicate.ok ? duplicate.reused === true : null,
        duplicate_same_task: duplicate.ok ? duplicate.task_id === created.task_id : null,
        terminal,
        status: status.ok ? {
          status: status.status,
          turn_phase: status.current_turn?.phase ?? null,
          stop_reason: status.current_turn?.stop_reason ?? null,
          prompt_delivered: status.current_turn?.prompt_delivered ?? null,
          blocking_reason: status.blocking_reason ?? null
        } : { error: summarizeError(status.error) },
        events: events.ok ? { count: events.events.length, types: countBy(events.events, "type") } : { error: summarizeError(events.error) },
        result: summarizeResult(result),
        transcript: transcript.ok ? { count: transcript.items.length, types: countBy(transcript.items, "type") } : { error: summarizeError(transcript.error) }
      };
      if (events.ok) record.observed_update_types = Object.keys(first.events.types ?? {});
      if (!first.result.ok || !first.result.status || !TERMINAL.has(first.result.status)) return first;

      const followed = await runtime.handlers.acp_follow_up({
        task_id: created.task_id,
        prompt: [{ type: "text", text: "Reply with exactly: PONG" }],
        idempotency_key: "matrix-follow-" + agent.id
      });
      if (!followed.ok) return { ...first, follow_up_ok: false, follow_up_error: summarizeError(followed.error) };
      const followTerminal = await waitTerminal(runtime, created.task_id, 90000);
      const followResult = await runtime.handlers.acp_get_result({ task_id: created.task_id, turn_id: followed.turn_id });
      const followEvents = await listAllEvents(runtime, created.task_id);
      const followTranscript = await listTranscript(runtime, { task_id: created.task_id, turn_id: followed.turn_id });
      return {
        ...first,
        follow_up_ok: true,
        follow_up_same_session: followed.external_session_id === created.external_session_id,
        follow_up_terminal: followTerminal,
        follow_up_result: summarizeResult(followResult),
        follow_up_transcript: followTranscript.ok ? { count: followTranscript.items.length, types: countBy(followTranscript.items, "type") } : { error: summarizeError(followTranscript.error) },
        follow_up_event_count: followEvents.ok ? followEvents.events.length : null
      };
    });

    ctx.restoreTaskId = ctx.lifecycleTaskId;
    await runtime.close();
    runtime = createConductorRuntime({ dataDir, logger: silentLogger });
    await runtime.open();

    await runScenario(record, "restore", async () => {
      if (!ctx.restoreTaskId) return { skipped: true, reason: "lifecycle task was not created" };
      const before = await runtime.handlers.acp_get_status({ task_id: ctx.restoreTaskId });
      const followed = await runtime.handlers.acp_follow_up({
        task_id: ctx.restoreTaskId,
        prompt: [{ type: "text", text: "Reply with exactly: AGAIN" }],
        idempotency_key: "matrix-restore-" + agent.id
      });
      if (!followed.ok) {
        const after = await runtime.handlers.acp_get_status({ task_id: ctx.restoreTaskId });
        const events = await listAllEvents(runtime, ctx.restoreTaskId);
        return {
          before_status: before.ok ? before.status : null,
          restore_ok: false,
          error: summarizeError(followed.error),
          after_status: after.ok ? after.status : null,
          events: events.ok ? { count: events.events.length, types: countBy(events.events, "type") } : null
        };
      }
      const terminal = await waitTerminal(runtime, ctx.restoreTaskId, 90000);
      const result = await runtime.handlers.acp_get_result({ task_id: ctx.restoreTaskId, turn_id: followed.turn_id });
      const events = await listAllEvents(runtime, ctx.restoreTaskId);
      return {
        before_status: before.ok ? before.status : null,
        restore_ok: true,
        same_external_session: before.ok ? followed.external_session_id === before.external_session_id : null,
        terminal,
        result: summarizeResult(result),
        events: events.ok ? { count: events.events.length, types: countBy(events.events, "type") } : null
      };
    });

    await runScenario(record, "cancel", async () => {
      const created = await runtime.handlers.acp_create_task(createArgs({
        bunny_task_id: "matrix-cancel-" + agent.id,
        idempotency_key: "matrix-cancel-create-" + agent.id,
        prompt: [{ type: "text", text: "Write a detailed 1200-word essay about the history of computing. Begin immediately and do not use tools." }]
      }));
      if (!created.ok) return { create_ok: false, create_error: summarizeError(created.error), error: summarizeError(created.error) };
      const started = Date.now();
      let observedStreaming = false;
      while (Date.now() - started < 3000) {
        const events = await listAllEvents(runtime, created.task_id, 100);
        if (events.ok && events.events.some((event) => ["agent_message_chunk", "agent_thought_chunk", "tool_call"].includes(event.type))) {
          observedStreaming = true;
          break;
        }
        const task = runtime.store.getTask(created.task_id);
        if (task && TERMINAL.has(task.status)) break;
        await sleep(100);
      }
      const statusBeforeCancel = runtime.store.getTask(created.task_id)?.status ?? null;
      if (statusBeforeCancel && TERMINAL.has(statusBeforeCancel)) {
        const result = await runtime.handlers.acp_get_result({ task_id: created.task_id });
        return { create_ok: true, observed_streaming: observedStreaming, status_before_cancel: statusBeforeCancel, cancel_skipped: "already_terminal", result: summarizeResult(result) };
      }
      const cancelStarted = Date.now();
      const cancel = await runtime.handlers.acp_cancel_task({ task_id: created.task_id, reason: "agent matrix cancel probe" });
      if (!cancel.ok) return { create_ok: true, observed_streaming: observedStreaming, cancel_ok: false, cancel_error: summarizeError(cancel.error) };
      const terminal = await waitTerminal(runtime, created.task_id, (profile.cancel_grace_ms ?? 3000) + 10000);
      const cancelToTerminalMs = Date.now() - cancelStarted;
      const result = await runtime.handlers.acp_get_result({ task_id: created.task_id });
      const events = await listAllEvents(runtime, created.task_id);
      const cancelEvents = events.ok ? events.events.filter((event) => event.type === "cancel_requested" || event.type === "cancel_diagnostics") : [];
      return {
        create_ok: true,
        observed_streaming: observedStreaming,
        cancel_response: { accepted: cancel.accepted, status: cancel.status, already_terminal: cancel.already_terminal, cancel_grace_ms: cancel.cancel_grace_ms },
        cancel_to_terminal_ms: cancelToTerminalMs,
        terminal,
        result: summarizeResult(result),
        cancel_events: cancelEvents.map((event) => ({
          type: event.type,
          forced_cancel: event.payload?.forced_cancel ?? null,
          outcome: event.payload?.outcome ?? null,
          reason: event.payload?.reason ?? null
        })),
        event_types: events.ok ? countBy(events.events, "type") : null
      };
    });

    const runPermissionScenario = async (taskSuffix, promptText) => {
      const created = await runtime.handlers.acp_create_task(createArgs({
        bunny_task_id: "matrix-" + taskSuffix + "-" + agent.id,
        idempotency_key: "matrix-" + taskSuffix + "-create-" + agent.id,
        prompt: [{ type: "text", text: promptText }]
      }));
      if (!created.ok) return { create_ok: false, create_error: summarizeError(created.error), error: summarizeError(created.error) };
      const terminal = await waitTerminal(runtime, created.task_id, 60000);
      if (terminal.timedOut) {
        await runtime.handlers.acp_cancel_task({ task_id: created.task_id, reason: "matrix " + taskSuffix + " timeout" });
        await waitTerminal(runtime, created.task_id, (profile.cancel_grace_ms ?? 3000) + 8000);
      }
      const result = await runtime.handlers.acp_get_result({ task_id: created.task_id });
      const events = await listAllEvents(runtime, created.task_id);
      const decisions = events.ok ? events.events.filter((event) => event.type === "permission_decision").map((event) => ({
        decision: event.payload?.decision ?? null,
        reason: event.payload?.reason ?? null,
        tool_kind: event.payload?.tool_call?.kind ?? null,
        delivered: event.payload?.delivered ?? null
      })) : [];
      const toolCalls = events.ok ? events.events.filter((event) => event.type === "tool_call").map((event) => ({ kind: event.payload?.kind ?? null, status: event.payload?.status ?? null })) : [];
      return {
        create_ok: true,
        terminal,
        permission_decisions: decisions,
        tool_calls: toolCalls,
        result: summarizeResult(result),
        event_types: events.ok ? countBy(events.events, "type") : null
      };
    };

    await runScenario(record, "permission", async () => {
      return runPermissionScenario("permission", "Use your shell or terminal tool to run the command: echo acp-matrix-ok. Then reply with the command output.");
    });

    await runScenario(record, "permission_write", async () => {
      const outcome = await runPermissionScenario("permission-write", "Create a new file named matrix-write.txt in the current workspace containing the single word hello, then reply with done.");
      outcome.workspace_file_created = fs.existsSync(path.join(workspace, "matrix-write.txt"));
      return outcome;
    });

  } finally {
    try {
      await runtime.close();
    } catch {
      // Best-effort cleanup; reported below.
    }
  }
  record.tracked_processes_after_close = getTrackedProcessCount();
  try {
    fs.rmSync(root, { recursive: true, force: true });
    record.cleanup = "removed";
  } catch {
    record.cleanup = "failed";
  }
  return record;
}

const args = parseArgs(process.argv.slice(2));
if (!args.spec || !args.out) {
  process.stderr.write("Usage: node scripts/run-agent-matrix.mjs --spec <spec.json> --out <results.json> [--only id1,id2]\n");
  process.exit(2);
}
const spec = JSON.parse(fs.readFileSync(args.spec, "utf8"));
const only = args.only ? new Set(args.only.split(",").map((item) => item.trim()).filter(Boolean)) : null;
const agents = (spec.agents ?? []).filter((agent) => !only || only.has(agent.id));
const report = { schemaVersion: 1, startedAt: new Date().toISOString(), node: process.version, platform: process.platform, agents: [] };
for (const agent of agents) {
  process.stdout.write("running " + agent.id + "...\n");
  const record = await runAgent(agent);
  report.agents.push(record);
  process.stdout.write("done " + agent.id + ": " + Object.entries(record.scenarios).map(([name, value]) => name + "=" + (value.ok ? "ok" : "error")).join(", ") + "\n");
}
report.finishedAt = new Date().toISOString();
fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
fs.writeFileSync(args.out, JSON.stringify(report, null, 2), "utf8");
process.stdout.write("results written to " + args.out + "\n");
process.exit(0);
