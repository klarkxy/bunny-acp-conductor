/* Adapted from sindresorhus/p-memoize @ 2822ff68ddecfef0abbddb8b52295f6d2f012fa4
MIT License

Copyright (c) Sindre Sorhus <sindresorhus@gmail.com> (https://sindresorhus.com)

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
*/
import { createHash } from "node:crypto";

function sortedObject(_, value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
}

export function dispatchIdentity(args) {
  const { wait_ms, max_chars, metadata, ...request } = args;
  const { bunny_item_id = null, bunny_task_id = null, idempotency_key } = metadata;
  const key = args.task_id === undefined
    ? ["create", bunny_item_id, bunny_task_id, idempotency_key]
    : ["follow", args.task_id, idempotency_key];
  if (args.task_id !== undefined) {
    for (const field of ["bunny_item_id", "bunny_task_id"]) {
      if (Object.hasOwn(metadata, field)) request[field] = metadata[field];
    }
  }
  return {
    key: JSON.stringify(key),
    fingerprint: createHash("sha256").update(JSON.stringify(request, sortedObject)).digest("hex")
  };
}

export class DispatchReservations {
  #entries = new Map();

  reserve({ key, fingerprint }, start, conflict) {
    const previous = this.#entries.get(key);
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw conflict();
      return previous.promise;
    }
    const entry = { fingerprint };
    const cancelled = new Promise((_, reject) => { entry.cancel = reject; });
    const operation = Promise.resolve().then(() => start(identity => {
      if (this.#entries.get(key) === entry) {
        this.#entries.set(key, { fingerprint, promise: Promise.resolve(identity) });
      }
    }));
    entry.promise = Promise.race([operation, cancelled]).finally(() => {
      if (this.#entries.get(key)?.promise === entry.promise) this.#entries.delete(key);
    });
    this.#entries.set(key, entry);
    return entry.promise;
  }

  clear(error) {
    for (const entry of this.#entries.values()) entry.cancel?.(error);
    this.#entries.clear();
  }
}
