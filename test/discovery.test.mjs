import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveCommandLaunch } from "../src/exec-resolve.mjs";
import { BUILTIN_AGENT_SPECS, discoverAgents, execHelpProblem, looksLikeCodexVersion } from "../src/discovery.mjs";
import { createConductorRuntime } from "../src/conductor/runtime.mjs";
import { createLogger } from "../src/log.mjs";
import { getDataPaths } from "../src/paths.mjs";
import { PROFILE_ID_PATTERN, prepareLaunchPlan } from "../src/profiles.mjs";

const FIXTURE = path.resolve(fileURLToPath(new URL("./fixtures/fake-acp-agent.mjs", import.meta.url)));
const FIXTURE_URL = pathToFileURL(FIXTURE).href;
const LF = String.fromCharCode(10);
const CRLF = String.fromCharCode(13, 10);
const BS = String.fromCharCode(92);
const ACP_SOURCE = "import " + JSON.stringify(FIXTURE_URL) + ";" + LF;
const CODEX_HELP = "Usage: codex exec [OPTIONS]" + LF + "  --json" + LF + "  --skip-git-repo-check" + LF + "  -s, --sandbox <MODE>" + LF + "  -C, --cd <DIR>" + LF;
const CODEX_SOURCE =
  'const a = process.argv.slice(2);' + LF +
  'if (a.includes("exec") && a.includes("--help")) { process.stdout.write(' + JSON.stringify(CODEX_HELP) + '); process.exit(0); }' + LF +
  'process.stdout.write(' + JSON.stringify("codex-cli 0.172.0" + LF) + ");" + LF;

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function isolatedEnv(overrides = {}) {
  const env = {};
  for (const key of ["SystemRoot", "SystemDrive", "WINDIR", "ComSpec", "PATHEXT", "TEMP", "TMP"]) {
    if (typeof process.env[key] === "string") env[key] = process.env[key];
  }
  return { ...env, ...overrides };
}

function windowsNodeShim(binDir, name, source, prefix) {
  const pkgDir = path.join(binDir, "node_modules", name + "-cli");
  fs.mkdirSync(pkgDir, { recursive: true });
  const entry = path.join(pkgDir, "bin.mjs");
  fs.writeFileSync(entry, source, "utf8");
  const cmdPath = path.join(binDir, name + ".cmd");
  const cmdLine = "@ECHO off" + CRLF + '"' + prefix + BS + "node_modules" + BS + name + "-cli" + BS + "bin.mjs" + '" %*' + CRLF;
  fs.writeFileSync(cmdPath, cmdLine, "utf8");
  return { cmdPath, entry };
}

function installFakeCli(binDir, name, source) {
  fs.mkdirSync(binDir, { recursive: true });
  if (process.platform === "win32") {
    const prefix = name === "codex" ? "%dp0%" : "%~dp0";
    return windowsNodeShim(binDir, name, source, prefix).cmdPath;
  }
  const scriptPath = path.join(binDir, name);
  fs.writeFileSync(scriptPath, "#!" + process.execPath + LF + source, "utf8");
  fs.chmodSync(scriptPath, 0o755);
  return scriptPath;
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === "EPERM");
  }
}

async function waitUntil(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  return predicate();
}

test("win32 npm .cmd shim resolves to node and completes an ACP initialize probe", async (t) => {
  const root = tempDir(t, "bac-discovery-shim-");
  const binDir = path.join(root, "bin");
  const { cmdPath, entry } = windowsNodeShim(binDir, "fake-cli", ACP_SOURCE, "%~dp0");
  const env = isolatedEnv({ PATH: binDir, PATHEXT: process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD" });

  const launch = resolveCommandLaunch({ command: "fake-cli", args: ["acp"], env, cwd: root, platform: "win32" });
  assert.equal(launch.shimType, "npm-node-shim");
  assert.equal(launch.spawnCommand, process.execPath);
  assert.deepEqual(launch.spawnArgs, [entry, "acp"]);
  assert.equal(launch.resolvedPath, cmdPath);
  assert.deepEqual(launch.spawnOptions, {});

  const result = await discoverAgents({
    dataDir: path.join(root, "data"),
    customAgent: { id: "fake-cli", name: "Fake CLI", command: "fake-cli", args: ["acp"] },
    env,
    platform: "win32",
    probeTimeoutMs: 5000
  });
  const agent = result.agents.find((item) => item.id === "fake-cli");
  assert.ok(agent, "custom fake-cli should be discovered");
  assert.equal(agent.installed, true);
  assert.equal(agent.available, true);
  assert.equal(agent.shim_type, "npm-node-shim");
  assert.equal(agent.resolved_path, cmdPath);
  assert.equal(agent.protocol_version, 1);
  assert.equal(agent.capabilities.loadSession, true);
  assert.equal(agent.agent_info.name, "fake-acp-agent");
  assert.equal(agent.agent_info.version, "1.2.3");
  assert.equal(agent.version, "1.2.3");
  assert.equal(agent.reason, null);
  assert.equal(agent.auth_status, "unknown");
  assert.deepEqual(agent.auth_methods, ["agent-login"]);
  assert.deepEqual(agent.env, {});
  const overridden = await discoverAgents({
    dataDir: path.join(root, 'override'), platform: 'win32', env: { ...env, PATH: root },
    customAgent: { id: 'override', command: 'fake-cli', args: ['acp'], env: { Path: binDir } }
  });
  const probe = overridden.agents.find(item => item.id === 'override');
  assert.equal(probe.available, true);
  assert.equal(probe.resolved_path, cmdPath);
  assert.equal(probe.launch.environment.PATH.source, 'explicit');
  assert.ok(result.available_ids.includes("fake-cli"));
});

test("win32 generic cmd wrappers quote arguments and reject newline or NUL injection", (t) => {
  const root = tempDir(t, "bac-discovery-cmd-");
  const cmdPath = path.join(root, "plain.cmd");
  fs.writeFileSync(cmdPath, "@echo off" + CRLF + "echo generic-wrapper-ok %~1" + CRLF, "utf8");
  const comspec = process.platform === "win32"
    ? (process.env.ComSpec || "cmd.exe")
    : "C:" + BS + "Windows" + BS + "System32" + BS + "cmd.exe";
  const env = { ComSpec: comspec, PATH: root, PATHEXT: ".COM;.EXE;.BAT;.CMD" };

  const launch = resolveCommandLaunch({
    command: cmdPath,
    args: ["hello world", 'a"b'],
    env,
    cwd: root,
    platform: "win32"
  });
  assert.equal(launch.shimType, "cmd-wrapper");
  assert.equal(launch.spawnCommand, comspec);
  assert.deepEqual(launch.spawnArgs.slice(0, 3), ["/d", "/s", "/c"]);
  assert.equal(launch.spawnOptions.windowsVerbatimArguments, true);
  const commandLine = launch.spawnArgs[3];
  assert.ok(commandLine.startsWith('"') && commandLine.endsWith('"'));
  assert.ok(commandLine.includes('"' + cmdPath + '"'));
  assert.ok(commandLine.includes('"hello world"'));
  assert.ok(commandLine.includes('"a""b"'));

  for (const badArg of ["ok" + LF + "whoami", "ok" + CRLF + "whoami"]) {
    assert.throws(
      () => resolveCommandLaunch({ command: cmdPath, args: [badArg], env, cwd: root, platform: "win32" }),
      (error) => error && error.code === "invalid_command"
    );
  }
  assert.throws(
    () => resolveCommandLaunch({
      command: cmdPath,
      args: ["a" + String.fromCharCode(0) + "b"],
      env,
      cwd: root,
      platform: "win32"
    }),
    (error) => error && error.code === "invalid_command"
  );
  assert.throws(
    () => resolveCommandLaunch({ command: cmdPath + LF, args: [], env, cwd: root, platform: "win32" }),
    (error) => error && error.code === "invalid_command"
  );
  assert.throws(
    () => resolveCommandLaunch({ command: "missing-cli", args: [], env, cwd: root, platform: "win32" }),
    (error) => error && error.code === "executable_not_found"
  );

  const orderDir = path.join(root, "order");
  fs.mkdirSync(orderDir, { recursive: true });
  fs.writeFileSync(path.join(orderDir, "tool.exe"), "MZ", "utf8");
  fs.writeFileSync(path.join(orderDir, "tool.cmd"), "@echo off" + CRLF, "utf8");
  const ordered = resolveCommandLaunch({ command: "tool", args: [], env: { PATH: orderDir }, cwd: root, platform: "win32" });
  assert.equal(ordered.shimType, "native");
  assert.equal(ordered.resolvedPath, path.join(orderDir, "tool.exe"));
  assert.throws(
    () => resolveCommandLaunch({ command: "plain", args: [], env: { PATH: path.join(root, "missing-bin") }, cwd: root, platform: "win32" }),
    (error) => error && error.code === "executable_not_found"
  );

  fs.mkdirSync(path.join(root, "node_modules", "fake-cli"), { recursive: true });
  fs.writeFileSync(path.join(root, "node_modules", "fake-cli", "bin.mjs"), "export {};" + LF, "utf8");
  const largeBody = "@ECHO off" + CRLF + '"' + "%~dp0" + BS + "node_modules" + BS + "fake-cli" + BS + "bin.mjs" + '" %*' + CRLF;
  const largeCmdPath = path.join(root, "large.cmd");
  fs.writeFileSync(largeCmdPath, largeBody + "REM " + "x".repeat(17 * 1024) + CRLF, "utf8");
  const largeLaunch = resolveCommandLaunch({ command: largeCmdPath, args: ["--version"], env, cwd: root, platform: "win32" });
  assert.equal(largeLaunch.shimType, "cmd-wrapper");
  assert.equal(largeLaunch.spawnOptions.windowsVerbatimArguments, true);

  if (process.platform === "win32") {
    const run = spawnSync(launch.spawnCommand, launch.spawnArgs, {
      env: isolatedEnv({ ComSpec: comspec, PATH: root }),
      encoding: "utf8",
      windowsVerbatimArguments: launch.spawnOptions.windowsVerbatimArguments
    });
    assert.equal(run.status, 0, run.stderr);
    assert.ok(run.stdout.includes("generic-wrapper-ok hello world"), run.stdout);
  }
});

test("discoverAgents finds opencode and codex from PATH with no config.json and records probe capabilities", async (t) => {
  const root = tempDir(t, "bac-discovery-builtins-");
  const dataDir = path.join(root, "data");
  const binDir = path.join(root, "bin");
  installFakeCli(binDir, "opencode", ACP_SOURCE);
  installFakeCli(binDir, "codex", CODEX_SOURCE);
  const env = isolatedEnv({ PATH: binDir, PATHEXT: process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD" });
  assert.equal(fs.existsSync(path.join(dataDir, "config.json")), false);

  const result = await discoverAgents({ dataDir, env, probeTimeoutMs: 5000 });
  assert.equal(result.from_cache, false);
  assert.deepEqual(result.agents.map((agent) => agent.id), BUILTIN_AGENT_SPECS.map((spec) => spec.id));

  const byId = new Map(result.agents.map((agent) => [agent.id, agent]));
  const opencode = byId.get("opencode");
  assert.equal(opencode.installed, true);
  assert.equal(opencode.available, true);
  assert.equal(opencode.source, "builtin");
  assert.equal(opencode.driver, "acp");
  assert.equal(opencode.protocol_version, 1);
  assert.equal(opencode.capabilities.loadSession, true);
  assert.equal(opencode.agent_info.name, "fake-acp-agent");
  assert.equal(opencode.agent_info.version, "1.2.3");
  assert.equal(opencode.version, "1.2.3");
  assert.equal(opencode.reason, null);
  assert.equal(opencode.auth_status, "unknown");
  assert.deepEqual(opencode.auth_methods, ["agent-login"]);

  const codex = byId.get("codex");
  assert.equal(codex.installed, true);
  assert.equal(codex.available, true);
  assert.equal(codex.driver, "codex");
  assert.equal(codex.version, "codex-cli 0.172.0");
  assert.equal(codex.version_number, "0.172.0");
  assert.equal(codex.reason, null);
  assert.equal(codex.auth_status, "unknown");
  assert.deepEqual(codex.auth_methods, []);
  assert.deepEqual(codex.capabilities, {
    loadSession: true,
    promptCapabilities: { image: false, embeddedContext: false },
    supportsResume: true
  });

  for (const id of ["claude-agent-acp", "gemini", "kimi"]) {
    const agent = byId.get(id);
    assert.equal(agent.installed, false);
    assert.equal(agent.available, false);
    assert.equal(agent.reason, "executable_not_found");
    assert.equal(agent.auth_status, "unknown");
    assert.deepEqual(agent.auth_methods, []);
    assert.equal(agent.capabilities, null);
  }
  assert.deepEqual(result.available_ids, ["opencode", "codex"]);

  const cachePath = getDataPaths(dataDir).discoveryCache;
  assert.equal(fs.existsSync(cachePath), true);
  const cache = JSON.parse(fs.readFileSync(cachePath, "utf8"));
  assert.equal(cache.schema_version, 1);
  assert.equal(cache.discovered_at, result.discovered_at);
  assert.equal(cache.agents.length, result.agents.length);
  assert.equal(fs.existsSync(path.join(dataDir, "config.json")), false);
});

test("discoverAgents serves TTL cache, re-probes on refresh, and persists customAgent registrations", async (t) => {
  const root = tempDir(t, "bac-discovery-cache-");
  const dataDir = path.join(root, "data");
  const binDir = path.join(root, "bin");
  const opencodePath = installFakeCli(binDir, "opencode", ACP_SOURCE);
  installFakeCli(binDir, "codex", CODEX_SOURCE);
  const env = isolatedEnv({ PATH: binDir, PATHEXT: process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD" });

  const first = await discoverAgents({ dataDir, env, probeTimeoutMs: 5000 });
  assert.equal(first.from_cache, false);
  assert.deepEqual(first.available_ids, ["opencode", "codex"]);

  const second = await discoverAgents({ dataDir, env, probeTimeoutMs: 5000 });
  assert.equal(second.from_cache, true);
  assert.deepEqual(second.available_ids, first.available_ids);
  assert.equal(second.discovered_at, first.discovered_at);

  await new Promise((resolve) => setTimeout(resolve, 15));
  const expired = await discoverAgents({ dataDir, env, probeTimeoutMs: 5000, cacheTtlMs: 1 });
  assert.equal(expired.from_cache, false);
  assert.deepEqual(expired.available_ids, ["opencode", "codex"]);

  fs.rmSync(opencodePath, { force: true });
  const refreshed = await discoverAgents({ dataDir, env, refresh: true, probeTimeoutMs: 5000 });
  assert.equal(refreshed.from_cache, false);
  assert.deepEqual(refreshed.available_ids, ["codex"]);
  const refreshedOpencode = refreshed.agents.find((agent) => agent.id === "opencode");
  assert.equal(refreshedOpencode.installed, false);
  assert.equal(refreshedOpencode.reason, "executable_not_found");

  const custom = await discoverAgents({
    dataDir,
    env,
    customAgent: {
      id: "my-custom-acp",
      name: "My Custom ACP",
      command: process.execPath,
      args: [FIXTURE],
      env: { CUSTOM_CONST: "custom-value" }
    },
    probeTimeoutMs: 5000
  });
  assert.equal(custom.from_cache, false);
  const customAgent = custom.agents.find((agent) => agent.id === "my-custom-acp");
  assert.ok(customAgent);
  assert.equal(customAgent.installed, true);
  assert.equal(customAgent.available, true);
  assert.equal(customAgent.source, "custom");
  assert.equal(customAgent.driver, "acp");
  assert.equal(customAgent.auth_status, "unknown");
  assert.equal(customAgent.capabilities.loadSession, true);
  assert.deepEqual(customAgent.env, { CUSTOM_CONST: "custom-value" });
  assert.ok(custom.available_ids.includes("my-custom-acp"));
  assert.ok(custom.available_ids.includes("codex"));

  const cached = await discoverAgents({ dataDir, env, probeTimeoutMs: 5000 });
  assert.equal(cached.from_cache, true);
  assert.ok(cached.available_ids.includes("my-custom-acp"));
  const cachedCustom = cached.agents.find((agent) => agent.id === "my-custom-acp");
  assert.ok(cachedCustom);
  assert.deepEqual(cachedCustom.env, { CUSTOM_CONST: "custom-value" });
  const cache = JSON.parse(fs.readFileSync(getDataPaths(dataDir).discoveryCache, "utf8"));
  assert.ok(cache.agents.some((agent) => agent.id === "my-custom-acp" && agent.available === true && agent.source === "custom"));
  const cacheCustom = cache.agents.find((agent) => agent.id === "my-custom-acp");
  assert.deepEqual(cacheCustom.env, { CUSTOM_CONST: "custom-value" });
  assert.equal(cacheCustom.auth_status, "unknown");
});

test("POSIX resolution enforces PATH order, explicit relative paths and executable permissions", (t) => {
  const root = tempDir(t, "bac-discovery-posix-");
  const firstDir = path.join(root, "first");
  const secondDir = path.join(root, "second");
  fs.mkdirSync(firstDir, { recursive: true });
  fs.mkdirSync(secondDir, { recursive: true });
  const firstTool = path.join(firstDir, "tool");
  const secondTool = path.join(secondDir, "tool");
  fs.writeFileSync(firstTool, "#!/bin/sh" + LF + "echo first" + LF, "utf8");
  fs.writeFileSync(secondTool, "#!/bin/sh" + LF + "echo second" + LF, "utf8");
  if (process.platform !== "win32") {
    fs.chmodSync(firstTool, 0o755);
    fs.chmodSync(secondTool, 0o755);
  }
  const env = { PATH: "first:second" };

  const firstLaunch = resolveCommandLaunch({ command: "tool", args: ["one"], env, cwd: root, platform: "linux" });
  assert.equal(firstLaunch.shimType, "native");
  assert.equal(firstLaunch.spawnCommand, firstTool);
  assert.equal(firstLaunch.resolvedPath, firstTool);
  assert.deepEqual(firstLaunch.spawnArgs, ["one"]);
  assert.deepEqual(firstLaunch.spawnOptions, {});

  fs.rmSync(firstTool, { force: true });
  const secondLaunch = resolveCommandLaunch({ command: "tool", args: [], env, cwd: root, platform: "linux" });
  assert.equal(secondLaunch.resolvedPath, secondTool);

  const relativeLaunch = resolveCommandLaunch({ command: "second/tool", args: ["rel"], env, cwd: root, platform: "linux" });
  assert.equal(relativeLaunch.resolvedPath, secondTool);
  assert.deepEqual(relativeLaunch.spawnArgs, ["rel"]);

  if (process.platform !== "win32") {
    fs.chmodSync(secondTool, 0o644);
    assert.throws(
      () => resolveCommandLaunch({ command: "tool", args: [], env, cwd: root, platform: "linux" }),
      (error) => error && error.code === "executable_not_found"
    );
    fs.chmodSync(secondTool, 0o755);
    const restored = resolveCommandLaunch({ command: "tool", args: [], env, cwd: root, platform: "linux" });
    assert.equal(restored.resolvedPath, secondTool);
  } else {
    fs.mkdirSync(path.join(firstDir, "tool"));
    const directorySkipped = resolveCommandLaunch({ command: "tool", args: [], env, cwd: root, platform: "linux" });
    assert.equal(directorySkipped.resolvedPath, secondTool);
  }
});

test("discoverAgents merges config.json overrides and additions and normalizes customAgent ids", async (t) => {
  const root = tempDir(t, "bac-discovery-config-");
  const dataDir = path.join(root, "data");
  const binDir = path.join(root, "bin");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const codexScript = path.join(root, "codex-version.mjs");
  fs.writeFileSync(codexScript, CODEX_SOURCE, "utf8");
  const config = {
    schemaVersion: 1,
    profiles: [
      {
        profile_id: "kimi",
        display_name: "Kimi Overridden",
        command: process.execPath,
        args: [FIXTURE],
        env_passthrough: [],
        permission: { default: "deny", allow: [] }
      },
      {
        profile_id: "local-codex",
        display_name: "Local Codex",
        driver: "codex",
        command: process.execPath,
        args: [codexScript],
        env_passthrough: [],
        permission: { default: "deny", allow: [] }
      }
    ]
  };
  fs.writeFileSync(path.join(dataDir, "config.json"), JSON.stringify(config, null, 2), "utf8");
  const env = isolatedEnv({ PATH: binDir, PATHEXT: process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD" });

  const result = await discoverAgents({ dataDir, env, probeTimeoutMs: 5000 });
  assert.equal(result.from_cache, false);
  const byId = new Map(result.agents.map((agent) => [agent.id, agent]));
  const kimi = byId.get("kimi");
  assert.equal(kimi.source, "config");
  assert.equal(kimi.name, "Kimi Overridden");
  assert.equal(kimi.driver, "acp");
  assert.equal(kimi.installed, true);
  assert.equal(kimi.available, true);
  assert.equal(kimi.capabilities.loadSession, true);

  const localCodex = byId.get("local-codex");
  assert.equal(localCodex.source, "config");
  assert.equal(localCodex.driver, "codex");
  assert.equal(localCodex.installed, true);
  assert.equal(localCodex.available, true);
  assert.equal(localCodex.version_number, "0.172.0");
  assert.ok(result.agents.some((agent) => agent.id === "opencode" && agent.installed === false));

  const expectedDerivedId = path.basename(process.execPath, path.extname(process.execPath)).toLowerCase();
  const customResult = await discoverAgents({
    dataDir,
    env,
    customAgent: { name: "Derived Custom", command: process.execPath, args: [FIXTURE] },
    probeTimeoutMs: 5000
  });
  const derived = customResult.agents.find((agent) => agent.id === expectedDerivedId);
  assert.ok(derived, "customAgent without id should derive " + expectedDerivedId);
  assert.equal(derived.source, "custom");
  assert.equal(derived.name, "Derived Custom");
  assert.equal(derived.installed, true);
  assert.equal(derived.available, true);
});

test("probe timeout kills the spawned probe process tree and returns probe_failed", async (t) => {
  const root = tempDir(t, "bac-discovery-timeout-");
  const pidFile = path.join(root, "grandchild.pid");
  const dataDir = path.join(root, "data");
  const startedAt = Date.now();
  const result = await discoverAgents({
    dataDir,
    customAgent: {
      id: "timeout-agent",
      command: process.execPath,
      args: [FIXTURE, "--scenario", "init-hang", "--grandchild-pid-file", pidFile]
    },
    env: isolatedEnv({ PATH: path.join(root, "empty-bin") }),
    probeTimeoutMs: 900
  });
  const elapsed = Date.now() - startedAt;
  const agent = result.agents.find((item) => item.id === "timeout-agent");
  assert.ok(agent);
  assert.equal(agent.installed, true);
  assert.equal(agent.available, false);
  assert.equal(agent.reason, "probe_failed");
  assert.equal(agent.error_code, "probe_timeout");
  assert.ok(elapsed < 10000, "probe timeout should bound the run, elapsed=" + elapsed);

  let pid = null;
  const readPid = () => {
    try {
      const parsed = Number(fs.readFileSync(pidFile, "utf8").trim());
      if (Number.isInteger(parsed) && parsed > 0) return parsed;
    } catch {
      // The pid file may not exist yet.
    }
    return null;
  };
  const appeared = await waitUntil(() => {
    pid = readPid();
    return pid !== null;
  }, 1000);
  assert.equal(appeared, true, "fixture should have spawned a grandchild before timeout");
  t.after(() => {
    if (pid !== null && isProcessAlive(pid)) {
      if (process.platform === "win32") {
        spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
      } else {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Best effort test cleanup.
        }
      }
    }
  });
  const dead = await waitUntil(() => !isProcessAlive(pid), 2000);
  assert.equal(dead, true, "probe grandchild process should be terminated");
});

test("win32 cmd wrapper rejects percent and delayed-expansion input and round-trips safe arguments through real cmd.exe", (t) => {
  const root = tempDir(t, "bac-discovery-cmd-safe-");
  const spacedDir = path.join(root, "space dir");
  fs.mkdirSync(spacedDir, { recursive: true });
  const recorder = path.join(spacedDir, "record args.mjs");
  fs.writeFileSync(recorder, "process.stdout.write(JSON.stringify(process.argv.slice(2)));" + LF, "utf8");
  const cmdPath = path.join(spacedDir, "record wrapper.cmd");
  const cmdLine = "@echo off" + CRLF + '"' + process.execPath + '" "' + recorder + '" %*' + CRLF;
  fs.writeFileSync(cmdPath, cmdLine, "utf8");
  const marker = path.join(root, "PWNED.txt");
  const payload = 'x" & echo PERCENT_INJECTED > "' + marker + '" & rem "';
  const env = isolatedEnv({ ComSpec: process.env.ComSpec || "cmd.exe", PAYLOAD: payload, PATH: spacedDir });

  for (const badArg of ["%PAYLOAD%", "%COMSPEC%", "100%", "!PAYLOAD!", "!COMSPEC!", "a!b"]) {
    assert.throws(
      () => resolveCommandLaunch({ command: cmdPath, args: [badArg], env, cwd: root, platform: "win32" }),
      (error) => error && error.code === "invalid_command"
    );
  }
  const percentPath = path.join(spacedDir, "bad%name.cmd");
  fs.writeFileSync(percentPath, "@echo off" + CRLF, "utf8");
  assert.throws(
    () => resolveCommandLaunch({ command: percentPath, args: [], env, cwd: root, platform: "win32" }),
    (error) => error && error.code === "invalid_command"
  );

  const safeArgs = [
    "hello world",
    'a"b',
    'x" & echo INJECTED > "' + marker + '" & rem "',
    "x&y",
    "p|q",
    "(paren)",
    "semi;colon",
    "a^b",
    "trail" + BS,
    "  leading",
    "trailing  ",
    ""
  ];
  const launch = resolveCommandLaunch({ command: cmdPath, args: safeArgs, env, cwd: root, platform: "win32" });
  assert.equal(launch.shimType, "cmd-wrapper");
  assert.equal(launch.spawnOptions.windowsVerbatimArguments, true);
  if (process.platform === "win32") {
    const run = spawnSync(launch.spawnCommand, launch.spawnArgs, {
      env,
      encoding: "utf8",
      windowsVerbatimArguments: launch.spawnOptions.windowsVerbatimArguments
    });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout), safeArgs);
    assert.equal(fs.existsSync(marker), false);
  }
});

test("cmd shim unwrapping accepts only supported npm/pnpm/yarn node templates", (t) => {
  const root = tempDir(t, "bac-discovery-shim-templates-");
  const binDir = path.join(root, "bin");
  const pkgDir = path.join(binDir, "node_modules", "pkg", "bin");
  fs.mkdirSync(pkgDir, { recursive: true });
  const entry = path.join(pkgDir, "cli.mjs");
  fs.writeFileSync(entry, ACP_SOURCE, "utf8");
  const externalDir = path.join(root, "external");
  fs.mkdirSync(externalDir, { recursive: true });
  const external = path.join(externalDir, "external.mjs");
  const externalMarker = path.join(root, "external-ran.txt");
  fs.writeFileSync(
    external,
    "import fs from \"node:fs\"; fs.writeFileSync(" + JSON.stringify(externalMarker) + ", \"ran\");" + LF,
    "utf8"
  );
  const env = isolatedEnv({ PATH: binDir, PATHEXT: process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD" });
  const resolveShim = (name, content) => {
    const cmdPath = path.join(binDir, name + ".cmd");
    fs.writeFileSync(cmdPath, content, "utf8");
    return resolveCommandLaunch({ command: cmdPath, args: ["arg one"], env, cwd: root, platform: "win32" });
  };

  const direct = resolveShim(
    "direct",
    "@ECHO off" + CRLF + '"%~dp0' + BS + "node_modules" + BS + "pkg" + BS + "bin" + BS + 'cli.mjs" %*' + CRLF
  );
  assert.equal(direct.shimType, "npm-node-shim");
  assert.equal(direct.spawnCommand, process.execPath);
  assert.deepEqual(direct.spawnArgs, [entry, "arg one"]);

  const npmCanonical = resolveShim(
    "npm-canonical",
    [
      "@ECHO off",
      "GOTO start",
      ":find_dp0",
      "SET dp0=%~dp0",
      "EXIT /b",
      ":start",
      "SETLOCAL",
      "CALL :find_dp0",
      'IF EXIST "%dp0%' + BS + 'node.exe" (',
      '  SET "_prog=%dp0%' + BS + 'node.exe"',
      ") ELSE (",
      '  SET "_prog=node"',
      "  SET PATHEXT=%PATHEXT:;.JS;=;%",
      ")",
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%' + BS + "node_modules" + BS + "pkg" + BS + "bin" + BS + 'cli.mjs" %*',
      ""
    ].join(CRLF)
  );
  assert.equal(npmCanonical.shimType, "npm-node-shim");
  assert.deepEqual(npmCanonical.spawnArgs, [entry, "arg one"]);

  const externalComment = "@ECHO off" + CRLF + 'REM "' + external + '" %*' + CRLF + "exit /b 7" + CRLF;
  const commentLaunch = resolveShim("comment-external", externalComment);
  assert.equal(commentLaunch.shimType, "cmd-wrapper");
  if (process.platform === "win32") {
    const run = spawnSync(commentLaunch.spawnCommand, commentLaunch.spawnArgs, {
      env,
      encoding: "utf8",
      windowsVerbatimArguments: commentLaunch.spawnOptions.windowsVerbatimArguments
    });
    assert.equal(run.status, 7, run.stderr);
    assert.equal(fs.existsSync(externalMarker), false);
  }

  assert.equal(
    resolveShim("echo", "@ECHO off" + CRLF + 'echo "%~dp0' + BS + "node_modules" + BS + "pkg" + BS + "bin" + BS + 'cli.mjs" %*' + CRLF).shimType,
    "cmd-wrapper"
  );
  assert.equal(
    resolveShim("multi-before", "@ECHO off" + CRLF + 'echo before & "%~dp0' + BS + "node_modules" + BS + "pkg" + BS + "bin" + BS + 'cli.mjs" %*' + CRLF).shimType,
    "cmd-wrapper"
  );
  assert.equal(
    resolveShim("multi-after", "@ECHO off" + CRLF + '"%~dp0' + BS + "node_modules" + BS + "pkg" + BS + "bin" + BS + 'cli.mjs" %* & echo after' + CRLF).shimType,
    "cmd-wrapper"
  );
  assert.equal(
    resolveShim("non-node", "@ECHO off" + CRLF + 'python "%~dp0' + BS + "node_modules" + BS + "pkg" + BS + "bin" + BS + 'cli.mjs" %*' + CRLF).shimType,
    "cmd-wrapper"
  );
  assert.equal(
    resolveShim("absolute-external", "@ECHO off" + CRLF + 'node "' + external + '" %*' + CRLF).shimType,
    "cmd-wrapper"
  );
});

test("customAgent derives sanitized legal IDs, rejects invalid or sensitive input, and restores env from cache", async (t) => {
  const root = tempDir(t, "bac-discovery-custom-");
  const dataDir = path.join(root, "data");
  const scriptPath = path.join(root, "my agent!.mjs");
  fs.writeFileSync(scriptPath, ACP_SOURCE, "utf8");
  const env = isolatedEnv({ PATH: path.join(root, "empty-bin"), PATHEXT: process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD" });

  await assert.rejects(
    () => discoverAgents({ dataDir, env, customAgent: { id: "my agent!", command: scriptPath } }),
    (error) => error && error.code === "invalid_params"
  );
  await assert.rejects(
    () => discoverAgents({
      dataDir,
      env,
      customAgent: {
        id: "secret-agent",
        command: process.execPath,
        args: [FIXTURE],
        env: { API_KEY: "sk-secret-value" }
      }
    }),
    (error) => error && error.code === "invalid_params"
  );

  const custom = await discoverAgents({
    dataDir,
    env,
    customAgent: {
      command: scriptPath,
      name: "Spaced Custom",
      args: [],
      env: { CUSTOM_FLAG: "flag-value", CUSTOM_OTHER: "other-value" }
    }
  });
  const agent = custom.agents.find((item) => item.id === "my-agent");
  assert.ok(agent, "derived id should be sanitized to my-agent");
  assert.match(agent.id, PROFILE_ID_PATTERN);
  assert.equal(agent.source, "custom");
  assert.equal(agent.available, true);
  assert.equal(agent.auth_status, "unknown");
  assert.deepEqual(agent.env, { CUSTOM_FLAG: "flag-value", CUSTOM_OTHER: "other-value" });

  const cachePath = getDataPaths(dataDir).discoveryCache;
  const cache = JSON.parse(fs.readFileSync(cachePath, "utf8"));
  const cachedSnapshot = cache.agents.find((item) => item.id === "my-agent");
  assert.ok(cachedSnapshot);
  assert.deepEqual(cachedSnapshot.env, { CUSTOM_FLAG: "flag-value", CUSTOM_OTHER: "other-value" });

  const cached = await discoverAgents({ dataDir, env });
  assert.equal(cached.from_cache, true);
  const restored = cached.agents.find((item) => item.id === "my-agent");
  assert.ok(restored);
  assert.equal(restored.name, "Spaced Custom");
  assert.equal(restored.driver, "acp");
  assert.equal(restored.command, scriptPath);
  assert.deepEqual(restored.args, []);
  assert.deepEqual(restored.env, { CUSTOM_FLAG: "flag-value", CUSTOM_OTHER: "other-value" });
  assert.equal(restored.auth_status, "unknown");

  const plan = prepareLaunchPlan(
    {
      profile_id: restored.id,
      display_name: restored.name,
      command: restored.command,
      args: restored.args,
      env_passthrough: [],
      env: restored.env,
      allowed_cwd_roots: [root],
      permission: { default: "deny", allow: [] }
    },
    { cwd: root, env, platform: process.platform }
  );
  assert.equal(plan.ok, true, JSON.stringify(plan));
  assert.equal(plan.plan.env.CUSTOM_FLAG, "flag-value");
  assert.equal(plan.plan.env.CUSTOM_OTHER, "other-value");
});

test("Codex identity and exec --help verification reject non-Codex binaries and missing flags while preserving wrapper prefix argv", async (t) => {
  assert.equal(looksLikeCodexVersion("codex-cli 0.172.0"), true);
  assert.equal(looksLikeCodexVersion("v24.24.0"), false);
  assert.equal(execHelpProblem("Usage: codex exec --json --skip-git-repo-check --sandbox -C"), null);
  assert.match(execHelpProblem("Usage: codex exec --json"), /--skip-git-repo-check/);

  const root = tempDir(t, "bac-discovery-codex-check-");
  const dataDir = path.join(root, "data");
  const env = isolatedEnv({ PATH: path.join(root, "empty-bin") });

  // 1. Masquerading node as a custom Codex binary must fail at version phase.
  const nodeAsCodex = await discoverAgents({
    dataDir,
    env,
    customAgent: { id: "fake-node-codex", driver: "codex", command: process.execPath, args: [] },
    probeTimeoutMs: 5000
  });
  const fakeNode = nodeAsCodex.agents.find((item) => item.id === "fake-node-codex");
  assert.ok(fakeNode);
  assert.equal(fakeNode.installed, true);
  assert.equal(fakeNode.available, false);
  assert.equal(fakeNode.probe_level, "installed");
  assert.deepEqual(fakeNode.readiness, { installed: true, protocol_ready: false, session_ready: null });
  assert.equal(fakeNode.failure_phase, "version");
  assert.equal(fakeNode.error_code, "not_codex_cli");

  // 2. Binary claiming codex version but missing required exec --help flags must fail at exec_help phase.
  const incompleteScript = path.join(root, "incomplete-codex.mjs");
  fs.writeFileSync(
    incompleteScript,
    'const a = process.argv.slice(2);\nif (a.includes("exec") && a.includes("--help")) { console.log("Usage: codex exec --json"); process.exit(0); }\nconsole.log("codex-cli 0.1.0");\n',
    "utf8"
  );
  const incomplete = await discoverAgents({
    dataDir,
    env,
    customAgent: { id: "incomplete-codex", driver: "codex", command: process.execPath, args: [incompleteScript] },
    probeTimeoutMs: 5000
  });
  const incAgent = incomplete.agents.find((item) => item.id === "incomplete-codex");
  assert.ok(incAgent);
  assert.equal(incAgent.installed, true);
  assert.equal(incAgent.available, false);
  assert.equal(incAgent.probe_level, "installed");
  assert.deepEqual(incAgent.readiness, { installed: true, protocol_ready: false, session_ready: null });
  assert.equal(incAgent.failure_phase, "exec_help");
  assert.equal(incAgent.error_code, "unsupported_codex_cli");
  assert.match(incAgent.error_message, /--skip-git-repo-check/);

  // 3. Valid wrapper with prefix argv passes both --version and exec --help checks.
  const wrapperScript = path.join(root, "wrapped-codex.mjs");
  fs.writeFileSync(
    wrapperScript,
    'const a = process.argv.slice(2);\nif (a[0] !== "--wrapper-prefix") process.exit(3);\n' +
    'if (a.includes("exec") && a.includes("--help")) { console.log("Usage: codex exec --json --skip-git-repo-check --sandbox -C"); process.exit(0); }\n' +
    'if (a.includes("--version")) { console.log("codex-cli 0.172.0"); process.exit(0); }\n' +
    'process.exit(4);\n',
    "utf8"
  );
  const wrapped = await discoverAgents({
    dataDir,
    env,
    customAgent: { id: "wrapped-codex", driver: "codex", command: process.execPath, args: [wrapperScript, "--wrapper-prefix"] },
    probeTimeoutMs: 5000
  });
  const wrapAgent = wrapped.agents.find((item) => item.id === "wrapped-codex");
  assert.ok(wrapAgent);
  assert.equal(wrapAgent.installed, true);
  assert.equal(wrapAgent.available, true);
  assert.equal(wrapAgent.probe_level, "protocol");
  assert.deepEqual(wrapAgent.readiness, { installed: true, protocol_ready: true, session_ready: null });
  assert.equal(wrapAgent.failure_phase, null);
});

test("explicit single-target session_preflight checks ACP session/new without prompt or pseudo-tasks and cleans up children", async (t) => {
  const root = tempDir(t, "bac-discovery-preflight-");
  const dataDir = path.join(root, "data");
  const projectDir = path.join(root, "workspace");
  fs.mkdirSync(projectDir, { recursive: true });
  const env = isolatedEnv({ PATH: path.join(root, "empty-bin") });
  const silentLogger = createLogger({ stream: { write() { return true; } } });
  const runtime = createConductorRuntime({ dataDir, env, logger: silentLogger, probeTimeoutMs: 5000 });
  t.after(() => runtime.close());

  // 1. Default probe does initialize only (no session/new, no session/prompt).
  const traceDefault = path.join(root, "trace-default.jsonl");
  const defaultRes = await runtime.handlers.acp_discover_agents({
    custom_agent: { id: "acp-good", command: process.execPath, args: [FIXTURE, "--trace", traceDefault] }
  });
  assert.equal(defaultRes.ok, true, JSON.stringify(defaultRes));
  const defaultAgent = defaultRes.agents.find((a) => a.id === "acp-good");
  assert.equal(defaultAgent.available, true);
  assert.equal(defaultAgent.probe_level, "protocol");
  assert.deepEqual(defaultAgent.readiness, { installed: true, protocol_ready: true, session_ready: null });
  assert.equal(defaultAgent.auth_status, "unknown");
  const defaultMethods = fs.readFileSync(traceDefault, "utf8").trim().split("\n").map((l) => JSON.parse(l).message?.method);
  assert.deepEqual(defaultMethods, ["initialize"]);

  // 2. Explicit session_preflight succeeds on session/new with actual cwd, sends NO prompt, kills grandchild, creates NO task files.
  const tracePreflight = path.join(root, "trace-preflight.jsonl");
  const okPidFile = path.join(root, "ok-grandchild.pid");
  const preflightOk = await runtime.handlers.acp_discover_agents({
    custom_agent: {
      id: "acp-preflight-ok",
      command: process.execPath,
      args: [FIXTURE, "--trace", tracePreflight, "--grandchild-pid-file", okPidFile]
    },
    session_preflight: true,
    cwd: projectDir
  });
  assert.equal(preflightOk.ok, true, JSON.stringify(preflightOk));
  assert.equal(preflightOk.agents.length, 1);
  const okAgent = preflightOk.agents[0];
  assert.equal(okAgent.available, true);
  assert.equal(okAgent.probe_level, "session");
  assert.deepEqual(okAgent.readiness, { installed: true, protocol_ready: true, session_ready: true });
  assert.equal(okAgent.auth_status, "ready");
  assert.equal(okAgent.failure_phase, null);
  assert.equal(okAgent.session_preflight.checked, true);
  assert.equal(okAgent.session_preflight.ready, true);
  assert.equal(okAgent.session_preflight.cwd, projectDir);
  const preflightTrace = fs.readFileSync(tracePreflight, "utf8").trim().split("\n").map((l) => JSON.parse(l).message);
  assert.deepEqual(preflightTrace.map((e) => e.method), ["initialize", "session/new"]);
  assert.equal(preflightTrace[1].params.cwd, projectDir);
  if (fs.existsSync(okPidFile)) {
    const pid = Number(fs.readFileSync(okPidFile, "utf8").trim());
    assert.equal(await waitUntil(() => !isProcessAlive(pid), 3000), true, "preflight child tree should exit on success");
  }

  // 3. Handshake succeeds but session/new fails with auth_required -> probe_level=protocol, session_ready=false, auth_status=auth_required.
  const authPidFile = path.join(root, "auth-grandchild.pid");
  const preflightAuth = await runtime.handlers.acp_discover_agents({
    custom_agent: {
      id: "acp-auth-fail",
      command: process.execPath,
      args: [FIXTURE, "--scenario", "auth-required-session-new", "--grandchild-pid-file", authPidFile]
    },
    session_preflight: true,
    cwd: projectDir
  });
  assert.equal(preflightAuth.ok, true, JSON.stringify(preflightAuth));
  const authAgent = preflightAuth.agents[0];
  assert.equal(authAgent.installed, true);
  assert.equal(authAgent.available, false);
  assert.equal(authAgent.probe_level, "protocol");
  assert.deepEqual(authAgent.readiness, { installed: true, protocol_ready: true, session_ready: false });
  assert.equal(authAgent.failure_phase, "session_new");
  assert.equal(authAgent.auth_status, "auth_required");
  assert.equal(authAgent.error_code, "auth_required");
  assert.equal(authAgent.session_preflight.checked, true);
  assert.equal(authAgent.session_preflight.ready, false);
  if (fs.existsSync(authPidFile)) {
    const pid = Number(fs.readFileSync(authPidFile, "utf8").trim());
    assert.equal(await waitUntil(() => !isProcessAlive(pid), 3000), true, "preflight child tree should exit on failure");
  }

  // 4. Codex session_preflight explicitly reports unsupported without triggering model generation.
  const codexBin = path.join(root, "codex-bin");
  installFakeCli(codexBin, "codex", CODEX_SOURCE);
  const codexPreflight = await discoverAgents({
    dataDir,
    env: isolatedEnv({ PATH: codexBin }),
    agentId: "codex",
    sessionPreflight: true,
    cwd: projectDir,
    probeTimeoutMs: 5000
  });
  const codexAgent = codexPreflight.agents[0];
  assert.equal(codexAgent.available, true);
  assert.equal(codexAgent.probe_level, "protocol");
  assert.deepEqual(codexAgent.readiness, { installed: true, protocol_ready: true, session_ready: null });
  assert.equal(codexAgent.session_preflight.supported, false);
  assert.equal(codexAgent.session_preflight.checked, false);
  assert.equal(codexAgent.session_preflight.reason, "codex_session_preflight_unsupported");

  // 5. Preflight must not create any pseudo-tasks in task history.
  const history = await runtime.handlers.acp_inspect({ list_history: true });
  assert.equal(history.ok, true);
  assert.deepEqual(history.tasks, []);
});

test("cold-cache single-target dispatch is not blocked by hanging unrelated CLIs, and concurrent timeouts stay bounded without leaks", async (t) => {
  const root = tempDir(t, "bac-discovery-perf-");
  const dataDir = path.join(root, "data");
  const binDir = path.join(root, "bin");
  const projectDir = path.join(root, "project");
  fs.mkdirSync(projectDir, { recursive: true });

  // Fast opencode + hanging kimi/gemini/claude-agent-acp.
  installFakeCli(binDir, "opencode", ACP_SOURCE);
  const pidFiles = [];
  for (const name of ["claude-agent-acp", "gemini", "kimi"]) {
    const pidFile = path.join(root, `${name}.pid`);
    pidFiles.push(pidFile);
    const hangSource =
      `process.argv.push("--scenario", "init-hang", "--grandchild-pid-file", ${JSON.stringify(pidFile)});` + LF +
      `await import(${JSON.stringify(FIXTURE_URL)});` + LF;
    installFakeCli(binDir, name, hangSource);
  }
  const env = isolatedEnv({ PATH: binDir, PATHEXT: process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD" });
  const silentLogger = createLogger({ stream: { write() { return true; } } });
  const runtime = createConductorRuntime({ dataDir, env, logger: silentLogger, probeTimeoutMs: 4000 });
  t.after(() => runtime.close());

  // 1. Cold-cache dispatch for opencode must not spawn or wait for hanging kimi/gemini/claude-agent-acp.
  const t0 = Date.now();
  const dispatched = await runtime.handlers.acp_dispatch({
    agent_id: "opencode",
    cwd: projectDir,
    prompt: "quick hello",
    wait_ms: 8000
  });
  const dispatchElapsed = Date.now() - t0;
  assert.equal(dispatched.ok, true, JSON.stringify(dispatched));
  assert.equal(dispatched.state, "completed");
  assert.ok(dispatchElapsed < 3500, `cold single-target dispatch took ${dispatchElapsed}ms; should not wait for 4000ms hanging CLIs`);
  for (const pidFile of pidFiles) {
    assert.equal(fs.existsSync(pidFile), false, "unrelated hanging CLI should not have been spawned during single-target dispatch");
  }

  // 2. Full scan with 3 hanging CLIs runs concurrently in ~1 timeout window (not 3x) and cleans up all grandchildren.
  const scanStart = Date.now();
  const full = await discoverAgents({
    dataDir: path.join(root, "full-data"),
    env,
    refresh: true,
    probeTimeoutMs: 700,
    totalTimeoutMs: 5000,
    concurrency: 4
  });
  const scanElapsed = Date.now() - scanStart;
  assert.ok(full.available_ids.includes("opencode"));
  assert.ok(scanElapsed < 4000, `concurrent scan with 3 hanging probes took ${scanElapsed}ms`);
  for (const name of ["claude-agent-acp", "gemini", "kimi"]) {
    const entry = full.agents.find((a) => a.id === name);
    assert.equal(entry.installed, true);
    assert.equal(entry.available, false);
    assert.equal(entry.error_code, "probe_timeout");
  }
  for (const pidFile of pidFiles) {
    if (fs.existsSync(pidFile)) {
      const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
      assert.equal(await waitUntil(() => !isProcessAlive(pid), 4000), true, "hanging probe grandchild must be terminated");
    }
  }
});

test("discovery cache invalidates on executable removal or config change, refresh re-validates custom entries, and concurrent refreshes share one probe", async (t) => {
  const root = tempDir(t, "bac-discovery-invalidation-");
  const dataDir = path.join(root, "data");
  const binDir = path.join(root, "bin");
  const counterFile = path.join(root, "probe-count.txt");
  const countingAcpSource =
    `import fs from "node:fs"; fs.appendFileSync(${JSON.stringify(counterFile)}, "1\\n");` + LF +
    `await new Promise((r) => setTimeout(r, 150));` + LF +
    ACP_SOURCE;
  const opencodePath = installFakeCli(binDir, "opencode", countingAcpSource);
  const env = isolatedEnv({ PATH: binDir, PATHEXT: process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD" });

  // 1. Concurrent refreshes share one in-flight probe invocation.
  const [r1, r2] = await Promise.all([
    discoverAgents({ dataDir, env, refresh: true, probeTimeoutMs: 5000 }),
    discoverAgents({ dataDir, env, refresh: true, probeTimeoutMs: 5000 })
  ]);
  assert.deepEqual(r1.available_ids, ["opencode"]);
  assert.deepEqual(r2.available_ids, ["opencode"]);
  const probeCount = fs.readFileSync(counterFile, "utf8").trim().split("\n").length;
  assert.equal(probeCount, 1, "concurrent refreshes should share a single in-flight probe");

  // 2. Deleting cached executable invalidates cache even within TTL without refresh=true.
  fs.rmSync(opencodePath, { force: true });
  const afterDelete = await discoverAgents({ dataDir, env, refresh: false, probeTimeoutMs: 5000, cacheTtlMs: 600_000 });
  assert.equal(afterDelete.from_cache, false);
  assert.equal(afterDelete.available_ids.includes("opencode"), false);
  assert.equal(afterDelete.agents.find((a) => a.id === "opencode").installed, false);

  // 3. Adding config.json invalidates cache immediately without refresh=true.
  const configPath = path.join(dataDir, "config.json");
  fs.writeFileSync(configPath, JSON.stringify({
    schemaVersion: 1,
    profiles: [{
      profile_id: "cfg-acp",
      display_name: "Config ACP",
      command: process.execPath,
      args: [FIXTURE],
      env_passthrough: [],
      permission: { default: "deny", allow: [] }
    }]
  }));
  const afterConfig = await discoverAgents({ dataDir, env, refresh: false, probeTimeoutMs: 5000, cacheTtlMs: 600_000 });
  assert.equal(afterConfig.from_cache, false);
  assert.ok(afterConfig.available_ids.includes("cfg-acp"));

  // 4. Refresh re-validates persisted custom agent and does not merge back stale success when its binary disappears.
  const customScript = path.join(root, "vanishing-custom.mjs");
  fs.writeFileSync(customScript, ACP_SOURCE, "utf8");
  const reg = await discoverAgents({
    dataDir,
    env,
    customAgent: { id: "vanishing", command: customScript, args: [] },
    probeTimeoutMs: 5000
  });
  assert.ok(reg.available_ids.includes("vanishing"));

  fs.rmSync(customScript, { force: true });
  const afterRefresh = await discoverAgents({ dataDir, env, refresh: true, probeTimeoutMs: 5000 });
  const vanished = afterRefresh.agents.find((a) => a.id === "vanishing");
  assert.ok(vanished);
  assert.equal(vanished.installed, false);
  assert.equal(vanished.available, false);
  assert.equal(vanished.reason, "executable_not_found");
  assert.equal(vanished.failure_phase, "resolve");
});

test("ACP probe handles incoming same-ID agent requests without collision and maps -32000 auth errors", async (t) => {
  const root = tempDir(t, "bac-discovery-acp-incoming-");
  const dataDir = path.join(root, "data");
  const projectDir = path.join(root, "workspace");
  fs.mkdirSync(projectDir, { recursive: true });
  const env = isolatedEnv({ PATH: path.join(root, "empty-bin") });

  // Agent sends incoming id=1 (session/request_permission) during initialize and id=2 (fs/read_text_file) during session/new,
  // waiting for client replies before returning each response.
  const repliesPath = path.join(root, "replies.jsonl");
  const interactiveAgent = path.join(root, "interactive-acp.mjs");
  fs.writeFileSync(interactiveAgent, `
    import fs from "node:fs";
    import { createInterface } from "node:readline";
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
    const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
    let pendingInitId = null;
    let pendingSessionId = null;
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.method === "initialize") {
        pendingInitId = msg.id;
        send({ jsonrpc: "2.0", id: 1, method: "session/request_permission", params: { sessionId: "s0" } });
        return;
      }
      if (msg.method === "session/new") {
        pendingSessionId = msg.id;
        send({ jsonrpc: "2.0", id: 2, method: "fs/read_text_file", params: { path: "README.md" } });
        return;
      }
      if (msg.id === 1 && !msg.method) {
        fs.appendFileSync(${JSON.stringify(repliesPath)}, JSON.stringify(msg) + "\\n");
        send({ jsonrpc: "2.0", id: pendingInitId, result: { protocolVersion: 1, agentInfo: { name: "interactive", version: "1.0" }, agentCapabilities: { loadSession: true } } });
        return;
      }
      if (msg.id === 2 && !msg.method) {
        fs.appendFileSync(${JSON.stringify(repliesPath)}, JSON.stringify(msg) + "\\n");
        send({ jsonrpc: "2.0", id: pendingSessionId, result: { sessionId: "sess-interactive" } });
      }
    });
  `, "utf8");

  const preflightRes = await discoverAgents({
    dataDir,
    env,
    customAgent: { id: "interactive-acp", command: process.execPath, args: [interactiveAgent] },
    sessionPreflight: true,
    cwd: projectDir,
    probeTimeoutMs: 5000
  });
  const agent = preflightRes.agents[0];
  assert.equal(agent.available, true, JSON.stringify(agent));
  assert.equal(agent.probe_level, "session");
  assert.deepEqual(agent.readiness, { installed: true, protocol_ready: true, session_ready: true });
  assert.equal(agent.auth_status, "ready");
  // session_preflight with customAgent must be read-only (no custom-agents.json written).
  assert.equal(fs.existsSync(getDataPaths(dataDir).customAgents), false);
  const replies = fs.readFileSync(repliesPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(replies[0].result, { outcome: { outcome: "cancelled" } });
  assert.equal(replies[1].error.code, -32601);

  // -32000 error code maps to auth_required even when message text does not match regex.
  const codeAuthAgent = path.join(root, "code-auth-acp.mjs");
  fs.writeFileSync(codeAuthAgent, `
    import { createInterface } from "node:readline";
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
    const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.method === "initialize") {
        send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "auth-code", version: "1.0" }, agentCapabilities: {} } });
      } else if (msg.method === "session/new") {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Browser sign-in needed" } });
      }
    });
  `, "utf8");
  const codeAuthRes = await discoverAgents({
    dataDir,
    env,
    customAgent: { id: "code-auth", command: process.execPath, args: [codeAuthAgent] },
    sessionPreflight: true,
    cwd: projectDir,
    probeTimeoutMs: 5000
  });
  assert.equal(codeAuthRes.agents[0].available, false);
  assert.equal(codeAuthRes.agents[0].auth_status, "auth_required");
  assert.equal(codeAuthRes.agents[0].error_code, "auth_required");
  assert.equal(codeAuthRes.agents[0].failure_phase, "session_new");
});

test("Codex token-boundary help check, forbidden flag rejection, script identity invalidation, negative cache recovery, and API validation", async (t) => {
  // Token boundary & strict version checks.
  assert.equal(looksLikeCodexVersion("warning: codex not configured"), false);
  assert.equal(looksLikeCodexVersion("v24.24.0\ncodex-cli 0.172.0"), false);
  assert.match(execHelpProblem("Usage: codex exec --jsonl -Config --sandboxed --skip-git-repo-check-extra"), /--json/);

  const root = tempDir(t, "bac-discovery-hardening-");
  const dataDir = path.join(root, "data");
  const binDir = path.join(root, "bin");
  const projectDir = path.join(root, "workspace");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  const env = isolatedEnv({ PATH: binDir, PATHEXT: process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD" });

  // Direct API mutual exclusion & invalid preflight cwd validation.
  await assert.rejects(
    () => discoverAgents({ dataDir, env, agentId: "opencode", customAgent: { command: "x" } }),
    { code: "invalid_params" }
  );
  await assert.rejects(
    () => discoverAgents({ dataDir, env, agentId: "opencode", sessionPreflight: true, cwd: path.join(root, "does-not-exist") }),
    { code: "invalid_cwd" }
  );

  // Missing Codex under sessionPreflight still includes structured session_preflight summary & error_code.
  const missingCodex = await discoverAgents({
    dataDir,
    env,
    agentId: "codex",
    sessionPreflight: true,
    cwd: projectDir,
    probeTimeoutMs: 5000
  });
  assert.equal(missingCodex.agents[0].installed, false);
  assert.equal(missingCodex.agents[0].error_code, "executable_not_found");
  assert.equal(missingCodex.agents[0].session_preflight.supported, false);

  // Forbidden Codex flag (-a / --full-auto) rejected during discovery before spawning.
  const codexScript = path.join(root, "valid-codex.mjs");
  fs.writeFileSync(codexScript, CODEX_SOURCE, "utf8");
  const forbidden = await discoverAgents({
    dataDir,
    env,
    customAgent: { id: "bad-codex-flag", driver: "codex", command: process.execPath, args: [codexScript, "--full-auto"] },
    probeTimeoutMs: 5000
  });
  const badFlagAgent = forbidden.agents.find((a) => a.id === "bad-codex-flag");
  assert.equal(badFlagAgent.available, false);
  assert.equal(badFlagAgent.failure_phase, "validate");
  assert.equal(badFlagAgent.error_code, "forbidden_flag");

  // Negative cache recovers immediately when binary is newly installed on PATH.
  const firstMiss = await discoverAgents({ dataDir, env, agentId: "opencode", probeTimeoutMs: 5000, cacheTtlMs: 600_000 });
  assert.equal(firstMiss.agents[0].installed, false);
  installFakeCli(binDir, "opencode", ACP_SOURCE);
  const afterInstall = await discoverAgents({ dataDir, env, agentId: "opencode", probeTimeoutMs: 5000, cacheTtlMs: 600_000 });
  assert.equal(afterInstall.from_cache, false);
  assert.equal(afterInstall.agents[0].available, true);

  // `node script.mjs` entry_identity invalidates cache when script is deleted.
  const scriptPath = path.join(root, "node-acp.mjs");
  fs.writeFileSync(scriptPath, ACP_SOURCE, "utf8");
  const regNode = await discoverAgents({
    dataDir,
    env,
    customAgent: { id: "node-script-acp", command: process.execPath, args: [scriptPath] },
    probeTimeoutMs: 5000
  });
  assert.ok(regNode.available_ids.includes("node-script-acp"));
  fs.rmSync(scriptPath, { force: true });
  const afterScriptDelete = await discoverAgents({ dataDir, env, agentId: "node-script-acp", probeTimeoutMs: 5000, cacheTtlMs: 600_000 });
  assert.equal(afterScriptDelete.from_cache, false);
  assert.equal(afterScriptDelete.agents[0].available, false);
});
