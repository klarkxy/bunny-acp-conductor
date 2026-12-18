import { ERROR_CODES, createError, isPlainObject } from "../errors.mjs";
import { redactText } from "../log.mjs";
import { ACP_PROTOCOL_VERSION } from "./protocol.mjs";

export const MAX_AGENT_MESSAGE_CHARS = 512;

export class AcpError extends Error {
  constructor(structured) {
    super(structured.message);
    this.name = "AcpError";
    this.code = structured.code;
    this.retryable = structured.retryable;
    this.details = structured.details;
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      details: this.details
    };
  }
}

function isStructuredError(value) {
  return isPlainObject(value) &&
    typeof value.code === "string" && value.code.length > 0 &&
    typeof value.message === "string" && value.message.length > 0;
}

export function asAcpError(value) {
  if (value instanceof AcpError) return value;
  if (isStructuredError(value)) {
    return new AcpError(createError(value.code, value.message, {
      retryable: typeof value.retryable === "boolean" ? value.retryable : undefined,
      details: isPlainObject(value.details) ? value.details : {}
    }));
  }
  return new AcpError(createError(
    ERROR_CODES.INTERNAL_ERROR,
    "Unexpected internal error in the ACP connection layer.",
    { retryable: false, details: {} }
  ));
}

export function structuredError(error) {
  return asAcpError(error).toJSON();
}

export function sanitizeAgentText(value, { secrets = [], maxChars = MAX_AGENT_MESSAGE_CHARS } = {}) {
  if (typeof value !== "string") return null;
  const redacted = redactText(value, secrets).replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  if (redacted.length === 0) return null;
  const chars = Array.from(redacted);
  if (chars.length <= maxChars) return chars.join("");
  return `${chars.slice(0, maxChars).join("")}…`;
}

function versionFromMismatchData(data) {
  if (!isPlainObject(data)) return undefined;
  if (Object.prototype.hasOwnProperty.call(data, "returned")) return data.returned;
  if (Object.prototype.hasOwnProperty.call(data, "actual")) return data.actual;
  if (Object.prototype.hasOwnProperty.call(data, "protocolVersion")) return data.protocolVersion;
  const supported = Array.isArray(data.supportedVersions)
    ? data.supportedVersions
    : (Array.isArray(data.supported) ? data.supported : null);
  if (supported !== null && !supported.includes(ACP_PROTOCOL_VERSION)) {
    return supported.length > 0 ? supported[0] : null;
  }
  return undefined;
}

export function classifyJsonRpcError(rpcError, { phase = null, method = null, secrets = [] } = {}) {
  const source = isPlainObject(rpcError) ? rpcError : {};
  const rpcCode = Number.isInteger(source.code) ? source.code : null;
  const agentMessage = sanitizeAgentText(source.message, { secrets });
  const baseDetails = {
    phase,
    method,
    jsonrpc_code: rpcCode,
    agent_message: agentMessage
  };

  if (rpcCode === -32000) {
    return createError(
      ERROR_CODES.AUTH_REQUIRED,
      "External agent requires authentication. Complete login with the agent's own CLI, then retry.",
      { retryable: false, details: baseDetails }
    );
  }

  if (rpcCode === -32022) {
    const returned = versionFromMismatchData(source.data);
    return createError(
      ERROR_CODES.PROTOCOL_VERSION_UNSUPPORTED,
      `External agent rejected ACP protocol version ${ACP_PROTOCOL_VERSION}.`,
      {
        retryable: false,
        details: {
          requested: ACP_PROTOCOL_VERSION,
          returned: returned === undefined ? null : returned,
          ...baseDetails
        }
      }
    );
  }

  if (phase === "initialize") {
    const mismatch = versionFromMismatchData(source.data);
    if (mismatch !== undefined && mismatch !== ACP_PROTOCOL_VERSION) {
      return createError(
        ERROR_CODES.PROTOCOL_VERSION_UNSUPPORTED,
        `External agent rejected ACP protocol version ${ACP_PROTOCOL_VERSION}.`,
        {
          retryable: false,
          details: { requested: ACP_PROTOCOL_VERSION, returned: mismatch, ...baseDetails }
        }
      );
    }
    const suffix = agentMessage ? `: ${agentMessage}` : ".";
    return createError(
      ERROR_CODES.HANDSHAKE_FAILED,
      `ACP initialize failed${suffix}`,
      { retryable: false, details: baseDetails }
    );
  }

  if (!isPlainObject(rpcError) || rpcCode === null) {
    return createError(
      ERROR_CODES.PROTOCOL_ERROR,
      "External agent returned a malformed JSON-RPC error response.",
      { retryable: false, details: baseDetails }
    );
  }

  if (rpcCode === -32700 || rpcCode === -32600) {
    return createError(
      ERROR_CODES.PROTOCOL_ERROR,
      `External agent reported a JSON-RPC protocol violation (${rpcCode}) for ${method ?? "request"}.`,
      { retryable: false, details: baseDetails }
    );
  }

  return createError(
    ERROR_CODES.AGENT_ERROR,
    `External agent returned JSON-RPC error ${rpcCode} for ${method ?? "request"}.`,
    { retryable: false, details: baseDetails }
  );
}
