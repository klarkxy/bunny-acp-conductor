import { spawn, spawnSync } from "node:child_process";
import { createDefaultProcessProbe } from "../store/process-info.mjs";

export const FORCE_TERMINATE_CONFIRM_MS = 5000;
export const PROCESS_START_TIME_TOLERANCE_MS = 5000;

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, Math.max(0, ms));
  });
}

function childExited(child) {
  if (!child) return false;
  return child.exitCode !== null && child.exitCode !== undefined
    || child.signalCode !== null && child.signalCode !== undefined;
}

function tryKillPid(pid, signal, platform) {
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

function tryKillTreeSync(pid, child, platform, timeoutMs) {
  if (platform === "win32" && Number.isInteger(pid) && pid > 0) {
    try {
      const result = spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
        timeout: timeoutMs
      });
      if (!result.error && result.status === 0) return "taskkill_tree";
    } catch {
      // Fall through to child.kill/process.kill.
    }
  }
  if (platform !== "win32" && Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(-pid, "SIGKILL");
      return "process_group_sigkill";
    } catch {
      // Fall through to the direct pid kill.
    }
  }
  if (Number.isInteger(pid) && pid > 0 && tryKillPid(pid, "SIGKILL", platform)) {
    return "pid_sigkill";
  }
  try {
    if (child && typeof child.kill === "function") child.kill("SIGKILL");
  } catch {
    // Best effort.
  }
  return "child_kill";
}

export function killProcessTreeSync(pid, {
  platform = process.platform,
  child = null,
  timeoutMs = 2000
} = {}) {
  return tryKillTreeSync(pid, child, platform, timeoutMs);
}

function runTaskkillTree(pid, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let child = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      resolve(value);
    };
    try {
      child = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore"
      });
    } catch (error) {
      finish({ ok: false, code: null, error_code: typeof error?.code === "string" ? error.code : null, timed_out: false });
      return;
    }
    child.once("error", (error) => {
      finish({ ok: false, code: null, error_code: typeof error?.code === "string" ? error.code : null, timed_out: false });
    });
    child.once("exit", (code) => {
      finish({ ok: code === 0, code: Number.isInteger(code) ? code : null, error_code: null, timed_out: false });
    });
    timer = setTimeout(() => {
      try {
        if (child && typeof child.kill === "function") child.kill();
      } catch {
        // Best effort.
      }
      finish({ ok: false, code: null, error_code: null, timed_out: true });
    }, Math.max(50, timeoutMs));
  });
}

function rootGone(pid, child, probe) {
  if (child && childExited(child)) return true;
  if (Number.isInteger(pid) && pid > 0) {
    try {
      return probe.isAlive(pid) === false;
    } catch {
      return false;
    }
  }
  return Boolean(child && childExited(child));
}

function childExitFields(child) {
  if (!child) return { exit_code: null, signal: null };
  return {
    exit_code: Number.isInteger(child.exitCode) ? child.exitCode : null,
    signal: typeof child.signalCode === "string" ? child.signalCode : null
  };
}

export async function terminateProcessTree(pid, {
  platform = process.platform,
  child = null,
  confirmTimeoutMs = FORCE_TERMINATE_CONFIRM_MS,
  probe = createDefaultProcessProbe(),
  processGroup = platform !== "win32",
  confirmPidFallback = null,
  logger = null
} = {}) {
  const startedAt = Date.now();
  const deadline = startedAt + Math.max(0, confirmTimeoutMs);
  const validPid = Number.isInteger(pid) && pid > 0;
  const base = {
    pid: validPid ? pid : null,
    method: "none",
    taskkill_code: null,
    signal_sent: null
  };
  if (!validPid) {
    if (!child) {
      return { ...base, confirmed: true, process_alive: false, ...childExitFields(child) };
    }
    let killed = false;
    try {
      if (typeof child.kill === "function") {
        child.kill("SIGKILL");
        killed = true;
      }
    } catch {
      // Best effort.
    }
    const confirmed = childExited(child);
    return {
      ...base,
      confirmed,
      method: killed ? "child_kill" : "none",
      signal_sent: killed ? "SIGKILL" : null,
      process_alive: !confirmed,
      ...childExitFields(child)
    };
  }
  if (rootGone(pid, child, probe)) {
    return { ...base, confirmed: true, method: "already_exited", process_alive: false, ...childExitFields(child) };
  }

  let method = "none";
  let taskkillCode = null;
  let signalSent = null;

  if (platform === "win32") {
    if (validPid) {
      const taskkill = await runTaskkillTree(pid, Math.min(4000, Math.max(100, deadline - Date.now())));
      taskkillCode = taskkill.code;
      if (taskkill.ok) {
        method = "taskkill_tree";
      } else {
        method = "taskkill_tree_failed";
      }
    }
    if (!rootGone(validPid ? pid : null, child, probe) &&
        (!confirmPidFallback || await confirmPidFallback())) {
      let fallback = false;
      if (validPid) fallback = tryKillPid(pid, "SIGKILL", platform) || fallback;
      try {
        if (child && typeof child.kill === "function") {
          child.kill("SIGKILL");
          fallback = true;
        }
      } catch {
        // Best effort.
      }
      if (fallback) {
        method = method === "none" ? "pid_sigkill" : method + "+fallback_kill";
        signalSent = fallback ? "SIGKILL" : null;
      }
    }
  } else if (processGroup && validPid) {
    try {
      process.kill(-pid, "SIGKILL");
      method = "process_group_sigkill";
      signalSent = "SIGKILL";
    } catch {
      if (tryKillPid(pid, "SIGKILL", platform)) {
        method = "pid_sigkill";
        signalSent = "SIGKILL";
      }
    }
    try {
      if (child && typeof child.kill === "function") child.kill("SIGKILL");
    } catch {
      // Best effort.
    }
  } else {
    let killed = validPid ? tryKillPid(pid, "SIGKILL", platform) : false;
    if (killed) {
      method = "pid_sigkill";
      signalSent = "SIGKILL";
    }
    try {
      if (child && typeof child.kill === "function") {
        child.kill("SIGKILL");
        if (method === "none") method = "child_kill";
        signalSent = "SIGKILL";
      }
    } catch {
      // Best effort.
    }
  }

  while (Date.now() < deadline) {
    if (rootGone(validPid ? pid : null, child, probe)) {
      return {
        ...base,
        confirmed: true,
        method,
        taskkill_code: taskkillCode,
        signal_sent: signalSent,
        process_alive: false,
        ...childExitFields(child)
      };
    }
    await sleep(Math.min(25, Math.max(1, deadline - Date.now())));
  }
  const gone = rootGone(validPid ? pid : null, child, probe);
  const result = {
    ...base,
    confirmed: gone,
    method,
    taskkill_code: taskkillCode,
    signal_sent: signalSent,
    process_alive: !gone,
    ...childExitFields(child)
  };
  if (!gone && logger && typeof logger.warn === "function") {
    logger.warn("process_tree_termination_unconfirmed", {
      pid: validPid ? pid : null,
      count: 1
    });
  }
  return result;
}
