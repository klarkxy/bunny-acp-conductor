export const MAX_TIMEOUT_MS = 2147483647;

export const EVENT_RETENTION_LIMITS = Object.freeze({
  max_event_bytes: Object.freeze({ min: 512, max: 16 * 1024 * 1024 }),
  max_events_per_task: Object.freeze({ min: 0, max: 1000000 })
});
