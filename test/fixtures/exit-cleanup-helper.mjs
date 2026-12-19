import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

// Node's test runner discovers every .mjs file under test/ on newer releases.
if (process.argv.length <= 2) process.exit(0);
const [repoRoot, cwd, pidFile] = process.argv.slice(2);
const indexUrl = pathToFileURL(path.join(repoRoot, "src", "acp", "index.mjs")).href;
const { connectAcpAgent } = await import(indexUrl);
const profile = {
  profile_id: "fake-hang",
  display_name: "Fake Hang Agent",
  command: process.execPath,
  args: [path.join(repoRoot, "test", "fixtures", "fake-acp-agent.mjs"), "--scenario", "hang"],
  env_passthrough: [],
  env: {},
  allowed_cwd_roots: [cwd],
  permission: { default: "deny", allow: [] },
  cancel_grace_ms: 10000,
  setup_timeout_ms: 30000,
  max_concurrent_turns: 4
};
const adapter = await connectAcpAgent({ profile, cwd, requestTimeoutMs: 5000 });
fs.writeFileSync(pidFile, String(adapter.connection.pid), "utf8");
process.exit(0);
