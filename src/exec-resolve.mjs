import fs from "node:fs";
import path from "node:path";
import { createError } from "./errors.mjs";

const MAX_CMD_SHIM_BYTES = 16 * 1024;
const DEFAULT_WINDOWS_PATHEXT = Object.freeze([".com", ".exe", ".bat", ".cmd"]);
const NODE_SCRIPT_EXTENSIONS = new Set([".js", ".mjs", ".cjs"]);
const WINDOWS_NATIVE_EXTENSIONS = new Set([".exe", ".com"]);
const WINDOWS_SCRIPT_EXTENSIONS = new Set([".cmd", ".bat"]);

function invalidCommand(message, details = {}) {
  return createError("invalid_command", message, { retryable: false, details });
}

function executableNotFound(command, platform) {
  return createError("executable_not_found", `Executable "${command}" was not found on platform ${platform}.`, {
    retryable: false,
    details: { command, platform }
  });
}

function validateCommandInput(command, args) {
  if (typeof command !== "string" || command.length === 0 || command.trim() === "") {
    throw invalidCommand("command must be a non-empty string.", { field: "command" });
  }
  if (command.includes("\0") || command.includes("\r") || command.includes("\n")) {
    throw invalidCommand("command must not contain NUL, CR or LF characters.", { field: "command" });
  }
  if (!Array.isArray(args)) {
    throw invalidCommand("args must be an array of strings.", { field: "args" });
  }
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (typeof arg !== "string" || arg.includes("\0")) {
      throw invalidCommand(`args[${index}] must be a string without NUL characters.`, { field: "args", index });
    }
  }
}

function getEnvValue(env, name, platform) {
  if (env === null || typeof env !== "object") return undefined;
  if (Object.prototype.hasOwnProperty.call(env, name)) return env[name];
  if (platform === "win32") {
    const lower = name.toLowerCase();
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === lower) return env[key];
    }
  }
  return undefined;
}

function isFile(candidate) {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function isPosixExecutable(candidate) {
  if (!isFile(candidate)) return false;
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function extensionOf(value) {
  const normalized = value.replace(/\\/g, "/");
  const base = normalized.slice(normalized.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  return base.slice(dot).toLowerCase();
}

function nativeLaunch(resolvedPath, args) {
  return {
    spawnCommand: resolvedPath,
    spawnArgs: [...args],
    spawnOptions: {},
    resolvedPath,
    shimType: "native"
  };
}

function resolveDirectNodeScript(command, args, cwd) {
  const extension = extensionOf(command);
  if (!NODE_SCRIPT_EXTENSIONS.has(extension)) return null;
  const candidate = path.resolve(cwd, command.replace(/\\/g, "/"));
  if (!isFile(candidate)) return null;
  return {
    spawnCommand: process.execPath,
    spawnArgs: [candidate, ...args],
    spawnOptions: {},
    resolvedPath: candidate,
    shimType: "npm-node-shim"
  };
}

function resolvePosix(command, args, env, cwd, platform) {
  if (command.includes("/")) {
    const candidate = path.resolve(cwd, command);
    if (!isPosixExecutable(candidate)) throw executableNotFound(command, platform);
    return nativeLaunch(candidate, args);
  }
  const pathValue = env && typeof env.PATH === "string" ? env.PATH : "";
  const directories = pathValue.split(":");
  for (const entry of directories) {
    if (entry === "") continue;
    const candidate = path.resolve(cwd, entry, command);
    if (isPosixExecutable(candidate)) return nativeLaunch(candidate, args);
  }
  throw executableNotFound(command, platform);
}

function parseWindowsPathExt(env) {
  const raw = getEnvValue(env, "PATHEXT", "win32");
  const parsed = typeof raw === "string" && raw.trim() !== ""
    ? raw
      .split(";")
      .map((entry) => entry.trim().replace(/^"(.*)"$/, "$1").toLowerCase())
      .filter((entry) => /^\.[a-z0-9]+$/.test(entry))
    : [];
  return parsed.length > 0 ? Array.from(new Set(parsed)) : [...DEFAULT_WINDOWS_PATHEXT];
}

function unique(values) {
  return Array.from(new Set(values));
}

function splitWindowsPath(env) {
  const raw = getEnvValue(env, "PATH", "win32");
  if (typeof raw !== "string") return [];
  return raw
    .split(";")
    .map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
    .filter((entry) => entry.length > 0);
}

function quoteCmdArgument(value) {
  return `"${String(value).replace(/"/g, '""')}"`;
}

function assertCmdWrapperSafe(resolvedPath, args) {
  if (/[\r\n]/.test(resolvedPath)) {
    throw invalidCommand("Windows command path must not contain CR or LF characters for .cmd/.bat wrappers.", {
      field: "command"
    });
  }
  for (let index = 0; index < args.length; index += 1) {
    if (/[\r\n]/.test(args[index])) {
      throw invalidCommand(`args[${index}] must not contain CR or LF characters for .cmd/.bat wrappers.`, {
        field: "args",
        index
      });
    }
  }
}

function tryUnwrapNodeCmdShim(resolvedPath, args) {
  let stats;
  try {
    stats = fs.statSync(resolvedPath);
  } catch {
    return null;
  }
  if (!stats.isFile() || stats.size > MAX_CMD_SHIM_BYTES) return null;
  let content;
  try {
    content = fs.readFileSync(resolvedPath, "utf8");
  } catch {
    return null;
  }
  if (content.charCodeAt(0) === 0xfeff) content = content.slice(1);
  const shimDir = path.dirname(resolvedPath);
  const tokenPattern = /"([^"\r\n]+\.(?:js|mjs|cjs))"|'([^'\r\n]+\.(?:js|mjs|cjs))'|([^\s"'<>|&]+\.(?:js|mjs|cjs))/gi;
  let match;
  while ((match = tokenPattern.exec(content)) !== null) {
    const raw = match[1] ?? match[2] ?? match[3];
    if (!raw) continue;
    let expanded = raw
      .replace(/%~dp0/gi, `${shimDir}${path.sep}`)
      .replace(/%dp0%/gi, `${shimDir}${path.sep}`);
    if (expanded.includes("%")) continue;
    if (path.sep === "/") expanded = expanded.replace(/\\/g, "/").replace(/\/+/g, "/");
    const candidate = path.resolve(shimDir, expanded);
    if (!NODE_SCRIPT_EXTENSIONS.has(extensionOf(candidate))) continue;
    if (!isFile(candidate)) continue;
    return {
      spawnCommand: process.execPath,
      spawnArgs: [candidate, ...args],
      spawnOptions: {},
      resolvedPath,
      shimType: "npm-node-shim"
    };
  }
  return null;
}

function findPowerShell(env, cwd) {
  const directories = splitWindowsPath(env);
  for (const name of ["pwsh.exe", "powershell.exe"]) {
    for (const directory of directories) {
      const candidate = path.resolve(cwd, directory, name);
      if (isFile(candidate)) return candidate;
    }
  }
  return "powershell.exe";
}

function resolveCmdOrBat(resolvedPath, args, env, cwd) {
  const unwrapped = tryUnwrapNodeCmdShim(resolvedPath, args);
  if (unwrapped !== null) return unwrapped;
  assertCmdWrapperSafe(resolvedPath, args);
  const comspec = getEnvValue(env, "ComSpec", "win32") || "cmd.exe";
  const inner = [resolvedPath, ...args].map(quoteCmdArgument).join(" ");
  return {
    spawnCommand: comspec,
    spawnArgs: ["/d", "/s", "/c", `"${inner}"`],
    spawnOptions: { windowsVerbatimArguments: true },
    resolvedPath,
    shimType: "cmd-wrapper"
  };
}

function resolvePs1(resolvedPath, args, env, cwd) {
  const powerShell = findPowerShell(env, cwd);
  return {
    spawnCommand: powerShell,
    spawnArgs: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", resolvedPath, ...args],
    spawnOptions: {},
    resolvedPath,
    shimType: "ps1-wrapper"
  };
}

function resolveWindows(command, args, env, cwd, platform) {
  const normalized = command.replace(/\\/g, "/");
  const explicitExt = extensionOf(normalized);
  const pathExt = parseWindowsPathExt(env);
  const nativeExts = unique([...pathExt.filter((ext) => WINDOWS_NATIVE_EXTENSIONS.has(ext)), ".exe", ".com"]);
  const scriptExts = unique([...pathExt.filter((ext) => WINDOWS_SCRIPT_EXTENSIONS.has(ext)), ".cmd", ".bat"]);
  const supportedExplicit = new Set([...nativeExts, ...scriptExts, ".ps1"]);

  const candidates = [];
  if (normalized.includes("/")) {
    const base = path.resolve(cwd, normalized);
    if (explicitExt) {
      if (supportedExplicit.has(explicitExt)) candidates.push(base);
    } else {
      for (const ext of [...nativeExts, ...scriptExts]) candidates.push(`${base}${ext}`);
    }
  } else {
    const directories = splitWindowsPath(env);
    if (explicitExt) {
      if (supportedExplicit.has(explicitExt)) {
        for (const directory of directories) {
          candidates.push(path.resolve(cwd, directory, normalized));
        }
      }
    } else {
      for (const directory of directories) {
        for (const ext of [...nativeExts, ...scriptExts]) {
          candidates.push(path.resolve(cwd, directory, `${normalized}${ext}`));
        }
      }
    }
  }

  for (const candidate of candidates) {
    if (!isFile(candidate)) continue;
    const foundExt = extensionOf(candidate);
    if (WINDOWS_NATIVE_EXTENSIONS.has(foundExt)) return nativeLaunch(candidate, args);
    if (WINDOWS_SCRIPT_EXTENSIONS.has(foundExt)) return resolveCmdOrBat(candidate, args, env, cwd);
    if (foundExt === ".ps1") return resolvePs1(candidate, args, env, cwd);
  }
  throw executableNotFound(command, platform);
}

export function resolveCommandLaunch({
  command,
  args = [],
  env = process.env,
  cwd = process.cwd(),
  platform = process.platform
} = {}) {
  validateCommandInput(command, args);
  const launchArgs = [...args];
  if (command === process.execPath) {
    return nativeLaunch(command, launchArgs);
  }
  const directNodeScript = resolveDirectNodeScript(command, launchArgs, cwd);
  if (directNodeScript !== null) return directNodeScript;
  if (platform === "win32") return resolveWindows(command, launchArgs, env, cwd, platform);
  return resolvePosix(command, launchArgs, env, cwd, platform);
}
