// Copyright 2025 Zed Industries, Inc. and contributors (Apache-2.0, third-party/acp-sdk/LICENSE).
// Adapted from agentclientprotocol/typescript-sdk@5c9bcafe3dae0f9671c12ece9d928506e15b02dc
// src/core/{line-buffer,stream-limits,stream}.ts for synchronous Codex JSONL callbacks.
const DEFAULT_MAX_MESSAGE_BYTES = 32 * 1024 * 1024;

class MessageTooLargeError extends Error {
  constructor(maxMessageBytes) {
    super(
      `Incoming Codex line exceeds the configured ${maxMessageBytes} byte limit`,
    );
    this.maxMessageBytes = maxMessageBytes;
    this.name = "MessageTooLargeError";
  }
}

class MessageBuffer {
  #buffer = new Uint8Array(0);
  #length = 0;
  #maxMessageBytes;

  constructor(maxMessageBytes) {
    this.#maxMessageBytes = maxMessageBytes;
  }

  get byteLength() {
    return this.#length;
  }

  get lastByte() {
    return this.#buffer[this.#length - 1];
  }

  #checkAppend(byteLength) {
    if (byteLength > this.#maxMessageBytes - this.#length) {
      this.clear();
      throw new MessageTooLargeError(this.#maxMessageBytes);
    }
  }

  append(bytes) {
    this.#checkAppend(bytes.byteLength);
    const length = this.#length + bytes.byteLength;
    if (length > this.#buffer.byteLength) {
      const capacity = Math.min(
        this.#maxMessageBytes,
        Math.max(length, this.#buffer.byteLength * 2, 1024),
      );
      const buffer = new Uint8Array(capacity);
      buffer.set(this.#buffer.subarray(0, this.#length));
      this.#buffer = buffer;
    }
    this.#buffer.set(bytes, this.#length);
    this.#length = length;
  }

  take() {
    const bytes = this.#buffer.subarray(0, this.#length);
    this.clear();
    return bytes;
  }

  clear() {
    this.#buffer = new Uint8Array(0);
    this.#length = 0;
  }
}

const newline = 0x0a;
const carriageReturn = 0x0d;

export class CodexLines {
  // Allow a trailing CR while waiting for LF in the next chunk.
  #pending = new MessageBuffer(DEFAULT_MAX_MESSAGE_BYTES + 1);
  #decoder = new TextDecoder();
  #onLine;

  constructor(onLine) {
    this.#onLine = onLine;
  }

  write(chunk) {
    let start = 0;
    let newlineIndex = chunk.indexOf(newline);
    while (newlineIndex !== -1) {
      const tail = chunk.subarray(start, newlineIndex);
      this.#checkLine(tail);
      if (this.#pending.byteLength) {
        this.#pending.append(tail);
        this.#emit(this.#pending.take());
      } else {
        this.#emit(tail);
      }
      start = newlineIndex + 1;
      newlineIndex = chunk.indexOf(newline, start);
    }
    if (start < chunk.byteLength) {
      const tail = chunk.subarray(start);
      this.#checkLine(tail);
      this.#pending.append(tail);
    }
  }

  end() {
    if (this.#pending.byteLength) this.#emit(this.#pending.take());
  }

  #emit(line) {
    if (line.at(-1) === carriageReturn) line = line.subarray(0, -1);
    this.#onLine(this.#decoder.decode(line));
  }

  #checkLine(tail) {
    const lastByte = tail.byteLength ? tail.at(-1) : this.#pending.lastByte;
    const byteLength = this.#pending.byteLength + tail.byteLength - (lastByte === carriageReturn ? 1 : 0);
    if (byteLength > DEFAULT_MAX_MESSAGE_BYTES) {
      this.#pending.clear();
      throw new MessageTooLargeError(DEFAULT_MAX_MESSAGE_BYTES);
    }
  }
}
