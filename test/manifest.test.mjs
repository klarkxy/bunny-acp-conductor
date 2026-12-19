import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateConfig } from "../src/profiles.mjs";
import { TOOL_NAMES } from "../src/tool-schemas.mjs";
import { validatePackage } from "../scripts/validate-package.mjs";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

function readJson(relativePath) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, relativePath), "utf8"));
}

test("plugin manifest contains the contract fields and references existing capabilities", () => {
  const manifest = readJson(".minimax-plugin/plugin.json");
  assert.deepEqual(manifest, {
    schemaVersion: 1,
    name: "bunny-acp-conductor",
    displayName: "Bunny ACP Conductor",
    version: "0.1.0",
    description: "Connect Bunny to external ACP agents while maintaining task and session mappings.",
    author: "klarkxy",
    icon: "icon.png",
    category: "Code",
    exampleQueries: [
      "Create an ACP task for this implementation request",
      "Check the status of the ACP task and collect its result",
      "Continue the ACP task in the same session"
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

test("Skill frontmatter matches the directory and body stays generic while covering all nine tools", () => {
  const skillPath = "skills/acp-conductor/SKILL.md";
  const text = fs.readFileSync(path.join(ROOT, skillPath), "utf8");
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  assert.ok(match, "frontmatter must exist");
  const fields = {};
  for (const line of match[1].split(/\r?\n/)) {
    const separator = line.indexOf(":");
    if (separator > 0) fields[line.slice(0, separator).trim()] = line.slice(separator + 1).trim();
  }
  assert.equal(fields.name, "acp-conductor");
  assert.ok(fields.description.length > 20);
  for (const toolName of TOOL_NAMES) {
    assert.ok(text.includes(toolName), `skill should mention ${toolName}`);
  }
  assert.equal(text.includes("klarkxy"), false);
  assert.equal(text.includes("github.com"), false);
  assert.equal(text.includes("bunny-acp-conductor"), false);
  assert.equal(text.includes("Issue #"), false);
  assert.doesNotMatch(text, /[A-Za-z]:[\\/]Users[\\/]/i);
  assert.equal(/[\u4e00-\u9fff]/.test(text), true);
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
