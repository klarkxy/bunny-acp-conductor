import fs from "node:fs";
import { spawn, spawnSync } from "node:child_process";

function probeLiveness(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === "ESRCH") return false;
    throw error;
  }
}

export function isProcessAlive(pid) {
  try {
    return probeLiveness(pid);
  } catch (error) {
    return error?.code === "EPERM";
  }
}

let ownStartTime;

export function ownProcessStartTime() {
  return ownStartTime ??= readProcessStartTime(process.pid);
}

function linuxStartTime(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const closing = stat.lastIndexOf(")");
    if (closing < 0) return null;
    const fields = stat.slice(closing + 2).split(" ");
    if (fields[0] === "Z") return null;
    const startTicks = Number(fields[19]);
    const bootLine = fs.readFileSync("/proc/stat", "utf8").split("\n").find((line) => line.startsWith("btime "));
    const bootSeconds = bootLine ? Number(bootLine.split(/\s+/)[1]) : NaN;
    if (!Number.isFinite(startTicks) || !Number.isFinite(bootSeconds)) return null;
    return new Date((bootSeconds + startTicks / 100) * 1000).toISOString();
  } catch {
    return null;
  }
}

function macStartTime(pid) {
  try {
    const result = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 3000 });
    if (result.status !== 0 || !result.stdout) return null;
    const ms = Date.parse(result.stdout.trim());
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  } catch {
    return null;
  }
}

function windowsStartTimeArgs(pid) {
  const command = `[System.Diagnostics.Process]::GetProcessById(${pid}).StartTime.ToUniversalTime().ToString("o")`;
  return ["-NoLogo", "-NoProfile", "-NonInteractive", "-InputFormat", "None", "-OutputFormat", "Text", "-Command", command];
}

function windowsStartTime(pid) {
  try {
    const result = spawnSync("powershell.exe", windowsStartTimeArgs(pid), {
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
      timeout: 4000,
      windowsHide: true
    });
    if (result.status !== 0 || !result.stdout) return null;
    const value = result.stdout.trim();
    return creationTime(value) ? value : null;
  } catch {
    return null;
  }
}

export function getProcessStartTime(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  return pid === process.pid ? ownProcessStartTime() : readProcessStartTime(pid);
}

function readProcessStartTime(pid) {
  if (process.platform === "linux") return linuxStartTime(pid);
  if (process.platform === "darwin") return macStartTime(pid);
  if (process.platform === "win32") return windowsStartTime(pid);
  return null;
}

export function getProcessStartTimeAsync(pid, { platform = process.platform, timeoutMs = 4000 } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve(null);
  if (pid === process.pid && creationTime(ownStartTime)) return Promise.resolve(ownStartTime);
  if (platform === "linux") {
    const value = linuxStartTime(pid);
    if (pid === process.pid && value) ownStartTime = value;
    return Promise.resolve(value);
  }
  const command = platform === "darwin" ? "ps" : (platform === "win32" ? "powershell.exe" : null);
  const args = platform === "darwin"
    ? ["-o", "lstart=", "-p", String(pid)]
    : windowsStartTimeArgs(pid);
  if (!command) return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    let stdout = "";
    let child = null;
    let timer = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      if (pid === process.pid && creationTime(value)) ownStartTime = value;
      resolve(value);
    };
    try {
      child = spawn(command, args, { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    } catch {
      finish(null);
      return;
    }
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (stdout.length < 4096) stdout += chunk;
    });
    child.once("error", () => finish(null));
    child.once("close", (code) => {
      if (code !== 0 || !stdout.trim()) {
        finish(null);
        return;
      }
      if (platform === "win32") {
        const value = stdout.trim();
        finish(creationTime(value) ? value : null);
        return;
      }
      const ms = Date.parse(stdout.trim());
      finish(Number.isFinite(ms) ? new Date(ms).toISOString() : null);
    });
    timer = setTimeout(() => {
      try {
        if (child && typeof child.kill === "function") child.kill("SIGKILL");
      } catch {
        // Best effort.
      }
      finish(null);
    }, timeoutMs);
  });
}

export function ownProcessStartTimeAsync({ timeoutMs = 8000 } = {}) {
  return getProcessStartTimeAsync(process.pid, { timeoutMs });
}

export function createDefaultProcessProbe() {
  return {
    isAlive: isProcessAlive,
    getStartTime: getProcessStartTime,
    ownStartTime: ownProcessStartTime
  };
}

function creationTime(value) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(value)) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 19) !== value.slice(0, 19)) return null;
  return value.slice(0, 19) + value.slice(20, -1).padEnd(9, "0");
}

export function isValidProcessStartTime(value) {
  return creationTime(value) !== null;
}

// Adapted from openclaw/acpx src/process-identity.ts @ efc2088abc49b0cb4fb867b4df9707b5ce90f72e.
export async function observeProcessIncarnation(identity, probe = createDefaultProcessProbe()) {
  const pid = identity?.pid;
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return "unknown";
  const hasStartTime = identity.process_started_at !== null && identity.process_started_at !== undefined;
  const expected = hasStartTime ? creationTime(identity.process_started_at) : null;
  if (hasStartTime && !expected) return "unknown";

  const timeoutMs = Number.isFinite(probe.timeoutMs) && probe.timeoutMs > 0 ? probe.timeoutMs : 4000;
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  try {
    // The legacy boolean API treats EPERM as alive. Here only ESRCH proves absence.
    const alive = await Promise.race([probe.isAlive === isProcessAlive ? probeLiveness(pid) : probe.isAlive(pid), timeout]);
    if (alive === false) return "gone";
    if (alive !== true || !expected) return "unknown";
    const query = probe.getStartTime === getProcessStartTime
      ? getProcessStartTimeAsync(pid, { timeoutMs })
      : probe.getStartTime(pid);
    const observed = creationTime(await Promise.race([query, timeout]));
    if (!observed) return "unknown";
    return observed === expected ? "matching" : "gone";
  } catch {
    return "unknown";
  } finally {
    clearTimeout(timer);
  }
}
