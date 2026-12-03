export const SYNC_QUEUE_BATCH_SIZE = 4;
export const SYNC_QUEUE_LEASE_SECONDS = 180;
export const SYNC_QUEUE_BUSY_RETRY_SECONDS = 300;
export const SYNC_QUEUE_MAX_ATTEMPTS = 4;

export function beijingDateKey(value = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(value));
  const fields = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return fields.year + "-" + fields.month + "-" + fields.day;
}

export function isDailyEnqueueTime(scheduledTime) {
  const date = new Date(scheduledTime);
  return Number.isFinite(date.getTime())
    && date.getUTCHours() === 4
    && date.getUTCMinutes() === 0;
}

export function queueRetryDelaySeconds(attempts) {
  const delays = [300, 900, 1800];
  const index = Math.floor(Number(attempts)) - 1;
  return index >= 0 && index < delays.length ? delays[index] : 0;
}
