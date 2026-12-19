import test from "node:test";
import assert from "node:assert/strict";
import {
  flattenPromptBlocksToText,
  normalizePromptBlocks,
  normalizePrompt
} from "../src/conductor/prompt.mjs";

test("normalizePromptBlocks accepts strings and trims only for emptiness validation", () => {
  assert.deepEqual(normalizePromptBlocks("hello world"), [
    { type: "text", text: "hello world" }
  ]);
  assert.deepEqual(normalizePromptBlocks("  padded  "), [
    { type: "text", text: "  padded  " }
  ]);
  assert.throws(() => normalizePromptBlocks("   "), (error) => error.code === "invalid_params");
  assert.throws(() => normalizePromptBlocks(""), (error) => error.code === "invalid_params");
});

test("normalizePromptBlocks validates text, resource_link and capability-gated image/resource blocks", () => {
  const textBlocks = normalizePromptBlocks([{ type: "text", text: "plain" }]);
  assert.deepEqual(textBlocks, [{ type: "text", text: "plain" }]);

  const link = normalizePromptBlocks([
    { type: "text", text: "see" },
    { type: "resource_link", uri: "file:///tmp/a.txt", name: "a.txt", title: "A", mimeType: "text/plain", size: 12 }
  ]);
  assert.deepEqual(link, [
    { type: "text", text: "see" },
    { type: "resource_link", uri: "file:///tmp/a.txt", name: "a.txt", title: "A", mimeType: "text/plain", size: 12 }
  ]);

  const image = { type: "image", mimeType: "image/png", data: "aGVsbG8=" };
  assert.throws(
    () => normalizePromptBlocks([image]),
    (error) => {
      assert.equal(error.code, "unsupported_prompt_block");
      assert.equal(error.retryable, false);
      assert.match(error.message, /promptCapabilities\.image/);
      assert.equal(error.details.capability_declared, false);
      return true;
    }
  );
  assert.deepEqual(normalizePromptBlocks([image], { image: true }), [image]);
  assert.throws(
    () => normalizePromptBlocks([{ type: "image", mimeType: "image/png" }], { image: true }),
    (error) => error.code === "unsupported_prompt_block" && error.details.field === "data_or_uri"
  );
  assert.throws(
    () => normalizePromptBlocks([{ type: "image", uri: "https://example.invalid/x.png" }], { image: true }),
    (error) => error.code === "unsupported_prompt_block" && error.details.field === "mimeType"
  );

  const resource = {
    type: "resource",
    resource: { uri: "file:///tmp/doc.md", mimeType: "text/markdown", text: "# doc" }
  };
  assert.throws(
    () => normalizePromptBlocks([resource]),
    (error) => {
      assert.equal(error.code, "unsupported_prompt_block");
      assert.match(error.message, /promptCapabilities\.embeddedContext/);
      return true;
    }
  );
  assert.deepEqual(normalizePromptBlocks([resource], { embeddedContext: true }), [resource]);
  assert.throws(
    () => normalizePromptBlocks([{ type: "resource", resource: {} }], { embeddedContext: true }),
    (error) => error.code === "unsupported_prompt_block"
  );
  assert.throws(
    () => normalizePromptBlocks([{ type: "audio", data: "abc" }]),
    (error) => error.code === "unsupported_prompt_block"
  );
  assert.throws(
    () => normalizePromptBlocks([]),
    (error) => error.code === "invalid_params"
  );
});

test("flattenPromptBlocksToText joins text in order, formats resource links and rejects binary blocks", () => {
  const blocks = normalizePromptBlocks([
    { type: "text", text: "first" },
    { type: "resource_link", uri: "file:///tmp/plain.txt", name: "plain.txt" },
    { type: "resource_link", uri: "file:///tmp/unnamed.txt" },
    { type: "text", text: "last" }
  ]);
  assert.equal(
    flattenPromptBlocksToText(blocks),
    "first\n[Resource: plain.txt] (file:///tmp/plain.txt)\n[Resource: file:///tmp/unnamed.txt] (file:///tmp/unnamed.txt)\nlast"
  );
  assert.throws(
    () => flattenPromptBlocksToText([{ type: "image", mimeType: "image/png", data: "abc" }]),
    (error) => error.code === "unsupported_prompt_block" && error.details.type === "image"
  );
  assert.throws(
    () => flattenPromptBlocksToText([{ type: "resource", resource: { uri: "file:///tmp/a" } }]),
    (error) => error.code === "unsupported_prompt_block" && error.details.type === "resource"
  );
});

test("legacy normalizePrompt remains text-only for existing runtime callers", () => {
  assert.deepEqual(normalizePrompt([{ type: "text", text: "legacy" }]), [
    { type: "text", text: "legacy" }
  ]);
  assert.throws(
    () => normalizePrompt([{ type: "image", mimeType: "image/png", data: "abc" }]),
    (error) => error.code === "unsupported_content_block"
  );
});
