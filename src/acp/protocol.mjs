import { ERROR_CODES, createError, isPlainObject } from "../errors.mjs";

export const ACP_PROTOCOL_VERSION = 1;
export const PACKAGE_VERSION = "0.1.0";
export const CLIENT_INFO = Object.freeze({
  name: "bunny-acp-conductor",
  title: "Bunny ACP Conductor",
  version: PACKAGE_VERSION
});
export const CLIENT_CAPABILITIES = Object.freeze({});

export function buildInitializeParams({
  clientInfo = CLIENT_INFO,
  clientCapabilities = CLIENT_CAPABILITIES
} = {}) {
  return {
    protocolVersion: ACP_PROTOCOL_VERSION,
    clientCapabilities: { ...clientCapabilities },
    clientInfo: { ...clientInfo }
  };
}

function handshakeFailure(reason, extra = {}) {
  return createError(
    ERROR_CODES.HANDSHAKE_FAILED,
    "ACP initialize response is invalid.",
    { retryable: false, details: { phase: "initialize", reason, ...extra } }
  );
}

function normalizeBooleanObject(raw, keys) {
  const source = isPlainObject(raw) ? raw : {};
  const normalized = {};
  for (const key of keys) normalized[key] = source[key] === true;
  return normalized;
}

function capabilityDeclared(value) {
  return value !== undefined && value !== null && value !== false;
}

function normalizeText(value, maxChars = 256) {
  if (typeof value !== "string" || value.length === 0) return null;
  return value.length > maxChars ? value.slice(0, maxChars) : value;
}

function parseAuthMethods(raw) {
  if (raw === undefined) return { ok: true, value: [] };
  if (!Array.isArray(raw)) return { ok: false, error: handshakeFailure("auth_methods_not_array") };
  const methods = [];
  for (let index = 0; index < raw.length; index += 1) {
    const entry = raw[index];
    if (!isPlainObject(entry)) {
      return { ok: false, error: handshakeFailure("auth_method_invalid", { index }) };
    }
    methods.push({
      id: normalizeText(entry.id),
      name: normalizeText(entry.name),
      description: normalizeText(entry.description)
    });
  }
  return { ok: true, value: methods };
}

export function parseInitializeResult(raw) {
  if (!isPlainObject(raw)) {
    return { ok: false, error: handshakeFailure("result_not_object") };
  }
  if (!Number.isInteger(raw.protocolVersion)) {
    return {
      ok: false,
      error: handshakeFailure("protocol_version_missing", { returned: raw.protocolVersion ?? null })
    };
  }
  if (raw.protocolVersion !== ACP_PROTOCOL_VERSION) {
    return {
      ok: false,
      error: createError(
        ERROR_CODES.PROTOCOL_VERSION_UNSUPPORTED,
        `External agent selected unsupported ACP protocol version ${raw.protocolVersion}; only version ${ACP_PROTOCOL_VERSION} is supported.`,
        {
          retryable: false,
          details: { requested: ACP_PROTOCOL_VERSION, returned: raw.protocolVersion }
        }
      )
    };
  }
  if (raw.agentCapabilities !== undefined && !isPlainObject(raw.agentCapabilities)) {
    return { ok: false, error: handshakeFailure("agent_capabilities_not_object") };
  }
  if (raw.agentInfo !== undefined && !isPlainObject(raw.agentInfo)) {
    return { ok: false, error: handshakeFailure("agent_info_not_object") };
  }

  const authMethods = parseAuthMethods(raw.authMethods);
  if (!authMethods.ok) return authMethods;

  const rawCapabilities = raw.agentCapabilities ?? {};
  const rawSessionCapabilities = isPlainObject(rawCapabilities.sessionCapabilities)
    ? rawCapabilities.sessionCapabilities
    : {};

  const agentCapabilities = {
    loadSession: rawCapabilities.loadSession === true,
    promptCapabilities: normalizeBooleanObject(rawCapabilities.promptCapabilities, [
      "image",
      "audio",
      "embeddedContext"
    ]),
    mcpCapabilities: normalizeBooleanObject(rawCapabilities.mcpCapabilities, ["http", "sse"]),
    sessionCapabilities: {
      resume: capabilityDeclared(rawSessionCapabilities.resume),
      list: capabilityDeclared(rawSessionCapabilities.list)
    }
  };

  let agentInfo = null;
  if (raw.agentInfo !== undefined) {
    agentInfo = {
      name: normalizeText(raw.agentInfo.name),
      title: normalizeText(raw.agentInfo.title),
      version: normalizeText(raw.agentInfo.version)
    };
  }

  return {
    ok: true,
    value: {
      protocolVersion: ACP_PROTOCOL_VERSION,
      agentCapabilities,
      agentInfo,
      authMethods: authMethods.value
    }
  };
}

export function supportsLoadSession(negotiated) {
  return negotiated?.agentCapabilities?.loadSession === true;
}

export function supportsSessionResume(negotiated) {
  return negotiated?.agentCapabilities?.sessionCapabilities?.resume === true;
}

export function supportsSessionList(negotiated) {
  return negotiated?.agentCapabilities?.sessionCapabilities?.list === true;
}
