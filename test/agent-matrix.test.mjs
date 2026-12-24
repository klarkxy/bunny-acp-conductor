// Unit and fixture-based integration tests for scripts/agent-matrix-eval.mjs and scripts/run-agent-matrix.mjs.
// Covers per-scenario verdicts, strict mode, stdio MCP transport, negative/counterexample cases,
// report privacy/redaction, and temporary resource cleanup.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildMatrixPrompts,
  evaluateAgentRecord,
  evaluateCancelScenario,
  evaluateCleanupScenario,
  evaluateCreateScenario,
  evaluateDiscoveryScenario,
  evaluateFollowUpScenario,
  evaluateIdempotencyScenario,
  evaluateMatrixReport,
  evaluatePermissionScenario,
  evaluateRestoreScenario,
  generateMatrixNonces,
  resolveCapabilities,
  sanitizeMatrixText
} from "../scripts/agent-matrix-eval.mjs";
import { sanitizeDiscoveredArgs } from "../scripts/run-agent-matrix.mjs";

const MATRIX_SCRIPT = fileURLToPath(new URL("../scripts/run-agent-matrix.mjs", import.meta.url));
const FAKE_CLI = fileURLToPath(new URL("./fixtures/matrix-fake-agent.mjs", import.meta.url));

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bac-matrix-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

function writeConfig(dir, profiles) {
  const configPath = path.join(dir, "config.json");
  fs.writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, profiles }, null, 2), "utf8");
  return configPath;
}

function fakeProfile(id, driver, mode, stateFile) {
  return {
    profile_id: id,
    display_name: id,
    driver,
    command: process.execPath,
    args: [FAKE_CLI, "--driver", driver, "--mode", mode, "--state", stateFile],
    env_passthrough: [],
    env: {},
    permission: { default: "deny", allow: [] }
  };
}

function runMatrixCli(args, { timeoutMs = 45000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MATRIX_SCRIPT, ...args], {
      cwd: path.dirname(path.dirname(MATRIX_SCRIPT)),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
      reject(new Error(`Matrix CLI timed out.\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`));
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

// ---------- Pure evaluator unit tests ----------

test("buildMatrixPrompts omits memoryToken from follow_up and restore prompts", () => {
  let seq = 0;
  const nonces = generateMatrixNonces(() => String(++seq).padStart(6, "0"));
  const prompts = buildMatrixPrompts(nonces);
  assert.ok(prompts.create.includes(nonces.createNonce));
  assert.ok(prompts.create.includes(nonces.memoryToken));
  assert.ok(prompts.follow_up.includes(nonces.followNonce));
  assert.equal(prompts.follow_up.includes(nonces.memoryToken), false);
  assert.ok(prompts.restore.includes(nonces.restoreNonce));
  assert.equal(prompts.restore.includes(nonces.memoryToken), false);
});

test("pure evaluators distinguish not_installed, env_blocked, auth_required, unsupported, permission_not_triggered, and case_failed", () => {
  const notInstalled = evaluateDiscoveryScenario({ installed: false, available: false, reason: "executable_not_found" });
  assert.equal(notInstalled.status, "skipped");
  assert.equal(notInstalled.classification, "not_installed");

  const envBlocked = evaluateDiscoveryScenario({ installed: true, available: false, reason: "env_blocked", failure_phase: "env_blocked" });
  assert.equal(envBlocked.status, "skipped");
  assert.equal(envBlocked.classification, "env_blocked");

  const discoveryTimeout = evaluateDiscoveryScenario({
    installed: false,
    available: false,
    reason: "probe_failed",
    failure_phase: "discovery_timeout",
    error_code: "discovery_timeout",
    skipped: true
  });
  assert.equal(discoveryTimeout.status, "skipped");
  assert.equal(discoveryTimeout.classification, "env_blocked");
  assert.equal(discoveryTimeout.reason, "discovery_timeout");

  const authReq = evaluateDiscoveryScenario({ installed: true, available: false, auth_status: "auth_required", reason: "auth_required" });
  assert.equal(authReq.status, "auth_required");
  assert.equal(authReq.classification, "auth_required");

  const initFail = evaluateDiscoveryScenario({ installed: true, available: false, reason: "probe_failed", failure_phase: "initialize" });
  assert.equal(initFail.status, "failed");
  assert.equal(initFail.classification, "case_failed");

  // Codex fallback MUST be unsupported, NEVER passed.
  const codexFallback = evaluatePermissionScenario({
    create_ok: true,
    final_state: "completed",
    fallback_observed: true,
    pending_permissions: 0,
    respond_permission_rejected_as_expected: true,
    respond_permission_error_code: "permission_request_not_found"
  }, { driver: "codex" });
  assert.equal(codexFallback.status, "unsupported");
  assert.equal(codexFallback.classification, "permission_unsupported");
  assert.equal(codexFallback.fallback_verified, true);

  // Expected error unexpectedly succeeding MUST fail (acpx conformance rule).
  const codexUnexpectedSuccess = evaluatePermissionScenario({
    create_ok: true,
    final_state: "completed",
    fallback_observed: true,
    pending_permissions: 0,
    respond_permission_rejected_as_expected: false,
    respond_permission_succeeded_unexpectedly: true
  }, { driver: "codex" });
  assert.equal(codexUnexpectedSuccess.status, "failed");
  assert.equal(codexUnexpectedSuccess.reason, "expected_permission_error_but_succeeded");

  // ACP agent without permission trigger -> skipped (permission_not_triggered), distinct from unsupported.
  const notTriggered = evaluatePermissionScenario({
    create_ok: true,
    final_state: "completed",
    pending_observed: false,
    responses: [],
    remaining_pending: []
  }, { driver: "acp" });
  assert.equal(notTriggered.status, "skipped");
  assert.equal(notTriggered.classification, "permission_not_triggered");

  // ACP agent with permission_required=true that doesn't trigger -> failed.
  const requiredNotTriggered = evaluatePermissionScenario({
    create_ok: true,
    final_state: "completed",
    pending_observed: false,
    responses: [],
    remaining_pending: []
  }, { driver: "acp", capabilities: { permission_required: true } });
  assert.equal(requiredNotTriggered.status, "failed");
  assert.equal(requiredNotTriggered.reason, "permission_not_triggered");
});

test("pure evaluators reject session swap, empty output, unconfirmed cancel, permission timeout, and residual processes", () => {
  const emptyCreate = evaluateCreateScenario({
    create_ok: true,
    task_id: "t1",
    turn_id: "turn-1",
    terminal_state: "completed",
    result_final: true,
    external_session_id: "s1",
    output_text: "   ",
    output_chars: 3,
    history_contains_task: true
  }, { expectedTokens: ["nonce1"] });
  assert.equal(emptyCreate.status, "failed");
  assert.equal(emptyCreate.reason, "empty_output");

  const swappedFollow = evaluateFollowUpScenario({
    dispatch_ok: true,
    terminal_state: "completed",
    result_final: true,
    external_session_id: "s2",
    turn_id: "turn-2",
    output_text: "follow1 mem1",
    output_chars: 12
  }, { initialExternalSessionId: "s1", initialTurnId: "turn-1", expectedTokens: ["follow1", "mem1"] });
  assert.equal(swappedFollow.status, "failed");
  assert.equal(swappedFollow.same_external_session, false);
  assert.equal(swappedFollow.reason, "external_session_changed");

  const staleTurnFollow = evaluateFollowUpScenario({
    dispatch_ok: true,
    terminal_state: "completed",
    result_final: true,
    external_session_id: "s1",
    turn_id: "turn-1",
    output_text: "follow1 mem1",
    output_chars: 12
  }, { initialExternalSessionId: "s1", initialTurnId: "turn-1", expectedTokens: ["follow1", "mem1"] });
  assert.equal(staleTurnFollow.status, "failed");
  assert.equal(staleTurnFollow.reason, "follow_up_turn_did_not_advance");

  const unconfirmedCancel = evaluateCancelScenario({
    create_ok: true,
    cancel_ok: true,
    cancel_response: { accepted: true },
    final_state: "unknown"
  });
  assert.equal(unconfirmedCancel.status, "failed");
  assert.match(unconfirmedCancel.reason, /cancel_unconfirmed/);

  const forcedCancel = evaluateCancelScenario({
    create_ok: true,
    cancel_ok: true,
    cancel_response: { accepted: true },
    final_state: "cancelled",
    forced_cancel: true,
    stop_reason: null
  });
  assert.equal(forcedCancel.status, "failed");
  assert.equal(forcedCancel.reason, "cancel_forced_unconfirmed");

  const permTimeout = evaluatePermissionScenario({
    create_ok: true,
    timed_out: true,
    final_state: "waiting_permission",
    pending_observed: true,
    responses: [],
    remaining_pending: [{ request_id: "perm_1" }]
  }, { driver: "acp" });
  assert.equal(permTimeout.status, "failed");
  assert.equal(permTimeout.reason, "permission_timeout");

  const residualCleanup = evaluateCleanupScenario({
    runtime_closed: true,
    tracked_processes_after_close: 1,
    residual_pids: [99999],
    temp_dir_removed: true
  });
  assert.equal(residualCleanup.status, "failed");
  assert.match(residualCleanup.reason, /tracked_processes_remaining/);

  const agentVerdict = evaluateAgentRecord({
    discovery: { status: "passed" },
    create: { status: "passed" },
    idempotency: { status: "passed" },
    follow_up: { status: "passed" },
    restore: { status: "passed" },
    cancel: { status: "passed" },
    permission: { status: "passed" },
    cleanup: residualCleanup
  }, { driver: "acp" });
  assert.equal(agentVerdict.status, "failed");
  assert.ok(agentVerdict.failed_scenarios.includes("cleanup"));

  const idempMismatch = evaluateIdempotencyScenario({ ok: true, same_task: true, same_turn: false });
  assert.equal(idempMismatch.status, "failed");

  const restoreFail = evaluateRestoreScenario({
    before_external_session_present: true,
    dispatch_ok: true,
    terminal_state: "failed",
    result_final: true,
    result_error: { code: "session_resume_unsupported" }
  }, { beforeExternalSessionId: "s1", beforeTurnId: "t2", expectedTokens: ["r1", "mem1"] });
  assert.equal(restoreFail.status, "failed");

  // supports_restore: false excludes restore from required_scenarios so unsupported restore still passes agent.
  const noRestoreCaps = resolveCapabilities("acp", { supports_restore: false });
  assert.equal(noRestoreCaps.required_scenarios.includes("restore"), false);
  const unsupportedRestore = evaluateRestoreScenario({
    before_external_session_present: true,
    dispatch_ok: true,
    terminal_state: "failed",
    result_final: true,
    result_error: { code: "session_resume_unsupported" }
  }, { beforeExternalSessionId: "s1", beforeTurnId: "t2", expectedTokens: ["r1", "mem1"], capabilities: noRestoreCaps });
  assert.equal(unsupportedRestore.status, "unsupported");
  const noRestoreAgent = evaluateAgentRecord({
    discovery: { status: "passed" },
    create: { status: "passed" },
    idempotency: { status: "passed" },
    follow_up: { status: "passed" },
    restore: unsupportedRestore,
    cancel: { status: "passed" },
    permission: { status: "skipped" },
    cleanup: { status: "passed" }
  }, { driver: "acp", capabilities: noRestoreCaps });
  assert.equal(noRestoreAgent.status, "passed");

  // auth_required on a later scenario MUST NOT mask an earlier failed scenario.
  const failedNotMaskedByAuth = evaluateAgentRecord({
    discovery: { status: "passed" },
    create: { status: "passed" },
    idempotency: { status: "failed", reason: "idempotency_task_id_mismatch" },
    follow_up: { status: "auth_required", reason: "auth_required" },
    cleanup: { status: "passed" }
  }, { driver: "acp" });
  assert.equal(failedNotMaskedByAuth.status, "failed");
  assert.deepEqual(failedNotMaskedByAuth.failed_scenarios, ["idempotency"]);
});

test("evaluateMatrixReport enforces strict mode on all-skipped and missing required targets", () => {
  const skippedReport = {
    agents: [{ id: "fake-missing", status: "skipped" }],
    cleanup: "removed",
    tracked_processes_after_close: 0,
    residual_processes: []
  };
  const nonStrict = evaluateMatrixReport(skippedReport, { strict: false });
  assert.equal(nonStrict.overall.status, "unverified");
  assert.equal(nonStrict.overall.exit_code, 0);

  const strictAllSkipped = evaluateMatrixReport(skippedReport, { strict: true });
  assert.equal(strictAllSkipped.overall.status, "failed");
  assert.equal(strictAllSkipped.overall.reason, "no_verified_targets");
  assert.equal(strictAllSkipped.overall.exit_code, 1);

  const missingReq = evaluateMatrixReport({
    agents: [
      { id: "a", status: "passed" },
      { id: "b", status: "skipped" }
    ],
    cleanup: "removed",
    tracked_processes_after_close: 0,
    residual_processes: []
  }, { strict: false, requiredTargets: ["a", "b"] });
  assert.equal(missingReq.overall.status, "failed");
  assert.deepEqual(missingReq.overall.missing_required_targets, ["b"]);
  assert.equal(missingReq.overall.exit_code, 1);

  const residualGlobal = evaluateMatrixReport({
    agents: [{ id: "a", status: "passed" }],
    cleanup: "removed",
    tracked_processes_after_close: 0,
    residual_processes: [42424]
  });
  assert.equal(residualGlobal.overall.status, "failed");
  assert.equal(residualGlobal.overall.reason, "residual_processes");
  assert.equal(residualGlobal.overall.exit_code, 1);

  const discoveryCloseFailed = evaluateMatrixReport({
    discovery: { server_close_failed: true, close_error: "stdio_server_forced_kill" },
    agents: [{ id: "a", status: "passed" }],
    cleanup: "removed",
    tracked_processes_after_close: 0,
    residual_processes: []
  });
  assert.equal(discoveryCloseFailed.overall.status, "failed");
  assert.equal(discoveryCloseFailed.overall.reason, "stdio_server_forced_kill");
  assert.equal(discoveryCloseFailed.overall.exit_code, 1);
});

test("sanitizeMatrixText and sanitizeDiscoveredArgs scrub private paths, credentials, and paired flag values", () => {
  const dummyHeader = "Authorization: " + "Bearer " + "demo_secret_value_1234567890";
  const scrubbed = sanitizeMatrixText(
    `Failed at C:\\Users\\alice\\secret-proj\\file.mjs with ${dummyHeader} and "access_token":"TOK_123"`,
    { scrubPaths: ["C:\\Users\\alice\\secret-proj"] }
  );
  assert.equal(scrubbed.includes("alice"), false);
  assert.equal(scrubbed.includes("demo_secret_value_1234567890"), false);
  assert.equal(scrubbed.includes("TOK_123"), false);

  const argsOut = sanitizeDiscoveredArgs(
    ["--key", "raw-secret-1", "-p", "hunter2", "--auth=user:pass", "--safe", "visible"],
    { text: (v) => sanitizeMatrixText(v) }
  );
  assert.deepEqual(argsOut, ["--key", "[REDACTED]", "-p", "[REDACTED]", "--auth=[REDACTED]", "--safe", "visible"]);
});

// ---------- End-to-end CLI tests (runtime & real stdio MCP server) ----------

test("CLI matrix passes full ACP (permission triggered), ACP (not triggered), and Codex (fallback unsupported) via real --stdio server", async (t) => {
  const dir = makeTempDir(t);
  const outPath = path.join(dir, "matrix-pass.json");
  const cwdParent = path.join(dir, "workspaces");
  const configPath = writeConfig(dir, [
    fakeProfile("fake-acp-perm", "acp", "pass-permission", path.join(dir, "state-acp-perm.json")),
    fakeProfile("fake-acp-noperm", "acp", "pass-no-permission", path.join(dir, "state-acp-noperm.json")),
    fakeProfile("fake-codex", "codex", "pass", path.join(dir, "state-codex.json"))
  ]);

  const res = await runMatrixCli([
    "--out", outPath,
    "--only", "fake-acp-perm,fake-acp-noperm,fake-codex",
    "--require", "fake-acp-perm,fake-acp-noperm,fake-codex",
    "--cwd", cwdParent,
    "--timeout-ms", "15000",
    "--stdio",
    "--strict",
    "--config", configPath
  ]);
  assert.equal(res.code, 0, `STDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`);
  const rawJson = fs.readFileSync(outPath, "utf8");
  const report = JSON.parse(rawJson);

  assert.equal(report.transport, "stdio");
  assert.equal(report.overall.status, "passed");
  assert.equal(report.overall.exit_code, 0);
  assert.equal(report.cleanup, "removed");
  assert.equal(report.summary.passed, 3);
  assert.equal(report.summary.failed, 0);
  assert.deepEqual(fs.readdirSync(cwdParent), [], "temp matrix root must be cleaned up");

  // Privacy/hygiene: report must not contain full prompts or private temp/home paths.
  assert.equal(rawJson.includes("Remember the exact token"), false);
  assert.equal(rawJson.includes("Write a detailed 1200-word essay"), false);
  assert.equal(rawJson.includes(dir), false);

  const byId = new Map(report.agents.map((a) => [a.id, a]));
  const acpPerm = byId.get("fake-acp-perm");
  assert.equal(acpPerm.status, "passed");
  assert.equal(acpPerm.server_pids.length, 2, "initial and restarted stdio server PIDs recorded");
  assert.notEqual(acpPerm.server_pids[0], acpPerm.server_pids[1]);
  assert.equal(acpPerm.scenarios.create.status, "passed");
  assert.equal(acpPerm.scenarios.idempotency.status, "passed");
  assert.equal(acpPerm.scenarios.follow_up.status, "passed");
  assert.equal(acpPerm.scenarios.follow_up.same_external_session, true);
  assert.equal(acpPerm.scenarios.follow_up.turn_changed, true);
  assert.equal(acpPerm.scenarios.restore.status, "passed");
  assert.equal(acpPerm.scenarios.restore.same_external_session, true);
  assert.equal(acpPerm.scenarios.cancel.status, "passed");
  assert.equal(acpPerm.scenarios.cancel.final_state, "cancelled");
  assert.equal(acpPerm.scenarios.cancel.stop_reason, "cancelled");
  assert.equal(acpPerm.scenarios.permission.status, "passed");
  assert.equal(acpPerm.scenarios.cleanup.status, "passed");

  const acpNoPerm = byId.get("fake-acp-noperm");
  assert.equal(acpNoPerm.status, "passed");
  assert.equal(acpNoPerm.scenarios.permission.status, "skipped");
  assert.equal(acpNoPerm.scenarios.permission.classification, "permission_not_triggered");

  const codex = byId.get("fake-codex");
  assert.equal(codex.status, "passed");
  assert.equal(codex.scenarios.follow_up.status, "passed");
  assert.equal(codex.scenarios.restore.status, "passed");
  assert.equal(codex.scenarios.permission.status, "unsupported");
  assert.equal(codex.scenarios.permission.classification, "permission_unsupported");
  assert.equal(codex.scenarios.permission.fallback_verified, true);
});

for (const [label, driver, mode, expectedScenario, expectedReasonPattern] of [
  ["Codex session ID swap", "codex", "session-swap", "follow_up", /external_session_changed/],
  ["ACP empty output", "acp", "empty-output", "create", /empty_output/],
  ["ACP forgot memory token", "acp", "forget-memory", "follow_up", /missing_context_markers/],
  ["ACP restore failure", "acp", "restore-fail", "restore", /restore_failed|session_resume_unsupported|restore_state/],
  ["ACP permission timeout", "acp", "permission-timeout", "permission", /permission_timeout/],
  ["ACP cancel unconfirmed", "acp", "cancel-unconfirmed", "cancel", /^cancel_forced_unconfirmed$/],
  ["ACP initialize failure still writes report", "acp", "init-fail", "discovery", /probe_failed/]
]) {
  test(`CLI matrix fails with exit code 1 on counterexample: ${label}`, async (t) => {
    const dir = makeTempDir(t);
    const outPath = path.join(dir, "matrix-fail.json");
    const cwdParent = path.join(dir, "workspaces");
    const agentId = "fake-" + mode;
    const configPath = writeConfig(dir, [
      fakeProfile(agentId, driver, mode, path.join(dir, "state.json"))
    ]);

    const res = await runMatrixCli([
      "--out", outPath,
      "--only", agentId,
      "--cwd", cwdParent,
      "--timeout-ms", mode === "permission-timeout" ? "1500" : "10000",
      "--config", configPath
    ]);
    assert.equal(res.code, 1, `expected exit 1 for ${label}\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`);
    assert.equal(fs.existsSync(outPath), true, "report must still be written on failure");
    const report = JSON.parse(fs.readFileSync(outPath, "utf8"));
    assert.equal(report.overall.status, "failed");
    assert.equal(report.overall.exit_code, 1);
    assert.equal(report.cleanup, "removed");
    assert.deepEqual(fs.readdirSync(cwdParent), [], "temp root must be cleaned even on failure");
    const agent = report.agents.find((a) => a.id === agentId);
    assert.ok(agent);
    assert.equal(agent.status, "failed");
    assert.equal(agent.scenarios[expectedScenario].status, "failed");
    assert.match(agent.scenarios[expectedScenario].reason ?? "", expectedReasonPattern);
    if (mode === "cancel-unconfirmed") {
      assert.equal(agent.scenarios.cancel.forced_cancel, true);
      assert.notEqual(agent.scenarios.cancel.state_before_cancel, "completed");
    }
  });
}

test("CLI matrix rejects invalid --transport with exit 2 and writes report on invalid --cwd", async (t) => {
  const dir = makeTempDir(t);
  const badTransport = await runMatrixCli(["--out", path.join(dir, "bad-t.json"), "--transport", "stdio-typo"]);
  assert.equal(badTransport.code, 2);
  assert.match(badTransport.stderr, /Invalid --transport/);

  const blockerFile = path.join(dir, "not-a-directory");
  fs.writeFileSync(blockerFile, "file", "utf8");
  const badCwdOut = path.join(dir, "bad-cwd.json");
  const badCwd = await runMatrixCli(["--out", badCwdOut, "--cwd", blockerFile]);
  assert.equal(badCwd.code, 1);
  assert.equal(fs.existsSync(badCwdOut), true, "report must be written even when --cwd fails");
  const report = JSON.parse(fs.readFileSync(badCwdOut, "utf8"));
  assert.equal(report.overall.status, "failed");
  assert.ok(report.error);
});

test("CLI matrix handles auth_required and all-skipped differently in default vs --strict mode", async (t) => {
  const dir = makeTempDir(t);
  const configPath = writeConfig(dir, [
    fakeProfile("fake-auth", "acp", "auth-required", path.join(dir, "state-auth.json"))
  ]);

  // auth_required: non-strict -> exit 0 (unverified), strict -> exit 1 (failed)
  const authOut = path.join(dir, "auth-default.json");
  const authRes = await runMatrixCli([
    "--out", authOut,
    "--only", "fake-auth",
    "--cwd", path.join(dir, "w1"),
    "--timeout-ms", "8000",
    "--config", configPath
  ]);
  assert.equal(authRes.code, 0, authRes.stderr);
  const authReport = JSON.parse(fs.readFileSync(authOut, "utf8"));
  assert.equal(authReport.agents[0].status, "auth_required");
  assert.equal(authReport.overall.status, "unverified");

  const authStrictOut = path.join(dir, "auth-strict.json");
  const authStrictRes = await runMatrixCli([
    "--out", authStrictOut,
    "--only", "fake-auth",
    "--cwd", path.join(dir, "w2"),
    "--timeout-ms", "8000",
    "--strict",
    "--config", configPath
  ]);
  assert.equal(authStrictRes.code, 1);
  const authStrictReport = JSON.parse(fs.readFileSync(authStrictOut, "utf8"));
  assert.equal(authStrictReport.overall.status, "failed");
  assert.equal(authStrictReport.overall.reason, "no_verified_targets");

  // all-skipped (not discovered): non-strict -> exit 0 (unverified), strict -> exit 1 (failed)
  const skipOut = path.join(dir, "skip-strict.json");
  const skipRes = await runMatrixCli([
    "--out", skipOut,
    "--only", "definitely-not-installed-agent",
    "--cwd", path.join(dir, "w3"),
    "--timeout-ms", "5000",
    "--strict",
    "--config", configPath
  ]);
  assert.equal(skipRes.code, 1);
  const skipReport = JSON.parse(fs.readFileSync(skipOut, "utf8"));
  assert.equal(skipReport.agents[0].status, "skipped");
  assert.equal(skipReport.agents[0].classification, "not_installed");
  assert.equal(skipReport.overall.status, "failed");
  assert.equal(skipReport.overall.reason, "no_verified_targets");
});
