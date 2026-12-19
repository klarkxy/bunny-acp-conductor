import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createConductorRuntime } from "../src/conductor/runtime.mjs";
import {
  assembleTurnResult,
  buildResultDiagnostics,
  buildTranscriptItem,
  buildTranscriptPrompt,
  summarizeToolCalls,
  TRANSCRIPT_ITEM_MAX_CHARS
} from "../src/conductor/results.mjs";
import { buildTurnRequestRecord } from "../src/conductor/prompt.mjs";
import { createLogger } from "../src/log.mjs";
import { AcpConnection } from "../src/acp/connection.mjs";
import {
  createTempDir,
  removeTempDir,
  makeFakeProfile,
  readTrace,
  waitFor
} from "./fixtures/acp-test-helpers.mjs";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const crashHelperPath = path.join(ROOT, "test", "fixtures", "conductor-crash-helper.mjs");
const silentLogger = createLogger({ stream: { write() { return true; } } });

function writeConfig(dataDir, profiles, settings) {
  fs.mkdirSync(dataDir, { recursive: true });
  const config = { schemaVersion: 1, profiles };
  if (settings !== undefined) config.settings = settings;
  fs.writeFileSync(path.join(dataDir, "config.json"), JSON.stringify(config, null, 2), "utf8");
}

function setupRoot(prefix = "bac-conductor-results-") {
  const root = createTempDir(prefix);
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  const dataDir = path.join(root, "data");
  return { root, workspace, dataDir };
}

function makeRuntime(dataDir, overrides = {}) {
  return createConductorRuntime({ dataDir, logger: silentLogger, ...overrides });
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

async function waitTurnPhase(store, turnId, phase, timeoutMs = 5000) {
  await waitFor(() => store.getTurn(turnId)?.phase === phase, {
    timeoutMs,
    description: "turn phase " + phase
  });
  return store.getTurn(turnId);
}

async function collectResultPages(runtime, args) {
  const text = [];
  let cursor = "0";
  const pages = [];
  for (let index = 0; index < 100; index += 1) {
    const page = await runtime.handlers.acp_get_result({ ...args, cursor });
    assert.equal(page.ok, true, JSON.stringify(page));
    pages.push(page);
    text.push(page.output_text);
    if (!page.has_more) break;
    assert.notEqual(page.next_cursor, cursor, "result pagination did not advance");
    cursor = page.next_cursor;
  }
  assert.ok(pages.length < 100, "result pagination did not converge");
  return { text: text.join(""), pages };
}

async function collectTranscriptPages(runtime, args) {
  const items = [];
  let cursor = "0";
  const pages = [];
  for (let index = 0; index < 100; index += 1) {
    const page = await runtime.handlers.acp_get_transcript({ ...args, cursor });
    assert.equal(page.ok, true, JSON.stringify(page));
    pages.push(page);
    items.push(...page.items);
    if (!page.has_more) break;
    assert.notEqual(page.next_cursor, cursor, "transcript pagination did not advance");
    cursor = page.next_cursor;
  }
  assert.ok(pages.length < 100, "transcript pagination did not converge");
  return { items, pages };
}

test("assembleTurnResult aggregates current-turn output, tool summaries, usage and diagnostics", () => {
  const events = [
    { seq: 1, ts: "2026-12-19T00:00:00.000Z", turn_id: "trn_1", type: "agent_message_chunk", payload: { content: { type: "text", text: "hello top-secret-value " } }, replay: false, late: false },
    { seq: 2, ts: "2026-12-19T00:00:00.100Z", turn_id: "trn_1", type: "agent_thought_chunk", payload: { content: { type: "text", text: "private thought" } }, replay: false, late: false },
    { seq: 3, ts: "2026-12-19T00:00:00.200Z", turn_id: "trn_1", type: "user_message_chunk", payload: { content: { type: "text", text: "user echo" } }, replay: false, late: false },
    { seq: 4, ts: "2026-12-19T00:00:00.300Z", turn_id: "trn_1", type: "agent_message_chunk", payload: { content: { type: "text", text: "world token=abc123 Bearer xyz" } }, replay: false, late: false },
    { seq: 5, ts: "2026-12-19T00:00:00.400Z", turn_id: "trn_1", type: "agent_message_chunk", payload: { content: { type: "text", text: "replayed chunk" } }, replay: true, late: false },
    { seq: 6, ts: "2026-12-19T00:00:00.500Z", turn_id: null, type: "agent_message_chunk", payload: { content: { type: "text", text: "late chunk" } }, replay: false, late: true },
    { seq: 7, ts: "2026-12-19T00:00:00.600Z", turn_id: "trn_other", type: "agent_message_chunk", payload: { content: { type: "text", text: "other turn" } }, replay: false, late: false },
    { seq: 8, ts: "2026-12-19T00:00:00.700Z", turn_id: "trn_1", type: "tool_call", payload: { toolCallId: "call-1", kind: "read", status: "pending", title: "Read a.txt", locations: [{ path: "/w/a.txt", line: 2 }, { path: "/w/top-secret-value.txt" }] }, replay: false, late: false },
    { seq: 9, ts: "2026-12-19T00:00:00.800Z", turn_id: "trn_1", type: "tool_call_update", payload: { toolCallId: "call-1", status: "failed", output_summary: "failure token=xyz" }, replay: false, late: false },
    { seq: 10, ts: "2026-12-19T00:00:00.900Z", turn_id: "trn_1", type: "usage_update", payload: { used: 10, total: 20 }, replay: false, late: false }
  ];
  const result = assembleTurnResult({
    task: { task_id: "ct_1" },
    turn: {
      turn_id: "trn_1",
      phase: "completed",
      stop_reason: "max_tokens",
      prompt_delivered: true,
      forced_cancel: null,
      reason: null,
      error: null,
      started_at: "2026-12-19T00:00:00.000Z",
      finished_at: "2026-12-19T00:00:01.500Z"
    },
    events,
    secrets: ["top-secret-value"],
    finalizedAt: "2026-12-19T00:00:01.500Z"
  });
  assert.equal(result.status, "completed");
  assert.equal(result.outcome, "completed");
  assert.equal(result.stop_reason, "max_tokens");
  assert.equal(result.prompt_delivered, true);
  assert.equal(result.duration_ms, 1500);
  assert.equal(result.output_text, "hello top-secret-value world token=abc123 Bearer xyz");
  assert.equal(result.output_text.includes("private thought"), false);
  assert.equal(result.output_text.includes("user echo"), false);
  assert.equal(result.output_text.includes("replayed chunk"), false);
  assert.equal(result.output_text.includes("late chunk"), false);
  assert.equal(result.output_text.includes("other turn"), false);
  assert.equal(result.tool_calls.length, 1);
  assert.equal(result.tool_calls[0].tool_call_id, "call-1");
  assert.equal(result.tool_calls[0].name, "Read a.txt");
  assert.equal(result.tool_calls[0].kind, "read");
  assert.equal(result.tool_calls[0].status, "failed");
  assert.deepEqual(result.tool_calls[0].locations, [{ path: "/w/a.txt", line: 2 }, { path: "/w/top-secret-value.txt" }]);
  assert.equal(result.tool_calls[0].output_summary, "failure token=xyz");
  assert.deepEqual(result.usage, { used: 10, total: 20 });
  assert.equal(result.diagnostics.error_class, null);
  assert.equal(result.diagnostics.phase, null);
  assert.equal(result.diagnostics.retry_safe, false);
  assert.equal(result.diagnostics.uncertain, false);
});

test("assembleTurnResult bounds oversized output and tool call summaries deterministically", () => {
  const events = [];
  for (let index = 0; index < 12; index += 1) {
    events.push({
      seq: index + 1,
      ts: "2026-12-19T00:00:00.000Z",
      turn_id: "trn_1",
      type: "agent_message_chunk",
      payload: { content: { type: "text", text: "abcdefghij" } },
      replay: false,
      late: false
    });
    events.push({
      seq: 100 + index,
      ts: "2026-12-19T00:00:00.000Z",
      turn_id: "trn_1",
      type: "tool_call",
      payload: { toolCallId: "call-" + index, kind: "read", status: "completed", title: "Tool " + index },
      replay: false,
      late: false
    });
  }
  const result = assembleTurnResult({
    task: { task_id: "ct_1" },
    turn: {
      turn_id: "trn_1",
      phase: "completed",
      stop_reason: "end_turn",
      prompt_delivered: true,
      forced_cancel: null,
      reason: null,
      error: null,
      started_at: "2026-12-19T00:00:00.000Z",
      finished_at: "2026-12-19T00:00:01.000Z"
    },
    events,
    maxOutputChars: 25
  });
  assert.equal(result.output_text, "abcdefghijabcdefghijabcde");
  assert.equal(result.output_chars, 25);
  assert.equal(result.output_truncated, true);
  const summary = summarizeToolCalls(events, "trn_1", { maxToolCalls: 3 });
  assert.equal(summary.tool_calls.length, 3);
  assert.equal(summary.tool_calls_truncated, true);
});

test("buildTranscriptItem bounds large payloads and keeps late and replay markers without redaction", () => {
  const large = buildTranscriptItem({
    seq: 5,
    ts: "2026-12-19T00:00:00.000Z",
    turn_id: null,
    type: "unknown_update",
    payload: { value: "token=secret-value " + "z".repeat(300), token: "raw-secret" },
    replay: false,
    late: true,
    truncated: false,
    unknown: true
  }, { maxChars: 80 });
  assert.equal(large.late, true);
  assert.equal(large.unknown, true);
  assert.equal(large.role, "system");
  assert.equal(large.truncated, true);
  assert.equal(large.payload.truncated, true);
  assert.equal(typeof large.payload.preview, "string");
  assert.equal(large.payload.preview.includes("token=secret-value"), true);
  assert.equal(large.payload.preview.includes("[REDACTED]"), false);
  assert.ok(large.payload.preview.length <= 80);

  const message = buildTranscriptItem({
    seq: 6,
    ts: "2026-12-19T00:00:00.000Z",
    turn_id: "trn_1",
    type: "agent_message_chunk",
    payload: { content: { type: "text", text: "1234567890" } },
    replay: true,
    late: false,
    truncated: false,
    unknown: false
  }, { maxChars: 4 });
  assert.equal(message.role, "agent");
  assert.equal(message.replay, true);
  assert.equal(message.text, "1234");
  assert.equal(message.truncated, true);
  assert.equal(TRANSCRIPT_ITEM_MAX_CHARS > 100, true);
});

test("business code output and profile.env values stay lossless while result diagnostics stay redacted", () => {
  const marker = "model-name-from-profile-env";
  const codeText = "const token = lexer.next();\nconst password = input.password;\nconst api_key = cfg.apiKey;\nconst model = \"model-name-from-profile-env\";\nconst secret = \"keep-this-identifier\";";
  const events = [
    { seq: 1, ts: "2026-12-19T00:00:00.000Z", turn_id: "trn_1", type: "agent_message_chunk", payload: { content: { type: "text", text: codeText } }, replay: false, late: false },
    { seq: 2, ts: "2026-12-19T00:00:00.100Z", turn_id: "trn_1", type: "tool_call", payload: { toolCallId: "call-1", kind: "edit", status: "pending", title: "Write token=api_key helper", locations: [{ path: "/w/secret/password.txt", line: 7 }] }, replay: false, late: false },
    { seq: 3, ts: "2026-12-19T00:00:00.200Z", turn_id: "trn_1", type: "tool_call_update", payload: { toolCallId: "call-1", status: "failed", output_summary: "const api_key = cfg.apiKey;" }, replay: false, late: false },
    { seq: 4, ts: "2026-12-19T00:00:00.300Z", turn_id: "trn_1", type: "usage_update", payload: { input_tokens: 10, output_tokens: 20 }, replay: false, late: false }
  ];
  const turn = {
    turn_id: "trn_1",
    phase: "failed",
    stop_reason: null,
    prompt_delivered: true,
    forced_cancel: null,
    reason: "prompt_error",
    error: { code: "agent_error", message: "Agent failed with api_key=sk-secret-value", retryable: false, details: { agent_message: "token=promptSecretValue" } },
    started_at: "2026-12-19T00:00:00.000Z",
    finished_at: "2026-12-19T00:00:01.000Z"
  };
  const result = assembleTurnResult({
    task: { task_id: "ct_1" },
    turn,
    events,
    snapshot: { exit_code: 1, signal: null, stderr_summary: { text: "Error: api_key=sk-secret-value", bytes: 27, max_bytes: 16384, truncated: false } },
    secrets: [marker],
    finalizedAt: "2026-12-19T00:00:01.500Z"
  });
  assert.equal(result.output_text, codeText);
  assert.equal(result.output_text.includes(marker), true);
  assert.equal(result.tool_calls[0].title, "Write token=api_key helper");
  assert.deepEqual(result.tool_calls[0].locations, [{ path: "/w/secret/password.txt", line: 7 }]);
  assert.equal(result.tool_calls[0].output_summary, "const api_key = cfg.apiKey;");
  assert.deepEqual(result.usage, { input_tokens: 10, output_tokens: 20 });
  assert.equal(result.error.code, "agent_error");
  assert.equal(result.error.message.includes("sk-secret-value"), false);
  assert.match(result.error.message, /\[REDACTED\]/);
  assert.equal(result.error.details.agent_message.includes("promptSecretValue"), false);
  assert.match(result.error.details.agent_message, /\[REDACTED\]/);
  assert.equal(result.diagnostics.stderr_summary.text.includes("sk-secret-value"), false);
  assert.match(result.diagnostics.stderr_summary.text, /\[REDACTED\]/);
  assert.equal(result.diagnostics.error_message.includes("sk-secret-value"), false);
  assert.match(result.diagnostics.error_message, /\[REDACTED\]/);
  assert.equal(result.diagnostics.acp_error.agent_message.includes("promptSecretValue"), false);
  assert.match(result.diagnostics.acp_error.agent_message, /\[REDACTED\]/);

  const item = buildTranscriptItem(events[0], { secrets: [marker] });
  assert.equal(item.text, codeText);
  assert.equal(item.payload.content.text, codeText);

  const request = buildTurnRequestRecord({
    task: { task_id: "ct_1", agent_profile_id: "fake-acp", cwd: "/w" },
    turn: { turn_id: "trn_1", seq: 1, external_session_id: "sess_1", idempotency_key: "idem-1" },
    prompt: [{ type: "text", text: codeText }],
    digest: { prompt_sha256: "sha", prompt_bytes: codeText.length },
    secrets: [marker],
    created_at: "2026-12-19T00:00:00.000Z"
  });
  assert.deepEqual(request.prompt, [{ type: "text", text: codeText }]);
  assert.equal(request.prompt_summary.includes("const token = lexer.next();"), true);
  assert.equal(request.prompt_summary.includes("password"), true);

  const transcriptPrompt = buildTranscriptPrompt(request, { secrets: [marker] });
  assert.deepEqual(transcriptPrompt.prompt, [{ type: "text", text: codeText }]);
  assert.equal(transcriptPrompt.prompt_summary, request.prompt_summary);
});

test("buildResultDiagnostics maps failure phases, machine-readable classes, retry flags and bounded stderr", () => {
  const spawnFailure = buildResultDiagnostics({
    turn: {
      phase: "failed",
      prompt_delivered: false,
      forced_cancel: null,
      reason: null,
      error: {
        code: "spawn_failed",
        message: "Failed to spawn token=hidden-value",
        retryable: false,
        details: { phase: "spawn", exit_code: 2 }
      }
    },
    snapshot: {
      exit_code: 2,
      signal: null,
      stderr_summary: { text: "secret-value " + "y".repeat(200), bytes: 212, max_bytes: 32, truncated: true }
    },
    secrets: ["secret-value"]
  });
  assert.equal(spawnFailure.phase, "spawn");
  assert.equal(spawnFailure.error_class, "spawn_failed");
  assert.equal(spawnFailure.retry_safe, true);
  assert.equal(spawnFailure.uncertain, false);
  assert.equal(spawnFailure.exit_code, 2);
  assert.equal(spawnFailure.stderr_summary.truncated, true);
  assert.ok(Buffer.byteLength(spawnFailure.stderr_summary.text, "utf8") <= 32);
  assert.equal(spawnFailure.stderr_summary.text.includes("secret-value"), false);

  const dispatchCrash = buildResultDiagnostics({
    turn: {
      phase: "unknown",
      prompt_delivered: "unknown",
      forced_cancel: null,
      reason: "prompt_dispatch_unknown",
      error: { code: "process_exited", message: "process exited", retryable: false, details: { phase: "process", exit_code: 9 } }
    }
  });
  assert.equal(dispatchCrash.phase, "prompt_dispatch");
  assert.equal(dispatchCrash.error_class, "process_exited");
  assert.equal(dispatchCrash.retry_safe, false);
  assert.equal(dispatchCrash.uncertain, true);
  assert.equal(dispatchCrash.exit_code, 9);

  const interrupted = buildResultDiagnostics({
    turn: {
      phase: "interrupted",
      prompt_delivered: "unknown",
      forced_cancel: null,
      reason: "conductor_restarted_while_running",
      error: null
    }
  });
  assert.equal(interrupted.phase, "restart_recovery");
  assert.equal(interrupted.error_class, "conductor_restarted_while_running");
  assert.equal(interrupted.retry_safe, false);
  assert.equal(interrupted.uncertain, true);

  const jsonRpcFailure = buildResultDiagnostics({
    turn: {
      phase: "failed",
      prompt_delivered: true,
      forced_cancel: null,
      reason: "turn_running",
      error: {
        code: "agent_error",
        message: "External agent returned JSON-RPC error -32602 for session/prompt.",
        retryable: false,
        details: { phase: "turn_running", method: "session/prompt", jsonrpc_code: -32602, agent_message: "Invalid params token=hidden" }
      }
    }
  });
  assert.equal(jsonRpcFailure.phase, "turn_running");
  assert.equal(jsonRpcFailure.error_class, "agent_error");
  assert.equal(jsonRpcFailure.retry_safe, false);
  assert.equal(jsonRpcFailure.acp_error.jsonrpc_code, -32602);
  assert.equal(jsonRpcFailure.acp_error.agent_message.includes("hidden"), false);
});

test("acp_get_result returns an immutable completed result and acp_get_transcript paginates normalized events", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "events-rich",
    allowedCwdRoots: [workspace]
  })]);
  const runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });

  const created = await runtime.handlers.acp_create_task(createArgs(workspace));
  assert.equal(created.ok, true, JSON.stringify(created));
  await waitTurnPhase(runtime.store, created.turn_id, "completed");

  const first = await runtime.handlers.acp_get_result({ task_id: created.task_id });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.final, true);
  assert.equal(first.task_id, created.task_id);
  assert.equal(first.turn_id, created.turn_id);
  assert.equal(first.status, "completed");
  assert.equal(first.outcome, "completed");
  assert.equal(first.stop_reason, "end_turn");
  assert.equal(first.output_text, "alpha beta");
  assert.equal(first.output_chars, 10);
  assert.equal(first.output_truncated, false);
  assert.equal(first.prompt_delivered, true);
  assert.equal(first.has_more, false);
  assert.equal(first.cursor, "0");
  assert.equal(first.next_cursor, "10");
  assert.equal(first.tool_calls.length, 1);
  assert.equal(first.tool_calls[0].tool_call_id, "call-rich-1");
  assert.equal(first.tool_calls[0].name, "Read file");
  assert.equal(first.tool_calls[0].kind, "read");
  assert.equal(first.tool_calls[0].status, "failed");
  assert.equal(first.tool_calls[0].locations[0].path, "/tmp/workspace/a.txt");
  assert.equal(first.tool_calls[0].output_summary, "tool output token=fakeTokenValue");
  assert.equal(first.diagnostics.phase, null);
  assert.equal(first.diagnostics.error_class, null);
  assert.equal(first.diagnostics.retry_safe, false);
  assert.equal(first.diagnostics.prompt_delivered, true);
  assert.equal(first.diagnostics.uncertain, false);
  assert.equal(Number.isInteger(first.duration_ms), true);
  assert.equal(first.duration_ms >= 0, true);
  assert.equal(typeof first.started_at, "string");
  assert.equal(typeof first.finished_at, "string");
  assert.equal(typeof first.finalized_at, "string");
  const persistedCompleted = JSON.parse(fs.readFileSync(runtime.store.paths.taskFile(created.task_id), "utf8"));
  assert.equal(persistedCompleted.turns.find((turn) => turn.turn_id === created.turn_id).state, "completed");

  const second = await runtime.handlers.acp_get_result({ task_id: created.task_id });
  assert.deepEqual(second, first);

  const transcript = await collectTranscriptPages(runtime, { task_id: created.task_id, limit: 2 });
  assert.ok(transcript.pages.length >= 4);
  const seqs = transcript.items.map((item) => item.seq);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
  assert.equal(new Set(seqs).size, seqs.length);
  const types = transcript.items.map((item) => item.type);
  assert.equal(types.filter((type) => type === "agent_message_chunk").length, 2);
  assert.equal(types.includes("agent_thought_chunk"), true);
  assert.equal(types.includes("tool_call"), true);
  assert.equal(types.includes("unknown_update"), true);
  const unknown = transcript.items.find((item) => item.type === "unknown_update");
  assert.equal(unknown.unknown, true);
  assert.equal(JSON.stringify(unknown.payload).includes("unknownSecretValue"), true);
  const agentChunks = transcript.items.filter((item) => item.type === "agent_message_chunk");
  assert.equal(agentChunks.map((item) => item.text).join(""), "alpha beta");
  assert.equal(agentChunks.every((item) => item.role === "agent" && item.late === false), true);

  const turnTranscript = await runtime.handlers.acp_get_transcript({
    task_id: created.task_id,
    turn_id: created.turn_id,
    limit: 5
  });
  assert.equal(turnTranscript.ok, true, JSON.stringify(turnTranscript));
  assert.equal(turnTranscript.turn_id, created.turn_id);
  assert.equal(turnTranscript.prompt.turn_id, created.turn_id);
  assert.equal(turnTranscript.prompt.prompt_summary.includes("hello"), true);
  assert.deepEqual(turnTranscript.prompt.prompt, [{ type: "text", text: "hello" }]);
  assert.equal(turnTranscript.items.every((item) => item.turn_id === created.turn_id), true);

  const wrongTurn = await runtime.handlers.acp_get_result({ task_id: created.task_id, turn_id: "trn_missing" });
  assert.equal(wrongTurn.ok, false);
  assert.equal(wrongTurn.error.code, "task_not_found");
  const mapping = await runtime.handlers.acp_get_result({ task_id: created.task_id, bunny_item_id: "wrong" });
  assert.equal(mapping.ok, false);
  assert.equal(mapping.error.code, "task_mapping_mismatch");
});

test("acp_get_result paginates output and enforces configured page and cursor bounds", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "large-event",
    eventBytes: 25,
    allowedCwdRoots: [workspace]
  })], {
    result_page_default_chars: 4,
    result_page_max_chars: 10,
    transcript_page_default: 2,
    transcript_page_max: 5
  });
  const runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });

  const created = await runtime.handlers.acp_create_task(createArgs(workspace));
  assert.equal(created.ok, true, JSON.stringify(created));
  await waitTurnPhase(runtime.store, created.turn_id, "completed");

  const defaultPage = await runtime.handlers.acp_get_result({ task_id: created.task_id });
  assert.equal(defaultPage.ok, true, JSON.stringify(defaultPage));
  assert.equal(defaultPage.output_text.length, 4);
  assert.equal(defaultPage.has_more, true);
  assert.equal(defaultPage.next_cursor, "4");

  const collectedDefault = await collectResultPages(runtime, { task_id: created.task_id });
  assert.equal(collectedDefault.text, "x".repeat(25));
  assert.equal(collectedDefault.pages.reduce((sum, page) => sum + page.output_text.length, 0), 25);
  assert.equal(collectedDefault.pages.every((page) => page.output_chars === 25), true);

  const collectedMax = await collectResultPages(runtime, { task_id: created.task_id, max_chars: 7 });
  assert.equal(collectedMax.text, "x".repeat(25));
  assert.equal(collectedMax.pages.every((page) => page.output_text.length <= 7), true);

  const beyond = await runtime.handlers.acp_get_result({ task_id: created.task_id, cursor: "99", max_chars: 7 });
  assert.equal(beyond.ok, true);
  assert.equal(beyond.output_text, "");
  assert.equal(beyond.has_more, false);
  assert.equal(beyond.next_cursor, "25");

  const tooLarge = await runtime.handlers.acp_get_result({ task_id: created.task_id, max_chars: 11 });
  assert.equal(tooLarge.ok, false);
  assert.equal(tooLarge.error.code, "invalid_params");
  const badCursor = await runtime.handlers.acp_get_result({ task_id: created.task_id, cursor: "12x" });
  assert.equal(badCursor.ok, false);
  assert.equal(badCursor.error.code, "invalid_params");
  const hugeCursor = await runtime.handlers.acp_get_result({ task_id: created.task_id, cursor: "999999999999999999999" });
  assert.equal(hugeCursor.ok, false);
  assert.equal(hugeCursor.error.code, "invalid_params");

  const transcriptDefault = await runtime.handlers.acp_get_transcript({ task_id: created.task_id });
  assert.equal(transcriptDefault.ok, true, JSON.stringify(transcriptDefault));
  assert.equal(transcriptDefault.items.length, 1);
  const transcriptAll = await collectTranscriptPages(runtime, { task_id: created.task_id, limit: 2 });
  assert.equal(transcriptAll.items.length, 1);
  assert.equal(transcriptAll.items[0].text, "x".repeat(25));
  const transcriptTooLarge = await runtime.handlers.acp_get_transcript({ task_id: created.task_id, limit: 6 });
  assert.equal(transcriptTooLarge.ok, false);
  assert.equal(transcriptTooLarge.error.code, "invalid_params");
});

test("prompt errors, failures and process crashes map diagnostics, redacted stderr and retry_safe flags", async (t) => {
  // Prompt JSON-RPC error: delivered=true, not safe to retry, no exit code.
  const errorCase = setupRoot();
  writeConfig(errorCase.dataDir, [makeFakeProfile(errorCase.workspace, {
    profileId: "fake-acp",
    scenario: "prompt-error",
    stderrBytes: 5000,
    envPassthrough: ["FAKE_ACP_SECRET"],
    allowedCwdRoots: [errorCase.workspace]
  })]);
  const errorRuntime = makeRuntime(errorCase.dataDir, {
    stderrLimitBytes: 256,
    env: { ...process.env, FAKE_ACP_SECRET: "profile-secret-value" }
  });
  t.after(async () => {
    await errorRuntime.close();
    removeTempDir(errorCase.root);
  });
  const promptError = await errorRuntime.handlers.acp_create_task(createArgs(errorCase.workspace));
  assert.equal(promptError.ok, true, JSON.stringify(promptError));
  await waitTurnPhase(errorRuntime.store, promptError.turn_id, "failed");
  const promptErrorResult = await errorRuntime.handlers.acp_get_result({ task_id: promptError.task_id });
  assert.equal(promptErrorResult.ok, true, JSON.stringify(promptErrorResult));
  assert.equal(promptErrorResult.final, true);
  assert.equal(promptErrorResult.status, "failed");
  assert.equal(promptErrorResult.outcome, "failed");
  assert.equal(promptErrorResult.stop_reason, null);
  assert.equal(promptErrorResult.prompt_delivered, true);
  assert.equal(promptErrorResult.diagnostics.phase, "turn_running");
  assert.equal(promptErrorResult.diagnostics.error_class, "agent_error");
  assert.equal(promptErrorResult.diagnostics.retry_safe, false);
  assert.equal(promptErrorResult.diagnostics.uncertain, false);
  assert.equal(promptErrorResult.diagnostics.acp_error.jsonrpc_code, -32602);
  assert.equal(promptErrorResult.diagnostics.acp_error.agent_message.includes("promptSecretValue"), false);
  assert.match(promptErrorResult.diagnostics.acp_error.agent_message, /\[REDACTED\]/);
  assert.equal(promptErrorResult.diagnostics.stderr_summary.truncated, true);
  assert.ok(Buffer.byteLength(promptErrorResult.diagnostics.stderr_summary.text, "utf8") <= 256);
  assert.equal(promptErrorResult.diagnostics.stderr_summary.text.includes("profile-secret-value"), false);
  assert.equal(promptErrorResult.diagnostics.stderr_summary.text.includes("seededCredentialValue123"), false);
  assert.equal(promptErrorResult.diagnostics.stderr_summary.text.includes("fakeTokenValue"), false);
  assert.match(promptErrorResult.diagnostics.stderr_summary.text, /\[REDACTED\]/);
  assert.equal(promptErrorResult.diagnostics.exit_code, null);

  // Process crash before response: uncertain unknown, not safe to retry, exit code captured.
  const crashCase = setupRoot();
  writeConfig(crashCase.dataDir, [makeFakeProfile(crashCase.workspace, {
    profileId: "fake-acp",
    scenario: "exit-on-prompt",
    stderrBytes: 600,
    envPassthrough: ["FAKE_ACP_SECRET"],
    allowedCwdRoots: [crashCase.workspace]
  })]);
  const crashRuntime = makeRuntime(crashCase.dataDir, {
    stderrLimitBytes: 256,
    env: { ...process.env, FAKE_ACP_SECRET: "crash-secret-value" }
  });
  t.after(async () => {
    await crashRuntime.close();
    removeTempDir(crashCase.root);
  });
  const crashCreated = await crashRuntime.handlers.acp_create_task(createArgs(crashCase.workspace));
  assert.equal(crashCreated.ok, true, JSON.stringify(crashCreated));
  await waitTurnPhase(crashRuntime.store, crashCreated.turn_id, "unknown");
  const crashResult = await crashRuntime.handlers.acp_get_result({ task_id: crashCreated.task_id });
  assert.equal(crashResult.ok, true, JSON.stringify(crashResult));
  assert.equal(crashResult.final, true);
  assert.equal(crashResult.status, "unknown");
  assert.equal(crashResult.outcome, "unknown");
  assert.equal(crashResult.stop_reason, null);
  assert.equal(crashResult.prompt_delivered, "unknown");
  assert.equal(crashResult.diagnostics.phase, "turn_running");
  assert.equal(crashResult.diagnostics.error_class, "process_exited");
  assert.equal(crashResult.diagnostics.prompt_delivered, "unknown");
  assert.equal(crashResult.diagnostics.retry_safe, false);
  assert.equal(crashResult.diagnostics.uncertain, true);
  assert.equal(crashResult.diagnostics.exit_code, 7);
  assert.equal(crashResult.diagnostics.stderr_summary.text.includes("crash-secret-value"), false);
  assert.match(crashResult.diagnostics.stderr_summary.text, /\[REDACTED\]/);

  // Pre-dispatch handshake failure: delivered=false, safe to retry, stderr kept bounded and redacted.
  const initCase = setupRoot();
  writeConfig(initCase.dataDir, [makeFakeProfile(initCase.workspace, {
    profileId: "fake-acp",
    scenario: "init-error",
    stderrBytes: 800,
    envPassthrough: ["FAKE_ACP_SECRET"],
    allowedCwdRoots: [initCase.workspace]
  })]);
  const initRuntime = makeRuntime(initCase.dataDir, {
    stderrLimitBytes: 256,
    env: { ...process.env, FAKE_ACP_SECRET: "init-secret-value" }
  });
  t.after(async () => {
    await initRuntime.close();
    removeTempDir(initCase.root);
  });
  const initFailed = await initRuntime.handlers.acp_create_task(createArgs(initCase.workspace));
  assert.equal(initFailed.ok, false, JSON.stringify(initFailed));
  assert.equal(initFailed.error.details.status, "failed");
  assert.equal(initFailed.error.details.prompt_delivered, false);
  const initTaskId = initFailed.error.details.task_id;
  const initResult = await initRuntime.handlers.acp_get_result({ task_id: initTaskId });
  assert.equal(initResult.ok, true, JSON.stringify(initResult));
  assert.equal(initResult.final, true);
  assert.equal(initResult.status, "failed");
  assert.equal(initResult.stop_reason, null);
  assert.equal(initResult.prompt_delivered, false);
  assert.equal(initResult.diagnostics.phase, "initialize");
  assert.equal(initResult.diagnostics.error_class, "handshake_failed");
  assert.equal(initResult.diagnostics.retry_safe, true);
  assert.equal(initResult.diagnostics.uncertain, false);
  assert.equal(initResult.diagnostics.stderr_summary.text.includes("init-secret-value"), false);
  assert.ok(Buffer.byteLength(initResult.diagnostics.stderr_summary.text, "utf8") <= 256);
});

test("acp_get_result reports non-terminal tasks and later reads the finalized turn", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "streaming-slow",
    delayMs: 600,
    allowedCwdRoots: [workspace]
  })]);
  const runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });
  const created = await runtime.handlers.acp_create_task(createArgs(workspace));
  assert.equal(created.ok, true, JSON.stringify(created));
  const pending = await runtime.handlers.acp_get_result({ task_id: created.task_id });
  assert.equal(pending.ok, true, JSON.stringify(pending));
  assert.equal(pending.final, false);
  assert.equal(pending.task_id, created.task_id);
  assert.equal(pending.turn_id, created.turn_id);
  assert.equal(pending.status, "running");
  assert.equal(pending.turn_phase, "dispatched");
  assert.equal(pending.output_text, "");
  assert.equal(pending.has_more, false);
  assert.equal(pending.finalized_at, null);
  assert.equal(pending.diagnostics, null);

  await waitTurnPhase(runtime.store, created.turn_id, "completed");
  const done = await runtime.handlers.acp_get_result({ task_id: created.task_id });
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(done.final, true);
  assert.equal(done.status, "completed");
  assert.equal(done.output_text, "workingdone");
});

test("acp_get_transcript reports trimmed prefix gap and filters by turn", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "events-rich",
    allowedCwdRoots: [workspace]
  })], { max_events_per_task: 2 });
  const runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });
  const created = await runtime.handlers.acp_create_task(createArgs(workspace));
  assert.equal(created.ok, true, JSON.stringify(created));
  await waitTurnPhase(runtime.store, created.turn_id, "completed");
  const first = await runtime.handlers.acp_get_transcript({ task_id: created.task_id });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.gap, true);
  assert.equal(first.trimmed_before, true);
  assert.equal(first.earliest_cursor > 1, true);
  assert.equal(first.items.length, 2);
  assert.equal(first.items[0].seq, first.earliest_cursor);
  assert.equal(first.items.every((item) => item.late === false), true);
  const reset = await runtime.handlers.acp_get_transcript({
    task_id: created.task_id,
    cursor: String(first.earliest_cursor - 1)
  });
  assert.equal(reset.ok, true, JSON.stringify(reset));
  assert.equal(reset.gap, false);
  assert.equal(reset.trimmed_before, false);
  assert.deepEqual(reset.items.map((item) => item.seq), first.items.map((item) => item.seq));
});

test("restart keeps completed results identical and backfills interrupted results from recovery", async (t) => {
  const completedCase = setupRoot();
  const completedTrace = path.join(completedCase.root, "trace.jsonl");
  writeConfig(completedCase.dataDir, [makeFakeProfile(completedCase.workspace, {
    profileId: "fake-acp",
    scenario: "events-rich",
    trace: completedTrace,
    uniqueSessions: true,
    allowedCwdRoots: [completedCase.workspace]
  })]);
  const firstRuntime = makeRuntime(completedCase.dataDir);
  const created = await firstRuntime.handlers.acp_create_task(createArgs(completedCase.workspace));
  assert.equal(created.ok, true, JSON.stringify(created));
  await waitTurnPhase(firstRuntime.store, created.turn_id, "completed");
  const beforeRestart = await firstRuntime.handlers.acp_get_result({ task_id: created.task_id });
  assert.equal(beforeRestart.ok, true, JSON.stringify(beforeRestart));
  const taskFile = firstRuntime.store.paths.taskFile(created.task_id);
  const onDisk = fs.readFileSync(taskFile, "utf8");
  await firstRuntime.close();

  const secondRuntime = makeRuntime(completedCase.dataDir);
  t.after(async () => {
    await secondRuntime.close();
    removeTempDir(completedCase.root);
  });
  const afterRestart = await secondRuntime.handlers.acp_get_result({ task_id: created.task_id });
  assert.deepEqual(afterRestart, beforeRestart);
  assert.equal(fs.readFileSync(taskFile, "utf8"), onDisk);
  const traceAfter = readTrace(completedTrace);
  assert.equal(traceAfter.filter((message) => message.method === "session/prompt").length, 1);

  const crashCase = setupRoot();
  const crashTrace = path.join(crashCase.root, "trace.jsonl");
  writeConfig(crashCase.dataDir, [makeFakeProfile(crashCase.workspace, {
    profileId: "fake-acp",
    scenario: "slow-prompt",
    delayMs: 5000,
    trace: crashTrace,
    allowedCwdRoots: [crashCase.workspace]
  })]);
  const args = createArgs(crashCase.workspace, { idempotency_key: "crash-result-create" });
  const helper = spawn(process.execPath, [
    crashHelperPath,
    JSON.stringify({ dataDir: crashCase.dataDir, args, exitDelayMs: 150 })
  ], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  helper.stdout.setEncoding("utf8");
  helper.stderr.setEncoding("utf8");
  helper.stdout.on("data", (chunk) => { stdout += chunk; });
  helper.stderr.on("data", (chunk) => { stderr += chunk; });
  const exitCode = await new Promise((resolve, reject) => {
    helper.once("error", reject);
    helper.once("exit", (code) => resolve(code));
  });
  assert.equal(exitCode, 0, stderr);
  const crashCreated = JSON.parse(stdout.trim().split(/\r?\n/).pop());
  assert.equal(crashCreated.ok, true, stdout);
  await waitFor(
    () => readTrace(crashTrace).filter((message) => message.method === "session/prompt").length === 1,
    { timeoutMs: 3000, description: "prompt dispatched before crash" }
  );
  const recoveredRuntime = makeRuntime(crashCase.dataDir);
  t.after(async () => {
    await recoveredRuntime.close();
    removeTempDir(crashCase.root);
  });
  await recoveredRuntime.open();
  const recovered = await recoveredRuntime.handlers.acp_get_result({ task_id: crashCreated.task_id });
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal(recovered.final, true);
  assert.equal(recovered.status, "interrupted");
  assert.equal(recovered.outcome, "interrupted");
  assert.equal(recovered.stop_reason, null);
  assert.equal(recovered.prompt_delivered, "unknown");
  assert.equal(recovered.forced_cancel, null);
  assert.equal(recovered.diagnostics.phase, "restart_recovery");
  assert.equal(recovered.diagnostics.error_class, "conductor_restarted_while_running");
  assert.equal(recovered.diagnostics.prompt_delivered, "unknown");
  assert.equal(recovered.diagnostics.retry_safe, false);
  assert.equal(recovered.diagnostics.uncertain, true);
  assert.equal(typeof recovered.finalized_at, "string");
  const recoveredDocument = JSON.parse(fs.readFileSync(recoveredRuntime.store.paths.taskFile(crashCreated.task_id), "utf8"));
  assert.equal(recoveredDocument.turns.find((turn) => turn.turn_id === crashCreated.turn_id).state, "interrupted");
  const repeated = await recoveredRuntime.handlers.acp_get_result({ task_id: crashCreated.task_id });
  assert.deepEqual(repeated, recovered);
  // v2 create idempotency is in-memory only; recovery itself never replays the prompt.
  const messages = readTrace(crashTrace);
  assert.equal(messages.filter((message) => message.method === "session/new").length, 1);
  assert.equal(messages.filter((message) => message.method === "session/prompt").length, 1);
});

test("acp_get_result ignores later updates after the terminal response", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "late-update-after-response",
    delayMs: 80,
    allowedCwdRoots: [workspace]
  })]);
  const runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });
  const created = await runtime.handlers.acp_create_task(createArgs(workspace));
  assert.equal(created.ok, true, JSON.stringify(created));
  await waitTurnPhase(runtime.store, created.turn_id, "completed");
  const first = await runtime.handlers.acp_get_result({ task_id: created.task_id });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.final, true);
  assert.equal(first.output_text, "");
  await waitFor(async () => {
    const page = await runtime.handlers.acp_list_events({ task_id: created.task_id, after_cursor: 0, limit: 50 });
    return page.events.some((event) => event.late === true && event.payload?.content?.text === "late after response");
  }, { timeoutMs: 3000, description: "late update persisted" });
  const second = await runtime.handlers.acp_get_result({ task_id: created.task_id });
  assert.deepEqual(second, first);
  assert.equal(second.output_text.includes("late after response"), false);
  const transcript = await runtime.handlers.acp_get_transcript({ task_id: created.task_id, limit: 50 });
  assert.equal(transcript.ok, true, JSON.stringify(transcript));
  const lateItem = transcript.items.find((item) => item.late === true);
  assert.ok(lateItem, "expected late transcript item");
  assert.equal(lateItem.turn_id, null);
  assert.equal(lateItem.text, "late after response");
  assert.equal(lateItem.role, "agent");
});

test("stopReason refusal and cancelled map to finalized completed and cancelled results", async (t) => {
  for (const [stopReason, expectedStatus] of [["refusal", "completed"], ["cancelled", "cancelled"]]) {
    const { root, workspace, dataDir } = setupRoot("bac-conductor-results-" + stopReason + "-");
    writeConfig(dataDir, [makeFakeProfile(workspace, {
      profileId: "fake-acp",
      scenario: "no-updates",
      stopReason,
      allowedCwdRoots: [workspace]
    })]);
    const runtime = makeRuntime(dataDir);
    try {
      const created = await runtime.handlers.acp_create_task(createArgs(workspace));
      assert.equal(created.ok, true, JSON.stringify(created));
      await waitTurnPhase(runtime.store, created.turn_id, expectedStatus);
      const result = await runtime.handlers.acp_get_result({ task_id: created.task_id });
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.final, true);
      assert.equal(result.status, expectedStatus);
      assert.equal(result.outcome, expectedStatus);
      assert.equal(result.stop_reason, stopReason);
      assert.equal(result.prompt_delivered, true);
      assert.equal(result.output_text, "");
      if (stopReason === "refusal") {
        assert.equal(result.forced_cancel, null);
        assert.equal(result.diagnostics.retry_safe, false);
        assert.equal(result.diagnostics.error_class, null);
      } else {
        assert.equal(result.forced_cancel, false);
        assert.equal(result.diagnostics.phase, "cancel");
        assert.equal(result.diagnostics.error_class, "cancelled");
        assert.equal(result.diagnostics.retry_safe, false);
        assert.equal(result.diagnostics.uncertain, false);
      }
    } finally {
      await runtime.close();
      removeTempDir(root);
    }
  }
});

test("oversized event payloads mark result output and transcript items truncated", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "large-event",
    eventBytes: 5000,
    allowedCwdRoots: [workspace]
  })], { max_event_bytes: 512 });
  const runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });
  const created = await runtime.handlers.acp_create_task(createArgs(workspace));
  assert.equal(created.ok, true, JSON.stringify(created));
  await waitTurnPhase(runtime.store, created.turn_id, "completed");
  const result = await runtime.handlers.acp_get_result({ task_id: created.task_id });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.final, true);
  assert.equal(result.output_text, "");
  assert.equal(result.output_truncated, true);
  const transcript = await runtime.handlers.acp_get_transcript({ task_id: created.task_id, limit: 10 });
  assert.equal(transcript.ok, true, JSON.stringify(transcript));
  assert.equal(transcript.items.length, 1);
  assert.equal(transcript.items[0].truncated, true);
  assert.equal(transcript.items[0].seq, 1);
});

test("agent-confirmed cancellation finalizes a cancelled result and excludes late updates", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "cancel-responsive",
    trace: path.join(root, "trace.jsonl"),
    allowedCwdRoots: [workspace]
  })]);
  const runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });
  const created = await runtime.handlers.acp_create_task(createArgs(workspace, { idempotency_key: "cancel-result-responsive" }));
  assert.equal(created.ok, true, JSON.stringify(created));
  await waitFor(async () => {
    const page = await runtime.handlers.acp_list_events({ task_id: created.task_id, after_cursor: 0, limit: 50 });
    return page.events.some((event) => event.type === "tool_call" && event.payload?.toolCallId === "call-pending-1");
  }, { timeoutMs: 5000, description: "cancel-responsive prompt ready" });
  const cancelled = await runtime.handlers.acp_cancel_task({ task_id: created.task_id, reason: "operator stop" });
  assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
  await waitFor(() => runtime.store.getTask(created.task_id)?.status === "cancelled", {
    timeoutMs: 5000,
    description: "agent-confirmed cancellation terminal"
  });
  const first = await runtime.handlers.acp_get_result({ task_id: created.task_id });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.final, true);
  assert.equal(first.status, "cancelled");
  assert.equal(first.outcome, "cancelled");
  assert.equal(first.stop_reason, "cancelled");
  assert.equal(first.prompt_delivered, true);
  assert.equal(first.forced_cancel, false);
  assert.equal(first.output_text, "cancel acknowledged");
  assert.equal(first.output_text.includes("late after cancel response"), false);
  assert.equal(first.diagnostics.phase, "cancel");
  assert.equal(first.diagnostics.error_class, "cancelled");
  assert.equal(first.diagnostics.retry_safe, false);
  assert.equal(first.diagnostics.uncertain, false);
  assert.equal(first.diagnostics.acp_error, null);
  assert.equal(first.diagnostics.cancel_diagnostics, null);
  const pendingCall = first.tool_calls.find((entry) => entry.tool_call_id === "call-pending-1");
  assert.ok(pendingCall, "expected premarked pending tool call");
  assert.equal(pendingCall.status, "cancelled");
  await waitFor(async () => {
    const page = await runtime.handlers.acp_list_events({ task_id: created.task_id, after_cursor: 0, limit: 50 });
    return page.events.some((event) => event.late === true && event.payload?.content?.text === "late after cancel response");
  }, { timeoutMs: 3000, description: "late update after cancel response" });
  const second = await runtime.handlers.acp_get_result({ task_id: created.task_id });
  assert.deepEqual(second, first);
});

test("forced cancellation finalizes a cancelled result with cancel_diagnostics and bounded redacted stderr", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "cancel-ignored",
    trace: path.join(root, "trace.jsonl"),
    allowedCwdRoots: [workspace],
    cancel_grace_ms: 1000,
    stderrBytes: 600,
    envPassthrough: ["FAKE_ACP_SECRET"]
  })]);
  const runtime = makeRuntime(dataDir, {
    stderrLimitBytes: 256,
    env: { ...process.env, FAKE_ACP_SECRET: "cancel-secret-value" }
  });
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });
  const created = await runtime.handlers.acp_create_task(createArgs(workspace, { idempotency_key: "cancel-result-forced" }));
  assert.equal(created.ok, true, JSON.stringify(created));
  await waitFor(async () => {
    const page = await runtime.handlers.acp_list_events({ task_id: created.task_id, after_cursor: 0, limit: 50 });
    return page.events.some((event) => event.type === "tool_call" && event.payload?.toolCallId === "call-ignored-1");
  }, { timeoutMs: 5000, description: "cancel-ignored prompt ready" });
  const cancelled = await runtime.handlers.acp_cancel_task({ task_id: created.task_id });
  assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
  await waitFor(() => runtime.store.getTask(created.task_id)?.status === "cancelled", {
    timeoutMs: 9000,
    description: "forced cancellation terminal"
  });
  const first = await runtime.handlers.acp_get_result({ task_id: created.task_id });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.final, true);
  assert.equal(first.status, "cancelled");
  assert.equal(first.stop_reason, null);
  assert.equal(first.forced_cancel, true);
  assert.equal(first.prompt_delivered, "unknown");
  assert.equal(first.output_text, "cancel ignored");
  assert.equal(first.diagnostics.phase, "cancel");
  assert.equal(first.diagnostics.error_class, "cancel_grace_expired");
  assert.equal(first.diagnostics.prompt_delivered, "unknown");
  assert.equal(first.diagnostics.retry_safe, false);
  assert.equal(first.diagnostics.uncertain, false);
  assert.ok(first.diagnostics.cancel_diagnostics, "expected cancel_diagnostics summary");
  assert.equal(first.diagnostics.cancel_diagnostics.outcome, "cancelled");
  assert.equal(first.diagnostics.cancel_diagnostics.reason, "cancel_grace_expired");
  assert.equal(first.diagnostics.cancel_diagnostics.grace_ms, 1000);
  assert.equal(first.diagnostics.cancel_diagnostics.termination.confirmed, true);
  assert.equal(Number.isInteger(first.diagnostics.cancel_diagnostics.termination.pid), true);
  assert.equal(first.diagnostics.stderr_summary.truncated, true);
  assert.ok(Buffer.byteLength(first.diagnostics.stderr_summary.text, "utf8") <= 256);
  assert.equal(first.diagnostics.stderr_summary.text.includes("cancel-secret-value"), false);
  assert.equal(first.diagnostics.stderr_summary.text.includes("seededCredentialValue123"), false);
  assert.match(first.diagnostics.stderr_summary.text, /\[REDACTED\]/);
  const second = await runtime.handlers.acp_get_result({ task_id: created.task_id });
  assert.deepEqual(second, first);
});

test("pre-dispatch unconfirmed cancellation finalizes an unknown result with cancel diagnostics", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "session-new-hang",
    trace: path.join(root, "trace.jsonl"),
    allowedCwdRoots: [workspace],
    setup_timeout_ms: 8000
  })]);
  const originalTerminate = AcpConnection.prototype.terminate;
  AcpConnection.prototype.terminate = async function patchedTerminate(options) {
    const result = await originalTerminate.call(this, options);
    return { ...result, confirmed: false, process_alive: true };
  };
  const runtime = makeRuntime(dataDir);
  t.after(async () => {
    AcpConnection.prototype.terminate = originalTerminate;
    await runtime.close();
    removeTempDir(root);
  });
  const store = await runtime.open();
  const createPromise = runtime.handlers.acp_create_task(createArgs(workspace, { idempotency_key: "cancel-result-unconfirmed" }));
  await waitFor(() => store.listTasksByBunny("item-1", "task-1").length === 1, {
    timeoutMs: 5000,
    description: "task created before unconfirmed pre-dispatch cancel"
  });
  const snapshot = store.listTasksByBunny("item-1", "task-1")[0];
  await waitFor(() => readTrace(path.join(root, "trace.jsonl")).some((message) => message.method === "session/new"), {
    timeoutMs: 5000,
    description: "session/new in flight"
  });
  const cancelled = await runtime.handlers.acp_cancel_task({ task_id: snapshot.task_id });
  assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
  const createResult = await createPromise;
  assert.equal(createResult.ok, false, JSON.stringify(createResult));
  await waitFor(() => store.getTask(snapshot.task_id)?.status === "unknown", {
    timeoutMs: 5000,
    description: "pre-dispatch unconfirmed unknown terminal"
  });
  const result = await runtime.handlers.acp_get_result({ task_id: snapshot.task_id });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.final, true);
  assert.equal(result.status, "unknown");
  assert.equal(result.outcome, "unknown");
  assert.equal(result.stop_reason, null);
  assert.equal(result.forced_cancel, null);
  assert.equal(result.prompt_delivered, "unknown");
  assert.equal(result.diagnostics.phase, "cancel");
  assert.equal(result.diagnostics.error_class, "process_exited");
  assert.equal(result.diagnostics.prompt_delivered, "unknown");
  assert.equal(result.diagnostics.retry_safe, false);
  assert.equal(result.diagnostics.uncertain, true);
  assert.ok(result.diagnostics.cancel_diagnostics, "expected cancel_diagnostics summary");
  assert.equal(result.diagnostics.cancel_diagnostics.outcome, "unknown");
  assert.equal(result.diagnostics.cancel_diagnostics.reason, "cancel_termination_unconfirmed");
  assert.equal(result.diagnostics.cancel_diagnostics.termination.confirmed, false);
  const persistedUnknown = JSON.parse(fs.readFileSync(store.paths.taskFile(snapshot.task_id), "utf8"));
  assert.equal(persistedUnknown.turns.find((turn) => turn.turn_id === snapshot.current_turn_id).state, "unknown");
  assert.equal(readTrace(path.join(root, "trace.jsonl")).filter((message) => message.method === "session/prompt").length, 0);
});

test("acp_get_result paginates non-BMP unicode by code point without splitting characters", async (t) => {
  const { root, workspace, dataDir } = setupRoot();
  writeConfig(dataDir, [makeFakeProfile(workspace, {
    profileId: "fake-acp",
    scenario: "unicode-output",
    allowedCwdRoots: [workspace]
  })]);
  const runtime = makeRuntime(dataDir);
  t.after(async () => {
    await runtime.close();
    removeTempDir(root);
  });
  const created = await runtime.handlers.acp_create_task(createArgs(workspace, { idempotency_key: "unicode-output-create" }));
  assert.equal(created.ok, true, JSON.stringify(created));
  await waitTurnPhase(runtime.store, created.turn_id, "completed");
  const full = await runtime.handlers.acp_get_result({ task_id: created.task_id });
  assert.equal(full.ok, true, JSON.stringify(full));
  assert.equal(full.output_text, "\u{1F600}a\u{1F600}b\u{1F600}");
  assert.equal(full.output_chars, 5);
  const collected = await collectResultPages(runtime, { task_id: created.task_id, max_chars: 1 });
  assert.deepEqual(collected.pages.map((page) => page.output_text), ["\u{1F600}", "a", "\u{1F600}", "b", "\u{1F600}"]);
  assert.deepEqual(collected.pages.map((page) => page.cursor), ["0", "1", "2", "3", "4"]);
  assert.deepEqual(collected.pages.map((page) => page.next_cursor), ["1", "2", "3", "4", "5"]);
  assert.deepEqual(collected.pages.map((page) => page.has_more), [true, true, true, true, false]);
  assert.equal(collected.pages.every((page) => page.output_chars === 5), true);
  assert.equal(collected.text, "\u{1F600}a\u{1F600}b\u{1F600}");
  assert.equal(collected.text.includes("\uFFFD"), false);
});
