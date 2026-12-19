import { ERROR_CODES, createError, isPlainObject } from "../errors.mjs";
import { AcpError, asAcpError } from "./errors.mjs";
import { AcpConnection } from "./connection.mjs";
import {
  ACP_PROTOCOL_VERSION,
  CLIENT_CAPABILITIES,
  CLIENT_INFO,
  buildInitializeParams,
  parseInitializeResult,
  supportsLoadSession,
  supportsSessionResume
} from "./protocol.mjs";
import { AcpSession } from "./sessions.mjs";

const MAX_SESSION_ID_CHARS = 1024;

function protocolError(message, details = {}) {
  return new AcpError(createError(ERROR_CODES.PROTOCOL_ERROR, message, {
    retryable: false,
    details
  }));
}

function invalidParams(message, details = {}) {
  return new AcpError(createError(ERROR_CODES.INVALID_PARAMS, message, {
    retryable: false,
    details
  }));
}

function validateSessionIdValue(sessionId) {
  if (typeof sessionId !== "string" || sessionId.length === 0 || sessionId.length > MAX_SESSION_ID_CHARS) {
    throw invalidParams("sessionId must be a non-empty string of at most 1024 characters.", {
      reason: "invalid_session_id"
    });
  }
  return sessionId;
}

export class AcpV1Adapter {
  constructor(connection, {
    clientInfo = CLIENT_INFO,
    clientCapabilities = CLIENT_CAPABILITIES,
    initializeTimeoutMs,
    sessionSetupTimeoutMs,
    onAgentRequest = null,
    onSessionUpdate = null,
    onSessionCancel = null,
    onCancelRequest = null
  } = {}) {
    if (!(connection instanceof AcpConnection)) {
      throw new TypeError("AcpV1Adapter requires an AcpConnection instance");
    }
    this._connection = connection;
    this._clientInfo = { ...clientInfo };
    this._clientCapabilities = { ...clientCapabilities };
    this._initializeTimeoutMs = initializeTimeoutMs;
    this._sessionSetupTimeoutMs = sessionSetupTimeoutMs;
    this._onAgentRequest = typeof onAgentRequest === "function" ? onAgentRequest : null;
    this._onSessionUpdate = typeof onSessionUpdate === "function" ? onSessionUpdate : null;
    this._onSessionCancel = typeof onSessionCancel === "function" ? onSessionCancel : null;
    this._onCancelRequest = typeof onCancelRequest === "function" ? onCancelRequest : null;
    this._negotiated = null;
    this._sessions = new Map();

    connection.setNotificationHandler((method, params) => this._handleNotification(method, params));
    connection.setRequestHandler((method, params, context) => this._handleAgentRequest(method, params, context));
  }

  get connection() {
    return this._connection;
  }

  get negotiated() {
    return this._negotiated;
  }

  get capabilities() {
    return this._negotiated?.agentCapabilities ?? null;
  }

  get agentInfo() {
    return this._negotiated?.agentInfo ?? null;
  }

  get authMethods() {
    return this._negotiated?.authMethods ?? [];
  }

  get protocolVersion() {
    return this._negotiated?.protocolVersion ?? null;
  }

  async initialize() {
    if (this._negotiated) return this._negotiated;
    let raw;
    try {
      raw = await this._connection.request(
        "initialize",
        buildInitializeParams({
          clientInfo: this._clientInfo,
          clientCapabilities: this._clientCapabilities
        }),
        {
          phase: "initialize",
          ...(this._initializeTimeoutMs !== undefined ? { timeoutMs: this._initializeTimeoutMs } : {})
        }
      );
    } catch (error) {
      const acpError = asAcpError(error);
      await this._abortHandshake();
      throw acpError;
    }
    const parsed = parseInitializeResult(raw);
    if (!parsed.ok) {
      const acpError = asAcpError(parsed.error);
      await this._abortHandshake();
      throw acpError;
    }
    this._negotiated = parsed.value;
    return this._negotiated;
  }

  async _abortHandshake() {
    try {
      await this._connection.close({ gracefulMs: 0, killTimeoutMs: 500 });
    } catch {
      // The handshake error itself is reported to the caller.
    }
  }

  _requireInitialized() {
    if (!this._negotiated) {
      throw protocolError("ACP initialize must complete before session methods can be called.", {
        reason: "not_initialized"
      });
    }
  }

  _requireSession(sessionId) {
    validateSessionIdValue(sessionId);
    const session = this._sessions.get(sessionId);
    if (!session) {
      throw protocolError("Unknown external session id.", {
        reason: "unknown_session",
        session_id: sessionId
      });
    }
    return session;
  }

  getSession(sessionId) {
    return typeof sessionId === "string" ? this._sessions.get(sessionId) ?? null : null;
  }

  _registerSession(sessionId, cwd, { replaying = false, onUpdate = null } = {}) {
    let session = this._sessions.get(sessionId);
    if (session) {
      session.cwd = cwd;
      session._replaying = replaying;
    } else {
      session = new AcpSession({
        sessionId,
        cwd,
        onListenerError: (error) => {
          this._connection.reportProtocolIssue(
            "update_listener_error",
            error instanceof Error ? error.message : String(error),
            { onceKey: "update_listener_error" }
          );
        }
      });
      session._replaying = replaying;
      this._sessions.set(sessionId, session);
    }
    if (typeof onUpdate === "function") session.onUpdate(onUpdate);
    return session;
  }

  _validateSessionResult(method, phase, result) {
    if (!isPlainObject(result)) {
      throw protocolError(`External agent returned an invalid ${method} result.`, {
        phase,
        reason: "invalid_result"
      });
    }
    return result;
  }

  _registerNewSessionResult(result, sessionCwd) {
    if (
      !isPlainObject(result) ||
      typeof result.sessionId !== "string" ||
      result.sessionId.length === 0 ||
      result.sessionId.length > MAX_SESSION_ID_CHARS
    ) {
      return {
        ok: false,
        error: protocolError("External agent returned an invalid session/new result: sessionId must be a non-empty string.", {
          phase: "session_new",
          reason: "invalid_session_id"
        })
      };
    }
    if (this._sessions.has(result.sessionId)) {
      return {
        ok: false,
        error: protocolError("External agent returned a duplicate sessionId from session/new.", {
          phase: "session_new",
          reason: "duplicate_session_id"
        })
      };
    }
    return { ok: true, session: this._registerSession(result.sessionId, sessionCwd) };
  }

  async newSession(cwd) {
    this._requireInitialized();
    const sessionCwd = this._connection.resolveSessionCwd(cwd);
    let syncOutcome = null;
    const result = await this._connection.request(
      "session/new",
      { cwd: sessionCwd, mcpServers: [] },
      {
        phase: "session_new",
        ...(this._sessionSetupTimeoutMs !== undefined ? { timeoutMs: this._sessionSetupTimeoutMs } : {}),
        onSyncResult: (outcome) => {
          if (outcome.ok === true) {
            syncOutcome = this._registerNewSessionResult(outcome.result, sessionCwd);
          }
        }
      }
    );
    const outcome = syncOutcome ?? this._registerNewSessionResult(result, sessionCwd);
    if (!outcome.ok) throw outcome.error;
    return outcome.session;
  }

  _mapSessionResumeError(error, phase, reason, sessionId) {
    const acpError = asAcpError(error);
    const causeDetails = isPlainObject(acpError.details) ? acpError.details : {};
    if (acpError.code !== ERROR_CODES.AGENT_ERROR) {
      const details = { ...causeDetails };
      if (!Object.prototype.hasOwnProperty.call(details, "session_id")) details.session_id = sessionId;
      return new AcpError(createError(acpError.code, acpError.message, {
        retryable: acpError.retryable,
        details
      }));
    }
    return new AcpError(createError(
      ERROR_CODES.SESSION_UNRESUMABLE,
      `Failed to restore the external session during ${phase}.`,
      {
        retryable: false,
        details: {
          phase,
          reason,
          capability: null,
          cause_code: acpError.code,
          jsonrpc_code: Number.isInteger(causeDetails.jsonrpc_code) ? causeDetails.jsonrpc_code : null,
          agent_message: causeDetails.agent_message ?? null,
          session_id: sessionId
        }
      }
    ));
  }

  async _callSessionRestore(method, phase, sessionId, cwd, { onSyncResult = null } = {}) {
    const result = await this._connection.request(
      method,
      { sessionId, cwd, mcpServers: [] },
      {
        phase,
        ...(this._sessionSetupTimeoutMs !== undefined ? { timeoutMs: this._sessionSetupTimeoutMs } : {}),
        onSyncResult
      }
    );
    return this._validateSessionResult(method, phase, result);
  }

  async loadSession(sessionId, cwd, { onUpdate = null } = {}) {
    this._requireInitialized();
    validateSessionIdValue(sessionId);
    const sessionCwd = this._connection.resolveSessionCwd(cwd);
    if (!supportsLoadSession(this._negotiated)) {
      throw new AcpError(createError(
        ERROR_CODES.SESSION_UNRESUMABLE,
        "External agent did not declare the loadSession capability.",
        {
          retryable: false,
          details: {
            phase: "session_load",
            reason: "capability_not_declared",
            capability: "loadSession",
            method: "session/load",
            session_id: sessionId
          }
        }
      ));
    }
    const isNew = !this._sessions.has(sessionId);
    const session = this._registerSession(sessionId, sessionCwd, { replaying: true, onUpdate });
    try {
      await this._callSessionRestore("session/load", "session_load", sessionId, sessionCwd, {
        onSyncResult: (outcome) => {
          session._replaying = false;
          if (!outcome.ok && isNew) this._sessions.delete(sessionId);
        }
      });
      session._replaying = false;
      return session;
    } catch (error) {
      session._replaying = false;
      if (isNew) this._sessions.delete(sessionId);
      throw this._mapSessionResumeError(error, "session_load", "load_failed", sessionId);
    }
  }

  async resumeSession(sessionId, cwd, { onUpdate = null } = {}) {
    this._requireInitialized();
    validateSessionIdValue(sessionId);
    const sessionCwd = this._connection.resolveSessionCwd(cwd);
    const canResume = supportsSessionResume(this._negotiated);
    const canLoad = supportsLoadSession(this._negotiated);
    if (!canResume && !canLoad) {
      throw new AcpError(createError(
        ERROR_CODES.SESSION_UNRESUMABLE,
        "External agent declares neither sessionCapabilities.resume nor loadSession.",
        {
          retryable: false,
          details: {
            phase: "session_resume",
            reason: "capability_not_declared",
            capability: "sessionCapabilities.resume",
            method: "session/resume",
            capabilities: { loadSession: false, resume: false },
            session_id: sessionId
          }
        }
      ));
    }
    if (!canResume) {
      return this.loadSession(sessionId, sessionCwd, { onUpdate });
    }
    const isNew = !this._sessions.has(sessionId);
    this._registerSession(sessionId, sessionCwd, { replaying: false, onUpdate });
    try {
      await this._callSessionRestore("session/resume", "session_resume", sessionId, sessionCwd, {
        onSyncResult: (outcome) => {
          if (!outcome.ok && isNew) this._sessions.delete(sessionId);
        }
      });
      return this._sessions.get(sessionId);
    } catch (error) {
      if (isNew) this._sessions.delete(sessionId);
      const acpError = asAcpError(error);
      const details = isPlainObject(acpError.details) ? acpError.details : {};
      if (acpError.code === ERROR_CODES.AUTH_REQUIRED) {
        throw this._mapSessionResumeError(acpError, "session_resume", "auth_required", sessionId);
      }
      if (details.jsonrpc_code === -32601) {
        if (canLoad) return this.loadSession(sessionId, sessionCwd, { onUpdate });
        throw this._mapSessionResumeError(acpError, "session_resume", "method_not_found", sessionId);
      }
      throw this._mapSessionResumeError(acpError, "session_resume", "resume_failed", sessionId);
    }
  }

  _validatePromptBlocks(blocks) {
    if (!Array.isArray(blocks) || blocks.length === 0) {
      throw invalidParams("prompt must be a non-empty array of text content blocks.", {
        reason: "invalid_prompt_blocks"
      });
    }
    const normalized = [];
    let hasNonEmptyText = false;
    for (let index = 0; index < blocks.length; index += 1) {
      const block = blocks[index];
      if (!isPlainObject(block) || typeof block.type !== "string") {
        throw invalidParams("Each prompt block must be an object with a string type.", {
          reason: "invalid_content_block",
          index
        });
      }
      if (block.type !== "text") {
        throw new AcpError(createError(
          ERROR_CODES.UNSUPPORTED_CONTENT_BLOCK,
          `Prompt block at index ${index} uses an unsupported content type; only "text" blocks are supported.`,
          {
            retryable: false,
            details: { index, type: block.type, supported: ["text"] }
          }
        ));
      }
      if (typeof block.text !== "string") {
        throw invalidParams("Each text prompt block must have a string text field.", {
          reason: "invalid_content_block",
          index
        });
      }
      if (block.text.trim().length > 0) hasNonEmptyText = true;
      normalized.push({ type: "text", text: block.text });
    }
    if (!hasNonEmptyText) {
      throw invalidParams("prompt must contain at least one non-empty text block.", {
        reason: "empty_prompt"
      });
    }
    return normalized;
  }

  async prompt(sessionId, blocks) {
    this._requireInitialized();
    this._requireSession(sessionId);
    const prompt = this._validatePromptBlocks(blocks);
    const result = await this._connection.request(
      "session/prompt",
      { sessionId, prompt },
      { phase: "turn_running", timeoutMs: null }
    );
    if (!isPlainObject(result) || typeof result.stopReason !== "string" || result.stopReason.length === 0) {
      throw protocolError("External agent returned an invalid session/prompt result: stopReason must be a non-empty string.", {
        phase: "turn_running",
        reason: "invalid_stop_reason"
      });
    }
    return { stop_reason: result.stopReason };
  }

  async dispatchPrompt(sessionId, blocks, { beforeWrite = null, deadlineAt = null, onResponseSettled = null } = {}) {
    this._requireInitialized();
    this._requireSession(sessionId);
    const prompt = this._validatePromptBlocks(blocks);
    let settledNotified = false;
    const notifySettled = () => {
      if (settledNotified) return;
      settledNotified = true;
      if (typeof onResponseSettled === "function") {
        try {
          onResponseSettled();
        } catch {
          // Settlement notification is advisory to the caller.
        }
      }
    };
    const started = await this._connection.startRequest(
      "session/prompt",
      { sessionId, prompt },
      {
        phase: "turn_running",
        timeoutMs: null,
        beforeWrite,
        deadlineAt,
        onSyncResult: () => notifySettled()
      }
    );
    const response = started.response.then((result) => {
      notifySettled();
      if (!isPlainObject(result) || typeof result.stopReason !== "string" || result.stopReason.length === 0) {
        throw protocolError("External agent returned an invalid session/prompt result: stopReason must be a non-empty string.", {
          phase: "turn_running",
          reason: "invalid_stop_reason"
        });
      }
      return { stop_reason: result.stopReason };
    }, (error) => {
      notifySettled();
      throw error;
    });
    response.catch(() => {});
    return { requestId: started.requestId, response };
  }

  cancel(sessionId) {
    this._requireInitialized();
    this._requireSession(sessionId);
    if (this._onSessionCancel) {
      try {
        this._onSessionCancel(sessionId);
      } catch (error) {
        this._connection.reportProtocolIssue(
          "session_cancel_hook_error",
          error instanceof Error ? error.message : String(error),
          { onceKey: "session_cancel_hook_error" }
        );
      }
    }
    this._connection.notify("session/cancel", { sessionId });
  }

  respondPermission(requestId, outcome) {
    this._requireInitialized();
    if (typeof requestId !== "string" && typeof requestId !== "number") {
      throw invalidParams("requestId must be a string or number.", { reason: "invalid_request_id" });
    }
    if (!isPlainObject(outcome) || typeof outcome.outcome !== "string") {
      throw invalidParams("outcome must be an ACP permission outcome object.", { reason: "invalid_outcome" });
    }
    let normalized;
    if (outcome.outcome === "cancelled") {
      normalized = { outcome: "cancelled" };
    } else if (outcome.outcome === "selected") {
      if (typeof outcome.optionId !== "string" || outcome.optionId.length === 0) {
        throw invalidParams("selected permission outcome requires a non-empty optionId.", {
          reason: "invalid_option_id"
        });
      }
      normalized = { outcome: "selected", optionId: outcome.optionId };
    } else {
      throw invalidParams("outcome.outcome must be \"selected\" or \"cancelled\".", {
        reason: "invalid_outcome"
      });
    }
    this._connection.respondResult(requestId, { outcome: normalized });
  }

  async shutdown() {
    await this._connection.close();
  }

  _handleNotification(method, params) {
    if (method === "session/update") {
      if (
        !isPlainObject(params) ||
        typeof params.sessionId !== "string" ||
        params.sessionId.length === 0 ||
        !isPlainObject(params.update)
      ) {
        this._connection.reportProtocolIssue(
          "invalid_session_update",
          "session/update params must contain a string sessionId and an object update.",
          { onceKey: "invalid_session_update" }
        );
        return;
      }
      const session = this._sessions.get(params.sessionId);
      if (!session) {
        this._connection.reportProtocolIssue(
          "unknown_session_update",
          params.sessionId,
          { onceKey: `unknown_session_update:${params.sessionId}` }
        );
        return;
      }
      if (this._onSessionUpdate) {
        try {
          this._onSessionUpdate(params.sessionId, params.update, { replay: session.replaying });
        } catch (error) {
          this._connection.reportProtocolIssue(
            "session_update_hook_error",
            error instanceof Error ? error.message : String(error),
            { onceKey: "session_update_hook_error" }
          );
        }
      }
      session._deliver(params.update);
      return;
    }
    if (method === "$/cancel_request") {
      let handled = false;
      if (isPlainObject(params) && this._onCancelRequest) {
        try {
          handled = this._onCancelRequest(params) === true;
        } catch (error) {
          this._connection.reportProtocolIssue(
            "cancel_request_hook_error",
            error instanceof Error ? error.message : String(error),
            { onceKey: "cancel_request_hook_error" }
          );
        }
      }
      if (!handled) {
        const detail = isPlainObject(params) && (typeof params.requestId === "string" || typeof params.requestId === "number")
          ? `requestId=${String(params.requestId).slice(0, 128)}`
          : "invalid_params";
        this._connection.reportProtocolIssue("cancel_request_ignored", detail, { onceKey: "cancel_request_ignored" });
      }
      return;
    }
    this._connection.reportProtocolIssue(
      "unknown_notification",
      method,
      { onceKey: `unknown_notification:${method}` }
    );
  }

  _handleAgentRequest(method, params, context) {
    if (this._onAgentRequest) {
      return this._onAgentRequest(method, params, context);
    }
    const safeMethod = typeof method === "string" ? method.slice(0, 128) : "unknown";
    this._connection.reportProtocolIssue(
      "unsupported_request",
      method,
      { onceKey: `unsupported_request:${method}` }
    );
    return {
      error: {
        code: -32601,
        message: `Method not found or not supported by this client: ${safeMethod}`
      }
    };
  }
}

export const PROTOCOL_HANDLERS = new Map([
  [ACP_PROTOCOL_VERSION, (connection, options) => new AcpV1Adapter(connection, options)]
]);

export function createProtocolAdapter(protocolVersion, connection, options = {}) {
  const factory = PROTOCOL_HANDLERS.get(protocolVersion);
  if (!factory) {
    throw new AcpError(createError(
      ERROR_CODES.PROTOCOL_VERSION_UNSUPPORTED,
      `No ACP protocol handler is registered for version ${protocolVersion}.`,
      {
        retryable: false,
        details: { requested: ACP_PROTOCOL_VERSION, returned: protocolVersion }
      }
    ));
  }
  return factory(connection, options);
}

export async function connectAcpAgent(options = {}) {
  const connection = new AcpConnection(options);
  const adapter = createProtocolAdapter(ACP_PROTOCOL_VERSION, connection, options);
  try {
    await adapter.initialize();
  } catch (error) {
    try {
      await connection.close({ gracefulMs: 0, killTimeoutMs: 500 });
    } catch {
      // The handshake error is the primary failure.
    }
    throw asAcpError(error);
  }
  return adapter;
}
