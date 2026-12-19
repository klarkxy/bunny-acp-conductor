import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_SETTINGS,
  PROFILE_DEFAULTS,
  buildSpawnEnvironment,
  formatConfigErrors,
  loadConfigFile,
  loadOptionalProfilesConfig,
  prepareLaunchPlan,
  validateConfig
} from "../src/profiles.mjs";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

function validProfile(overrides = {}) {
  return {
    profile_id: "example-agent",
    display_name: "Example Agent",
    command: "example-agent",
    args: ["acp"],
    env_passthrough: ["HTTPS_PROXY"],
    allowed_cwd_roots: ["/absolute/path/to/workspace"],
    permission: {
      default: "deny",
      allow: [
        {
          id: "read-workspace",
          tool_kinds: ["read", "search"],
          path_prefixes: ["/absolute/path/to/workspace"]
        }
      ]
    },
    ...overrides
  };
}

function validConfig(profileOverrides = {}) {
  return {
    schemaVersion: 1,
    profiles: [validProfile(profileOverrides)]
  };
}

function expectConfigErrors(raw, pathPart, messagePart) {
  const result = validateConfig(raw);
  assert.equal(result.ok, false, "config should be rejected");
  const matches = result.errors.some((error) =>
    error.path.includes(pathPart) && (messagePart === undefined || error.message.includes(messagePart))
  );
  assert.ok(matches, `expected error at ${pathPart} containing ${messagePart ?? "*"}, got ${JSON.stringify(result.errors)}`);
  return result.errors;
}

function realPath(target) {
  return typeof fs.realpathSync.native === "function" ? fs.realpathSync.native(target) : fs.realpathSync(target);
}

test("config.example.json validates with normalized defaults and contains no credentials or personal paths", () => {
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, "config.example.json"), "utf8"));
  const result = validateConfig(raw);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.config.schemaVersion, 1);
  assert.equal(result.config.profiles.length, raw.profiles.length);
  assert.deepEqual(result.config.settings, DEFAULT_SETTINGS);
  assert.equal(result.config.profiles[0].cancel_grace_ms, 10000);
  assert.equal(result.config.profiles[0].setup_timeout_ms, 30000);
  assert.equal(result.config.profiles[0].max_concurrent_turns, 4);
  assert.equal(result.config.profiles[0].permission.default, "deny");

  const text = JSON.stringify(raw);
  assert.doesNotMatch(text, /[A-Za-z]:[\\/]Users[\\/]/i);
  assert.doesNotMatch(text, /\/(?:home|Users)\/[^/"]+/);
  assert.doesNotMatch(text, /\b(?:sk|ghp|github_pat)_[A-Za-z0-9_-]{8,}/);
  assert.doesNotMatch(text, /-----BEGIN [A-Z ]*PRIVATE KEY-----/);
  assert.doesNotMatch(text, /[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/);
});

test("profile defaults and optional env apply when fields are omitted", () => {
  const profile = validProfile({
    allowed_cwd_roots: ["/workspace"],
    permission: { default: "deny", allow: [] }
  });
  profile.env_passthrough = [];
  const result = validateConfig({ schemaVersion: 1, profiles: [profile] });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  const normalized = result.config.profiles[0];
  assert.equal(normalized.cancel_grace_ms, PROFILE_DEFAULTS.cancel_grace_ms);
  assert.equal(normalized.setup_timeout_ms, PROFILE_DEFAULTS.setup_timeout_ms);
  assert.equal(normalized.max_concurrent_turns, PROFILE_DEFAULTS.max_concurrent_turns);
  assert.deepEqual(normalized.env, {});
  assert.deepEqual(normalized.permission, { default: "deny", allow: [] });
});

test("top-level config fields and schemaVersion are validated", () => {
  assert.equal(validateConfig(null).ok, false);
  assert.equal(validateConfig([]).ok, false);
  expectConfigErrors({ ...validConfig(), schemaVersion: 2 }, "$.schemaVersion", "newer than supported version 1");
  expectConfigErrors({ ...validConfig(), schemaVersion: "1" }, "$.schemaVersion", "must be 1");
  expectConfigErrors({ ...validConfig(), extra: true }, "$.extra", "unknown config field");
  expectConfigErrors({ schemaVersion: 1, profiles: "none" }, "$.profiles", "must be an array");
  expectConfigErrors({ schemaVersion: 1, profiles: [validProfile(), validProfile()] }, "$.profiles[1].profile_id", "duplicate profile_id");

  const settingsResult = validateConfig({
    ...validConfig(),
    settings: {
      result_page_default_chars: 5000,
      result_page_max_chars: 4000,
      transcript_page_default: 200,
      transcript_page_max: 100
    }
  });
  assert.equal(settingsResult.ok, false);
  assert.ok(settingsResult.errors.some((error) => error.path === "$.settings.result_page_default_chars"));
  assert.ok(settingsResult.errors.some((error) => error.path === "$.settings.transcript_page_default"));
  expectConfigErrors({ ...validConfig(), settings: { unknown_setting: 1 } }, "$.settings.unknown_setting", "unknown setting");
  expectConfigErrors({ ...validConfig(), settings: { max_event_bytes: 0 } }, "$.settings.max_event_bytes", "between 512 and 16777216");
  expectConfigErrors({ ...validConfig(), settings: { max_event_bytes: 511 } }, "$.settings.max_event_bytes", "between 512 and 16777216");
  expectConfigErrors({ ...validConfig(), settings: { max_event_bytes: 16777217 } }, "$.settings.max_event_bytes", "between 512 and 16777216");
  expectConfigErrors({ ...validConfig(), settings: { max_events_per_task: -1 } }, "$.settings.max_events_per_task", "between 0 and 1000000");
  expectConfigErrors({ ...validConfig(), settings: { max_events_per_task: 1000001 } }, "$.settings.max_events_per_task", "between 0 and 1000000");
  const zeroEvents = validateConfig({ ...validConfig(), settings: { max_events_per_task: 0 } });
  assert.equal(zeroEvents.ok, true, JSON.stringify(zeroEvents.errors));
  assert.equal(zeroEvents.config.settings.max_events_per_task, 0);
  const edgeRetention = validateConfig({ ...validConfig(), settings: { max_event_bytes: 512, max_events_per_task: 1000000 } });
  assert.equal(edgeRetention.ok, true, JSON.stringify(edgeRetention.errors));
  assert.equal(edgeRetention.config.settings.max_event_bytes, 512);
  assert.equal(edgeRetention.config.settings.max_events_per_task, 1000000);
  expectConfigErrors({ ...validConfig(), settings: { result_page_max_chars: 60001 } }, "$.settings.result_page_max_chars", "60000");
  expectConfigErrors({ ...validConfig(), settings: { transcript_page_max: 501 } }, "$.settings.transcript_page_max", "500");
});

test("profile identifiers, display names and commands are validated", () => {
  expectConfigErrors({ schemaVersion: 1, profiles: ["not-an-object"] }, "$.profiles[0]", "profile must be an object");
  expectConfigErrors(validConfig({ profile_id: "Bad_ID" }), "$.profiles[0].profile_id", "must match");
  expectConfigErrors(validConfig({ display_name: "   " }), "$.profiles[0].display_name", "non-empty");
  expectConfigErrors(validConfig({ display_name: "x".repeat(129) }), "$.profiles[0].display_name", "128");
  expectConfigErrors(validConfig({ command: "" }), "$.profiles[0].command", "non-empty");
  expectConfigErrors(validConfig({ command: "./relative-agent" }), "$.profiles[0].command", "absolute path");
  expectConfigErrors(validConfig({ command: " agent" }), "$.profiles[0].command", "whitespace");
  expectConfigErrors(validConfig({ args: ["ok", 2] }), "$.profiles[0].args[1]", "string");
  expectConfigErrors(validConfig({ args: "acp" }), "$.profiles[0].args", "array of strings");
  expectConfigErrors(validConfig({ unknown_field: true }), "$.profiles[0].unknown_field", "unknown profile field");
  const longCommand = validProfile({ command: "/" + "a".repeat(4100) });
  expectConfigErrors({ schemaVersion: 1, profiles: [longCommand] }, "$.profiles[0].command", "4096");
});

test("environment passthrough names and env constants reject malformed inputs and credentials", () => {
  expectConfigErrors(validConfig({ env_passthrough: ["1BAD"] }), "$.profiles[0].env_passthrough[0]", "environment variable name");
  expectConfigErrors(validConfig({ env_passthrough: ["DUP", "DUP"] }), "$.profiles[0].env_passthrough[1]", "duplicate");
  const allowedSecretName = validConfig({ env_passthrough: ["OPENAI_API_KEY"] });
  assert.equal(validateConfig(allowedSecretName).ok, true);

  const secretKeyErrors = expectConfigErrors(
    validConfig({ env: { OPENAI_API_KEY: "not-printed-value" } }),
    "$.profiles[0].env.OPENAI_API_KEY",
    "credential-like"
  );
  assert.ok(secretKeyErrors.every((error) => !error.message.includes("not-printed-value")));

  const secretValue = "sk-" + "abcdefgh12345678";
  const secretValueErrors = expectConfigErrors(
    validConfig({ env: { PROXY_ENDPOINT: secretValue } }),
    "$.profiles[0].env.PROXY_ENDPOINT",
    "credentials"
  );
  assert.ok(secretValueErrors.every((error) => !error.message.includes(secretValue)));

  const privateKey = "-----BEGIN " + "PRIVATE KEY-----";
  expectConfigErrors(validConfig({ env: { DEPLOY_NOTE: privateKey } }), "$.profiles[0].env.DEPLOY_NOTE", "credentials");
  const embeddedCredentialUrl = "https://" + "user:pass@example.com";
  expectConfigErrors(validConfig({ env: { SERVICE_URL: embeddedCredentialUrl } }), "$.profiles[0].env.SERVICE_URL", "credentials");
  expectConfigErrors(validConfig({ env: { "BAD-NAME": "value" } }), "$.profiles[0].env.BAD-NAME", "environment variable name");
  expectConfigErrors(validConfig({ env: { GOOD_NAME: 5 } }), "$.profiles[0].env.GOOD_NAME", "string");
  const nonSecretEnv = validConfig({ env: { EXAMPLE_AGENT_MODE: "acp", HTTP_PROXY: "http://127.0.0.1:7890" } });
  assert.equal(validateConfig(nonSecretEnv).ok, true);
});

test("allowed_cwd_roots, permission rules and timeout ranges are validated", () => {
  const omittedRoots = validProfile();
  delete omittedRoots.allowed_cwd_roots;
  const omittedConfig = validateConfig({ schemaVersion: 1, profiles: [omittedRoots] });
  assert.equal(omittedConfig.ok, true, JSON.stringify(omittedConfig.errors));
  assert.deepEqual(omittedConfig.config.profiles[0].allowed_cwd_roots, []);
  const emptyRoots = validateConfig(validConfig({ allowed_cwd_roots: [] }));
  assert.equal(emptyRoots.ok, true, JSON.stringify(emptyRoots.errors));
  assert.deepEqual(emptyRoots.config.profiles[0].allowed_cwd_roots, []);
  expectConfigErrors(validConfig({ allowed_cwd_roots: "root" }), "$.profiles[0].allowed_cwd_roots", "array of absolute directory paths");
  expectConfigErrors(validConfig({ allowed_cwd_roots: ["relative/root"] }), "$.profiles[0].allowed_cwd_roots[0]", "absolute path");
  expectConfigErrors(validConfig({ permission: { default: "allow", allow: [] } }), "$.profiles[0].permission.default", 'must be "deny"');
  expectConfigErrors(validConfig({ permission: { default: "deny", allow: [{}] } }), "$.profiles[0].permission.allow[0]", "at least one of tool_kinds or path_prefixes");
  expectConfigErrors(validConfig({ permission: { default: "deny", allow: [{ tool_kinds: ["bogus"] }] } }), "$.profiles[0].permission.allow[0].tool_kinds[0]", "must be one of");
  expectConfigErrors(validConfig({ permission: { default: "deny", allow: [{ tool_kinds: [] }] } }), "$.profiles[0].permission.allow[0].tool_kinds", "non-empty array");
  expectConfigErrors(validConfig({ permission: { default: "deny", allow: [{ path_prefixes: ["relative"] }] } }), "$.profiles[0].permission.allow[0].path_prefixes[0]", "absolute path");
  expectConfigErrors(validConfig({ permission: { default: "deny", allow: [{ id: "dup", tool_kinds: ["read"] }, { id: "dup", tool_kinds: ["search"] }] } }), "$.profiles[0].permission.allow[1].id", "duplicate permission rule id");
  expectConfigErrors(validConfig({ permission: { default: "deny", allow: [{ tool_kinds: ["read"], extra: true }] } }), "$.profiles[0].permission.allow[0].extra", "unknown permission rule field");
  expectConfigErrors(validConfig({ permission: { default: "deny", allow: [{ tool_kinds: ["read"], path_prefixes: ["/workspace"] }], extra: true } }), "$.profiles[0].permission.extra", "unknown permission field");

  for (const [field, min, max] of [["cancel_grace_ms", 1000, 300000], ["setup_timeout_ms", 1000, 90000], ["max_concurrent_turns", 1, 64]]) {
    expectConfigErrors(validConfig({ [field]: min - 1 }), `$.profiles[0].${field}`, "between");
    expectConfigErrors(validConfig({ [field]: max + 1 }), `$.profiles[0].${field}`, "between");
    expectConfigErrors(validConfig({ [field]: min + 0.5 }), `$.profiles[0].${field}`, "integer");
  }

  const bothDimensions = validConfig({
    permission: {
      default: "deny",
      allow: [{ id: "combo", tool_kinds: ["read"], path_prefixes: ["/workspace"] }]
    }
  });
  assert.equal(validateConfig(bothDimensions).ok, true);
});

test("loadConfigFile handles valid files, invalid JSON and unreadable files with readable errors", (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bac-config-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const validPath = path.join(tempDir, "config.json");
  fs.writeFileSync(validPath, JSON.stringify(validConfig()));
  const valid = loadConfigFile(validPath);
  assert.equal(valid.ok, true);

  const invalidPath = path.join(tempDir, "broken.json");
  fs.writeFileSync(invalidPath, "{ broken");
  const invalid = loadConfigFile(invalidPath);
  assert.equal(invalid.ok, false);
  assert.match(invalid.errors[0].message, /Invalid JSON/);
  assert.match(formatConfigErrors(invalid.errors), /\$: Invalid JSON/);

  const missing = loadConfigFile(path.join(tempDir, "missing.json"));
  assert.equal(missing.ok, false);
  assert.match(missing.errors[0].message, /Cannot read config file/);
});

test("prepareLaunchPlan validates cwd and command and passes the host development environment with internal variables stripped", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bac-root-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "bac-outside-"));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });
  const inside = path.join(root, "project");
  fs.mkdirSync(inside);
  const notDirectory = path.join(root, "file.txt");
  fs.writeFileSync(notDirectory, "x");

  const profile = {
    profile_id: "local-test",
    display_name: "Local Test",
    command: process.execPath,
    args: ["--version"],
    env_passthrough: ["MY_PASSTHROUGH"],
    env: { EXAMPLE_CONSTANT: "constant-value" },
    allowed_cwd_roots: [root],
    permission: { default: "deny", allow: [] }
  };
  const parentEnv = {
    PATH: process.env.PATH,
    PATHEXT: process.env.PATHEXT,
    HOME: "/home/example",
    XDG_CONFIG_HOME: "/home/example/.config",
    SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
    CARGO_HOME: "/home/example/.cargo",
    NODE_OPTIONS: "--max-old-space-size=4096",
    MY_PASSTHROUGH: "allowed-value",
    EXAMPLE_CONSTANT: "overridden-by-profile",
    UNLISTED_FROM_PARENT: "inherited-value",
    NON_STRING_VALUE: 42,
    BUNNY_ACP_DATA_DIR: root,
    MINIMAX_HOST_TOKEN: "internal-token-value",
    NODE_TEST_CONTEXT: "child-vm"
  };
  if (process.platform === "win32" && process.env.SystemRoot) parentEnv.SystemRoot = process.env.SystemRoot;

  const success = prepareLaunchPlan(profile, { cwd: inside, env: parentEnv });
  assert.equal(success.ok, true, JSON.stringify(success));
  assert.equal(path.resolve(success.plan.command), path.resolve(process.execPath));
  assert.deepEqual(success.plan.args, ["--version"]);
  assert.equal(success.plan.shell, false);
  const expectedCwd = realPath(inside);
  assert.equal(process.platform === "win32" ? success.plan.cwd.toLowerCase() : success.plan.cwd, process.platform === "win32" ? expectedCwd.toLowerCase() : expectedCwd);
  assert.equal(success.plan.env.MY_PASSTHROUGH, "allowed-value");
  assert.equal(success.plan.env.EXAMPLE_CONSTANT, "constant-value");
  assert.equal(success.plan.env.HOME, "/home/example");
  assert.equal(success.plan.env.XDG_CONFIG_HOME, "/home/example/.config");
  assert.equal(success.plan.env.SSH_AUTH_SOCK, "/tmp/ssh-agent.sock");
  assert.equal(success.plan.env.CARGO_HOME, "/home/example/.cargo");
  assert.equal(success.plan.env.NODE_OPTIONS, "--max-old-space-size=4096");
  assert.equal(success.plan.env.PATH, process.env.PATH);
  assert.equal(success.plan.env.UNLISTED_FROM_PARENT, "inherited-value");
  assert.equal(Object.prototype.hasOwnProperty.call(success.plan.env, "NON_STRING_VALUE"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(success.plan.env, "BUNNY_ACP_DATA_DIR"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(success.plan.env, "MINIMAX_HOST_TOKEN"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(success.plan.env, "NODE_TEST_CONTEXT"), false);

  const builtEnv = buildSpawnEnvironment(profile, {
    PATH: "path-value",
    XDG_CONFIG_HOME: "xdg-value",
    BUNNY_ACP_DATA_DIR: "data-dir",
    MINIMAX_HOST_TOKEN: "token-value",
    NODE_TEST_CONTEXT: "test-context",
    NON_STRING_VALUE: 7
  });
  assert.deepEqual(builtEnv, { PATH: "path-value", XDG_CONFIG_HOME: "xdg-value", EXAMPLE_CONSTANT: "constant-value" });

  const bareName = prepareLaunchPlan({ ...profile, command: "node" }, { cwd: inside, env: parentEnv });
  assert.equal(bareName.ok, true, JSON.stringify(bareName));
  assert.equal(path.isAbsolute(bareName.plan.command), true);

  const outsideResult = prepareLaunchPlan(profile, { cwd: outside, env: parentEnv });
  assert.equal(outsideResult.ok, false);
  assert.equal(outsideResult.error.code, "cwd_not_allowed");
  assert.equal(outsideResult.error.retryable, false);
  assert.equal(outsideResult.error.details.reason, "outside_allowed_roots");

  const missingCwd = prepareLaunchPlan(profile, { cwd: path.join(root, "missing"), env: parentEnv });
  assert.equal(missingCwd.ok, false);
  assert.equal(missingCwd.error.code, "cwd_not_allowed");
  assert.equal(missingCwd.error.details.reason, "cwd_not_found");

  const fileCwd = prepareLaunchPlan(profile, { cwd: notDirectory, env: parentEnv });
  assert.equal(fileCwd.ok, false);
  assert.equal(fileCwd.error.code, "cwd_not_allowed");
  assert.equal(fileCwd.error.details.reason, "cwd_not_directory");

  const relativeCwd = prepareLaunchPlan(profile, { cwd: "relative/path", env: parentEnv });
  assert.equal(relativeCwd.ok, false);
  assert.equal(relativeCwd.error.code, "cwd_not_allowed");
  assert.equal(relativeCwd.error.details.reason, "cwd_not_absolute");

  const missingCommand = prepareLaunchPlan({ ...profile, command: "definitely-missing-acp-agent-command" }, { cwd: inside, env: parentEnv });
  assert.equal(missingCommand.ok, false);
  assert.equal(missingCommand.error.code, "agent_unavailable");
  assert.equal(missingCommand.error.retryable, false);
  assert.equal(missingCommand.error.details.reason, "command_not_found");

  const invalidProfile = prepareLaunchPlan({ ...profile, permission: { default: "allow", allow: [] } }, { cwd: inside, env: parentEnv });
  assert.equal(invalidProfile.ok, false);
  assert.equal(invalidProfile.error.code, "invalid_params");
  assert.equal(invalidProfile.error.retryable, false);
  assert.ok(invalidProfile.error.details.errors.some((error) => error.path === "$.profile.permission.default"));
});

test("profiles without allowed_cwd_roots accept any real directory and reject missing or non-directory cwd", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bac-optional-roots-"));
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), "bac-new-worktree-"));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(worktree, { recursive: true, force: true });
  });
  const notDirectory = path.join(root, "file.txt");
  fs.writeFileSync(notDirectory, "x");
  const profile = {
    profile_id: "optional-roots",
    display_name: "Optional Roots",
    command: process.execPath,
    args: ["--version"],
    env_passthrough: [],
    permission: { default: "deny", allow: [] }
  };
  const env = { PATH: process.env.PATH, PATHEXT: process.env.PATHEXT };

  const omitted = prepareLaunchPlan(profile, { cwd: worktree, env });
  assert.equal(omitted.ok, true, JSON.stringify(omitted));
  const expectedCwd = realPath(worktree);
  assert.equal(process.platform === "win32" ? omitted.plan.cwd.toLowerCase() : omitted.plan.cwd, process.platform === "win32" ? expectedCwd.toLowerCase() : expectedCwd);

  const empty = prepareLaunchPlan({ ...profile, allowed_cwd_roots: [] }, { cwd: worktree, env });
  assert.equal(empty.ok, true, JSON.stringify(empty));

  const missing = prepareLaunchPlan(profile, { cwd: path.join(worktree, "missing-dir"), env });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, "cwd_not_allowed");
  assert.equal(missing.error.retryable, false);
  assert.equal(missing.error.details.reason, "cwd_not_found");

  const fileCwd = prepareLaunchPlan(profile, { cwd: notDirectory, env });
  assert.equal(fileCwd.ok, false);
  assert.equal(fileCwd.error.code, "cwd_not_allowed");
  assert.equal(fileCwd.error.details.reason, "cwd_not_directory");
});

test("loadOptionalProfilesConfig returns zero-config state for a missing file and rejects invalid config", (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bac-optional-config-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const missing = loadOptionalProfilesConfig({ dataDir: tempDir });
  assert.deepEqual(missing, {
    profiles: {},
    exists: false,
    configPath: path.join(path.resolve(tempDir), "config.json")
  });

  const configPath = path.join(tempDir, "custom-config.json");
  fs.writeFileSync(configPath, JSON.stringify(validConfig(), null, 2), "utf8");
  const loaded = loadOptionalProfilesConfig({ configPath });
  assert.equal(loaded.exists, true);
  assert.equal(loaded.configPath, configPath);
  assert.deepEqual(Object.keys(loaded.profiles), ["example-agent"]);
  assert.equal(loaded.profiles["example-agent"].display_name, "Example Agent");
  assert.deepEqual(loaded.settings, DEFAULT_SETTINGS);

  const brokenPath = path.join(tempDir, "broken-config.json");
  fs.writeFileSync(brokenPath, "{ broken", "utf8");
  assert.throws(
    () => loadOptionalProfilesConfig({ configPath: brokenPath }),
    (error) => error && error.code === "config_invalid" && error.details?.reason === "config_invalid" && /Invalid JSON/.test(error.message)
  );

  const invalidSchemaPath = path.join(tempDir, "invalid-schema.json");
  fs.writeFileSync(invalidSchemaPath, JSON.stringify({ ...validConfig(), schemaVersion: 2 }), "utf8");
  assert.throws(
    () => loadOptionalProfilesConfig({ configPath: invalidSchemaPath }),
    (error) => error && error.code === "config_invalid" && Array.isArray(error.details?.errors) && error.details.errors.some((entry) => entry.path === "$.schemaVersion")
  );
});

test("win32 executable resolution keeps node PATH resolution and wraps cmd shims safely while rejecting unsupported files", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bac-win32-command-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const profile = {
    profile_id: "win32-command-test",
    display_name: "Win32 Command Test",
    command: process.execPath,
    args: ["--version"],
    env_passthrough: [],
    allowed_cwd_roots: [root],
    permission: { default: "deny", allow: [] }
  };
  const env = {
    PATH: process.env.PATH,
    PATHEXT: process.env.PATHEXT,
    ComSpec: process.env.ComSpec || "cmd.exe"
  };

  const nodeByPath = prepareLaunchPlan({ ...profile, command: "node" }, { cwd: root, env });
  assert.equal(nodeByPath.ok, true, JSON.stringify(nodeByPath));
  assert.equal(path.isAbsolute(nodeByPath.plan.command), true);
  assert.equal(nodeByPath.plan.shell, false);

  const readmePath = path.join(ROOT, "README.md");
  const readmeCommand = prepareLaunchPlan({ ...profile, command: readmePath }, { cwd: root, env, platform: "win32" });
  assert.equal(readmeCommand.ok, false);
  assert.equal(readmeCommand.error.code, "agent_unavailable");
  assert.equal(readmeCommand.error.retryable, false);
  assert.equal(readmeCommand.error.details.command, readmePath);

  const textPath = path.join(root, "notes.txt");
  fs.writeFileSync(textPath, "plain text");
  const textCommand = prepareLaunchPlan({ ...profile, command: textPath }, { cwd: root, env, platform: "win32" });
  assert.equal(textCommand.ok, false);
  assert.equal(textCommand.error.code, "agent_unavailable");
  assert.equal(textCommand.error.details.command, textPath);

  const cmdPath = path.join(root, "agent-shim.cmd");
  fs.writeFileSync(cmdPath, "@echo off\r\n");
  const cmdCommand = prepareLaunchPlan({ ...profile, command: cmdPath }, { cwd: root, env, platform: "win32" });
  assert.equal(cmdCommand.ok, true, JSON.stringify(cmdCommand));
  assert.equal(cmdCommand.plan.shell, false);
  assert.equal(cmdCommand.plan.shimType, "cmd-wrapper");
  assert.equal(cmdCommand.plan.command, env.ComSpec);
  assert.deepEqual(cmdCommand.plan.args.slice(0, 3), ["/d", "/s", "/c"]);
  assert.equal(cmdCommand.plan.args[3], '""' + cmdPath + '" "--version""');
  assert.equal(cmdCommand.plan.spawnOptions.windowsVerbatimArguments, true);
  assert.equal(cmdCommand.plan.resolvedPath, cmdPath);
});

test("win32 cmd shims unwrap npm and pnpm node entry scripts and ps1 files resolve through PowerShell", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bac-win32-shim-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const binDir = path.join(root, "bin");
  const cliDir = path.join(binDir, "node_modules", "fake-cli");
  fs.mkdirSync(cliDir, { recursive: true });
  const entryPath = path.join(cliDir, "bin.mjs");
  fs.writeFileSync(entryPath, "export {};\n", "utf8");

  const npmShimPath = path.join(binDir, "fake-cli.cmd");
  fs.writeFileSync(
    npmShimPath,
    '@ECHO off\r\n"%~dp0\\node.exe" "%~dp0\\node_modules\\fake-cli\\bin.mjs" %*\r\n',
    "utf8"
  );
  const pnpmShimPath = path.join(binDir, "pnpm-cli.cmd");
  fs.writeFileSync(
    pnpmShimPath,
    '@ECHO off\r\n"%dp0%\\node_modules\\fake-cli\\bin.mjs" %*\r\n',
    "utf8"
  );
  const env = {
    PATH: binDir,
    PATHEXT: process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD",
    ComSpec: process.env.ComSpec || "cmd.exe"
  };
  const profile = {
    profile_id: "win32-shim-test",
    display_name: "Win32 Shim Test",
    command: npmShimPath,
    args: ["acp"],
    env_passthrough: [],
    allowed_cwd_roots: [root],
    permission: { default: "deny", allow: [] }
  };

  const npmPlan = prepareLaunchPlan(profile, { cwd: root, env, platform: "win32" });
  assert.equal(npmPlan.ok, true, JSON.stringify(npmPlan));
  assert.equal(npmPlan.plan.shimType, "npm-node-shim");
  assert.equal(npmPlan.plan.command, process.execPath);
  assert.deepEqual(npmPlan.plan.args, [entryPath, "acp"]);
  assert.equal(npmPlan.plan.resolvedPath, npmShimPath);
  assert.equal(npmPlan.plan.shell, false);

  const pnpmPlan = prepareLaunchPlan({ ...profile, command: pnpmShimPath }, { cwd: root, env, platform: "win32" });
  assert.equal(pnpmPlan.ok, true, JSON.stringify(pnpmPlan));
  assert.equal(pnpmPlan.plan.shimType, "npm-node-shim");
  assert.equal(pnpmPlan.plan.command, process.execPath);
  assert.deepEqual(pnpmPlan.plan.args, [entryPath, "acp"]);
  assert.equal(pnpmPlan.plan.resolvedPath, pnpmShimPath);

  const pwshPath = path.join(binDir, "pwsh.exe");
  fs.writeFileSync(pwshPath, "", "utf8");
  const ps1Path = path.join(root, "agent.ps1");
  fs.writeFileSync(ps1Path, "Write-Output 'ok'\r\n", "utf8");
  const ps1Plan = prepareLaunchPlan(
    { ...profile, command: ps1Path, args: ["-Flag", "value"] },
    { cwd: root, env, platform: "win32" }
  );
  assert.equal(ps1Plan.ok, true, JSON.stringify(ps1Plan));
  assert.equal(ps1Plan.plan.shimType, "ps1-wrapper");
  assert.equal(ps1Plan.plan.command, pwshPath);
  assert.deepEqual(ps1Plan.plan.args, [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    ps1Path,
    "-Flag",
    "value"
  ]);
  assert.equal(ps1Plan.plan.shell, false);

  const ps1BadArgs = prepareLaunchPlan(
    { ...profile, command: ps1Path, args: ["line1\nline2"] },
    { cwd: root, env, platform: "win32" }
  );
  assert.equal(ps1BadArgs.ok, false);
  assert.equal(ps1BadArgs.error.code, "agent_unavailable");
  assert.equal(ps1BadArgs.error.details.reason, "command_invalid");
});
