import { createError } from "../errors.mjs";
import { AcpError } from "../acp/errors.mjs";
import { AcpDriver } from "./acp-driver.mjs";
import { CodexDriver } from "./codex-driver.mjs";
import { DRIVER_NAMES, SUPPORTED_DRIVERS } from "./types.mjs";

export { AcpDriver } from "./acp-driver.mjs";
export { CodexDriver } from "./codex-driver.mjs";
export * from "./types.mjs";

export function createAgentDriver({ driver = DRIVER_NAMES.ACP, launchPlan, logger, requestTimeoutMs } = {}) {
  if (!SUPPORTED_DRIVERS.includes(driver)) {
    throw new AcpError(createError("unsupported_driver", `Unsupported agent driver "${String(driver)}"; expected "acp" or "codex".`, {
      retryable: false,
      details: { driver: typeof driver === "string" ? driver : null, supported: [...SUPPORTED_DRIVERS] }
    }));
  }
  if (driver === DRIVER_NAMES.CODEX) {
    return new CodexDriver({ launchPlan, logger, requestTimeoutMs });
  }
  return new AcpDriver({ launchPlan, logger, requestTimeoutMs });
}
