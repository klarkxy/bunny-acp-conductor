import { createConductorRuntime } from "../../src/conductor/runtime.mjs";
import { createLogger } from "../../src/log.mjs";

// Node's test runner discovers every .mjs file under test/ on newer releases.
if (process.argv.length <= 2) process.exit(0);
const payload = JSON.parse(process.argv[2]);
const logger = createLogger({ stream: { write() { return true; } } });
const runtime = createConductorRuntime({ dataDir: payload.dataDir, logger });
const result = await runtime.handlers.acp_create_task(payload.args);
process.stdout.write(`${JSON.stringify(result)}\n`, () => {
  setTimeout(() => process.exit(0), payload.exitDelayMs ?? 100);
});
