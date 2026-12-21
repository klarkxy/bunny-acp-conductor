import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

function collect(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "fixtures" ? [] : collect(path);
    return entry.isFile() && entry.name.endsWith(".test.mjs") ? [path] : [];
  });
}

const args = process.argv.slice(2);
const valueOptions = [
  "test-reporter", "test-reporter-destination", "test-name-pattern", "test-skip-pattern",
  "test-concurrency", "test-timeout", "test-shard", "test-isolation", "test-rerun-failures",
  "test-coverage-include", "test-coverage-exclude", "test-coverage-lines",
  "test-coverage-functions", "test-coverage-branches", "import", "loader", "env-file"
];
const options = Object.fromEntries(valueOptions.map(name => [name, { type: "string" }]));
options.require = { type: "string", short: "r" };
options.conditions = { type: "string", short: "C" };
const switches = new Set([
  "test-only", "test-force-exit", "test-update-snapshots", "experimental-test-coverage",
  "watch", "watch-preserve-output", "enable-source-maps", "no-warnings", "trace-warnings"
]);
const { positionals, tokens } = parseArgs({ args, options, strict: false, tokens: true });
for (const [index, token] of tokens.entries()) {
  if (token.kind !== "option") continue;
  if (Object.hasOwn(options, token.name) &&
      (!token.value || (!token.inlineValue && token.value.startsWith("-")))) {
    throw new Error("Missing value for " + token.rawName);
  }
  const flag = token.name.replace(/^no-/, "");
  const booleanFlag = process.allowedNodeEnvironmentFlags.has("--" + flag)
    && process.allowedNodeEnvironmentFlags.has("--no-" + flag);
  if (token.value === undefined && !booleanFlag && !switches.has(token.name)
      && (!tokens[index + 1] || tokens[index + 1].kind === "positional")) {
    throw new Error(`Ambiguous ${token.rawName}: use --option=value or place -- before test paths`);
  }
}
if (!positionals.length) {
  const files = collect("test").sort();
  if (!files.length) throw new Error("No *.test.mjs files found under test/");
  console.log(process.platform, process.version, files.length, "test files");
  args.push(...files);
}
const result = spawnSync(process.execPath, [
  "--test", "--test-concurrency=1", ...args
], { stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
