export const SYNC_QUEUE_BATCH_SIZE = 6;
export const MANUAL_SYNC_BATCH_SIZE = 4;
export const SYNC_QUEUE_LEASE_SECONDS = 180;
export const SYNC_QUEUE_RUN_LEASE_SECONDS = 300;
export const SYNC_QUEUE_BUSY_RETRY_SECONDS = 60;
export const SYNC_QUEUE_MAX_ATTEMPTS = 4;
export const GITHUB_WRITE_INTERVAL_SECONDS = 1;
export const GITHUB_WRITE_LOCK_LEASE_SECONDS = 20;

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

export function queueRetryDelaySeconds(attempts) {
  const delays = [60, 180, 600];
  const index = Math.floor(Number(attempts)) - 1;
  return index >= 0 && index < delays.length ? delays[index] : 0;
}

export function isAfterDailyEnqueueTime(scheduledTime) {
  const date = new Date(scheduledTime);
  if (!Number.isFinite(date.getTime())) return false;
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Shanghai",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const fields = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  const hour = Number(fields.hour);
  const minute = Number(fields.minute);
  return hour > 12 || (hour === 12 && minute >= 0);
}


export function nextBeijingNoonTimestamp(value = Date.now()) {
  const timestamp = value instanceof Date ? value.getTime() : Number(value);
  if (!Number.isFinite(timestamp)) {
    throw new TypeError("计算下次北京时间中午时需要有效的时间戳。");
  }
  const todayNoon = Date.parse(beijingDateKey(timestamp) + "T04:00:00.000Z");
  return todayNoon > timestamp ? todayNoon : todayNoon + 24 * 60 * 60 * 1000;
}
