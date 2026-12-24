import test from "node:test";
import assert from "node:assert/strict";
import {
  assembleTurnResult,
  buildResultDiagnostics,
  buildTranscriptItem,
  buildTranscriptPrompt,
  summarizeToolCalls,
  TRANSCRIPT_ITEM_MAX_CHARS
} from "../src/conductor/results.mjs";
import { buildTurnRequestRecord } from "../src/conductor/prompt.mjs";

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
