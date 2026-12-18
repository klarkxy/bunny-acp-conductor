import { createInterface } from "node:readline";
import { createError, errorResult, isPlainObject, ERROR_CODES, notImplemented } from "./errors.mjs";
import { createLogger } from "./log.mjs";
import { TOOLS, TOOL_BY_NAME } from "./tool-schemas.mjs";
import { validateToolInput } from "./tools.mjs";

export const SERVER_INFO = Object.freeze({
  name: "bunny-acp-conductor",
  version: "0.1.0"
});

export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze([
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05"
]);

export const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];

export const SERVER_CAPABILITIES = Object.freeze({
  tools: { listChanged: false }
});

export function createDefaultHandlers() {
  const handlers = {};
  for (const tool of TOOLS) {
    handlers[tool.name] = async () => notImplemented(tool.name);
  }
  return handlers;
}

export function toMcpToolResult(payload) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: payload !== null && typeof payload === "object" && payload.ok === false
  };
}

function normalizeToolPayload(payload, toolName) {
  if (isPlainObject(payload) && payload.ok === true) return payload;
  if (isPlainObject(payload) && payload.ok === false && isPlainObject(payload.error)) {
    const error = payload.error;
    if (
      typeof error.code === "string" && error.code.length > 0 &&
      typeof error.message === "string" && error.message.length > 0 &&
      typeof error.retryable === "boolean" &&
      isPlainObject(error.details)
    ) {
      return payload;
    }
  }
  return errorResult(createError(
    ERROR_CODES.INTERNAL_ERROR,
    `Tool ${toolName} returned a malformed response.`,
    { retryable: false, details: { tool: toolName } }
  ));
}

export function createMcpServer({
  input = process.stdin,
  output = process.stdout,
  handlers = createDefaultHandlers(),
  logger = createLogger(),
  onClose = null
} = {}) {
  let initialized = false;
  let closed = false;
  let closeNotified = false;

  const notifyClose = () => {
    if (closeNotified) return;
    closeNotified = true;
    if (typeof onClose !== "function") return;
    try {
      Promise.resolve(onClose()).catch(() => {});
    } catch {
      // Shutdown cleanup must not break the protocol stream.
    }
  };

  const send = (message) => {
    if (closed || output.writableEnded) return;
    output.write(`${JSON.stringify(message)}\n`);
  };
  const sendResult = (id, result) => send({ jsonrpc: "2.0", id, result });
  const sendError = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });

  async function handleToolsCall(id, params) {
    if (!isPlainObject(params) || typeof params.name !== "string" || params.name.trim() === "") {
      sendError(id, -32602, "Invalid params: tools/call requires a string name");
      return;
    }
    const toolName = params.name;
    if (!TOOL_BY_NAME.has(toolName)) {
      const error = createError(ERROR_CODES.INVALID_PARAMS, `Unknown tool: ${toolName}`, {
        retryable: false,
        details: { tool: toolName }
      });
      sendResult(id, toMcpToolResult(errorResult(error)));
      return;
    }
    const validation = validateToolInput(toolName, params.arguments);
    if (!validation.ok) {
      sendResult(id, toMcpToolResult(errorResult(validation.error)));
      return;
    }
    const handler = handlers[toolName];
    if (typeof handler !== "function") {
      const error = createError(ERROR_CODES.INTERNAL_ERROR, `Tool ${toolName} has no registered handler.`, {
        retryable: false,
        details: { tool: toolName }
      });
      sendResult(id, toMcpToolResult(errorResult(error)));
      return;
    }
    try {
      const payload = normalizeToolPayload(await handler(validation.value), toolName);
      sendResult(id, toMcpToolResult(payload));
    } catch {
      logger.error("tool_handler_failed", { tool: toolName, error_code: ERROR_CODES.INTERNAL_ERROR });
      const error = createError(ERROR_CODES.INTERNAL_ERROR, `Tool ${toolName} failed inside the conductor.`, {
        retryable: false,
        details: { tool: toolName }
      });
      sendResult(id, toMcpToolResult(errorResult(error)));
    }
  }

  async function handleRequest(message) {
    const { id, method, params } = message;

    if (method === "initialize") {
      if (initialized) {
        sendError(id, -32600, "Server is already initialized");
        return;
      }
      const requested = isPlainObject(params) && typeof params.protocolVersion === "string"
        ? params.protocolVersion
        : undefined;
      const protocolVersion = requested && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : LATEST_PROTOCOL_VERSION;
      initialized = true;
      sendResult(id, {
        protocolVersion,
        capabilities: SERVER_CAPABILITIES,
        serverInfo: { ...SERVER_INFO }
      });
      return;
    }

    if (method === "ping") {
      sendResult(id, {});
      return;
    }

    if (!initialized) {
      sendError(id, -32002, "Server not initialized");
      return;
    }

    if (method === "tools/list") {
      sendResult(id, { tools: TOOLS });
      return;
    }

    if (method === "tools/call") {
      await handleToolsCall(id, params);
      return;
    }

    sendError(id, -32601, `Method not found: ${method}`);
  }

  async function processLine(line) {
    if (typeof line !== "string" || line.trim() === "") return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      sendError(null, -32700, "Parse error");
      return;
    }
    if (!isPlainObject(message) || message.jsonrpc !== "2.0") {
      sendError(null, -32600, "Invalid Request");
      return;
    }
    const hasId = Object.prototype.hasOwnProperty.call(message, "id");
    if (hasId && message.id !== null && typeof message.id !== "string" && typeof message.id !== "number") {
      sendError(null, -32600, "Invalid Request");
      return;
    }
    const hasMethod = typeof message.method === "string" && message.method.length > 0;
    const isClientResponse = !hasMethod &&
      (Object.prototype.hasOwnProperty.call(message, "result") || Object.prototype.hasOwnProperty.call(message, "error"));
    if (isClientResponse) return;
    if (!hasId) {
      // JSON-RPC notifications never receive a response.
      return;
    }
    if (!hasMethod) {
      sendError(message.id, -32600, "Invalid Request");
      return;
    }
    try {
      await handleRequest(message);
    } catch {
      logger.error("request_failed", { error_code: ERROR_CODES.INTERNAL_ERROR });
      sendError(message.id, -32603, "Internal error");
    }
  }

  const rl = createInterface({ input, crlfDelay: Infinity });
  rl.on("line", (line) => {
    void processLine(line);
  });
  input.on("error", () => {
    logger.error("input_stream_error", {});
  });
  rl.on("close", () => {
    closed = true;
    notifyClose();
  });

  return {
    close() {
      closed = true;
      rl.close();
      notifyClose();
    }
  };
}

export function startStdioServer({
  input = process.stdin,
  output = process.stdout,
  handlers,
  logger = createLogger(),
  onClose = null
} = {}) {
  const server = createMcpServer({ input, output, handlers, logger, onClose });
  logger.info("server_started", {});
  return server;
}
