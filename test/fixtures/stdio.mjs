import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

const server = fileURLToPath(new URL("../../server.mjs", import.meta.url));
const agent = fileURLToPath(new URL("./fake-acp-agent.mjs", import.meta.url));
const cli = fileURLToPath(new URL("./stdio-codex.mjs", import.meta.url));

function environment(dir) {
  const env = {
    HOME: dir, USERPROFILE: dir, TMP: dir, TEMP: dir, TMPDIR: dir,
    BUNNY_ACP_DATA_DIR: join(dir, "data"), PATH: dir
  };
  if (process.platform === "win32") {
    for (const key of ["SystemRoot", "SystemDrive", "WINDIR", "ComSpec", "PATHEXT"]) {
      if (process.env[key]) env[key] = process.env[key];
    }
    const bin = join(env.SystemRoot, "System32");
    env.PATH = [bin, join(bin, "WindowsPowerShell", "v1.0")].join(delimiter);
  }
  return env;
}

async function connect(child) {
  let id = 0;
  let failure;
  const pending = new Map();
  function fail(error) {
    failure = error;
    for (const settle of pending.values()) settle({ error });
  }
  child.on("error", fail);
  child.stdin.on("error", fail);
  const lines = createInterface({ input: child.stdout });
  lines.on("error", fail);
  lines.on("close", () => fail(new Error("MCP server closed stdout")));
  lines.on("line", (line) => {
    try {
      const response = JSON.parse(line);
      pending.get(response.id)?.(response);
    } catch (error) {
      fail(error);
    }
  });

  async function batch(calls) {
    if (failure) throw failure;
    const requests = calls.map(([method, params]) => ({ jsonrpc: "2.0", id: ++id, method, params }));
    const data = requests.map((request) => JSON.stringify(request)).join("\n") + "\n";
    const replies = requests.map(({ id, method }) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("No response for " + method));
      }, 15000);
      pending.set(id, ({ error, result }) => {
        clearTimeout(timer);
        pending.delete(id);
        if (error) reject(error instanceof Error ? error : new Error(JSON.stringify(error)));
        else resolve(result);
      });
    }));
    child.stdin.write(data);
    return Promise.all(replies);
  }

  await batch([["initialize", {
    protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "audit", version: "1" }
  }]]);
  child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  const [list] = await batch([["tools/list", {}]]);
  assert.ok(list.tools.some((tool) => tool.name === "acp_dispatch"));
  const call = (name, args) => ["tools/call", { name: "acp_" + name, arguments: args }];
  const send = async (name, args) => (await batch([call(name, args)]))[0].structuredContent;
  return {
    send,
    inspect: (task_id) => send("inspect", { task_id }),
    dispatch: (args) => send("dispatch", args),
    async duplicate(args) {
      const request = call("dispatch", args);
      return (await batch([request, request])).map((reply) => reply.structuredContent);
    }
  };
}

export function caseTest(name, fn) {
  return test(name, { timeout: 45000 }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "bunny-stdio-"));
    const children = [];
    const marker = (driver) => join(dir, driver + ".ready");
    const base = { command: process.execPath, cwd: dir, prompt: "hello", wait_ms: 8000 };
    function acp(scenario) {
      const args = [agent, "--scenario", scenario, "--trace", join(dir, "acp.jsonl")];
      if (scenario !== "prompt-hang") return { ...base, args };
      return { ...base, args: [...args, "--ready", marker("acp")], wait_ms: 0 };
    }
    function codex(mode) {
      return { ...base, driver: "codex", args: [cli, mode, dir], wait_ms: mode === "hold" ? 0 : 8000 };
    }
    function start(overrides = {}) {
      const child = spawn(process.execPath, [server], {
        cwd: dir, env: { ...environment(dir), ...overrides }, stdio: ["pipe", "pipe", "inherit"], windowsHide: true
      });
      const closed = new Promise((resolve) => child.once("close", resolve));
      children.push({ child, closed });
      return connect(child);
    }
    function waitReady(driver) {
      const path = marker(driver);
      let watcher, timer;
      return new Promise((resolve, reject) => {
        function check() {
          if (!existsSync(path)) return;
          try {
            resolve(Number(readFileSync(path, "utf8")));
          } catch (error) {
            reject(error);
          }
        }
        watcher = watch(dir, check).on("error", reject);
        timer = setTimeout(() => reject(new Error(driver + " did not become ready")), 12000);
        check();
      }).finally(() => {
        clearTimeout(timer);
        watcher?.close();
      });
    }
    const finish = () => writeFileSync(join(dir, "finish"), "ok");
    t.after(async () => {
      const failures = [];
      const exits = [];
      try {
        finish();
      } catch (error) {
        failures.push(error);
      }
      for (const { child, closed } of children.reverse()) {
        const timer = setTimeout(() => {
          failures.push(new Error("Server " + child.pid + " required SIGKILL"));
          child.kill("SIGKILL");
        }, 5000);
        child.stdin.end();
        const code = await closed;
        clearTimeout(timer);
        exits.push({ child, code });
      }
      for (const path of [marker("acp"), marker("codex")]) {
        try {
          if (!existsSync(path)) continue;
          const pid = Number(readFileSync(path, "utf8"));
          assert.ok(Number.isSafeInteger(pid) && pid > 1);
          const stopAt = performance.now() + 1000;
          let stopping = false;
          while (true) {
            try {
              process.kill(pid, 0);
            } catch (error) {
              if (error.code === "ESRCH") break;
              throw error;
            }
            if (!stopping && performance.now() >= stopAt) {
              failures.push(new Error("Fixture required forced shutdown, PID " + pid));
              writeFileSync(path + ".stop", "stop");
              stopping = true;
            }
            if (performance.now() >= stopAt + 2000) throw new Error("Fixture still running, PID " + pid);
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
        } catch (error) {
          failures.push(error);
        }
      }
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
      } catch (error) {
        failures.push(error);
      }
      for (const { child, code } of exits) {
        if (code !== 0) failures.push(new Error("Server " + child.pid + " exited with " + (child.signalCode ?? code)));
      }
      if (failures.length) throw new AggregateError(failures, failures.map((error) => error.message).join("\n"));
    });
    await fn({ dir, acp, codex, start, waitReady, finish });
  });
}
