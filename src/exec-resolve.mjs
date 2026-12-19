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
  let text = String(value);
  text = text.replace(/(\\*)"/g, (_, backslashes) => backslashes + backslashes + '""');
  text = text.replace(/(\\+)$/, "$1$1");
  return '"' + text + '"';
}
function assertCmdWrapperSafe(resolvedPath, args) {
  const checkToken = (value, field, index) => {
    if (/[\r\n]/.test(value)) {
      const detail = field === "command"
        ? { field, reason: "line_break" }
        : { field, index, reason: "line_break" };
      throw invalidCommand("Windows .cmd/.bat wrapper input must not contain CR or LF characters.", detail);
    }
    if (value.includes("%") || value.includes("!")) {
      const detail = field === "command"
        ? { field, reason: "unsafe_cmd_character" }
        : { field, index, reason: "unsafe_cmd_character" };
      throw invalidCommand(
        "Windows .cmd/.bat wrapper input must not contain % or ! because cmd.exe expansion cannot be safely quoted.",
        detail
      );
    }
  };
  checkToken(resolvedPath, "command");
  for (let index = 0; index < args.length; index += 1) {
    checkToken(args[index], "args", index);
  }
}
function splitBatchCommands(line) {
  const segments = [];
  let start = 0;
  let inQuotes = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (inQuotes) continue;
    if (char === "&" || char === "|") {
      segments.push(line.slice(start, index));
      while (index + 1 < line.length && (line[index + 1] === "&" || line[index + 1] === "|")) {
        index += 1;
      }
      start = index + 1;
    }
  }
  segments.push(line.slice(start));
  return segments.map((segment) => segment.trim()).filter((segment) => segment.length > 0);
}

function tokenizeBatchSegment(segment) {
  const tokens = [];
  const pattern = /"([^"]*)"|(\S+)/g;
  let match;
  while ((match = pattern.exec(segment)) !== null) {
    tokens.push(match[1] !== undefined ? match[1] : match[2]);
  }
  return tokens;
}

function isAllowedLeadingBatchSegment(segment) {
  const lower = segment.trim().toLowerCase();
  if (lower === "endlocal" || lower === "@endlocal") return true;
  if (/^@?setlocal(?:\s+enabledelayedexpansion)?$/.test(lower)) return true;
  if (/^@?goto\s+\S+(?:\s+2>nul)?$/.test(lower)) return true;
  if (/^@?title\s+%comspec%$/.test(lower)) return true;
  return false;
}

function hasNodeProgAssignment(content) {
  const lines = content.split(/\r?\n/);
  for (const line of lines) {
    const match = /^\s*@?set\s+(?:"_prog=(.*?)"|_prog=(.*))$/i.exec(line);
    if (match === null) continue;
    const rawValue = (match[1] ?? match[2] ?? "").trim().replace(/^"(.*)"$/, "$1");
    const value = rawValue.toLowerCase().replace(/\//g, "\\");
    if (value === "node" || value === "node.exe" || value === "%~dp0\\node.exe" || value === "%dp0%\\node.exe") {
      return true;
    }
  }
  return false;
}

function isNodeCommandToken(token, hasNodeProg) {
  const normalized = token.replace(/\//g, "\\").toLowerCase();
  if (normalized === "node" || normalized === "node.exe") return true;
  if (normalized === "%~dp0\\node.exe" || normalized === "%dp0%\\node.exe") return true;
  if (normalized === "%_prog%" && hasNodeProg) return true;
  return false;
}

function resolveShimEntryToken(token, shimDir) {
  if (token.includes('"')) return null;
  const normalized = token.replace(/\//g, "\\");
  const lower = normalized.toLowerCase();
  let remainder;
  if (lower.startsWith("%~dp0")) {
    remainder = normalized.slice(5);
  } else if (lower.startsWith("%dp0%")) {
    remainder = normalized.slice(5);
  } else {
    return null;
  }
  remainder = remainder.replace(/^\\+/, "");
  if (remainder.length === 0) return null;
  if (remainder.includes("%")) return null;
  if (/^[A-Za-z]:/.test(remainder) || remainder.startsWith("\\\\")) return null;
  const relativePath = remainder.replace(/\\/g, "/");
  if (relativePath.includes(":")) return null;
  const segments = relativePath.split("/");
  if (segments[0] !== "node_modules" && segments[0] !== "..") return null;
  if (segments[0] === "node_modules" && segments.includes("..")) return null;
  const resolved = path.resolve(shimDir, relativePath);
  if (!NODE_SCRIPT_EXTENSIONS.has(extensionOf(resolved))) return null;
  if (!isFile(resolved)) return null;
  return resolved;
}

function matchNodeInvocationSegment(segment, shimDir, hasNodeProg) {
  const tokens = tokenizeBatchSegment(segment);
  if (tokens.length === 3 && tokens[2] === "%*" && isNodeCommandToken(tokens[0], hasNodeProg)) {
    return resolveShimEntryToken(tokens[1], shimDir);
  }
  if (tokens.length === 2 && tokens[1] === "%*") {
    return resolveShimEntryToken(tokens[0], shimDir);
  }
  return null;
}

function findShimEntryInLine(line, shimDir, hasNodeProg) {
  const trimmed = line.trim();
  if (trimmed === "") return null;
  if (/^@?(?:rem(?:\s|$)|::|echo(?:\s|$))/i.test(trimmed)) return null;
  const segments = splitBatchCommands(trimmed);
  if (segments.length === 0) return null;
  for (let index = 0; index < segments.length - 1; index += 1) {
    if (!isAllowedLeadingBatchSegment(segments[index])) return null;
  }
  return matchNodeInvocationSegment(segments[segments.length - 1], shimDir, hasNodeProg);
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
  const hasNodeProg = hasNodeProgAssignment(content);
  const entries = new Map();
  for (const line of content.split(/\r?\n/)) {
    const entry = findShimEntryInLine(line, shimDir, hasNodeProg);
    if (entry === null) continue;
    const key = process.platform === "win32" ? entry.toLowerCase() : entry;
    if (!entries.has(key)) entries.set(key, entry);
  }
  if (entries.size !== 1) return null;
  const candidate = Array.from(entries.values())[0];
  return {
    spawnCommand: process.execPath,
    spawnArgs: [candidate, ...args],
    spawnOptions: {},
    resolvedPath,
    shimType: "npm-node-shim"
  };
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

function assertPs1Safe(resolvedPath, args) {
  if (/[\r\n]/.test(resolvedPath)) {
    throw invalidCommand("PowerShell script path must not contain CR or LF characters.", { field: "command" });
  }
  for (let index = 0; index < args.length; index += 1) {
    if (/[\r\n]/.test(args[index])) {
      throw invalidCommand("PowerShell script arguments must not contain CR or LF characters.", { field: "args", index });
    }
  }
}

function resolvePs1(resolvedPath, args, env, cwd) {
  assertPs1Safe(resolvedPath, args);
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
