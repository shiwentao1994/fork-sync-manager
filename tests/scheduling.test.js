import test from "node:test";
import assert from "node:assert/strict";
import { formatBeijingTime } from "../src/index.js";
import {
  beijingDateKey,
  isAfterDailyEnqueueTime,
  nextBeijingNoonTimestamp,
  queueRetryDelaySeconds,
  GITHUB_WRITE_INTERVAL_SECONDS,
  GITHUB_WRITE_LOCK_LEASE_SECONDS,
  SYNC_QUEUE_BATCH_SIZE,
  SYNC_QUEUE_BUSY_RETRY_SECONDS,
  SYNC_QUEUE_MAX_ATTEMPTS,
  SYNC_QUEUE_RUN_LEASE_SECONDS,
  MANUAL_SYNC_BATCH_SIZE,
} from "../src/scheduling.js";

test("每日 04:00 UTC 定时事件对应北京时间中午 12:00", () => {
  assert.equal(
    formatBeijingTime(new Date("2026-12-03T04:00:00.000Z")),
    "2026-12-03 12:00:00（北京时间）",
  );
});

test("北京时间格式化不受 Worker 默认时区影响", () => {
  assert.equal(
    formatBeijingTime(new Date("2026-12-03T00:30:00.000Z")),
    "2026-12-03 08:30:00（北京时间）",
  );
});

test("北京时间日期键和中午入队时刻正确", () => {
  assert.equal(beijingDateKey(new Date("2026-12-03T04:00:00.000Z")), "2026-12-03");
  assert.equal(isAfterDailyEnqueueTime(Date.parse("2026-12-03T04:00:00.000Z")), true);
  assert.equal(isAfterDailyEnqueueTime(Date.parse("2026-12-03T04:05:00.000Z")), true);
  assert.equal(isAfterDailyEnqueueTime(Date.parse("2026-12-03T03:55:00.000Z")), false);
  assert.equal(isAfterDailyEnqueueTime(Date.parse("2026-12-03T16:00:00.000Z")), false);
  assert.equal(isAfterDailyEnqueueTime(Number.NaN), false);
});

test("队列批次、调度锁和有限重试退避固定", () => {
  assert.equal(SYNC_QUEUE_BATCH_SIZE, 6);
  assert.equal(MANUAL_SYNC_BATCH_SIZE, 4);
  assert.equal(SYNC_QUEUE_RUN_LEASE_SECONDS, 300);
  assert.equal(SYNC_QUEUE_BUSY_RETRY_SECONDS, 60);
  assert.equal(SYNC_QUEUE_MAX_ATTEMPTS, 4);
  assert.equal(GITHUB_WRITE_INTERVAL_SECONDS, 1);
  assert.equal(GITHUB_WRITE_LOCK_LEASE_SECONDS, 20);
  assert.equal(queueRetryDelaySeconds(1), 60);
  assert.equal(queueRetryDelaySeconds(2), 180);
  assert.equal(queueRetryDelaySeconds(3), 600);
  assert.equal(queueRetryDelaySeconds(4), 0);
});


test("次日北京时间中午时间戳会正确处理当天尚未到中午与已过中午两种情况", () => {
  assert.equal(
    nextBeijingNoonTimestamp(Date.parse("2026-12-03T03:59:00.000Z")),
    Date.parse("2026-12-03T04:00:00.000Z"),
  );
  assert.equal(
    nextBeijingNoonTimestamp(Date.parse("2026-12-03T04:00:00.000Z")),
    Date.parse("2026-12-04T04:00:00.000Z"),
  );
  assert.equal(
    nextBeijingNoonTimestamp(Date.parse("2026-12-03T16:00:00.000Z")),
    Date.parse("2026-12-04T04:00:00.000Z"),
  );
});
