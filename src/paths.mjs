import os from "node:os";
import path from "node:path";

export const DEFAULT_DATA_DIR_NAME = ".bunny-acp-conductor";
export const DATA_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const TASK_ID_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;

export function resolveDataDir({ env = process.env, homedir = os.homedir() } = {}) {
  const override = env.BUNNY_ACP_DATA_DIR;
  if (typeof override === "string" && override.trim() !== "") {
    return path.resolve(override);
  }
  return path.resolve(path.join(homedir, DEFAULT_DATA_DIR_NAME));
}

export function assertDataId(id, label = "id") {
  if (typeof id !== "string" || !DATA_ID_PATTERN.test(id) || id.includes("..")) {
    throw new TypeError(`${label} must match ${DATA_ID_PATTERN.source} and be safe as a file name`);
  }
  return id;
}

export function assertTaskFileId(taskId) {
  if (typeof taskId !== "string" || !TASK_ID_PATTERN.test(taskId)) {
    throw new TypeError(`task_id must match ${TASK_ID_PATTERN.source} to be safe as a task file name`);
  }
  return taskId;
}

export function getDataPaths(dataDir) {
  const root = path.resolve(dataDir);
  const tasksDir = path.join(root, "tasks");
  // Legacy path entries are kept for backward-compatible path layout checks only.
  // The v2 task store writes task history exclusively under tasksDir.
  const storeDir = path.join(root, "store");
  const eventsDir = path.join(storeDir, "events");
  const turnsDir = path.join(storeDir, "turns");
  const resultsDir = path.join(storeDir, "results");
  const logsDir = path.join(root, "logs");
  return Object.freeze({
    root,
    config: path.join(root, "config.json"),
    tasksDir,
    taskFile: (taskId) => path.join(tasksDir, `${assertTaskFileId(taskId)}.json`),
    storeDir,
    state: path.join(storeDir, "state.json"),
    eventsDir,
    turnsDir,
    resultsDir,
    logsDir,
    logFile: path.join(logsDir, "conductor.log"),
    ownerLock: path.join(root, ".owner.lock"),
    eventsFile: (taskId) => path.join(eventsDir, `${assertDataId(taskId, "task_id")}.jsonl`),
    turnRequestFile: (turnId) => path.join(turnsDir, `${assertDataId(turnId, "turn_id")}.request.json`),
    resultFile: (turnId) => path.join(resultsDir, `${assertDataId(turnId, "turn_id")}.json`)
  });
}
