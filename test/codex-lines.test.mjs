// Copyright 2025 Zed Industries, Inc. and contributors (Apache-2.0, third-party/acp-sdk/LICENSE).
// Adapted from agentclientprotocol/typescript-sdk@5c9bcafe3dae0f9671c12ece9d928506e15b02dc
// src/core/stream.test.ts using node:test and raw line callbacks.
import test from "node:test";
import assert from "node:assert/strict";
import { CodexLines } from "../src/drivers/codex-lines.mjs";

for (const [message, ending] of [
  [{ jsonrpc: "2.0", id: 1, method: "test", params: { text: "héllo wörld" } }, "\n"],
  [{ jsonrpc: "2.0", id: 1, method: "tëst" }, ""]
]) {
  test("handles split UTF-8 " + (ending ? "with" : "without") + " a trailing newline", () => {
    const lines = [];
    const reader = new CodexLines(line => lines.push(line));
    const bytes = new TextEncoder().encode(JSON.stringify(message) + ending);
    const offset = bytes.indexOf(0xc3);
    assert.ok(offset > 0);
    reader.write(bytes.slice(0, offset + 1));
    reader.write(bytes.slice(offset + 1));
    assert.equal(lines.length, ending ? 1 : 0);
    reader.end();
    assert.deepEqual(lines, [JSON.stringify(message)]);
  });
}

test("flushes an unterminated final message once", () => {
  const lines = [];
  const reader = new CodexLines(line => lines.push(line));
  const message = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "unterminated" });
  reader.write(Buffer.from(message));
  reader.end();
  reader.end();
  assert.deepEqual(lines, [message]);
});

test("excludes split CRLF from the byte limit and preserves subsequent lines", () => {
  const lengths = [];
  const reader = new CodexLines(line => lengths.push(line.length));
  reader.write(Buffer.alloc(32 * 1024 * 1024, 97));
  reader.write(Buffer.from("\r"));
  reader.write(Buffer.from("\nabc\nlast\r"));
  reader.end();
  assert.deepEqual(lengths, [32 * 1024 * 1024, 3, 4]);
});

test("rejects oversized lines before flush and discards pending bytes", () => {
  const reader = new CodexLines(() => assert.fail("unexpected line"));
  const bytes = Buffer.alloc(32 * 1024 * 1024 + 2, 97);
  reader.write(bytes.subarray(0, -3));
  assert.throws(() => reader.write(Buffer.from("é")), { name: "MessageTooLargeError" });
  bytes[bytes.length - 1] = 10;
  assert.throws(() => reader.write(bytes), { name: "MessageTooLargeError" });
  reader.end();
});
