import os from "node:os";
import path from "node:path";

export const DEFAULT_DATA_DIR_NAME = ".bunny-acp-conductor";
export const TASK_ID_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;

export function resolveDataDir({ env = process.env, homedir = os.homedir() } = {}) {
  const override = env.BUNNY_ACP_DATA_DIR;
  if (typeof override === "string" && override.trim() !== "") {
    return path.resolve(override);
  }
  return path.resolve(path.join(homedir, DEFAULT_DATA_DIR_NAME));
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
  const logsDir = path.join(root, "logs");
  return Object.freeze({
    root,
    config: path.join(root, "config.json"),
    customAgents: path.join(root, "custom-agents.json"),
    discoveryCache: path.join(root, "discovery-cache.json"),
    tasksDir,
    taskFile: (taskId) => path.join(tasksDir, `${assertTaskFileId(taskId)}.json`),
    logsDir,
    logFile: path.join(logsDir, "conductor.log")
  });
}
