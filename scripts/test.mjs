import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";

function collect(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "fixtures" ? [] : collect(path);
    return entry.isFile() && entry.name.endsWith(".test.mjs") ? [path] : [];
  });
}

const files = collect("test").sort();
if (!files.length) throw new Error("No *.test.mjs files found under test/");
console.log(process.platform, process.version, files.length, "test files");
const result = spawnSync(process.execPath, [
  "--test", "--test-concurrency=1", ...process.argv.slice(2), ...files
], { stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
