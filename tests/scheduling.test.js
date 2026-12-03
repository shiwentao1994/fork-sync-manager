import test from "node:test";
import assert from "node:assert/strict";
import { formatBeijingTime } from "../src/index.js";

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
