import fs from "node:fs";
import { spawnSync } from "node:child_process";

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

export function createDefaultProcessProbe() {
  return {
    isAlive: isProcessAlive,
    getStartTime: getProcessStartTime,
    ownStartTime: ownProcessStartTime
  };
}
