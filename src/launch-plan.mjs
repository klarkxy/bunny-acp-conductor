/* Adapted from openclaw/acpx efc2088abc49b0cb4fb867b4df9707b5ce90f72e
 * src/acp/client.ts and src/spawn-command-options.ts, and Fei-Craft/Agent-Bridge
 * 50f154f21fb7df37aaf65dfa0883a8b771e91911 src/agent_bridge/worker_env.py and tests/test_worker_env.py.
MIT License

Copyright (c) 2025 OpenClaw Team
Copyright (c) 2026 Fei2411

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

*/
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { resolveCommandLaunch } from './exec-resolve.mjs';
import { buildSpawnEnvironment, SENSITIVE_KEY_PATTERN, validateEnvConstants, valueLooksSensitive } from './profiles.mjs';
import { createError } from './errors.mjs';

const tracked = ['PATH', 'PATHEXT', 'HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'APPDATA',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS', 'REQUESTS_CA_BUNDLE', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR'];
const posixProxyKeys = new Set(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']);

function argLooksSensitive(value) {
  if (valueLooksSensitive(value)) return true;
  const flagMatch = /^--?([^=\s]+)(?:=|$)/.exec(value);
  if (flagMatch) {
    const flagName = flagMatch[1].replace(/([a-z0-9])([A-Z])/g, '$1-$2');
    if (SENSITIVE_KEY_PATTERN.test(flagName)) return true;
  }
  const pairMatch = /^([A-Za-z_][A-Za-z0-9._-]*)\s*[:=]/.exec(value);
  if (pairMatch) {
    const keyName = pairMatch[1].replace(/([a-z0-9])([A-Z])/g, '$1-$2');
    if (SENSITIVE_KEY_PATTERN.test(keyName)) return true;
  }
  return false;
}

export function checkLaunchInput({ command, args = [], env }) {
  if (typeof command !== "string" || !Array.isArray(args) || args.some(arg => typeof arg !== "string") ||
      !validateEnvConstants(env).ok || [command, ...args].some(argLooksSensitive)) {
    throw createError('invalid_params', 'Use CLI-managed credentials instead of sensitive launch options.', { retryable: false });
  }
}

export function launchEnvironment(spec, host, platform) {
  const constants = spec.env ?? {};
  const env = buildSpawnEnvironment({ env: constants }, host, platform);
  const environment = {};
  const normalize = key => platform === 'win32' ? key.toUpperCase() : key;
  const explicit = new Map(Object.entries(constants).map(([key, value]) => [normalize(key), value]));
  for (const key of tracked) {
    const candidates = platform !== 'win32' && posixProxyKeys.has(key) ? [key, key.toLowerCase()] : [key];
    const actual = candidates.map(candidate => Object.keys(env).find(name => normalize(name) === candidate)).find(Boolean);
    const hasExplicit = candidates.some(candidate => explicit.has(candidate));
    environment[key] = { present: Boolean(actual && env[actual].trim()), source: hasExplicit ? 'explicit' : actual ? 'host' : 'missing' };
  }
  return { env, environment, explicit };
}

export function resolveAgentLaunchPlan(spec, { cwd, env: host, platform, base = process.cwd() }) {
  checkLaunchInput(spec);
  const { env, environment, explicit } = launchEnvironment(spec, host, platform);
  const { command, args = [] } = spec;
  const windows = platform === 'win32';
  const pathKey = Object.keys(env).find(key => (windows ? key.toUpperCase() : key) === 'PATH');
  if (pathKey && env[pathKey]) {
    const delimiter = windows ? ';' : ':';
    env[pathKey] = env[pathKey].split(delimiter).map(part => {
      const dir = windows ? part.trim().replace(/^"(.*)"$/, '$1') : part;
      if (!dir) return '';
      return path.isAbsolute(dir) || (windows && path.win32.isAbsolute(dir)) ? dir : path.resolve(base, dir);
    }).join(delimiter);
    if (explicit.has('PATH')) explicit.set('PATH', env[pathKey]);
  }
  const launch = resolveCommandLaunch({ command, args, cwd: base, env, platform });
  const target = fs.realpathSync(launch.resolvedPath);
  const entry = launch.shimType === 'npm-node-shim' ? fs.realpathSync(launch.spawnArgs[0]) : target;
  const signature = createHash('sha256').update(JSON.stringify([
    command, args, spec.driver ?? "acp", [...explicit].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
    target, entry, launch.spawnCommand, launch.spawnArgs, launch.shimType
  ])).digest('hex');
  return { ...launch, cwd: path.resolve(cwd), env, signature,
    summary: { source: spec.source, resolved_path: launch.resolvedPath, target, entry, executable: launch.spawnCommand, shim_type: launch.shimType, environment } };
}
