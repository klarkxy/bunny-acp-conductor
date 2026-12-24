import fs from "node:fs";
import path from "node:path";
import { writeJsonAtomic } from "../../src/task-store.mjs";

// Simulate a previous incarnation of this test process after PID reuse.
export const departedOwner = { instance_id: "departed", pid: process.pid, process_started_at: "2000-01-01T00:00:00.000Z" };

export function simulateRestart(dataDir, taskId) {
  const file = path.join(dataDir, "tasks", taskId + ".json");
  const doc = JSON.parse(fs.readFileSync(file, "utf8"));
  writeJsonAtomic(file, { ...doc, owner: departedOwner, revision: doc.revision + 1 });
}
