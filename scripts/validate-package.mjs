import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const NAME_PATTERN = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;
const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SAFE_RELATIVE_PATH = /^[A-Za-z0-9._/-]+$/;
const RESERVED_WINDOWS_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const EXECUTABLE_EXTENSIONS = new Set([".exe", ".dll", ".so", ".dylib", ".node", ".bat", ".cmd", ".ps1", ".sh", ".com", ".msi"]);
const MANIFEST_ALLOWED_KEYS = new Set([
  "schemaVersion",
  "name",
  "displayName",
  "version",
  "description",
  "author",
  "icon",
  "category",
  "exampleQueries",
  "apps",
  "mcpServers",
  "skills"
]);
const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  /Authorization\s*:\s*Bearer\s+[A-Za-z0-9._~+/-]{20,}/i
];

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readJson(root, relativePath, errors) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, relativePath), "utf8"));
  } catch (error) {
    errors.push(`${relativePath}: invalid JSON (${error.message})`);
    return null;
  }
}

function checkRelativePath(relativePath, errors, label = "path") {
  const before = errors.length;
  if (!SAFE_RELATIVE_PATH.test(relativePath)) {
    errors.push(`${label} "${relativePath}": must contain only ASCII letters, digits, dot, underscore, hyphen and forward slash`);
  }
  if (relativePath.startsWith("/") || relativePath.includes("//") || relativePath.includes("\\")) {
    errors.push(`${label} "${relativePath}": must be a normalized relative path`);
  }
  const segments = relativePath.split("/");
  if (segments.length > 16) errors.push(`${label} "${relativePath}": path depth exceeds 16 segments`);
  if (Buffer.byteLength(relativePath, "utf8") > 512) errors.push(`${label} "${relativePath}": path exceeds 512 bytes`);
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      errors.push(`${label} "${relativePath}": contains an empty or traversal segment`);
    }
    if (Buffer.byteLength(segment, "utf8") > 128) {
      errors.push(`${label} "${relativePath}": segment "${segment}" exceeds 128 bytes`);
    }
    if (RESERVED_WINDOWS_NAME.test(segment)) {
      errors.push(`${label} "${relativePath}": segment "${segment}" is a reserved Windows name`);
    }
  }
  return errors.length === before;
}

function looksLikeExecutable(bytes, relativePath) {
  const extension = path.posix.extname(relativePath).toLowerCase();
  if (EXECUTABLE_EXTENSIONS.has(extension)) return true;
  if (bytes.length >= 2 && bytes[0] === 0x4d && bytes[1] === 0x5a) return true;
  if (bytes.length >= 4 && bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) return true;
  if (bytes.length >= 4) {
    const magic = bytes.readUInt32BE(0);
    if ([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe].includes(magic)) return true;
  }
  return false;
}

function enterDirectory(directory, root, state) {
  const entries = fs.readdirSync(directory, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (directory === root && entry.name === ".git") continue;
    const relativePath = path.relative(root, fullPath).split(path.sep).join("/");
    state.entries += 1;
    const stats = fs.lstatSync(fullPath);
    if (stats.isSymbolicLink()) {
      state.errors.push(`package path "${relativePath}": symbolic links are not allowed`);
      continue;
    }
    checkRelativePath(relativePath, state.errors, "package path");
    if (stats.isDirectory()) {
      if (relativePath === "node_modules" || relativePath.endsWith("/node_modules")) {
        state.errors.push(`package path "${relativePath}": node_modules is not allowed in the plugin package`);
        continue;
      }
      state.seenPaths.set(relativePath.toLowerCase(), relativePath);
      enterDirectory(fullPath, root, state);
      continue;
    }
    if (!stats.isFile()) {
      state.errors.push(`package path "${relativePath}": only regular files and directories are allowed`);
      continue;
    }
    if (stats.nlink > 1) {
      state.errors.push(`package path "${relativePath}": hard links are not allowed`);
    }
    const lower = relativePath.toLowerCase();
    if (state.seenPaths.has(lower)) {
      state.errors.push(`package path "${relativePath}": case-insensitive collision with "${state.seenPaths.get(lower)}"`);
    } else {
      state.seenPaths.set(lower, relativePath);
    }
    state.files.add(relativePath);
    state.fileList.push(relativePath);
    state.fileCount += 1;
    state.totalBytes += stats.size;
    if (stats.size > state.largestFile.bytes) {
      state.largestFile = { path: relativePath, bytes: stats.size };
    }
    if (stats.size > 16 * 1024 * 1024) {
      state.errors.push(`package file "${relativePath}": exceeds 16 MiB`);
    }
    const bytes = fs.readFileSync(fullPath);
    if (looksLikeExecutable(bytes, relativePath)) {
      state.errors.push(`package file "${relativePath}": executable or platform-specific binary is not allowed`);
    }
    if (relativePath === ".gitmodules") {
      state.errors.push(`package file "${relativePath}": git submodules are not allowed`);
    }
    const extension = path.posix.extname(relativePath).toLowerCase();
    if (IMAGE_EXTENSIONS.has(extension)) {
      if (relativePath !== "icon.png" && relativePath !== "icon.jpg" && relativePath !== "icon.jpeg" && relativePath !== "icon.webp") {
        // Additional image assets are allowed, but still check for embedded secret strings below only for text files.
      }
      continue;
    }
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
      state.errors.push(`package file "${relativePath}": UTF-8 BOM is not allowed`);
    }
    let text;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      state.errors.push(`package file "${relativePath}": must be valid UTF-8`);
      continue;
    }
    if (text.startsWith("version https://git-lfs.github.com/spec/")) {
      state.errors.push(`package file "${relativePath}": Git LFS pointers are not allowed`);
    }
    for (const pattern of SECRET_PATTERNS) {
      if (pattern.test(text)) {
        state.errors.push(`package file "${relativePath}": looks like it contains a credential or secret`);
        break;
      }
    }
    if (relativePath === "package.json") {
      try {
        const pkg = JSON.parse(text);
        const scripts = isPlainObject(pkg.scripts) ? pkg.scripts : {};
        for (const forbidden of ["preinstall", "install", "postinstall"]) {
          if (Object.prototype.hasOwnProperty.call(scripts, forbidden)) {
            state.errors.push(`package.json: lifecycle script "${forbidden}" is not allowed`);
          }
        }
      } catch (error) {
        state.errors.push(`package.json: invalid JSON (${error.message})`);
      }
    }
  }
}

function validateSkill(root, relativePath, files, errors) {
  if (!/^skills\/[a-z0-9][a-z0-9._-]*\/SKILL\.md$/.test(relativePath)) {
    errors.push(`manifest skills entry "${relativePath}": must match skills/<name>/SKILL.md`);
    return;
  }
  if (!files.has(relativePath)) {
    errors.push(`manifest skills entry "${relativePath}": file does not exist`);
    return;
  }
  const text = fs.readFileSync(path.join(root, relativePath), "utf8");
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) {
    errors.push(`${relativePath}: YAML frontmatter is required`);
    return;
  }
  const fields = {};
  for (const line of match[1].split(/\r?\n/)) {
    const separator = line.indexOf(":");
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim();
    let value = line.slice(separator + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    fields[key] = value;
  }
  const directoryName = relativePath.split("/")[1];
  if (fields.name !== directoryName) {
    errors.push(`${relativePath}: frontmatter name must equal the skill directory name "${directoryName}"`);
  }
  if (typeof fields.description !== "string" || fields.description.trim() === "") {
    errors.push(`${relativePath}: frontmatter description must be non-empty`);
  }
}

function validateManifest(root, files, errors) {
  const manifestPath = ".minimax-plugin/plugin.json";
  if (!files.has(manifestPath)) {
    errors.push(`${manifestPath}: required manifest file is missing`);
    return null;
  }
  const manifest = readJson(root, manifestPath, errors);
  if (!isPlainObject(manifest)) {
    errors.push(`${manifestPath}: manifest must be a JSON object`);
    return null;
  }
  for (const key of Object.keys(manifest)) {
    if (!MANIFEST_ALLOWED_KEYS.has(key)) {
      errors.push(`${manifestPath}: field "${key}" is not supported in this manifest`);
    }
  }
  if (manifest.schemaVersion !== 1) errors.push(`${manifestPath}: schemaVersion must be 1`);
  if (typeof manifest.name !== "string" || manifest.name.length > 80 || !NAME_PATTERN.test(manifest.name)) {
    errors.push(`${manifestPath}: name must match ${NAME_PATTERN.source} and be at most 80 characters`);
  }
  if (typeof manifest.displayName !== "string" || manifest.displayName.trim() === "") {
    errors.push(`${manifestPath}: displayName must be a non-empty string`);
  }
  if (typeof manifest.version !== "string" || !SEMVER_PATTERN.test(manifest.version)) {
    errors.push(`${manifestPath}: version must be a SemVer string`);
  }
  if (typeof manifest.description !== "string" || manifest.description.trim() === "") {
    errors.push(`${manifestPath}: description must be a non-empty string`);
  }
  if (typeof manifest.author !== "string" || manifest.author.trim() === "") {
    errors.push(`${manifestPath}: author must be a non-empty string`);
  }
  if (typeof manifest.category !== "string" || manifest.category.trim() === "") {
    errors.push(`${manifestPath}: category must be a non-empty string`);
  }
  if (typeof manifest.icon !== "string" || !SAFE_RELATIVE_PATH.test(manifest.icon)) {
    errors.push(`${manifestPath}: icon must be a package-relative ASCII path`);
  } else {
    const ext = path.posix.extname(manifest.icon).toLowerCase();
    if (![".png", ".jpg", ".jpeg", ".webp"].includes(ext)) {
      errors.push(`${manifestPath}: icon must use .png, .jpg, .jpeg or .webp`);
    }
    if (!files.has(manifest.icon)) {
      errors.push(`${manifestPath}: icon "${manifest.icon}" does not exist`);
    }
  }
  if (!Array.isArray(manifest.exampleQueries) || manifest.exampleQueries.length > 3 ||
      manifest.exampleQueries.some((item) => typeof item !== "string" || item.trim() === "")) {
    errors.push(`${manifestPath}: exampleQueries must contain 0-3 non-empty strings`);
  }
  let capabilityCount = 0;
  for (const field of ["apps", "mcpServers", "skills"]) {
    if (!Array.isArray(manifest[field])) {
      errors.push(`${manifestPath}: ${field} must be an array`);
      continue;
    }
    capabilityCount += manifest[field].length;
    manifest[field].forEach((entry, index) => {
      if (typeof entry !== "string" || !SAFE_RELATIVE_PATH.test(entry)) {
        errors.push(`${manifestPath}: ${field}[${index}] must be a package-relative ASCII path`);
      }
    });
  }
  if (capabilityCount === 0) {
    errors.push(`${manifestPath}: at least one capability array must be non-empty`);
  }
  if (Array.isArray(manifest.apps)) {
    for (const appPath of manifest.apps) {
      if (typeof appPath === "string" && SAFE_RELATIVE_PATH.test(appPath) && !files.has(appPath)) {
        errors.push(`${manifestPath}: app "${appPath}" does not exist`);
      }
    }
  }
  if (Array.isArray(manifest.mcpServers)) {
    for (const mcpPath of manifest.mcpServers) {
      if (typeof mcpPath !== "string" || !SAFE_RELATIVE_PATH.test(mcpPath)) continue;
      if (!mcpPath.endsWith(".mcp.json") || mcpPath.includes("/")) {
        errors.push(`${manifestPath}: mcpServers entry "${mcpPath}" must be a root-level *.mcp.json file`);
      }
      if (!files.has(mcpPath)) {
        errors.push(`${manifestPath}: MCP declaration "${mcpPath}" does not exist`);
        continue;
      }
      validateMcpConfig(root, mcpPath, files, errors);
    }
  }
  if (Array.isArray(manifest.skills)) {
    for (const skillPath of manifest.skills) {
      if (typeof skillPath !== "string" || !SAFE_RELATIVE_PATH.test(skillPath)) continue;
      validateSkill(root, skillPath, files, errors);
    }
  }
  return manifest;
}

function validateMcpConfig(root, relativePath, files, errors) {
  const config = readJson(root, relativePath, errors);
  if (!isPlainObject(config)) {
    errors.push(`${relativePath}: MCP declaration must be a JSON object`);
    return;
  }
  if (config.schemaVersion !== 1) errors.push(`${relativePath}: schemaVersion must be 1`);
  if (!isPlainObject(config.mcpServers) || Object.keys(config.mcpServers).length === 0) {
    errors.push(`${relativePath}: mcpServers must be a non-empty object`);
    return;
  }
  for (const [serverName, server] of Object.entries(config.mcpServers)) {
    if (!NAME_PATTERN.test(serverName) || serverName.length > 80) {
      errors.push(`${relativePath}: MCP server name "${serverName}" must match ${NAME_PATTERN.source}`);
    }
    if (!isPlainObject(server)) {
      errors.push(`${relativePath}: MCP server "${serverName}" must be an object`);
      continue;
    }
    if (!["stdio", "streamable-http", "sse"].includes(server.type)) {
      errors.push(`${relativePath}: MCP server "${serverName}" type must be stdio, streamable-http or sse`);
    }
    if (server.type === "stdio") {
      if (typeof server.command !== "string" || server.command.trim() === "") {
        errors.push(`${relativePath}: MCP server "${serverName}" command must be a non-empty PATH executable name`);
      } else if (server.command.includes("/") || server.command.includes("\\")) {
        errors.push(`${relativePath}: MCP server "${serverName}" command must not contain path separators`);
      }
      if (!Array.isArray(server.args) || server.args.some((arg) => typeof arg !== "string")) {
        errors.push(`${relativePath}: MCP server "${serverName}" args must be an array of strings`);
      } else {
        for (const arg of server.args) {
          if (arg.startsWith("/") || /^[A-Za-z]:[\\/]/.test(arg) || arg.startsWith("\\\\") || arg.includes("\\")) {
            errors.push(`${relativePath}: MCP server "${serverName}" arg "${arg}" must be a relative path using forward slashes`);
            continue;
          }
          if (arg.startsWith("./") || arg.startsWith("../")) {
            const resolved = path.posix.normalize(arg);
            if (resolved.startsWith("../")) {
              errors.push(`${relativePath}: MCP server "${serverName}" arg "${arg}" escapes the package root`);
            } else if (!files.has(resolved)) {
              errors.push(`${relativePath}: MCP server "${serverName}" arg "${arg}" does not exist in the package`);
            }
          }
        }
      }
      if (server.timeout !== undefined && (typeof server.timeout !== "number" || !Number.isInteger(server.timeout) || server.timeout <= 0)) {
        errors.push(`${relativePath}: MCP server "${serverName}" timeout must be a positive integer`);
      }
      if (server.url !== undefined || server.headers !== undefined) {
        errors.push(`${relativePath}: MCP server "${serverName}" stdio declaration must not include url or headers`);
      }
      if (server.env !== undefined && (!isPlainObject(server.env) || Object.keys(server.env).length > 0)) {
        errors.push(`${relativePath}: MCP server "${serverName}" must not declare env values in the package`);
      }
    }
  }
}

export function validatePackage(root = process.cwd()) {
  const rootPath = path.resolve(root);
  const state = {
    errors: [],
    files: new Set(),
    fileList: [],
    seenPaths: new Map(),
    entries: 0,
    fileCount: 0,
    totalBytes: 0,
    largestFile: { path: "", bytes: 0 }
  };
  try {
    enterDirectory(rootPath, rootPath, state);
  } catch (error) {
    state.errors.push(`package root: unable to scan package (${error.message})`);
  }
  if (state.fileCount > 1024) state.errors.push(`package: file count ${state.fileCount} exceeds 1024`);
  if (state.entries > 2048) state.errors.push(`package: entry count ${state.entries} exceeds 2048`);
  if (state.totalBytes > 64 * 1024 * 1024) state.errors.push("package: total uncompressed size exceeds 64 MiB");
  validateManifest(rootPath, state.files, state.errors);
  return {
    ok: state.errors.length === 0,
    errors: state.errors,
    stats: {
      entries: state.entries,
      files: state.fileCount,
      totalBytes: state.totalBytes,
      largestFile: state.largestFile
    }
  };
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const root = process.argv[2] ? path.resolve(process.argv[2]) : process.cwd();
  const result = validatePackage(root);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exitCode = result.ok ? 0 : 1;
}
