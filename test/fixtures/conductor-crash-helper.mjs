import { createConductorRuntime } from "../../src/conductor/runtime.mjs";
import { createLogger } from "../../src/log.mjs";

const payload = JSON.parse(process.argv[2]);
const logger = createLogger({ stream: { write() { return true; } } });
const runtime = createConductorRuntime({ dataDir: payload.dataDir, logger });
const result = await runtime.handlers.acp_create_task(payload.args);
process.stdout.write(`${JSON.stringify(result)}\n`, () => {
  setTimeout(() => process.exit(0), payload.exitDelayMs ?? 100);
});
