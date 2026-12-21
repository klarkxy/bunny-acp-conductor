import { spawnSync } from 'node:child_process';
import { basename, dirname } from 'node:path';
import test from 'node:test';
import { resolveAgentLaunchPlan } from '../src/launch-plan.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync, realpathSync } from 'node:fs';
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
