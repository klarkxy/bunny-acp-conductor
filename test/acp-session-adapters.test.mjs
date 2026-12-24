import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AcpDriver } from "../src/drivers/acp-driver.mjs";
import {
  adaptLaunchPlanForAcp,
  applySessionConfigUpdate,
  createSessionConfigState,
  getModeConfigMeta,
  resolveAcpAgentAdapter,
  resolveGeminiCommandArgs
} from "../src/acp/session-adapters.mjs";
import { resolveAgentLaunchPlan } from "../src/launch-plan.mjs";
import { createConductorRuntime } from "../src/conductor/runtime.mjs";
import { createLogger } from "../src/log.mjs";
import { normalizePromptBlocks } from "../src/conductor/prompt.mjs";
import { createTempDir, removeTempDir } from "./fixtures/acp-test-helpers.mjs";
import { caseTest } from "./fixtures/stdio.mjs";

const fixtureDir = path.dirname(fileURLToPath(import.meta.url));
const fakeAgentPath = path.join(fixtureDir, "fixtures", "fake-acp-agent.mjs");
const fakeAdapterPath = path.join(fixtureDir, "fixtures", "fake-acp-adapter-agent.mjs");

function readTrace(tracePath) {
  if (!fs.existsSync(tracePath)) return [];
  return fs.readFileSync(tracePath, "utf8")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function receivedMethods(tracePath) {
  return readTrace(tracePath)
    .filter((entry) => entry.direction === "received" && typeof entry.message?.method === "string")
    .map((entry) => entry.message.method);
}

function makeDriver(args, { requestTimeoutMs, readVersionOutput, command = process.execPath, profileId } = {}) {
  return new AcpDriver({
    launchPlan: {
      command,
      args,
      ...(profileId ? { profile_id: profileId } : {}),
      env: process.env
    },
    ...(requestTimeoutMs !== undefined ? { requestTimeoutMs } : {}),
    ...(readVersionOutput !== undefined ? { readVersionOutput } : {})
  });
}

test("capability-based session restore prefers session/resume, falls back only on -32601 with loadSession, and never creates a fresh session", async () => {
  const dir = createTempDir("bac-restore-order-");
  try {
    // 1. Both resume and load declared -> prefers session/resume, zero session/load or session/new.
    {
      const tracePath = path.join(dir, "both.jsonl");
      const driver = makeDriver([fakeAgentPath, "--scenario", "default", "--trace", tracePath]);
      try {
        const result = await driver.runTurn({
          cwd: dir,
          promptBlocks: normalizePromptBlocks("hello"),
          externalSessionId: "sess-both"
        });
        assert.equal(result.stopReason, "end_turn");
        assert.equal(result.externalSessionId, "sess-both");
        assert.equal(result.diagnostics.session_restore_method, "session/resume");
        const methods = receivedMethods(tracePath);
        assert.equal(methods.filter((m) => m === "session/resume").length, 1);
        assert.equal(methods.filter((m) => m === "session/load").length, 0);
        assert.equal(methods.filter((m) => m === "session/new").length, 0);
        assert.equal(methods.filter((m) => m === "session/prompt").length, 1);
      } finally {
        await driver.close();
      }
    }

    // 2. Resume-only declared -> uses session/resume, zero session/load or session/new.
    {
      const tracePath = path.join(dir, "resume-only.jsonl");
      const driver = makeDriver([fakeAgentPath, "--scenario", "resume-only", "--trace", tracePath]);
      try {
        const result = await driver.runTurn({
          cwd: dir,
          promptBlocks: normalizePromptBlocks("hello"),
          externalSessionId: "sess-resume-only"
        });
        assert.equal(result.stopReason, "end_turn");
        assert.equal(result.diagnostics.session_restore_method, "session/resume");
        const methods = receivedMethods(tracePath);
        assert.equal(methods.filter((m) => m === "session/resume").length, 1);
        assert.equal(methods.filter((m) => m === "session/load").length, 0);
        assert.equal(methods.filter((m) => m === "session/new").length, 0);
        assert.equal(methods.filter((m) => m === "session/prompt").length, 1);
      } finally {
        await driver.close();
      }
    }

    // 3. Load-only declared -> uses session/load with replay isolation, zero session/resume or session/new.
    {
      const tracePath = path.join(dir, "load-only.jsonl");
      const events = [];
      const driver = makeDriver([fakeAgentPath, "--scenario", "load-only", "--trace", tracePath]);
      try {
        const result = await driver.runTurn({
          cwd: dir,
          promptBlocks: normalizePromptBlocks("hello"),
          externalSessionId: "sess-load-only",
          onSessionUpdate: (event) => events.push(event)
        });
        assert.equal(result.stopReason, "end_turn");
        assert.equal(result.diagnostics.session_restore_method, "session/load");
        const methods = receivedMethods(tracePath);
        assert.equal(methods.filter((m) => m === "session/resume").length, 0);
        assert.equal(methods.filter((m) => m === "session/load").length, 1);
        assert.equal(methods.filter((m) => m === "session/new").length, 0);
        assert.equal(methods.filter((m) => m === "session/prompt").length, 1);
        const replayed = events.find((e) => e.payload?.content?.text === "replayed");
        assert.equal(replayed?.replay, true);
      } finally {
        await driver.close();
      }
    }

    // 4. Both declared, session/resume returns -32601 -> falls back to session/load.
    {
      const tracePath = path.join(dir, "fallback.jsonl");
      const events = [];
      const driver = makeDriver([fakeAgentPath, "--scenario", "resume-method-not-found", "--trace", tracePath]);
      try {
        const result = await driver.runTurn({
          cwd: dir,
          promptBlocks: normalizePromptBlocks("hello"),
          externalSessionId: "sess-fallback",
          onSessionUpdate: (event) => events.push(event)
        });
        assert.equal(result.stopReason, "end_turn");
        assert.equal(result.diagnostics.session_restore_method, "session/load");
        assert.equal(result.diagnostics.session_resume_fallback, "method_not_found");
        const methods = receivedMethods(tracePath);
        assert.equal(methods.filter((m) => m === "session/resume").length, 1);
        assert.equal(methods.filter((m) => m === "session/load").length, 1);
        assert.equal(methods.filter((m) => m === "session/new").length, 0);
        assert.equal(methods.filter((m) => m === "session/prompt").length, 1);
        assert.equal(events.find((e) => e.payload?.content?.text === "replayed")?.replay, true);
      } finally {
        await driver.close();
      }
    }

    // 5. Neither capability declared -> fails with session_resume_unsupported, zero restore/new/prompt RPCs.
    {
      const tracePath = path.join(dir, "none.jsonl");
      const driver = makeDriver([fakeAgentPath, "--scenario", "no-capabilities", "--trace", tracePath]);
      try {
        await assert.rejects(
          driver.runTurn({
            cwd: dir,
            promptBlocks: normalizePromptBlocks("hello"),
            externalSessionId: "sess-none"
          }),
          (error) => {
            assert.equal(error.code, "session_resume_unsupported");
            assert.equal(error.details.reason, "capability_not_declared");
            assert.equal(error.details.prompt_delivered, false);
            return true;
          }
        );
        const methods = receivedMethods(tracePath);
        assert.equal(methods.includes("session/resume"), false);
        assert.equal(methods.includes("session/load"), false);
        assert.equal(methods.includes("session/new"), false);
        assert.equal(methods.includes("session/prompt"), false);
      } finally {
        await driver.close();
      }
    }

    // 6. Resume-only returns -32601 -> fails with session_resume_unsupported, no fallback or new.
    {
      const tracePath = path.join(dir, "resume-only-32601.jsonl");
      const driver = makeDriver([fakeAgentPath, "--scenario", "resume-only-method-not-found", "--trace", tracePath]);
      try {
        await assert.rejects(
          driver.runTurn({
            cwd: dir,
            promptBlocks: normalizePromptBlocks("hello"),
            externalSessionId: "sess-only-32601"
          }),
          (error) => {
            assert.equal(error.code, "session_resume_unsupported");
            assert.equal(error.details.method, "session/resume");
            assert.equal(error.details.prompt_delivered, false);
            return true;
          }
        );
        const methods = receivedMethods(tracePath);
        assert.equal(methods.filter((m) => m === "session/resume").length, 1);
        assert.equal(methods.includes("session/load"), false);
        assert.equal(methods.includes("session/new"), false);
        assert.equal(methods.includes("session/prompt"), false);
      } finally {
        await driver.close();
      }
    }

    // 7. Error non-fallback matrix: not_found, auth_required, disconnect, timeout never fall back to load/new.
    const failureCases = [
      { scenario: "resume-not-found", expectedCode: "session_not_found" },
      { scenario: "load-not-found", expectedCode: "session_not_found" },
      { scenario: "resume-auth-error", expectedCode: "auth_required" },
      { scenario: "load-auth-error", expectedCode: "auth_required" },
      { scenario: "resume-exit", expectedCode: "process_exited" },
      { scenario: "resume-no-response", expectedCode: "request_timeout", requestTimeoutMs: 250 }
    ];
    for (const item of failureCases) {
      const tracePath = path.join(dir, `${item.scenario}.jsonl`);
      const driver = makeDriver([fakeAgentPath, "--scenario", item.scenario, "--trace", tracePath], {
        requestTimeoutMs: item.requestTimeoutMs
      });
      try {
        await assert.rejects(
          driver.runTurn({
            cwd: dir,
            promptBlocks: normalizePromptBlocks("hello"),
            externalSessionId: `sess-${item.scenario}`
          }),
          (error) => {
            assert.equal(error.code, item.expectedCode, item.scenario);
            assert.equal(error.details.prompt_delivered, false, item.scenario);
            return true;
          }
        );
        const methods = receivedMethods(tracePath);
        assert.equal(methods.includes("session/new"), false, item.scenario);
        assert.equal(methods.includes("session/prompt"), false, item.scenario);
        if (item.scenario.startsWith("resume-")) {
          assert.equal(methods.includes("session/load"), false, item.scenario);
        }
      } finally {
        await driver.close();
      }
    }
  } finally {
    removeTempDir(dir);
  }
});

test("Gemini CLI command adaptation rewrites --acp to --experimental-acp only with explicit version < 0.33.0", async () => {
  const oldRes = await resolveGeminiCommandArgs("gemini", ["--acp", "--extra"], {
    readVersionOutput: async () => "0.32.9\n"
  });
  assert.deepEqual(oldRes.args, ["--experimental-acp", "--extra"]);
  assert.equal(oldRes.adapted, true);
  assert.equal(oldRes.version, "0.32.9");

  const modernRes = await resolveGeminiCommandArgs("gemini", ["--acp"], {
    readVersionOutput: async () => "gemini-cli 0.68.0\n"
  });
  assert.deepEqual(modernRes.args, ["--acp"]);
  assert.equal(modernRes.adapted, false);
  assert.equal(modernRes.version, "0.68.0");

  const unknownRes = await resolveGeminiCommandArgs("gemini", ["--acp"], {
    readVersionOutput: async () => null
  });
  assert.deepEqual(unknownRes.args, ["--acp"]);
  assert.equal(unknownRes.adapted, false);

  let nonGeminiProbed = false;
  const nonGemini = await resolveGeminiCommandArgs("opencode", ["--acp"], {
    readVersionOutput: async () => {
      nonGeminiProbed = true;
      return "0.1.0";
    }
  });
  assert.equal(nonGeminiProbed, false);
  assert.deepEqual(nonGemini.args, ["--acp"]);

  const adaptedPlan = await adaptLaunchPlanForAcp(
    {
      command: "gemini",
      args: ["--acp"],
      spawnCommand: process.execPath,
      spawnArgs: ["/path/to/gemini.js", "--acp"],
      shimType: "npm-node-shim"
    },
    { readVersionOutput: async () => "0.31.2" }
  );
  assert.deepEqual(adaptedPlan.launchPlan.spawnArgs, ["/path/to/gemini.js", "--experimental-acp"]);
  assert.deepEqual(adaptedPlan.launchPlan.args, ["--experimental-acp"]);
  assert.equal(adaptedPlan.adaptation?.acp_flag, "--experimental-acp");

  assert.equal(resolveAcpAgentAdapter({ agentId: "my-custom-tool", command: "/usr/bin/custom-cli" }).id, "generic");
  assert.equal(resolveAcpAgentAdapter({ agentId: "opencode" }).id, "opencode");
  assert.equal(resolveAcpAgentAdapter({ agentId: "claude-agent-acp" }).id, "claude-agent-acp");
  assert.equal(resolveAcpAgentAdapter({ agentId: "kimi" }).id, "kimi");
  assert.equal(resolveAcpAgentAdapter({ agentId: "gemini" }).id, "gemini");
});

caseTest("OpenCode contract resolves provider/model, rejects unsupported or ambiguous models without mutating task.model, and preserves on-request permissions", async ({ start, dir }) => {
  const server = await start();
  const trace = path.join(dir, "opencode.jsonl");
  const base = {
    command: process.execPath,
    args: [fakeAdapterPath, "--profile", "opencode", "--trace", trace, "--request-permission"],
    cwd: dir,
    prompt: "hello",
    permission_mode: "on-request",
    wait_ms: 8000
  };

  // Bare model uniquely resolves to openai/gpt-5; on-request permission suspends rather than auto-approving.
  const waiting = await server.dispatch({ ...base, model: "gpt-5" });
  assert.equal(waiting.state, "waiting_permission", JSON.stringify(waiting));
  assert.equal(waiting.pending_permissions.length, 1);
  const completed = await server.send("respond_permission", {
    task_id: waiting.task_id,
    request_id: waiting.pending_permissions[0].request_id,
    decision: "allow_once",
    wait_ms: 8000
  });
  assert.equal(completed.state, "completed", JSON.stringify(completed));
  assert.equal(completed.diagnostics.acp_adapter, "opencode");
  assert.equal(completed.diagnostics.applied_model, "openai/gpt-5");
  const parsed = JSON.parse(completed.output_text);
  assert.equal(parsed.model, "openai/gpt-5");
  assert.equal(parsed.permission.outcome.outcome, "selected");

  const inspected = await server.inspect(waiting.task_id);
  assert.equal(inspected.task.model, "openai/gpt-5");

  // Ambiguous bare model fails cleanly and preserves task.model === "openai/gpt-5".
  const ambiguous = await server.dispatch({ task_id: waiting.task_id, prompt: "ambig", model: "shared-model", wait_ms: 8000 });
  assert.equal(ambiguous.state, "failed", JSON.stringify(ambiguous));
  assert.equal(ambiguous.error.code, "session_setup_failed");
  assert.equal(ambiguous.error.details.reason, "ambiguous_model");
  assert.deepEqual(ambiguous.error.details.matching_models, ["anthropic/shared-model", "openai/shared-model"]);
  assert.equal(ambiguous.diagnostics.prompt_delivered, false);
  assert.equal((await server.inspect(waiting.task_id)).task.model, "openai/gpt-5");

  // Unsupported model fails cleanly and preserves task.model === "openai/gpt-5".
  const unsupported = await server.dispatch({ task_id: waiting.task_id, prompt: "bad", model: "bogus/x", wait_ms: 8000 });
  assert.equal(unsupported.state, "failed", JSON.stringify(unsupported));
  assert.equal(unsupported.error.code, "session_setup_failed");
  assert.equal(unsupported.error.details.reason, "model_not_supported");
  assert.equal(unsupported.diagnostics.prompt_delivered, false);
  assert.equal((await server.inspect(waiting.task_id)).task.model, "openai/gpt-5");
});

caseTest("Claude Agent ACP contract sets mode/model (including legacy session/set_model) without bypassPermissions and keeps readonly denials", async ({ start, dir }) => {
  const server = await start();
  const trace = path.join(dir, "claude.jsonl");
  const first = await server.dispatch({
    command: process.execPath,
    args: [fakeAdapterPath, "--profile", "claude-agent-acp", "--legacy-models", "--request-permission", "--trace", trace],
    cwd: dir,
    prompt: "hello",
    permission_mode: "readonly",
    mode: "plan",
    model: "claude-opus-4-1",
    wait_ms: 8000
  });
  assert.equal(first.state, "completed", JSON.stringify(first));
  assert.equal(first.diagnostics.acp_adapter, "claude-agent-acp");
  assert.equal(first.diagnostics.applied_mode, "plan");
  assert.equal(first.diagnostics.applied_model, "claude-opus-4-1");
  const parsed = JSON.parse(first.output_text);
  assert.equal(parsed.mode, "plan");
  assert.equal(parsed.model, "claude-opus-4-1");
  // Mode/model changes MUST NOT escalate readonly permission_mode!
  assert.equal(parsed.permission.outcome.optionId, "reject-once");

  const methods = readTrace(trace).filter((e) => e.direction === "received").map((e) => e.message);
  assert.ok(methods.some((m) => m.method === "session/set_model" && m.params.modelId === "claude-opus-4-1"));
  assert.equal(methods.some((m) => m.method === "session/set_mode" && m.params.modeId === "bypassPermissions"), false);

  // Follow-up uses session/resume cleanly.
  const second = await server.dispatch({ task_id: first.task_id, prompt: "second", wait_ms: 8000 });
  assert.equal(second.state, "completed", JSON.stringify(second));
  assert.equal(second.diagnostics.session_restore_method, "session/resume");
});

caseTest("Kimi contract refreshes configOptions after model selection, skips forced yolo, and reports unsupported modes cleanly", async ({ start, dir }) => {
  const server = await start();
  const trace = path.join(dir, "kimi.jsonl");
  const first = await server.dispatch({
    command: process.execPath,
    args: [fakeAdapterPath, "--profile", "kimi", "--request-permission", "--trace", trace],
    cwd: dir,
    prompt: "hello",
    permission_mode: "readonly",
    mode: "nonexistent-mode",
    model: "kimi-k2-thinking",
    wait_ms: 8000
  });
  assert.equal(first.state, "completed", JSON.stringify(first));
  assert.equal(first.diagnostics.acp_adapter, "kimi");
  assert.equal(first.diagnostics.mode_not_supported, true);
  assert.equal(first.diagnostics.mode_warning?.reason, "mode_not_advertised");
  assert.equal(first.diagnostics.applied_mode, undefined);
  assert.equal(first.diagnostics.applied_model, "kimi-k2-thinking");
  assert.equal(first.diagnostics.config_options_refreshed, true);
  const thinkingOption = first.diagnostics.config_options?.find((opt) => opt.id === "thinking");
  assert.deepEqual(thinkingOption?.values, ["low", "medium", "high"]);

  const parsed = JSON.parse(first.output_text);
  assert.equal(parsed.mode, "default");
  assert.equal(parsed.model, "kimi-k2-thinking");
  assert.equal(parsed.permission.outcome.optionId, "reject-once");

  const received = readTrace(trace).filter((e) => e.direction === "received").map((e) => e.message);
  assert.equal(received.some((m) => m.method === "session/set_mode"), false);
  // Unsupported mode must NOT be persisted onto task.mode.
  assert.equal((await server.inspect(first.task_id)).task.mode, null);

  // Valid mode persists, and a later unsupported mode preserves the previously persisted mode.
  const second = await server.dispatch({
    task_id: first.task_id,
    prompt: "valid mode",
    mode: "plan",
    wait_ms: 8000
  });
  assert.equal(second.state, "completed", JSON.stringify(second));
  assert.equal(second.diagnostics.applied_mode, "plan");
  assert.equal(second.diagnostics.config_options?.find((opt) => opt.id === "mode")?.current_value, "plan");
  assert.equal((await server.inspect(first.task_id)).task.mode, "plan");

  const third = await server.dispatch({
    task_id: first.task_id,
    prompt: "bad mode again",
    mode: "still-nonexistent",
    wait_ms: 8000
  });
  assert.equal(third.state, "completed", JSON.stringify(third));
  assert.equal(third.diagnostics.mode_not_supported, true);
  assert.equal((await server.inspect(first.task_id)).task.mode, "plan");
});

caseTest("Gemini contract distinguishes session/config auth_required from session_setup_failed", async ({ start, dir }) => {
  const server = await start();
  const authFailed = await server.dispatch({
    command: process.execPath,
    args: [fakeAdapterPath, "--profile", "gemini", "--auth-on", "session/set_config_option"],
    cwd: dir,
    prompt: "hello",
    model: "gemini-2.5-flash",
    wait_ms: 8000
  });
  assert.equal(authFailed.state, "failed", JSON.stringify(authFailed));
  assert.equal(authFailed.error.code, "auth_required");
  assert.equal(authFailed.diagnostics.prompt_delivered, false);

  const configFailed = await server.dispatch({
    command: process.execPath,
    args: [fakeAdapterPath, "--profile", "gemini", "--fail-config"],
    cwd: dir,
    prompt: "hello",
    model: "gemini-2.5-flash",
    wait_ms: 8000
  });
  assert.equal(configFailed.state, "failed", JSON.stringify(configFailed));
  assert.equal(configFailed.error.code, "session_setup_failed");
  assert.equal(configFailed.diagnostics.prompt_delivered, false);
});

caseTest("Generic custom ACP agent uses negotiated configId, detects unapplied model changes, forwards mcp_servers and isolates replay on load fallback", async ({ start, dir }) => {
  const server = await start();
  const trace = path.join(dir, "generic.jsonl");
  const mcpServers = [{ name: "docs", type: "sse", url: "http://127.0.0.1:1/sse" }];

  // 1. Custom configId ("selected_model") + mode via config option fallback + mcp_servers + load fallback replay isolation.
  const first = await server.dispatch({
    command: process.execPath,
    args: [
      fakeAdapterPath,
      "--profile", "generic",
      "--mode-via-config-only",
      "--resume-error", "method_not_found",
      "--replay-on-load",
      "--trace", trace
    ],
    cwd: dir,
    prompt: "hello",
    mode: "architect",
    model: "custom-v2",
    mcp_servers: mcpServers,
    wait_ms: 8000
  });
  assert.equal(first.state, "completed", JSON.stringify(first));
  assert.equal(first.diagnostics.acp_adapter, "generic");
  assert.equal(first.diagnostics.applied_mode, "architect");
  assert.equal(first.diagnostics.applied_model, "custom-v2");
  const parsedFirst = JSON.parse(first.output_text);
  assert.equal(parsedFirst.mode, "architect");
  assert.equal(parsedFirst.model, "custom-v2");

  const second = await server.dispatch({
    task_id: first.task_id,
    prompt: "follow-up",
    mcp_servers: mcpServers,
    wait_ms: 8000
  });
  assert.equal(second.state, "completed", JSON.stringify(second));
  assert.equal(second.diagnostics.session_restore_method, "session/load");
  assert.equal(second.diagnostics.session_resume_fallback, "method_not_found");
  assert.doesNotMatch(second.output_text, /replayed-history/);

  const received = readTrace(trace).filter((e) => e.direction === "received").map((e) => e.message);
  assert.ok(received.some((m) => m.method === "session/set_config_option" && m.params.configId === "selected_model" && m.params.value === "custom-v2"));
  assert.ok(received.some((m) => m.method === "session/set_config_option" && m.params.configId === "work_mode" && m.params.value === "architect"));
  assert.deepEqual(received.find((m) => m.method === "session/new")?.params?.mcpServers, mcpServers);
  assert.deepEqual(received.find((m) => m.method === "session/load")?.params?.mcpServers, mcpServers);

  // 2. Agent silently ignoring model change fails with model_not_applied instead of pretending model succeeded.
  const ignored = await server.dispatch({
    command: process.execPath,
    args: [fakeAdapterPath, "--profile", "generic", "--ignore-model-change"],
    cwd: dir,
    prompt: "hello",
    model: "custom-v2",
    wait_ms: 8000
  });
  assert.equal(ignored.state, "failed", JSON.stringify(ignored));
  assert.equal(ignored.error.code, "session_setup_failed");
  assert.equal(ignored.error.details.reason, "model_not_applied");
  assert.equal(ignored.error.details.applied_model, "custom-v1");
  assert.equal(ignored.diagnostics.prompt_delivered, false);
  assert.equal((await server.inspect(ignored.task_id)).task.model, null);
});

test("Gemini version probe handles real resolveAgentLaunchPlan shims, rejects noisy/failed output, enforces hard timeout and supports abort/cancel", async () => {
  const dir = createTempDir("bac-gemini-shims-");
  try {
    // 1. Real resolveAgentLaunchPlan-shaped npm-node-shim (NO top-level command/args).
    let seenCmd = null;
    let seenArgs = null;
    const npmPlan = {
      spawnCommand: process.execPath,
      spawnArgs: [path.join(dir, "node_modules", "@google", "gemini-cli", "dist", "index.js"), "--acp"],
      resolvedPath: path.join(dir, "gemini.cmd"),
      shimType: "npm-node-shim",
      summary: { resolved_path: path.join(dir, "gemini.cmd"), shim_type: "npm-node-shim" }
    };
    const npmAdapted = await adaptLaunchPlanForAcp(npmPlan, {
      readVersionOutput: async (cmd, args) => {
        seenCmd = cmd;
        seenArgs = args;
        return "0.32.5\n";
      }
    });
    assert.equal(seenCmd, process.execPath);
    assert.deepEqual(seenArgs, [npmPlan.spawnArgs[0], "--version"]);
    assert.deepEqual(npmAdapted.launchPlan.spawnArgs, [npmPlan.spawnArgs[0], "--experimental-acp"]);
    assert.equal(npmAdapted.adaptation?.acp_flag, "--experimental-acp");

    // 2. ps1-wrapper plan without top-level command/args.
    const ps1Plan = {
      spawnCommand: "powershell.exe",
      spawnArgs: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path.join(dir, "gemini.ps1"), "--acp"],
      resolvedPath: path.join(dir, "gemini.ps1"),
      shimType: "ps1-wrapper"
    };
    const ps1Adapted = await adaptLaunchPlanForAcp(ps1Plan, {
      readVersionOutput: async (cmd, args) => {
        seenCmd = cmd;
        seenArgs = args;
        return "gemini 0.30.1";
      }
    });
    assert.equal(seenCmd, "powershell.exe");
    assert.equal(seenArgs.at(-1), "--version");
    assert.equal(ps1Adapted.launchPlan.spawnArgs.at(-1), "--experimental-acp");

    // 3. cmd-wrapper plan without top-level command/args.
    const cmdPlan = {
      spawnCommand: "cmd.exe",
      spawnArgs: ["/d", "/s", "/c", `""${path.join(dir, "gemini.cmd")}" --acp"`],
      resolvedPath: path.join(dir, "gemini.cmd"),
      shimType: "cmd-wrapper"
    };
    const cmdAdapted = await adaptLaunchPlanForAcp(cmdPlan, {
      readVersionOutput: async () => "v0.32.0"
    });
    assert.match(cmdAdapted.launchPlan.spawnArgs[3], /--experimental-acp/);
    assert.doesNotMatch(cmdAdapted.launchPlan.spawnArgs[3], /(^|\s)--acp(\s|"|$)/);

    // 4. Noisy error text with unrelated semver must NOT be treated as a valid Gemini version.
    const noisy = await resolveGeminiCommandArgs("gemini", ["--acp"], {
      readVersionOutput: async () => "Error: failed loading node v0.10.0 dependency\n"
    });
    assert.deepEqual(noisy.args, ["--acp"]);
    assert.equal(noisy.adapted, false);

    // 5. Real failing or hanging --version subprocess settles within hard timeout and keeps --acp.
    const hangScript = path.join(dir, "hang-version.mjs");
    fs.writeFileSync(
      hangScript,
      'if (process.argv.includes("--version")) { setInterval(() => {}, 1000); } else { process.exit(0); }\n',
      "utf8"
    );
    const startMs = Date.now();
    const hung = await adaptLaunchPlanForAcp(
      {
        spawnCommand: process.execPath,
        spawnArgs: [hangScript, "--acp"],
        resolvedPath: path.join(dir, "gemini.cmd"),
        shimType: "npm-node-shim"
      },
      { timeoutMs: 200 }
    );
    assert.ok(Date.now() - startMs < 2000, "hanging version probe must settle within hard deadline");
    assert.equal(hung.adaptation, null);
    assert.equal(hung.launchPlan.spawnArgs[1], "--acp");

    // 6. Cancelling AcpDriver during slow version probe aborts immediately without spawning ACP connection.
    let probeAborted = false;
    let probeStartedResolve;
    const probeStarted = new Promise((resolve) => { probeStartedResolve = resolve; });
    const tracePath = path.join(dir, "never-spawned.jsonl");
    const driver = new AcpDriver({
      launchPlan: {
        spawnCommand: process.execPath,
        spawnArgs: [fakeAdapterPath, "--profile", "gemini", "--trace", tracePath, "--acp"],
        resolvedPath: path.join(dir, "gemini.cmd"),
        shimType: "npm-node-shim",
        env: process.env
      },
      readVersionOutput: (_cmd, _args, _timeout, { signal } = {}) => new Promise((resolve) => {
        probeStartedResolve();
        signal?.addEventListener("abort", () => {
          probeAborted = true;
          resolve(null);
        }, { once: true });
      })
    });
    const turnPromise = driver.runTurn({
      cwd: dir,
      promptBlocks: normalizePromptBlocks("hello"),
      agentId: "gemini"
    });
    await probeStarted;
    const cancelRes = await driver.cancel({ reason: "abort_probe", graceMs: 1000 });
    assert.deepEqual(cancelRes, { cancelled: true, forcedCancel: false });
    const turnRes = await turnPromise;
    assert.equal(probeAborted, true);
    assert.equal(turnRes.stopReason, "cancelled");
    assert.equal(turnRes.diagnostics.prompt_delivered, false);
    assert.equal(fs.existsSync(tracePath), false, "ACP child must never be spawned after pre-spawn cancel");
    await driver.close();
  } finally {
    removeTempDir(dir);
  }
});

caseTest("config option mode fallback syncs legacyModes, empty set_config_option ack rejects unverified model, and draining updates do not corrupt loaded config", async ({ start, dir }) => {
  const server = await start();

  // 1. Both modes and configOptions mode present; set_mode returns -32601 -> fallback set_config_option confirms "architect".
  const modeFallback = await server.dispatch({
    command: process.execPath,
    args: [fakeAdapterPath, "--profile", "generic", "--mode-both-legacy-and-config"],
    cwd: dir,
    prompt: "hello",
    mode: "architect",
    wait_ms: 8000
  });
  assert.equal(modeFallback.state, "completed", JSON.stringify(modeFallback));
  assert.equal(modeFallback.diagnostics.applied_mode, "architect");
  assert.equal((await server.inspect(modeFallback.task_id)).task.mode, "architect");

  // 2. Empty {} ack from session/set_config_option when session advertised model candidates fails with model_not_applied.
  const emptyAck = await server.dispatch({
    command: process.execPath,
    args: [fakeAdapterPath, "--profile", "generic", "--empty-config-ack"],
    cwd: dir,
    prompt: "hello",
    model: "custom-v2",
    wait_ms: 8000
  });
  assert.equal(emptyAck.state, "failed", JSON.stringify(emptyAck));
  assert.equal(emptyAck.error.code, "session_setup_failed");
  assert.equal(emptyAck.error.details.reason, "model_not_applied");
  assert.equal(emptyAck.diagnostics.prompt_delivered, false);
  assert.equal((await server.inspect(emptyAck.task_id)).task.model, null);

  // 3. Stale current_mode_update arriving during session/load draining must NOT corrupt loaded modes.
  const loadFirst = await server.dispatch({
    command: process.execPath,
    args: [fakeAdapterPath, "--profile", "generic", "--caps", "load-only", "--drain-stale-mode-update"],
    cwd: dir,
    prompt: "turn 1",
    wait_ms: 8000
  });
  assert.equal(loadFirst.state, "completed", JSON.stringify(loadFirst));
  const loadSecond = await server.dispatch({
    task_id: loadFirst.task_id,
    prompt: "turn 2",
    mode: "architect",
    wait_ms: 8000
  });
  assert.equal(loadSecond.state, "completed", JSON.stringify(loadSecond));
  assert.equal(loadSecond.diagnostics.applied_mode, "architect");
  assert.equal(loadSecond.diagnostics.mode_not_supported, undefined);
});

caseTest("Codex tasks retain persisted model and mode even with mode_ignored or auth_required", async ({ start, codex }) => {
  const server = await start();
  const completed = await server.dispatch({ ...codex("ok"), model: "gpt-5", mode: "plan" });
  assert.equal(completed.state, "completed", JSON.stringify(completed));
  assert.equal(completed.diagnostics.mode_ignored, true);
  const inspected = await server.inspect(completed.task_id);
  assert.equal(inspected.task.model, "gpt-5");
  assert.equal(inspected.task.mode, "plan");
});

test("AcpDriver.close() and runtime.close() reject shutdown turns cleanly without fabricating cancelled/completed success", async () => {
  const dir = createTempDir("bac-acp-close-");
  try {
    // 1. AcpDriver.close() during slow Gemini version probe rejects with process_exited (driver_closed).
    let probeAborted = false;
    let probeStartedResolve;
    const probeStarted = new Promise((resolve) => { probeStartedResolve = resolve; });
    const driver = new AcpDriver({
      launchPlan: {
        spawnCommand: process.execPath,
        spawnArgs: [fakeAdapterPath, "--profile", "gemini", "--acp"],
        resolvedPath: path.join(dir, "gemini.cmd"),
        shimType: "npm-node-shim",
        env: process.env
      },
      readVersionOutput: (_cmd, _args, _timeout, { signal } = {}) => new Promise((resolve) => {
        probeStartedResolve();
        signal?.addEventListener("abort", () => {
          probeAborted = true;
          resolve(null);
        }, { once: true });
      })
    });
    const turnPromise = driver.runTurn({
      cwd: dir,
      promptBlocks: normalizePromptBlocks("hello")
    });
    await probeStarted;
    await driver.close();
    await assert.rejects(turnPromise, (error) => {
      assert.equal(error.code, "process_exited");
      assert.equal(error.details.reason, "driver_closed");
      assert.equal(error.details.prompt_delivered, false);
      return true;
    });
    assert.equal(probeAborted, true);

    // 2. Host runtime.close() during an active ACP prompt must NEVER persist state === "completed".
    const dataDir = path.join(dir, "runtime-data");
    const silentLogger = createLogger({ stream: { write() { return true; } } });
    const runtime = createConductorRuntime({
      dataDir,
      logger: silentLogger
    });
    const started = await runtime.handlers.acp_dispatch({
      command: process.execPath,
      args: [fakeAdapterPath, "--profile", "generic", "--slow-prompt-ms", "15000"],
      cwd: dir,
      prompt: "slow work",
      wait_ms: 250
    });
    assert.equal(started.state, "running", JSON.stringify(started));
    await runtime.close();

    const taskFile = path.join(dataDir, "tasks", `${started.task_id}.json`);
    assert.equal(fs.existsSync(taskFile), true, "task record must exist after close");
    const task = JSON.parse(fs.readFileSync(taskFile, "utf8"));
    assert.notEqual(task.state, "completed", `shutdown must not persist completed: ${JSON.stringify(task)}`);
    assert.notEqual(task.stop_reason, "cancelled", `shutdown must not fabricate stop_reason=cancelled: ${JSON.stringify(task)}`);
  } finally {
    removeTempDir(dir);
  }
});

test("Gemini identity ignores agent_id labels and cmd-wrapper version probe passes windowsVerbatimArguments", async () => {
  const dir = createTempDir("bac-gemini-cmd-");
  try {
    // 1. Non-Gemini binary labeled agentId: "gemini" must NOT probe --version or rewrite --acp.
    let probed = false;
    const proxyPlan = {
      spawnCommand: process.execPath,
      spawnArgs: [path.join(dir, "acp-proxy.mjs"), "--acp"],
      resolvedPath: path.join(dir, "acp-proxy.mjs"),
      shimType: "direct"
    };
    const untouched = await adaptLaunchPlanForAcp(proxyPlan, {
      agentId: "gemini",
      readVersionOutput: async () => {
        probed = true;
        return "0.1.0";
      }
    });
    assert.equal(probed, false);
    assert.deepEqual(untouched.launchPlan.spawnArgs, proxyPlan.spawnArgs);
    assert.equal(untouched.adaptation, null);

    // 2. cmd-wrapper passes windowsVerbatimArguments: true to readVersionOutput.
    let seenVerbatim = null;
    const cmdWrapperPlan = {
      spawnCommand: "cmd.exe",
      spawnArgs: ["/d", "/s", "/c", `""${path.join(dir, "gemini.cmd")}" --acp"`],
      resolvedPath: path.join(dir, "gemini.cmd"),
      shimType: "cmd-wrapper"
    };
    const wrappedRes = await adaptLaunchPlanForAcp(cmdWrapperPlan, {
      platform: "win32",
      readVersionOutput: async (_cmd, _args, _timeout, opts) => {
        seenVerbatim = opts?.windowsVerbatimArguments ?? false;
        return "0.32.5";
      }
    });
    assert.equal(seenVerbatim, true);
    assert.match(wrappedRes.launchPlan.spawnArgs[3], /--experimental-acp/);

    // 3. On Windows, exercise real resolveAgentLaunchPlan -> cmd.exe cmd-wrapper execution.
    if (process.platform === "win32") {
      const cmdPath = path.join(dir, "gemini.cmd");
      fs.writeFileSync(cmdPath, "@echo off\r\nif \"%1\"==\"--version\" echo 0.32.5\r\n", "utf8");
      const resolved = resolveAgentLaunchPlan(
        { command: cmdPath, args: ["--acp"] },
        { cwd: dir, env: process.env, platform: process.platform }
      );
      assert.equal(resolved.shimType, "cmd-wrapper");
      const liveAdapted = await adaptLaunchPlanForAcp(resolved, { timeoutMs: 5000 });
      assert.equal(liveAdapted.adaptation?.version, "0.32.5");
      assert.equal(liveAdapted.adaptation?.acp_flag, "--experimental-acp");
      assert.match(liveAdapted.launchPlan.spawnArgs[3], /--experimental-acp/);
    }
  } finally {
    removeTempDir(dir);
  }
});

caseTest("empty candidate arrays still attempt RPCs, notification-confirmed empty ack succeeds, unapplied config mode warns, resume -32601 isolates stale updates, and pre-prompt cancel preserves task model/mode", async ({ start, dir }) => {
  const server = await start();

  // 1. Empty candidate arrays do NOT block session/set_mode or session/set_model / session/set_config_option.
  const emptyCandidatesTrace = path.join(dir, "empty-candidates.jsonl");
  const emptyCandidatesRes = await server.dispatch({
    command: process.execPath,
    args: [fakeAdapterPath, "--profile", "claude-agent-acp", "--legacy-models", "--empty-candidates", "--trace", emptyCandidatesTrace],
    cwd: dir,
    prompt: "hello",
    mode: "plan",
    model: "claude-opus-4-1",
    wait_ms: 8000
  });
  assert.equal(emptyCandidatesRes.state, "completed", JSON.stringify(emptyCandidatesRes));
  assert.equal(emptyCandidatesRes.diagnostics.applied_mode, "plan");
  assert.equal(emptyCandidatesRes.diagnostics.applied_model, "claude-opus-4-1");
  const emptyCandidateMethods = receivedMethods(emptyCandidatesTrace);
  assert.ok(emptyCandidateMethods.includes("session/set_mode"));
  assert.ok(emptyCandidateMethods.includes("session/set_model"));

  // 2. Preceding config_option_update notification + empty {} ack confirms requested model.
  const notifAck = await server.dispatch({
    command: process.execPath,
    args: [fakeAdapterPath, "--profile", "generic", "--config-update-before-empty-ack"],
    cwd: dir,
    prompt: "hello",
    model: "custom-v2",
    wait_ms: 8000
  });
  assert.equal(notifAck.state, "completed", JSON.stringify(notifAck));
  assert.equal(notifAck.diagnostics.applied_model, "custom-v2");
  assert.equal((await server.inspect(notifAck.task_id)).task.model, "custom-v2");

  // 3. Unconfirmed mode via session/set_config_option fallback warns mode_not_applied and does not persist task.mode.
  const unappliedMode = await server.dispatch({
    command: process.execPath,
    args: [fakeAdapterPath, "--profile", "generic", "--mode-via-config-only", "--ignore-mode-config-change"],
    cwd: dir,
    prompt: "hello",
    mode: "architect",
    wait_ms: 8000
  });
  assert.equal(unappliedMode.state, "completed", JSON.stringify(unappliedMode));
  assert.equal(unappliedMode.diagnostics.mode_not_supported, true);
  assert.equal(unappliedMode.diagnostics.mode_warning?.reason, "mode_not_applied");
  assert.equal(unappliedMode.diagnostics.applied_mode, undefined);
  assert.equal((await server.inspect(unappliedMode.task_id)).task.mode, null);

  // 4. Same-chunk config_option_update after session/resume -32601 must NOT leak into session/load fallback.
  const resumeLeakTurn1 = await server.dispatch({
    command: process.execPath,
    args: [
      fakeAdapterPath,
      "--profile", "generic",
      "--resume-error", "method_not_found",
      "--resume-32601-with-stale-config"
    ],
    cwd: dir,
    prompt: "turn 1",
    wait_ms: 8000
  });
  assert.equal(resumeLeakTurn1.state, "completed", JSON.stringify(resumeLeakTurn1));
  const resumeLeakTurn2 = await server.dispatch({
    task_id: resumeLeakTurn1.task_id,
    prompt: "turn 2",
    mode: "architect",
    wait_ms: 8000
  });
  assert.equal(resumeLeakTurn2.state, "completed", JSON.stringify(resumeLeakTurn2));
  assert.equal(resumeLeakTurn2.diagnostics.session_restore_method, "session/load");
  assert.equal(resumeLeakTurn2.diagnostics.applied_mode, "architect");
  assert.equal(resumeLeakTurn2.diagnostics.mode_not_supported, undefined);

  // 5. Pre-prompt cancellation on a follow-up turn preserves previous persisted model/mode.
  const cancelBase = await server.dispatch({
    command: process.execPath,
    args: [fakeAdapterPath, "--profile", "claude-agent-acp", "--slow-setup-ms", "600"],
    cwd: dir,
    prompt: "turn 1",
    mode: "plan",
    model: "claude-opus-4-1",
    wait_ms: 8000
  });
  assert.equal(cancelBase.state, "completed", JSON.stringify(cancelBase));
  assert.equal((await server.inspect(cancelBase.task_id)).task.model, "claude-opus-4-1");
  assert.equal((await server.inspect(cancelBase.task_id)).task.mode, "plan");

  const cancelling = await server.dispatch({
    task_id: cancelBase.task_id,
    prompt: "turn 2",
    mode: "default",
    model: "claude-sonnet-4-5",
    wait_ms: 50
  });
  assert.equal(cancelling.state, "running", JSON.stringify(cancelling));
  const cancelAck = await server.send("cancel", { task_id: cancelBase.task_id });
  assert.equal(cancelAck.ok, true, JSON.stringify(cancelAck));
  const cancelDeadline = Date.now() + 8000;
  let afterCancel = await server.inspect(cancelBase.task_id);
  while (
    !["completed", "cancelled", "failed", "interrupted", "unknown"].includes(afterCancel.task.state) &&
    Date.now() < cancelDeadline
  ) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    afterCancel = await server.inspect(cancelBase.task_id);
  }
  assert.equal(afterCancel.task.state, "cancelled", JSON.stringify(afterCancel));
  assert.equal(afterCancel.task.model, "claude-opus-4-1");
  assert.equal(afterCancel.task.mode, "plan");
});

test("current_mode_update without advertised candidates keeps availableModeIds null and concurrent cancel on startup failure reports cancelled=false", async () => {
  // 1. current_mode_update on an unadvertised session must NOT manufacture a 1-element candidate allowlist.
  const cfg = createSessionConfigState();
  applySessionConfigUpdate(cfg, {
    type: "current_mode_update",
    payload: { currentModeId: "default" }
  });
  const modeMeta = getModeConfigMeta(cfg);
  assert.equal(modeMeta.currentModeId, "default");
  assert.equal(modeMeta.availableModeIds, null);

  // 2. Concurrent cancel while pre-connection startup throws must NOT report cancelled=true.
  const dir = createTempDir("bac-cancel-startup-fail-");
  try {
    const driver = new AcpDriver({
      launchPlan: {
        spawnCommand: process.execPath,
        spawnArgs: [fakeAdapterPath, "--profile", "generic"],
        env: process.env
      }
    });
    let cancelPromise = null;
    const turnPromise = driver.runTurn({
      cwd: dir,
      promptBlocks: normalizePromptBlocks("hello"),
      onProgress: (info) => {
        if (info?.phase === "spawn") {
          cancelPromise = driver.cancel({ reason: "abort", graceMs: 500 });
          throw new Error("startup_failed_before_connection");
        }
      }
    });
    await assert.rejects(turnPromise, (error) => error.code === "internal_error");
    assert.ok(cancelPromise, "cancel must have been triggered during spawn");
    const cancelOutcome = await cancelPromise;
    assert.equal(cancelOutcome.cancelled, false);
    await driver.close();
  } finally {
    removeTempDir(dir);
  }
});
