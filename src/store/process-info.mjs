import fs from "node:fs";
import { spawn, spawnSync } from "node:child_process";

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === "EPERM");
  }
}

export function ownProcessStartTime() {
  return new Date(Date.now() - process.uptime() * 1000).toISOString();
}

function linuxStartTime(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const closing = stat.lastIndexOf(")");
    if (closing < 0) return null;
    const fields = stat.slice(closing + 2).split(" ");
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

function windowsStartTime(pid) {
  try {
    const command = `$p = Get-Process -Id ${pid} -ErrorAction Stop; $p.StartTime.ToUniversalTime().ToString("o")`;
    const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], {
      encoding: "utf8",
      timeout: 4000,
      windowsHide: true
    });
    if (result.status !== 0 || !result.stdout) return null;
    const ms = Date.parse(result.stdout.trim());
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  } catch {
    return null;
  }
}

export function getProcessStartTime(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (pid === process.pid) return ownProcessStartTime();
  if (process.platform === "linux") return linuxStartTime(pid);
  if (process.platform === "darwin") return macStartTime(pid);
  if (process.platform === "win32") return windowsStartTime(pid);
  return null;
}

export function getProcessStartTimeAsync(pid, { platform = process.platform, timeoutMs = 4000 } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve(null);
  if (pid === process.pid) return Promise.resolve(ownProcessStartTime());
  if (platform === "linux") return Promise.resolve(linuxStartTime(pid));
  const command = platform === "darwin" ? "ps" : (platform === "win32" ? "powershell.exe" : null);
  const args = platform === "darwin"
    ? ["-o", "lstart=", "-p", String(pid)]
    : ["-NoProfile", "-NonInteractive", "-Command", `$p = Get-Process -Id ${pid} -ErrorAction Stop; $p.StartTime.ToUniversalTime().ToString("o")`];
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
    child.once("exit", (code) => {
      if (code !== 0 || !stdout.trim()) {
        finish(null);
        return;
      }
      const ms = Date.parse(stdout.trim());
      finish(Number.isFinite(ms) ? new Date(ms).toISOString() : null);
    });
    timer = setTimeout(() => {
      try {
        if (child && typeof child.kill === "function") child.kill();
      } catch {
        // Best effort.
      }
      finish(null);
    }, timeoutMs);
  });
}

export function createDefaultProcessProbe() {
  return {
    isAlive: isProcessAlive,
    getStartTime: getProcessStartTime,
    ownStartTime: ownProcessStartTime
  };
}
