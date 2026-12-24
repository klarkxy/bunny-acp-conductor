/* Adapted from sindresorhus/p-memoize @ 2822ff68ddecfef0abbddb8b52295f6d2f012fa4
MIT License

Copyright (c) Sindre Sorhus <sindresorhus@gmail.com> (https://sindresorhus.com)

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
*/
import assert from "node:assert/strict";
import test from "node:test";
import { DispatchReservations, dispatchIdentity } from "../src/conductor/reservation.mjs";

const request = { key: "same", fingerprint: "one" };

test("synchronous re-entry and concurrent requests share a single admission", async () => {
  const reservations = new DispatchReservations();
  let calls = 0, nested;
  const submit = () => reservations.reserve(request, () => {
    calls++;
    nested = submit();
    return calls;
  });
  const promises = [submit(), submit(), submit()];
  assert.equal(new Set(promises).size, 1);
  assert.deepEqual(await Promise.all(promises), [1, 1, 1]);
  assert.equal(nested, promises[0]);
  assert.equal(calls, 1);
});

test("a cleared admission cannot evict or overwrite a replacement", async () => {
  const reservations = new DispatchReservations();
  let finish;
  const old = reservations.reserve(request, accept => new Promise(resolve => {
    finish = () => { accept(1); resolve(1); };
  }));
  await Promise.resolve();
  reservations.clear(new Error("closed"));
  const current = reservations.reserve(request, () => new Promise(() => {}));
  finish();
  await assert.rejects(old, /closed/);
  assert.equal(reservations.reserve(request, assert.fail), current);
  reservations.clear(new Error("closed"));
  await assert.rejects(current, /closed/);
});

test("a failure after acceptance keeps the original identity", async () => {
  const reservations = new DispatchReservations();
  const identity = { taskId: "a", turnId: "b" };
  await assert.rejects(reservations.reserve(request, accept => {
    accept(identity);
    throw new Error("delivery unknown");
  }), /delivery unknown/);
  assert.equal(await reservations.reserve(request, assert.fail), identity);
});

test("dispatch identity normalizes missing create IDs and object order, preserving business options", () => {
  const metadata = { idempotency_key: "k" };
  const request = { command: "agent", args: ["a", "b"], prompt: "p", metadata,
    mcp_servers: [{ name: "m", env: { a: "1", b: "2" } }] };
  const identity = dispatchIdentity(request);
  assert.deepEqual(dispatchIdentity({ ...request, wait_ms: 0, max_chars: 5,
    metadata: { ...metadata, bunny_task_id: null, bunny_item_id: null },
    mcp_servers: [{ env: { b: "2", a: "1" }, name: "m" }] }), identity);
  for (const change of [{ args: ["b", "a"] }, { cwd: "/x" }, { model: null }, { mode: "m" },
    { permission_mode: "readonly" }, { driver: "codex" }, { resume_session_id: "s" },
    { command: "other" }, { mcp_servers: [] }, { prompt: "q" }]) {
    assert.notEqual(dispatchIdentity({ ...request, ...change }).fingerprint, identity.fingerprint);
  }
  const follow = { task_id: "t", metadata, prompt: "p" };
  const clear = { ...follow, metadata: { ...metadata, bunny_task_id: null } };
  assert.equal(dispatchIdentity(follow).key, dispatchIdentity(clear).key);
  assert.notEqual(dispatchIdentity(follow).fingerprint, dispatchIdentity(clear).fingerprint);
  assert.notEqual(dispatchIdentity(follow).key, identity.key);
});
