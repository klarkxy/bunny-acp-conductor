import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { normalizeSessionUpdate } from "../src/conductor/events.mjs";
import { JsonRpcTransport } from "../src/acp/jsonrpc.mjs";

test("normalizeSessionUpdate maps known updates, summarizes tool calls and preserves business payloads without redaction", () => {
  const chunk = normalizeSessionUpdate({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "hello my-exact-secret-value" }
  }, { secrets: ["my-exact-secret-value"] });
  assert.equal(chunk.type, "agent_message_chunk");
  assert.equal(chunk.unknown, false);
  assert.deepEqual(chunk.payload, { content: { type: "text", text: "hello my-exact-secret-value" } });

  const codeText = "const token = lexer.next();\nconst password = input.password;\nconst api_key = cfg.apiKey;";
  const codeChunk = normalizeSessionUpdate({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: codeText },
    token: "object-property-token-value"
  }, { secrets: ["claude-sonnet-4-5"] });
  assert.equal(codeChunk.payload.content.text, codeText);
  assert.equal(codeChunk.payload.token, "object-property-token-value");

  const thought = normalizeSessionUpdate({
    sessionUpdate: "agent_thought_chunk",
    content: { type: "text", text: "thinking" }
  });
  assert.equal(thought.type, "agent_thought_chunk");
  assert.equal(thought.payload.content.text, "thinking");

  const toolCall = normalizeSessionUpdate({
    sessionUpdate: "tool_call",
    toolCallId: "call-1",
    kind: "read",
    status: "pending",
    title: "Read workspace file",
    locations: [{ path: "/tmp/workspace/a.txt", line: 3 }, { path: "/tmp/workspace/b.txt" }],
    rawInput: { secret: "ignored" }
  });
  assert.equal(toolCall.type, "tool_call");
  assert.equal(toolCall.unknown, false);
  assert.deepEqual(toolCall.payload, {
    toolCallId: "call-1",
    kind: "read",
    status: "pending",
    title: "Read workspace file",
    locations: [{ path: "/tmp/workspace/a.txt", line: 3 }, { path: "/tmp/workspace/b.txt" }]
  });

  const toolUpdateRaw = {
    sessionUpdate: "tool_call_update",
    toolCallId: "call-1",
    status: "failed",
    rawOutput: "command output token=" + "fakeTokenValue"
  };
  const toolUpdate = normalizeSessionUpdate(toolUpdateRaw);
  assert.equal(toolUpdate.type, "tool_call_update");
  assert.equal(toolUpdate.payload.status, "failed");
  assert.equal(toolUpdate.payload.output_summary, toolUpdateRaw.rawOutput);

  const plan = normalizeSessionUpdate({ sessionUpdate: "plan", entries: [{ content: "step", status: "pending" }] });
  assert.equal(plan.type, "plan");
  assert.deepEqual(plan.payload, { entries: [{ content: "step", status: "pending" }] });
  const mode = normalizeSessionUpdate({ sessionUpdate: "current_mode_update", currentModeId: "code" });
  assert.equal(mode.type, "current_mode_update");
  assert.equal(mode.payload.currentModeId, "code");
  const commands = normalizeSessionUpdate({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "help" }] });
  assert.equal(commands.type, "available_commands_update");
  assert.deepEqual(commands.payload.availableCommands, [{ name: "help" }]);

  const unknown = normalizeSessionUpdate({ sessionUpdate: "future_unknown_update", value: 42, token: "unknownSecretValue" });
  assert.equal(unknown.type, "unknown_update");
  assert.equal(unknown.unknown, true);
  assert.equal(unknown.payload.sessionUpdate, "future_unknown_update");
  assert.equal(unknown.payload.value, 42);
  assert.equal(unknown.payload.token, "unknownSecretValue");

  const malformed = normalizeSessionUpdate("not-an-object");
  assert.equal(malformed.type, "unknown_update");
  assert.equal(malformed.unknown, true);
  assert.equal(malformed.payload, "not-an-object");

  const badTool = normalizeSessionUpdate({ sessionUpdate: "tool_call", kind: "read" });
  assert.equal(badTool.type, "unknown_update");
  assert.equal(badTool.unknown, true);
  assert.equal(badTool.payload.sessionUpdate, "tool_call");
});

test("transport sync result hooks run in line order before following notifications", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const order = [];
  const transport = new JsonRpcTransport({
    input,
    output,
    onNotification: (method, params) => {
      order.push(["notification", method, params?.sessionId ?? null]);
    }
  });
  const line = (message) => JSON.stringify(message) + "\n";
  const updateLine = (sessionId) => line({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId, update: { sessionUpdate: "notice" } }
  });

  const first = transport.request("session/new", {}, {
    onSyncResult: (outcome) => order.push(["hook", outcome.ok, outcome.result?.sessionId ?? null])
  });
  input.write(line({ jsonrpc: "2.0", id: 1, result: { sessionId: "s-1" } }) + updateLine("s-1"));
  await first;
  assert.deepEqual(order, [
    ["hook", true, "s-1"],
    ["notification", "session/update", "s-1"]
  ]);

  order.length = 0;
  const second = transport.request("session/prompt", {}, {
    onSyncResult: (outcome) => order.push(["hook", outcome.ok, outcome.error?.code ?? null])
  });
  const secondError = second.catch((error) => error);
  input.write(updateLine("s-1") + line({ jsonrpc: "2.0", id: 2, result: { stopReason: "end_turn" } }));
  await second;
  assert.deepEqual(order, [
    ["notification", "session/update", "s-1"],
    ["hook", true, null]
  ]);

  order.length = 0;
  const third = transport.request("session/prompt", {}, {
    onSyncResult: (outcome) => order.push(["hook", outcome.ok, outcome.error?.code ?? null])
  });
  input.write(
    line({ jsonrpc: "2.0", id: 3, error: { code: -32602, message: "Invalid params" } }) +
    updateLine("s-1")
  );
  const thirdResult = await third.catch((error) => error);
  assert.equal(thirdResult.code, "agent_error");
  assert.deepEqual(order, [
    ["hook", false, -32602],
    ["notification", "session/update", "s-1"]
  ]);
  void secondError;
  transport.close();
});
