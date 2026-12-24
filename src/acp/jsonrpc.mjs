import { Buffer } from "node:buffer";
import { ERROR_CODES, createError, isPlainObject } from "../errors.mjs";
import { redactText } from "../log.mjs";
import { AcpError, asAcpError, classifyJsonRpcError } from "./errors.mjs";

export const DEFAULT_MAX_LINE_BYTES = 4 * 1024 * 1024;
export const DEFAULT_REQUEST_TIMEOUT_MS = 30000;

export function validateTransportOptions({
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  maxLineBytes = DEFAULT_MAX_LINE_BYTES
} = {}) {
  if (!Number.isFinite(requestTimeoutMs) || requestTimeoutMs <= 0) {
    throw new TypeError("requestTimeoutMs must be a positive number");
  }
  if (!Number.isInteger(maxLineBytes) || maxLineBytes < 1) {
    throw new TypeError("maxLineBytes must be a positive integer");
  }
  return { requestTimeoutMs, maxLineBytes };
}
const MAX_DIAGNOSTIC_EXCERPT_CHARS = 256;
const MAX_REPORTED_ISSUES = 200;
const MAX_TRACKED_ISSUE_KEYS = 512;

function sanitizeExcerpt(value, secrets) {
  if (value === undefined || value === null) return null;
  let text;
  if (typeof value === "string") {
    text = value;
  } else {
    try {
      text = JSON.stringify(value);
    } catch {
      text = String(value);
    }
  }
  const redacted = redactText(text, secrets).replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  if (redacted.length === 0) return null;
  const chars = Array.from(redacted);
  if (chars.length <= MAX_DIAGNOSTIC_EXCERPT_CHARS) return chars.join("");
  return `${chars.slice(0, MAX_DIAGNOSTIC_EXCERPT_CHARS).join("")}…`;
}

export class JsonRpcTransport {
  constructor({
    input,
    output,
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    maxLineBytes = DEFAULT_MAX_LINE_BYTES,
    secrets = [],
    profileId,
    logger = null,
    onNotification = null,
    onRequest = null,
    onProtocolIssue = null,
    onClose = null
  } = {}) {
    if (!input || typeof input.on !== "function") throw new TypeError("input must be a readable stream");
    if (!output || typeof output.write !== "function") throw new TypeError("output must be a writable stream");
    validateTransportOptions({ requestTimeoutMs, maxLineBytes });
    this._input = input;
    this._output = output;
    this._requestTimeoutMs = requestTimeoutMs;
    this._maxLineBytes = maxLineBytes;
    this._secrets = Array.isArray(secrets) ? [...secrets] : [];
    this._profileId = profileId;
    this._logger = logger;
    this._onNotification = typeof onNotification === "function" ? onNotification : null;
    this._onRequest = typeof onRequest === "function" ? onRequest : null;
    this._onProtocolIssue = typeof onProtocolIssue === "function" ? onProtocolIssue : null;
    this._onClose = typeof onClose === "function" ? onClose : null;
    this._nextId = 1;
    this._pending = new Map();
    this._pendingIncoming = new Map();
    this._buffer = Buffer.alloc(0);
    this._closed = false;
    this._reportedIssueCount = 0;
    this._reportedIssueKeys = new Set();

    this._handleData = (chunk) => this._handleChunk(chunk);
    this._handleEnd = () => this._handleInputEnd();
    this._handleInputError = (error) => {
      const message = error instanceof Error ? error.message : "input stream error";
      this.reportProtocolIssue("stdout_stream_error", message, { onceKey: "stdout_stream_error" });
    };

    input.on("data", this._handleData);
    input.on("end", this._handleEnd);
    input.on("close", this._handleEnd);
    input.on("error", this._handleInputError);
  }

  get closed() {
    return this._closed;
  }

  get pendingCount() {
    return this._pending.size;
  }

  setNotificationHandler(handler) {
    this._onNotification = typeof handler === "function" ? handler : null;
  }

  setRequestHandler(handler) {
    this._onRequest = typeof handler === "function" ? handler : null;
  }

  setProtocolIssueHandler(handler) {
    this._onProtocolIssue = typeof handler === "function" ? handler : null;
  }

  reportProtocolIssue(type, detail, { onceKey = null } = {}) {
    if (this._reportedIssueCount >= MAX_REPORTED_ISSUES) return null;
    if (onceKey !== null) {
      if (this._reportedIssueKeys.has(onceKey)) return null;
      if (this._reportedIssueKeys.size >= MAX_TRACKED_ISSUE_KEYS) return null;
      this._reportedIssueKeys.add(onceKey);
    }
    this._reportedIssueCount += 1;
    const issue = Object.freeze({
      code: ERROR_CODES.PROTOCOL_ERROR,
      type: typeof type === "string" && type.length > 0 ? type.slice(0, 64) : "protocol_issue",
      detail: sanitizeExcerpt(detail, this._secrets)
    });
    if (this._onProtocolIssue) {
      try {
        this._onProtocolIssue(issue);
      } catch {
        // Diagnostics must never interrupt protocol processing.
      }
    }
    if (this._logger && typeof this._logger.warn === "function") {
      const fields = { error_code: ERROR_CODES.PROTOCOL_ERROR, count: 1 };
      if (typeof this._profileId === "string") fields.profile_id = this._profileId;
      this._logger.warn("acp_protocol_issue", fields);
    }
    return issue;
  }

  _closedError(phase, method, details = {}) {
    return new AcpError(createError(
      ERROR_CODES.PROCESS_EXITED,
      "ACP connection is closed.",
      {
        retryable: false,
        details: { phase, method, reason: "connection_closed", ...details }
      }
    ));
  }

  _writeFrame(message) {
    if (this._closed || this._output.destroyed || this._output.writableEnded) {
      throw new AcpError(createError(
        ERROR_CODES.PROCESS_EXITED,
        "Cannot write to the external agent because the connection is closed.",
        { retryable: false, details: { reason: "connection_closed" } }
      ));
    }
    let frame;
    try {
      frame = `${JSON.stringify(message)}\n`;
    } catch {
      throw new AcpError(createError(
        ERROR_CODES.PROTOCOL_ERROR,
        "Failed to serialize an ACP protocol message.",
        { retryable: false, details: { reason: "serialize_failed" } }
      ));
    }
    try {
      this._output.write(frame);
    } catch {
      throw new AcpError(createError(
        ERROR_CODES.PROCESS_EXITED,
        "Failed to write to the external agent process stdin.",
        { retryable: false, details: { reason: "write_failed" } }
      ));
    }
  }

  async _writeFrameAsync(message, beforeWrite, checkDeadline, phase = null) {
    if (this._closed || this._output.destroyed || this._output.writableEnded) {
      throw this._closedError(phase, message.method);
    }
    let frame;
    try {
      frame = JSON.stringify(message) + "\n";
    } catch {
      throw new AcpError(createError(ERROR_CODES.PROTOCOL_ERROR,
        "Failed to serialize an ACP protocol message.",
        { retryable: false, details: { reason: "serialize_failed" } }));
    }
    checkDeadline();
    if (typeof beforeWrite === "function") {
      const ready = beforeWrite({ requestId: message.id, method: message.method });
      if (ready?.then) await ready;
      checkDeadline();
      if (this._closed || this._output.destroyed || this._output.writableEnded) {
        throw this._closedError(phase, message.method);
      }
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error, writeThrew = false) => {
        if (settled) return;
        settled = true;
        if (error) {
          reject(new AcpError(createError(
            ERROR_CODES.PROCESS_EXITED,
            "Failed to write to the external agent process stdin.",
            {
              retryable: false,
              details: {
                reason: "write_failed",
                ...(writeThrew ? { write_threw: true } : {}),
                cause: typeof error?.code === "string" ? error.code : null
              }
            }
          )));
          return;
        }
        resolve();
      };
      try {
        this._output.write(frame, (error) => finish(error ?? null));
      } catch (error) {
        finish(error, true);
      }
    });
  }

  async startRequest(method, params, { timeoutMs = this._requestTimeoutMs, phase = null, beforeWrite = null, deadlineAt = null, onSyncResult = null } = {}) {
    if (this._closed) throw this._closedError(phase, method);
    if (typeof method !== "string" || method.length === 0) {
      throw new AcpError(createError(
        ERROR_CODES.INTERNAL_ERROR,
        "ACP request method must be a non-empty string.",
        { retryable: false, details: { phase } }
      ));
    }
    const noTimeout = timeoutMs === null || timeoutMs === 0 || timeoutMs === Infinity;
    const timeout = noTimeout ? null : (Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : this._requestTimeoutMs);
    const id = this._nextId;
    this._nextId += 1;
    let resolveResponse;
    let rejectResponse;
    const response = new Promise((resolve, reject) => {
      resolveResponse = resolve;
      rejectResponse = reject;
    });
    // The caller attaches its handlers after startRequest resolves; keep an early rejection handled.
    response.catch(() => {});
    const pending = {
      method,
      phase,
      resolve: resolveResponse,
      reject: rejectResponse,
      timer: null,
      onSyncResult: typeof onSyncResult === "function" ? onSyncResult : null
    };
    if (timeout !== null) {
      pending.timer = setTimeout(() => {
        if (!this._pending.has(id)) return;
        this._pending.delete(id);
        rejectResponse(new AcpError(createError(
          ERROR_CODES.REQUEST_TIMEOUT,
          `ACP request ${method} timed out after ${timeout} ms.`,
          {
            retryable: false,
            details: { phase, method, timeout_ms: timeout, request_id: id }
          }
        )));
      }, timeout);
    }
    this._pending.set(id, pending);
    const message = { jsonrpc: "2.0", id, method };
    if (params !== undefined) message.params = params;
    const deadlineBeforeWriteError = () => new AcpError(createError(
      ERROR_CODES.REQUEST_TIMEOUT,
      `ACP request ${method} exceeded its dispatch deadline before writing the request frame.`,
      {
        retryable: false,
        details: {
          phase,
          method,
          reason: "deadline_before_write",
          timeout_ms: timeout,
          request_id: id
        }
      }
    ));
    try {
      await this._writeFrameAsync(message, beforeWrite, () => {
        if (Number.isFinite(deadlineAt) && Date.now() >= deadlineAt) throw deadlineBeforeWriteError();
      }, phase);
    } catch (error) {
      if (pending.timer !== null) clearTimeout(pending.timer);
      this._pending.delete(id);
      throw asAcpError(error);
    }
    return { requestId: id, response };
  }

  _writeResult(id, result) {
    try {
      this._writeFrame({ jsonrpc: "2.0", id, result });
      return true;
    } catch {
      return false;
    }
  }

  _writeError(id, code, message, data) {
    const error = { code, message };
    if (data !== undefined) error.data = data;
    try {
      this._writeFrame({ jsonrpc: "2.0", id, error });
      return true;
    } catch {
      return false;
    }
  }

  request(method, params, { timeoutMs = this._requestTimeoutMs, phase = null, onSyncResult = null } = {}) {
    return new Promise((resolve, reject) => {
      if (this._closed) {
        reject(this._closedError(phase, method));
        return;
      }
      if (typeof method !== "string" || method.length === 0) {
        reject(new AcpError(createError(
          ERROR_CODES.INTERNAL_ERROR,
          "ACP request method must be a non-empty string.",
          { retryable: false, details: { phase } }
        )));
        return;
      }
      const noTimeout = timeoutMs === null || timeoutMs === 0 || timeoutMs === Infinity;
      const timeout = noTimeout ? null : (Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : this._requestTimeoutMs);
      const id = this._nextId;
      this._nextId += 1;
      const pending = {
        method,
        phase,
        resolve,
        reject,
        timer: null,
        onSyncResult: typeof onSyncResult === "function" ? onSyncResult : null
      };
      if (timeout !== null) {
        pending.timer = setTimeout(() => {
          if (!this._pending.has(id)) return;
          this._pending.delete(id);
          reject(new AcpError(createError(
            ERROR_CODES.REQUEST_TIMEOUT,
            `ACP request ${method} timed out after ${timeout} ms.`,
            {
              retryable: false,
              details: { phase, method, timeout_ms: timeout, request_id: id }
            }
          )));
        }, timeout);
      }
      this._pending.set(id, pending);
      const message = { jsonrpc: "2.0", id, method };
      if (params !== undefined) message.params = params;
      try {
        this._writeFrame(message);
      } catch (error) {
        if (pending.timer !== null) clearTimeout(pending.timer);
        this._pending.delete(id);
        reject(asAcpError(error));
      }
    });
  }

  notify(method, params) {
    if (typeof method !== "string" || method.length === 0) {
      throw new AcpError(createError(
        ERROR_CODES.INTERNAL_ERROR,
        "ACP notification method must be a non-empty string.",
        { retryable: false, details: {} }
      ));
    }
    const message = { jsonrpc: "2.0", method };
    if (params !== undefined) message.params = params;
    this._writeFrame(message);
  }

  respondResult(id, result) {
    if (this._closed) throw this._closedError(null, null);
    if (!this._pendingIncoming.has(id)) {
      throw new AcpError(createError(
        ERROR_CODES.PROTOCOL_ERROR,
        "No pending external-agent request matches this response id.",
        { retryable: false, details: { reason: "unknown_request_id" } }
      ));
    }
    this._pendingIncoming.delete(id);
    this._writeFrame({ jsonrpc: "2.0", id, result });
  }

  respondError(id, code, message, data) {
    if (this._closed) throw this._closedError(null, null);
    if (!this._pendingIncoming.has(id)) {
      throw new AcpError(createError(
        ERROR_CODES.PROTOCOL_ERROR,
        "No pending external-agent request matches this response id.",
        { retryable: false, details: { reason: "unknown_request_id" } }
      ));
    }
    this._pendingIncoming.delete(id);
    const error = { code, message };
    if (data !== undefined) error.data = data;
    this._writeFrame({ jsonrpc: "2.0", id, error });
  }

  _rejectPending(baseError) {
    const pendingEntries = [...this._pending.entries()];
    this._pending.clear();
    for (const [id, pending] of pendingEntries) {
      if (pending.timer !== null) clearTimeout(pending.timer);
      const details = {
        ...(isPlainObject(baseError.details) ? baseError.details : {}),
        phase: pending.phase ?? baseError.details?.phase ?? null,
        method: pending.method,
        request_id: id
      };
      pending.reject(new AcpError(createError(
        baseError.code,
        baseError.message,
        { retryable: baseError.retryable, details }
      )));
    }
  }

  close(errorLike = null) {
    if (this._closed) return;
    this._closed = true;
    this._input.off("data", this._handleData);
    this._input.off("end", this._handleEnd);
    this._input.off("close", this._handleEnd);
    this._input.off("error", this._handleInputError);
    this._buffer = Buffer.alloc(0);
    this._pendingIncoming.clear();
    const error = errorLike
      ? asAcpError(errorLike)
      : new AcpError(createError(
        ERROR_CODES.PROCESS_EXITED,
        "ACP connection is closed.",
        { retryable: false, details: { reason: "connection_closed" } }
      ));
    this._rejectPending(error);
  }

  _handleInputEnd() {
    if (this._closed) return;
    const error = new AcpError(createError(
      ERROR_CODES.PROCESS_EXITED,
      "External agent closed its stdout stream.",
      { retryable: false, details: { phase: "stdout", reason: "stdout_closed" } }
    ));
    this.close(error);
    if (this._onClose) {
      try {
        Promise.resolve(this._onClose(error)).catch(() => {});
      } catch {
        // The owner handles teardown; callback errors stay local.
      }
    }
  }

  _handleChunk(chunk) {
    if (this._closed) return;
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
    this._buffer = this._buffer.length === 0 ? buffer : Buffer.concat([this._buffer, buffer]);
    let newlineIndex = this._buffer.indexOf(0x0a);
    while (newlineIndex !== -1) {
      const lineBytes = this._buffer.subarray(0, newlineIndex);
      this._buffer = this._buffer.subarray(newlineIndex + 1);
      if (lineBytes.length > this._maxLineBytes) {
        this._handleOversizedLine();
        return;
      }
      let line = lineBytes.toString("utf8");
      if (line.endsWith("\r")) line = line.slice(0, -1);
      this._handleLine(line);
      if (this._closed) return;
      newlineIndex = this._buffer.indexOf(0x0a);
    }
    if (this._buffer.length > this._maxLineBytes) {
      this._handleOversizedLine();
    }
  }

  _handleOversizedLine() {
    const error = new AcpError(createError(
      ERROR_CODES.PROTOCOL_ERROR,
      "External agent wrote a protocol line that exceeds the configured byte limit.",
      {
        retryable: false,
        details: { phase: "stdout", reason: "line_too_long", max_line_bytes: this._maxLineBytes }
      }
    ));
    this.reportProtocolIssue("line_too_long", String(this._maxLineBytes));
    this.close(error);
    if (this._onClose) {
      try {
        Promise.resolve(this._onClose(error)).catch(() => {});
      } catch {
        // See _handleInputEnd.
      }
    }
  }

  _invokeSyncResult(pending, outcome) {
    if (!pending || typeof pending.onSyncResult !== "function") return;
    try {
      pending.onSyncResult(outcome.ok === true
        ? Object.freeze({ ok: true, result: outcome.result })
        : Object.freeze({ ok: false, error: outcome.error }));
    } catch (error) {
      this.reportProtocolIssue("sync_result_hook_error", error instanceof Error ? error.message : String(error));
    }
  }

  _handleLine(line) {
    if (typeof line !== "string" || line.trim() === "") return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      this.reportProtocolIssue("invalid_json", line);
      return;
    }
    if (!isPlainObject(message) || message.jsonrpc !== "2.0") {
      this.reportProtocolIssue("invalid_message", line);
      return;
    }
    const hasMethod = typeof message.method === "string" && message.method.length > 0;
    const hasId = Object.prototype.hasOwnProperty.call(message, "id") && message.id !== null;
    const id = message.id;

    if (hasMethod && hasId) {
      if (typeof id !== "string" && typeof id !== "number") {
        this._writeError(null, -32600, "Invalid Request");
        this.reportProtocolIssue("invalid_request_id", String(id), { onceKey: "invalid_request_id" });
        return;
      }
      void this._handleIncomingRequest(id, message.method, message.params);
      return;
    }

    if (hasMethod) {
      this._handleNotification(message.method, message.params);
      return;
    }

    const hasResult = Object.prototype.hasOwnProperty.call(message, "result");
    const hasError = Object.prototype.hasOwnProperty.call(message, "error");
    if (hasId && (hasResult || hasError)) {
      const pending = this._pending.get(id);
      if (!pending) {
        this.reportProtocolIssue("unexpected_response", `id=${String(id)}`, { onceKey: `unexpected_response:${typeof id}:${String(id)}` });
        return;
      }
      if (pending.timer !== null) clearTimeout(pending.timer);
      this._pending.delete(id);
      if (hasError) {
        this._invokeSyncResult(pending, { ok: false, error: message.error });
        const structured = classifyJsonRpcError(message.error, {
          phase: pending.phase,
          method: pending.method,
          secrets: this._secrets
        });
        pending.reject(asAcpError(structured));
      } else {
        this._invokeSyncResult(pending, { ok: true, result: message.result });
        pending.resolve(message.result);
      }
      return;
    }

    this.reportProtocolIssue("invalid_message", line);
  }

  _handleNotification(method, params) {
    if (!this._onNotification) {
      this.reportProtocolIssue("unknown_notification", method, { onceKey: `unknown_notification:${method}` });
      return;
    }
    try {
      const result = this._onNotification(method, params);
      if (result && typeof result.then === "function") {
        result.catch((error) => {
          this.reportProtocolIssue("notification_handler_error", error instanceof Error ? error.message : String(error));
        });
      }
    } catch (error) {
      this.reportProtocolIssue("notification_handler_error", error instanceof Error ? error.message : String(error));
    }
  }

  async _handleIncomingRequest(id, method, params) {
    if (!this._onRequest) {
      this._writeError(id, -32601, `Method not found: ${String(method).slice(0, 128)}`);
      this.reportProtocolIssue("unsupported_request", method, { onceKey: `unsupported_request:${method}` });
      return;
    }
    if (this._pendingIncoming.has(id)) {
      this.reportProtocolIssue(
        "duplicate_request_id",
        `id=${String(id)}`,
        { onceKey: `duplicate_request_id:${typeof id}:${String(id)}` }
      );
      this._writeError(id, -32600, "Invalid Request: duplicate in-flight request id");
      return;
    }
    const token = Symbol("pendingIncomingRequest");
    this._pendingIncoming.set(id, token);
    let deferred = false;
    try {
      const context = Object.freeze({
        requestId: id,
        respondResult: (result) => this.respondResult(id, result),
        respondError: (code, message, data) => this.respondError(id, code, message, data)
      });
      const response = await this._onRequest(method, params, context);
      if (this._pendingIncoming.get(id) !== token) {
        // The handler already responded through the context, or the transport closed.
        return;
      }
      if (response && response.deferred === true) {
        deferred = true;
        return;
      }
      this._pendingIncoming.delete(id);
      if (response && isPlainObject(response.error) && Number.isInteger(response.error.code)) {
        const errorMessage = typeof response.error.message === "string" && response.error.message.length > 0
          ? response.error.message
          : "Request failed";
        this._writeError(id, response.error.code, errorMessage, response.error.data);
      } else if (response && Object.prototype.hasOwnProperty.call(response, "result")) {
        this._writeResult(id, response.result);
      } else {
        this._writeError(id, -32601, `Method not found: ${String(method).slice(0, 128)}`);
      }
    } catch (error) {
      this.reportProtocolIssue("request_handler_error", error instanceof Error ? error.message : String(error));
      if (this._pendingIncoming.get(id) === token) {
        this._pendingIncoming.delete(id);
        this._writeError(id, -32603, "Internal error");
      }
    } finally {
      if (!deferred && this._pendingIncoming.get(id) === token) this._pendingIncoming.delete(id);
    }
  }
}
