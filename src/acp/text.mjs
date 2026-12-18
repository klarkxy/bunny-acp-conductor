import { Buffer } from "node:buffer";

export function truncateTextBytes(text, maxBytes) {
  if (typeof text !== "string" || maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let bytes = 0;
  let result = "";
  for (const char of text) {
    const charBytes = Buffer.byteLength(char, "utf8");
    if (bytes + charBytes > maxBytes) break;
    result += char;
    bytes += charBytes;
  }
  return result;
}

export class ByteTailBuffer {
  constructor(maxBytes) {
    if (!Number.isInteger(maxBytes) || maxBytes < 1) {
      throw new TypeError("maxBytes must be a positive integer");
    }
    this.maxBytes = maxBytes;
    this.totalBytes = 0;
    this.truncated = false;
    this._chunks = [];
    this._bytes = 0;
  }

  push(chunk) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
    if (buffer.length === 0) return;
    this.totalBytes += buffer.length;
    this._chunks.push(buffer);
    this._bytes += buffer.length;
    while (this._bytes > this.maxBytes && this._chunks.length > 0) {
      const excess = this._bytes - this.maxBytes;
      const first = this._chunks[0];
      if (first.length <= excess) {
        this._chunks.shift();
        this._bytes -= first.length;
      } else {
        this._chunks[0] = first.subarray(excess);
        this._bytes -= excess;
      }
      this.truncated = true;
    }
  }

  get retainedBytes() {
    return this._bytes;
  }

  toString() {
    if (this._bytes === 0) return "";
    const combined = Buffer.concat(this._chunks, this._bytes);
    let start = 0;
    while (start < combined.length && (combined[start] & 0xc0) === 0x80) start += 1;
    return combined.subarray(start).toString("utf8");
  }
}
