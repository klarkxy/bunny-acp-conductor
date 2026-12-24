export const MAX_TIMEOUT_MS = 2147483647;
export const DEFAULT_ACP_IDLE_UNLOAD_MS = 0;
export const DEFAULT_MAX_IDLE_ACP_CONNECTIONS = 4;

export const EVENT_RETENTION_LIMITS = Object.freeze({
  max_event_bytes: Object.freeze({ min: 512, max: 16 * 1024 * 1024 }),
  max_events_per_task: Object.freeze({ min: 0, max: 1000000 })
});
