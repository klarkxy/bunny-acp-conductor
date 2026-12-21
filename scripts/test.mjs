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
const { positionals } = parseArgs({ args, options, strict: false, allowPositionals: true });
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
