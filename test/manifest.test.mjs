import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateConfig } from "../src/profiles.mjs";
import { validateToolInput } from "../src/tools.mjs";
import { validatePackage } from "../scripts/validate-package.mjs";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

const V2_TOOL_NAMES = [
  "acp_discover_agents",
  "acp_dispatch",
  "acp_inspect",
  "acp_respond_permission",
  "acp_cancel"
];

const LEGACY_TOOL_NAMES = [
  "acp_list_agents",
  "acp_create_task",
  "acp_follow_up",
  "acp_get_status",
  "acp_wait",
  "acp_list_events",
  "acp_get_result",
  "acp_get_transcript",
  "acp_cancel_task"
];

const V2_CONTRACT_FILES = [
  "skills/acp-conductor/SKILL.md",
  "README.md",
  "CHANGELOG.md",
  "docs/tool-reference.md",
  "docs/agent-matrix.md",
  "docs/security-and-operations.md",
  "docs/release-checklist.md",
  "scripts/run-agent-matrix.mjs"
];

function readJson(relativePath) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, relativePath), "utf8"));
}

function readText(relativePath) {
  return fs.readFileSync(path.join(ROOT, relativePath), "utf8");
}

test("plugin manifest contains the contract fields and references existing capabilities", () => {
  const manifest = readJson(".minimax-plugin/plugin.json");
  assert.deepEqual(manifest, {
    schemaVersion: 1,
    name: "bunny-acp-conductor",
    displayName: "Bunny ACP Conductor",
    version: "0.1.0",
    description: "Discover local ACP and Codex CLI agents and dispatch, inspect, approve and cancel their tasks from Bunny.",
    author: "klarkxy",
    icon: "icon.png",
    category: "Code",
    exampleQueries: [
      "Discover the ACP and Codex CLI agents installed on this machine",
      "Dispatch a code review task to a local ACP agent",
      "Inspect the running ACP task and respond to its permission request"
    ],
    apps: [],
    mcpServers: ["bunny-acp-conductor.mcp.json"],
    skills: ["skills/acp-conductor/SKILL.md"]
  });
  assert.ok(manifest.exampleQueries.length >= 1 && manifest.exampleQueries.length <= 3);
  assert.equal(manifest.version.split(".").length, 3);

  const icon = fs.readFileSync(path.join(ROOT, manifest.icon));
  assert.deepEqual([...icon.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.ok(icon.length < 16 * 1024 * 1024);

  for (const relativePath of [...manifest.mcpServers, ...manifest.skills]) {
    assert.equal(fs.existsSync(path.join(ROOT, relativePath)), true, relativePath);
  }
});

test("MCP declaration uses a PATH interpreter and relative package script arguments", () => {
  const manifest = readJson(".minimax-plugin/plugin.json");
  const [mcpPath] = manifest.mcpServers;
  const declaration = readJson(mcpPath);
  assert.deepEqual(declaration, {
    schemaVersion: 1,
    mcpServers: {
      "bunny-acp-conductor": {
        type: "stdio",
        command: "node",
        args: ["./server.mjs"],
        description: "Local ACP client tools for Bunny",
        timeout: 120000
      }
    }
  });
  const server = declaration.mcpServers["bunny-acp-conductor"];
  assert.equal(server.command.includes("/"), false);
  assert.equal(server.command.includes("\\"), false);
  assert.equal(server.args[0].startsWith("./"), true);
  assert.equal(fs.existsSync(path.join(ROOT, server.args[0])), true);
  assert.equal(JSON.stringify(declaration).includes("http://"), false);
  assert.equal(JSON.stringify(declaration).includes("https://"), false);
});

test("Skill frontmatter matches the directory and body covers exactly the five v2 tools without legacy names", () => {
  const skillPath = "skills/acp-conductor/SKILL.md";
  const text = readText(skillPath);
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  assert.ok(match, "frontmatter must exist");
  const fields = {};
  for (const line of match[1].split(/\r?\n/)) {
    const separator = line.indexOf(":");
    if (separator > 0) fields[line.slice(0, separator).trim()] = line.slice(separator + 1).trim();
  }
  assert.equal(fields.name, "acp-conductor");
  assert.ok(fields.description.length > 20);

  const referenced = new Set(text.match(/\bacp_[a-z_]+\b/g) ?? []);
  assert.deepEqual([...referenced].sort(), [...V2_TOOL_NAMES].sort());
  for (const toolName of V2_TOOL_NAMES) {
    assert.ok(text.includes(toolName), "SKILL.md must reference " + toolName);
  }
  for (const legacyName of LEGACY_TOOL_NAMES) {
    assert.equal(text.includes(legacyName), false, "SKILL.md must not reference " + legacyName);
  }
  assert.equal(text.includes("config.json"), false, "SKILL.md must not require a static config.json");
  assert.equal(text.includes("klarkxy"), false);
  assert.equal(text.includes("github.com"), false);
  assert.equal(text.includes("bunny-acp-conductor"), false);
  assert.equal(text.includes("Issue #"), false);
  assert.doesNotMatch(text, /[A-Za-z]:[\\/]Users[\\/]/i);
  assert.equal(/[\u4e00-\u9fff]/.test(text), true);
});

test("v2 contract docs and matrix script use all five v2 tools and no legacy tool names", () => {
  for (const relativePath of V2_CONTRACT_FILES) {
    const text = readText(relativePath);
    for (const toolName of V2_TOOL_NAMES) {
      assert.ok(text.includes(toolName), relativePath + " must reference " + toolName);
    }
    for (const legacyName of LEGACY_TOOL_NAMES) {
      assert.equal(text.includes(legacyName), false, relativePath + " must not reference " + legacyName);
    }
    assert.doesNotMatch(text, /[A-Za-z]:[\\/]Users[\\/]/i, relativePath + " must not contain a local Windows user path");
    assert.doesNotMatch(text, /\/Users\/[A-Za-z0-9._-]+\//, relativePath + " must not contain a local macOS user path");
  }
});

test("JSON tool-call examples in README and tool-reference parse and pass v2 schema validation", () => {
  const checked = [];
  for (const relativePath of ["README.md", "docs/tool-reference.md"]) {
    const text = readText(relativePath);
    const blocks = [...text.matchAll(/^[ \t]*```json\r?\n([\s\S]*?)\r?\n[ \t]*```[ \t]*$/gm)];
    assert.ok(blocks.length > 0, relativePath + " should contain JSON examples");
    for (const [, raw] of blocks) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && Object.prototype.hasOwnProperty.call(parsed, "name")) {
        assert.equal(typeof parsed.name, "string", `${relativePath}: tool call example name must be a string`);
        assert.ok(V2_TOOL_NAMES.includes(parsed.name), `${relativePath}: unexpected tool example ${parsed.name}`);
        assert.ok(
          parsed.arguments && typeof parsed.arguments === "object" && !Array.isArray(parsed.arguments),
          `${relativePath} ${parsed.name}: tool call example must include a plain object arguments field`
        );
        const validation = validateToolInput(parsed.name, parsed.arguments);
        assert.equal(validation.ok, true, `${relativePath} ${parsed.name}: ${JSON.stringify(validation.error)}`);
        checked.push(`${relativePath}:${parsed.name}`);
      }
    }
  }
  assert.ok(checked.length >= 12, `expected at least 12 validated tool call examples, got ${checked.length}`);
  for (const toolName of V2_TOOL_NAMES) {
    assert.ok(checked.some((entry) => entry.endsWith(":" + toolName)), `missing validated JSON example for ${toolName}`);
  }
});

test("example config validates and package self-check passes", () => {
  const example = readJson("config.example.json");
  const config = validateConfig(example);
  assert.equal(config.ok, true, JSON.stringify(config.errors));

  const result = validatePackage(ROOT);
  assert.equal(result.ok, true, JSON.stringify(result.errors, null, 2));
  assert.deepEqual(result.errors, []);
  assert.ok(result.stats.files >= 15);
  assert.ok(result.stats.files <= 1024);
  assert.ok(result.stats.totalBytes <= 64 * 1024 * 1024);

  const pkg = readJson("package.json");
  assert.deepEqual(Object.keys(pkg.scripts).sort(), ["test", "validate:package"]);
  assert.equal(pkg.dependencies, undefined, "package.json must not declare runtime dependencies");
  for (const forbidden of ["preinstall", "install", "postinstall"]) {
    assert.equal(Object.prototype.hasOwnProperty.call(pkg.scripts, forbidden), false);
  }
});

test("package validator rejects an invalid manifest in a temporary package", (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bac-package-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(tempDir, ".minimax-plugin"));
  fs.writeFileSync(path.join(tempDir, ".minimax-plugin", "plugin.json"), JSON.stringify({
    schemaVersion: 1,
    name: "Bad_Name",
    displayName: "Bad",
    version: "1.0",
    description: "x",
    author: "x",
    icon: "icon.png",
    category: "Code",
    exampleQueries: [],
    apps: [],
    mcpServers: [],
    skills: []
  }));
  const result = validatePackage(tempDir);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.includes("name must match")));
  assert.ok(result.errors.some((error) => error.includes("version must be a SemVer")));
  assert.ok(result.errors.some((error) => error.includes("icon")));
  assert.ok(result.errors.some((error) => error.includes("at least one capability")));
});
