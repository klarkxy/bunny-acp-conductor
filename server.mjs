import { createDefaultHandlers, startStdioServer } from "./src/mcp-server.mjs";
import { createConductorRuntime } from "./src/conductor/runtime.mjs";

const runtime = createConductorRuntime();
const handlers = {
  ...createDefaultHandlers(),
  ...runtime.handlers
};

const SHUTDOWN_EXIT_TIMEOUT_MS = 4000;
let closing = null;
const closeRuntime = () => {
  if (!closing) {
    closing = runtime.close().finally(() => clearInterval(keepAlive));
  }
  return closing;
};
const shutdownAndExit = () => {
  const timer = setTimeout(() => process.exit(0), SHUTDOWN_EXIT_TIMEOUT_MS);
  if (typeof timer.unref === "function") timer.unref();
  void closeRuntime().finally(() => {
    clearTimeout(timer);
    process.exit(0);
  });
};
const keepAlive = setInterval(() => {}, 60000);

process.once("SIGTERM", shutdownAndExit);
process.once("SIGINT", shutdownAndExit);

startStdioServer({
  handlers,
  onClose: shutdownAndExit
});
