import { spawnSync } from 'node:child_process';
import { basename, dirname } from 'node:path';
import test from 'node:test';
import { checkLaunchInput, resolveAgentLaunchPlan } from '../src/launch-plan.mjs';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { caseTest } from './fixtures/stdio.mjs';

for (const relative of [false, true]) caseTest('custom launch across restart, relative=' + relative, async ({ start, dir, acp }) => {
  const project = join(dir, '中文 project');
  mkdirSync(project);
  const log = join(dir, 'summary');
  const entry = join(dir, '入口 file.mjs');
  writeFileSync(entry, `import { appendFileSync } from 'node:fs';
    appendFileSync(${JSON.stringify(log)}, JSON.stringify([process.cwd(), process.env.LAUNCH_MARK]) + '\\n');
    await import(${JSON.stringify(pathToFileURL(acp('normal').args[0]).href)});`);
  const server = await start({ SAMPLE_API_KEY: 'sk-fake-private', HTTPS_PROXY: 'http://demo:dummy@localhost:8090' });
  const discovery = await server.send('discover_agents', { custom_agent: {
    id: 'sample', command: relative ? './入口 file.mjs' : entry,
    args: ['--scenario', 'e2e-multi-turn'], env: { LAUNCH_MARK: 'explicit' }
  } });
  assert.ok(discovery.available_ids.includes('sample'));
  const first = await server.dispatch({ agent_id: 'sample', cwd: project, prompt: 'one', wait_ms: 8000 });
  assert.equal(first.state, 'completed', JSON.stringify(first));
  const next = await (await start()).dispatch({ task_id: first.task_id, prompt: 'two', wait_ms: 8000 });
  assert.equal(next.state, 'completed', JSON.stringify(next));
  const history = readFileSync(join(dir, 'data', 'tasks', first.task_id + '.json'), 'utf8');
  const cache = readFileSync(join(dir, 'data', 'discovery-cache.json'), 'utf8');
  assert.doesNotMatch(JSON.stringify([discovery, first, next, history, cache]), /fake-private|demo:dummy|localhost:8090/);
  assert.doesNotMatch(history, /LAUNCH_MARK/);
  assert.equal(first.launch.environment.HTTPS_PROXY.source, 'host');
  assert.equal(next.launch.environment.HTTPS_PROXY.source, 'missing');
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)),
    [dir, project, project].map(cwd => [realpathSync(cwd), 'explicit']));
});

caseTest('direct command ignores a later same-name profile and reports default cwd', async ({ start, dir, acp }) => {
  const server = await start();
  const request = acp('e2e-multi-turn');
  delete request.cwd;
  const first = await server.dispatch(request);
  assert.equal(first.state, 'completed');
  assert.equal(first.cwd, realpathSync(dir));
  assert.equal(first.cwd_source, 'service');
  assert.match(first.cwd_hint, /workspace/);
  const profile = { profile_id: 'node', display_name: 'Node', env_passthrough: [],
    permission: { default: 'deny', allow: [] }, command: process.execPath, args: request.args, env: { XDG_CONFIG_HOME: 'wrong' } };
  const config = join(dir, 'data', 'config.json');
  const save = () => writeFileSync(config, JSON.stringify({ schemaVersion: 1, profiles: [profile] }));
  save();
  const second = await start();
  const next = await second.dispatch({ task_id: first.task_id, prompt: 'again', wait_ms: 8000 });
  assert.equal(next.state, 'completed', JSON.stringify(next));
  assert.equal(next.launch.environment.XDG_CONFIG_HOME.source, 'missing');
  const configured = await second.dispatch({ agent_id: 'node', prompt: 'one', wait_ms: 8000 });
  assert.equal(configured.state, 'completed', JSON.stringify(configured));
  assert.equal(configured.launch.environment.XDG_CONFIG_HOME.source, 'explicit');
  profile.env.XDG_CONFIG_HOME = 'changed';
  save();
  const changed = await second.dispatch({ task_id: configured.task_id, prompt: 'two' });
  assert.equal(changed.error.code, 'agent_not_available');
  assert.match(changed.error.message, /changed/);
});

test('Windows environment origins omit credentials and preserve developer variables', () => {
  const host = { Path: 'first', PATH: 'second', USER_DEV: 'keep', MINIMAX_HOST: 'internal',
    HTTPS_PROXY: 'http://user:fake-private@localhost:8000', TEST_API_KEY: 'sk-fake-private' };
  const options = { cwd: process.cwd(), env: host, platform: 'win32' };
  const spec = { command: process.execPath, env: { Path: 'explicit' } };
  const { env, summary } = resolveAgentLaunchPlan(spec, options);
  assert.equal(env.Path, join(process.cwd(), 'explicit'));
  assert.equal(env.PATH, undefined);
  assert.equal(env.USER_DEV, 'keep');
  assert.equal(env.MINIMAX_HOST, undefined);
  assert.equal(env.HTTPS_PROXY, host.HTTPS_PROXY);
  assert.deepEqual(summary.environment.HOME, { present: false, source: 'missing' });
  assert.equal(summary.environment.HTTP_PROXY.present, false);
  assert.equal(summary.environment.HTTPS_PROXY.source, 'host');
  assert.doesNotMatch(JSON.stringify(summary), /fake-private|localhost/);
  assert.throws(() => resolveAgentLaunchPlan({ ...spec, env: { HTTPS_PROXY: host.HTTPS_PROXY } }, options), { code: 'invalid_params' });
});

test('resume identity follows the winning Windows constant', () => {
  const plan = env => resolveAgentLaunchPlan({ command: process.execPath, env }, {
    cwd: process.cwd(), platform: 'win32', env: {}
  });
  const first = plan({ Flag: 'one', FLAG: 'two' });
  const reordered = plan({ FLAG: 'two', Flag: 'one' });
  assert.equal(first.env.FLAG, 'two');
  assert.equal(reordered.env.Flag, 'one');
  assert.notEqual(first.signature, reordered.signature);
  assert.equal(first.signature, plan({ flag: 'two' }).signature);
});

test('child processes use the same relative PATH from a different project cwd', () => {
  const plan = resolveAgentLaunchPlan({ command: basename(process.execPath), env: { PATH: '.' } }, {
    base: dirname(process.execPath), cwd: process.cwd(), platform: process.platform, env: {}
  });
  const child = spawnSync(basename(process.execPath), ['--version'], { env: plan.env, cwd: plan.cwd, encoding: 'utf8' });
  assert.equal(child.status, 0, String(child.error));
  assert.equal(child.stdout.trim(), process.version);
  assert.equal(plan.env.PATH, dirname(process.execPath));
});

caseTest('invalid legacy profile does not stop discovery or expose args', async ({ start, dir, acp }) => {
  const server = await start();
  const profile = { profile_id: 'good', display_name: 'Good', command: process.execPath,
    args: acp('normal').args, env_passthrough: [], permission: { default: 'deny', allow: [] } };
  const bad = { ...profile, profile_id: 'bad', args: ['--token', 'private-marker'] };
  mkdirSync(join(dir, 'data'), { recursive: true });
  writeFileSync(join(dir, 'data', 'config.json'), JSON.stringify({ schemaVersion: 1, profiles: [bad, profile] }));
  const result = await server.send('discover_agents', { refresh: true });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.ok(result.available_ids.includes('good'));
  assert.equal(result.agents.find(a => a.id === 'bad').available, false);
  assert.doesNotMatch(JSON.stringify(result) + readFileSync(join(dir, 'data', 'discovery-cache.json'), 'utf8'), /private-marker/);
});

caseTest('custom registration matching a builtin id survives refresh, cache loss, and restart, while rejecting real config changes before mutating task', async ({ start, dir, acp }) => {
  const project = join(dir, 'project-workspace');
  mkdirSync(project);
  const log = join(dir, 'custom-builtin.log');
  const entry = join(dir, 'custom-opencode.mjs');
  writeFileSync(entry, `import { appendFileSync } from 'node:fs';
    appendFileSync(${JSON.stringify(log)}, JSON.stringify([process.cwd(), process.env.CUSTOM_STAGE]) + '\\n');
    await import(${JSON.stringify(pathToFileURL(acp('normal').args[0]).href)});`);

  const server = await start();
  const registered = await server.send('discover_agents', {
    custom_agent: {
      id: 'opencode',
      command: entry,
      args: ['--scenario', 'e2e-multi-turn'],
      env: { CUSTOM_STAGE: 'v1' }
    }
  });
  assert.equal(registered.ok, true, JSON.stringify(registered));
  const customRegPath = join(dir, 'data', 'custom-agents.json');
  assert.equal(existsSync(customRegPath), true);
  assert.equal(registered.agents.find(a => a.id === 'opencode')?.source, 'custom');

  const first = await server.dispatch({ agent_id: 'opencode', cwd: project, prompt: 'one', wait_ms: 8000 });
  assert.equal(first.state, 'completed', JSON.stringify(first));

  // Normal refresh must preserve custom registration instead of dropping it for builtin opencode.
  const refreshed = await server.send('discover_agents', { refresh: true });
  assert.equal(refreshed.ok, true, JSON.stringify(refreshed));
  const refreshedEntry = refreshed.agents.find(a => a.id === 'opencode');
  assert.equal(refreshedEntry?.source, 'custom');
  assert.equal(refreshedEntry?.available, true);

  // Even deleting the refreshable discovery cache must not break custom resume after restart.
  rmSync(join(dir, 'data', 'discovery-cache.json'), { force: true });
  const restarted = await start();
  const resumed = await restarted.dispatch({ task_id: first.task_id, prompt: 'two', wait_ms: 8000 });
  assert.equal(resumed.state, 'completed', JSON.stringify(resumed));

  // Updating the custom registration must reject resume without mutating the stored task file.
  const updated = await restarted.send('discover_agents', {
    custom_agent: {
      id: 'opencode',
      command: entry,
      args: ['--scenario', 'e2e-multi-turn'],
      env: { CUSTOM_STAGE: 'v2' }
    }
  });
  assert.equal(updated.ok, true, JSON.stringify(updated));
  const taskPath = join(dir, 'data', 'tasks', first.task_id + '.json');
  const before = readFileSync(taskPath, 'utf8');
  const rejected = await restarted.dispatch({ task_id: first.task_id, prompt: 'three', wait_ms: 8000 });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.code, 'agent_not_available');
  assert.match(rejected.error.message, /changed/);
  assert.equal(readFileSync(taskPath, 'utf8'), before);

  assert.deepEqual(
    readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)),
    [dir, project, dir, project, dir].map((cwd, idx) => [realpathSync(cwd), idx === 4 ? 'v2' : 'v1'])
  );
});

caseTest('deleting a profile named constructor returns agent_not_available instead of prototype invalid_params', async ({ start, dir, acp }) => {
  const request = acp('e2e-multi-turn');
  const configPath = join(dir, 'data', 'config.json');
  mkdirSync(join(dir, 'data'), { recursive: true });
  writeFileSync(configPath, JSON.stringify({
    schemaVersion: 1,
    profiles: [{
      profile_id: 'constructor',
      display_name: 'Constructor Profile',
      command: process.execPath,
      args: request.args,
      env_passthrough: [],
      permission: { default: 'deny', allow: [] }
    }]
  }));
  const server = await start();
  const first = await server.dispatch({ agent_id: 'constructor', prompt: 'one', wait_ms: 8000 });
  assert.equal(first.state, 'completed', JSON.stringify(first));

  // Remove the profile from config.json (leaving an empty profiles object).
  writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, profiles: [] }));
  const resumed = await server.dispatch({ task_id: first.task_id, prompt: 'two', wait_ms: 8000 });
  assert.equal(resumed.ok, false);
  assert.equal(resumed.error.code, 'agent_not_available');
  assert.match(resumed.error.message, /Profile missing/);
});

caseTest('legacy discovery cache preserves invalid custom entries as unavailable and normalizes missing args', async ({ start, dir }) => {
  mkdirSync(join(dir, 'data'), { recursive: true });
  const cachePath = join(dir, 'data', 'discovery-cache.json');
  writeFileSync(cachePath, JSON.stringify({
    schema_version: 1,
    discovered_at: new Date().toISOString(),
    agents: [
      {
        id: 'legacy-bad',
        name: 'Legacy Bad',
        driver: 'acp',
        source: 'custom',
        command: 'my-cli',
        args: ['--access-token=secret-marker'],
        env: { MINIMAX_REGION: 'cn' },
        installed: true,
        available: true
      },
      {
        id: 'legacy-no-args',
        name: 'Legacy No Args',
        driver: 'acp',
        source: 'custom',
        command: process.execPath,
        env: {},
        installed: true,
        available: true
      }
    ]
  }));

  const server = await start();
  const cached = await server.send('discover_agents', {});
  assert.equal(cached.ok, true, JSON.stringify(cached));
  assert.equal(cached.from_cache, true);
  assert.equal(cached.available_ids.includes('legacy-bad'), false);
  const bad = cached.agents.find(a => a.id === 'legacy-bad');
  assert.ok(bad, 'invalid legacy cache entry must not be silently dropped');
  assert.equal(bad.available, false);
  assert.equal(bad.reason, 'probe_failed');
  assert.equal(bad.error_code, 'invalid_params');
  assert.doesNotMatch(JSON.stringify(cached), /secret-marker|MINIMAX_REGION/);

  const noArgs = cached.agents.find(a => a.id === 'legacy-no-args');
  assert.ok(noArgs);
  assert.deepEqual(noArgs.args, []);

  // Dispatching the invalid legacy entry must report probe_failed/invalid_params rather than not_found.
  const dispatchBad = await server.dispatch({ agent_id: 'legacy-bad', prompt: 'hi' });
  assert.equal(dispatchBad.ok, false);
  assert.equal(dispatchBad.error.code, 'agent_not_available');
  assert.equal(dispatchBad.error.details.reason, 'probe_failed');
  assert.equal(dispatchBad.error.details.error_code, 'invalid_params');

  // Refreshing must keep the invalid custom entry marked unavailable instead of silently erasing it.
  const refreshed = await server.send('discover_agents', { refresh: true });
  assert.equal(refreshed.ok, true, JSON.stringify(refreshed));
  const refreshedBad = refreshed.agents.find(a => a.id === 'legacy-bad');
  assert.ok(refreshedBad);
  assert.equal(refreshedBad.available, false);
  assert.equal(refreshedBad.error_code, 'invalid_params');
  assert.doesNotMatch(readFileSync(cachePath, 'utf8'), /secret-marker|MINIMAX_REGION/);

  // Resuming a stored task that points to legacy-bad must distinguish invalid registration from missing.
  mkdirSync(join(dir, 'data', 'tasks'), { recursive: true });
  writeFileSync(join(dir, 'data', 'tasks', 'task_legacy_bad.json'), JSON.stringify({
    schema_version: 2,
    task_id: 'task_legacy_bad',
    agent_id: 'legacy-bad',
    profile_id: 'legacy-bad',
    driver: 'acp',
    launch: { command: 'my-cli', args: [], source: 'custom' },
    cwd: dir,
    external_session_id: 'sess-legacy-bad',
    lifecycle_state: 'completed',
    permission_mode: 'workspace-write',
    model: null,
    mode: null,
    forced_cancel: false,
    metadata: { bunny_item_id: null, bunny_task_id: null },
    active_child: null,
    active_turn_id: null,
    latest_turn_id: 'turn_1',
    last_error: null,
    created_at: '2026-12-20T00:00:00.000Z',
    updated_at: '2026-12-20T00:00:01.000Z',
    turns: [{
      turn_id: 'turn_1',
      turn_index: 1,
      prompt: 'hi',
      state: 'completed',
      stop_reason: 'end_turn',
      output_text: 'ok',
      tool_calls_summary: [],
      usage: null,
      error: null,
      diagnostics: null,
      forced_cancel: false,
      started_at: '2026-12-20T00:00:00.000Z',
      completed_at: '2026-12-20T00:00:01.000Z'
    }]
  }));
  const restarted = await start();
  const resumeBad = await restarted.dispatch({ task_id: 'task_legacy_bad', prompt: 'again' });
  assert.equal(resumeBad.ok, false);
  assert.equal(resumeBad.error.code, 'agent_not_available');
  assert.match(resumeBad.error.message, /invalid or no longer supported/);
});

test('POSIX empty PATH segments are preserved instead of resolving to base directory', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'bac-posix-empty-path-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const baseDir = join(root, 'base');
  const binDir = join(baseDir, 'bin');
  mkdirSync(binDir, { recursive: true });
  const baseAgent = join(baseDir, 'agent');
  const realTool = join(binDir, 'real-tool');
  writeFileSync(baseAgent, '#!/bin/sh\necho base\n', 'utf8');
  writeFileSync(realTool, '#!/bin/sh\necho bin\n', 'utf8');
  if (process.platform !== 'win32') {
    chmodSync(baseAgent, 0o755);
    chmodSync(realTool, 0o755);
  }

  for (const [rawPath, expectedPath] of [
    ['bin:', `${binDir}:`],
    [':bin', `:${binDir}`],
    ['bin::', `${binDir}::`]
  ]) {
    const plan = resolveAgentLaunchPlan(
      { command: 'real-tool', args: [] },
      { cwd: baseDir, base: baseDir, env: { PATH: rawPath }, platform: 'linux' }
    );
    assert.equal(plan.env.PATH, expectedPath);
    assert.equal(plan.resolvedPath, realTool);

    assert.throws(
      () => resolveAgentLaunchPlan(
        { command: 'agent', args: [] },
        { cwd: baseDir, base: baseDir, env: { PATH: rawPath }, platform: 'linux' }
      ),
      { code: 'executable_not_found' }
    );
  }
});

test('checkLaunchInput rejects compound credential flag names while allowing normal flags', () => {
  const rejectedArgs = [
    ['--access-token=abc123'],
    ['--access-token', 'abc123'],
    ['--auth-token=abc123'],
    ['--refresh-token=abc123'],
    ['--client-secret=abc123'],
    ['--secret-key=abc123'],
    ['--passphrase=abc123'],
    ['--openai-api-key=abc123'],
    ['--accessToken=abc123'],
    ['--clientSecret=abc123'],
    ['-api_key=abc123'],
    ['--private-key=abc123']
  ];
  for (const args of rejectedArgs) {
    assert.throws(
      () => checkLaunchInput({ command: 'agent', args, env: {} }),
      { code: 'invalid_params' },
      `expected rejection for ${JSON.stringify(args)}`
    );
  }

  assert.doesNotThrow(() => checkLaunchInput({
    command: 'agent',
    args: ['--acp', '--scenario', 'e2e-multi-turn', '--max-tokens=4096', '--model=gpt-5', '--repo', 'ssh://git@github.com/org/repo'],
    env: { LAUNCH_MARK: 'ok', GIT_REMOTE: 'ssh://git@github.com/org/repo' }
  }));

  for (const args of [
    ['--header', 'Authorization: Basic dXNlcjpwYXNz'],
    ['--header', 'Cookie: session=abc123'],
    ['OPENAI_API_KEY=plain-value'],
    ['http://token@proxy.local:8080']
  ]) {
    assert.throws(
      () => checkLaunchInput({ command: 'agent', args, env: {} }),
      { code: 'invalid_params' },
      `expected rejection for ${JSON.stringify(args)}`
    );
  }
});

test('POSIX lowercase proxy variables are reported in environment diagnostics', () => {
  const plan = resolveAgentLaunchPlan(
    { command: process.execPath, args: [] },
    { cwd: process.cwd(), base: process.cwd(), env: { https_proxy: 'http://127.0.0.1:8080', no_proxy: 'localhost' }, platform: 'linux' }
  );
  assert.deepEqual(plan.summary.environment.HTTPS_PROXY, { present: true, source: 'host' });
  assert.deepEqual(plan.summary.environment.NO_PROXY, { present: true, source: 'host' });
  assert.deepEqual(plan.summary.environment.HTTP_PROXY, { present: false, source: 'missing' });
});

caseTest('custom-agents.json refuses corrupt overwrite, honors deletion without cache resurrection, and rejects config profile id conflicts', async ({ start, dir, acp }) => {
  const request = acp('e2e-multi-turn');
  const dataDir = join(dir, 'data');
  const customRegPath = join(dataDir, 'custom-agents.json');
  const server = await start();

  // Register a custom agent and verify shim_type/signature are exposed in acp_discover_agents.
  const firstReg = await server.send('discover_agents', {
    custom_agent: { id: 'reg-one', command: process.execPath, args: request.args }
  });
  assert.equal(firstReg.ok, true, JSON.stringify(firstReg));
  const regAgent = firstReg.agents.find(a => a.id === 'reg-one');
  assert.equal(typeof regAgent.shim_type, 'string');
  assert.equal(typeof regAgent.signature, 'string');

  // Deleting reg-one from custom-agents.json must not resurrect it from discovery-cache.json on refresh.
  writeFileSync(customRegPath, JSON.stringify({ schema_version: 1, updated_at: new Date().toISOString(), agents: [] }));
  const afterDelete = await server.send('discover_agents', { refresh: true });
  assert.equal(afterDelete.ok, true, JSON.stringify(afterDelete));
  assert.equal(afterDelete.agents.some(a => a.id === 'reg-one'), false);

  // Corrupt custom-agents.json must not be overwritten by a subsequent registration.
  const corruptContent = '{ not-valid-json';
  writeFileSync(customRegPath, corruptContent);
  const corruptRes = await server.send('discover_agents', {
    custom_agent: { id: 'reg-two', command: process.execPath, args: request.args }
  });
  assert.equal(corruptRes.ok, false);
  assert.equal(corruptRes.error.code, 'config_invalid');
  assert.equal(readFileSync(customRegPath, 'utf8'), corruptContent);

  // Explicit custom_agent conflicting with an existing config.json profile must be rejected.
  rmSync(customRegPath, { force: true });
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({
    schemaVersion: 1,
    profiles: [{
      profile_id: 'shared-id',
      display_name: 'Shared Config Profile',
      command: process.execPath,
      args: request.args,
      env_passthrough: [],
      permission: { default: 'deny', allow: [] }
    }]
  }));
  const conflict = await server.send('discover_agents', {
    custom_agent: { id: 'shared-id', command: process.execPath, args: request.args }
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.error.code, 'invalid_params');
  assert.equal(conflict.error.details.reason, 'config_profile_conflict');
});

caseTest('legacy task without source or cwd resumes with resolved cwd and persists launch summary', async ({ start, dir, acp }) => {
  const request = acp('e2e-multi-turn');
  const tasksDir = join(dir, 'data', 'tasks');
  mkdirSync(tasksDir, { recursive: true });
  writeFileSync(join(tasksDir, 'task_legacy_nocwd.json'), JSON.stringify({
    schema_version: 2,
    task_id: 'task_legacy_nocwd',
    agent_id: 'node',
    profile_id: 'node',
    driver: 'acp',
    launch: { command: process.execPath, args: request.args },
    external_session_id: 'sess-legacy-nocwd',
    lifecycle_state: 'completed',
    permission_mode: 'workspace-write',
    model: null,
    mode: null,
    forced_cancel: false,
    metadata: { bunny_item_id: null, bunny_task_id: null },
    active_child: null,
    active_turn_id: null,
    latest_turn_id: 'turn_1',
    last_error: null,
    created_at: '2026-12-20T00:00:00.000Z',
    updated_at: '2026-12-20T00:00:01.000Z',
    turns: [{
      turn_id: 'turn_1',
      turn_index: 1,
      prompt: 'one',
      state: 'completed',
      stop_reason: 'end_turn',
      output_text: 'ok',
      tool_calls_summary: [],
      usage: null,
      error: null,
      diagnostics: null,
      forced_cancel: false,
      started_at: '2026-12-20T00:00:00.000Z',
      completed_at: '2026-12-20T00:00:01.000Z'
    }]
  }));

  const server = await start();
  const resumed = await server.dispatch({ task_id: 'task_legacy_nocwd', prompt: 'two', wait_ms: 8000 });
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.equal(resumed.state, 'completed');
  assert.equal(resumed.cwd, realpathSync(dir));
  assert.ok(resumed.launch?.environment);

  const inspected = await server.send('inspect', { task_id: 'task_legacy_nocwd' });
  assert.equal(inspected.ok, true, JSON.stringify(inspected));
  assert.ok(inspected.task.launch.summary?.environment, 'legacy launch.summary should persist and appear in inspect');
});
