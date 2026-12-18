import { createDefaultHandlers, startStdioServer } from "./src/mcp-server.mjs";
import { createConductorRuntime } from "./src/conductor/runtime.mjs";

const runtime = createConductorRuntime();
const handlers = {
  ...createDefaultHandlers(),
  ...runtime.handlers
};

let closing = null;
const closeRuntime = () => {
  if (!closing) {
    closing = runtime.close().finally(() => clearInterval(keepAlive));
  }
  return closing;
};
const keepAlive = setInterval(() => {}, 60000);

process.once("SIGTERM", () => {
  void closeRuntime().finally(() => process.exit(0));
});
process.once("SIGINT", () => {
  void closeRuntime().finally(() => process.exit(0));
});

startStdioServer({
  handlers,
  onClose: closeRuntime
});
