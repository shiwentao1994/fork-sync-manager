import test from "node:test";
import assert from "node:assert/strict";
import { formatBeijingTime } from "../src/index.js";
import { beijingDateKey, isAfterDailyEnqueueTime, queueRetryDelaySeconds, SYNC_QUEUE_BATCH_SIZE, MANUAL_SYNC_BATCH_SIZE } from "../src/scheduling.js";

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

test("队列批次大小和有限重试退避固定", () => {
  assert.equal(SYNC_QUEUE_BATCH_SIZE, 4);
  assert.equal(MANUAL_SYNC_BATCH_SIZE, 4);
  assert.equal(queueRetryDelaySeconds(1), 300);
  assert.equal(queueRetryDelaySeconds(2), 900);
  assert.equal(queueRetryDelaySeconds(3), 1800);
  assert.equal(queueRetryDelaySeconds(4), 0);
});
