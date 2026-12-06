import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker, { ForkSyncScheduler } from "../src/index.js";
import { createSessionCookie } from "../src/security.js";
import { DurableObject as TestDurableObject } from "./cloudflare-workers-test-shim.js";

const migrationFiles = ["0001_initial_schema.sql"];

function createAlarmContext() {
  const storage = {
    alarm: null,
    async getAlarm() { return this.alarm; },
    async setAlarm(timestamp) { this.alarm = timestamp instanceof Date ? timestamp.getTime() : Number(timestamp); },
  };
  return { storage };
}

function createD1() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  for (const file of migrationFiles) {
    sqlite.exec(readFileSync(new URL("../migrations/" + file, import.meta.url), "utf8"));
  }
  return {
    sqlite,
    prepare(sql) {
      let params = [];
      return {
        bind(...values) { params = values; return this; },
        first() { return sqlite.prepare(sql).get(...params) ?? null; },
        all() { return { results: sqlite.prepare(sql).all(...params) }; },
        run() {
          const result = sqlite.prepare(sql).run(...params);
          return { meta: { changes: Number(result.changes) } };
        },
      };
    },
  };
}

test("Worker Cron 每轮最多顺序处理 6 个队列任务，剩余任务留待后续调度", async () => {
  const DB = createD1();
  DB.sqlite.prepare(
    "INSERT INTO users (github_user_id, login, last_login_at) VALUES (?, ?, ?)",
  ).run(101, "queue-test", "2026-12-03T00:00:00.000Z");
  DB.sqlite.prepare(
    "INSERT INTO installations (installation_id, account_login, account_type, github_user_id) VALUES (?, ?, ?, ?)",
  ).run(-1, "queue-test", "User", 101);

  const insertRepo = DB.sqlite.prepare(
    "INSERT INTO tracked_repositories (installation_id, github_repo_id, owner_login, repo_name, full_name, " +
    "upstream_owner, upstream_repo, branch, upstream_branch, auto_sync) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  for (let i = 1; i <= 10; i++) {
    insertRepo.run(-1, 9000 + i, "queue-test", "fork-" + i, "queue-test/fork-" + i,
      "upstream", "project-" + i, "main", "main", 1);
  }
  insertRepo.run(-1, 9999, "queue-test", "paused", "queue-test/paused",
    "upstream", "paused", "main", "main", 0);

  const originalFetch = globalThis.fetch;
  let compareCalls = 0;
  globalThis.fetch = async (_url, init) => {
    compareCalls++;
    assert.equal(init.method || "GET", "GET");
    return new Response(JSON.stringify({ ahead_by: 0, behind_by: 0 }), { status: 200 });
  };

  try {
    const tasks = [];
    await worker.scheduled(
      { scheduledTime: Date.parse("2026-12-03T04:00:00.000Z") },
      { DB, GITHUB_TOKEN: "test-token" },
      { waitUntil(promise) { tasks.push(promise); } },
    );
    await Promise.all(tasks);

    assert.equal(compareCalls, 6);
    assert.equal(DB.sqlite.prepare("SELECT COUNT(*) AS count FROM sync_queue").get().count, 10);
    assert.equal(DB.sqlite.prepare("SELECT COUNT(*) AS count FROM sync_queue WHERE status = 'completed'").get().count, 6);
    assert.equal(DB.sqlite.prepare("SELECT COUNT(*) AS count FROM sync_queue WHERE status = 'pending'").get().count, 4);
    assert.equal(DB.sqlite.prepare("SELECT COUNT(*) AS count FROM sync_queue WHERE repository_id = (SELECT id FROM tracked_repositories WHERE repo_name = 'paused')").get().count, 0);
    assert.equal(DB.sqlite.prepare("SELECT COUNT(*) AS count FROM sync_logs WHERE status = 'up_to_date'").get().count, 6);
    const processorLock = DB.sqlite.prepare(
      "SELECT locked_until, lock_token FROM scheduler_locks WHERE lock_name = 'sync_queue'",
    ).get();
    assert.equal(processorLock.locked_until, null);
    assert.equal(processorLock.lock_token, null);
    assert.deepEqual(DB.sqlite.prepare("PRAGMA foreign_key_check").all(), []);
    assert.equal(
      DB.sqlite.prepare("SELECT state_value FROM scheduler_state WHERE state_key = 'daily_enqueue_date'").get().state_value,
      "2026-12-03",
    );
  } finally {
    globalThis.fetch = originalFetch;
    DB.sqlite.close();
  }
});



test("Worker Cron 遇到可恢复的 GitHub 5xx 时保留任务并按 1 分钟退避", async () => {
  const DB = createD1();
  DB.sqlite.prepare(
    "INSERT INTO users (github_user_id, login, last_login_at) VALUES (?, ?, ?)",
  ).run(505, "retry-test", "2026-12-03T00:00:00.000Z");
  DB.sqlite.prepare(
    "INSERT INTO installations (installation_id, account_login, account_type, github_user_id) VALUES (?, ?, ?, ?)",
  ).run(-1, "retry-test", "User", 505);
  DB.sqlite.prepare(
    "INSERT INTO tracked_repositories (installation_id, github_repo_id, owner_login, repo_name, full_name, " +
    "upstream_owner, upstream_repo, branch, upstream_branch, auto_sync) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)",
  ).run(-1, 9501, "retry-test", "fork", "retry-test/fork", "upstream", "project", "main", "main");

  const OriginalDate = globalThis.Date;
  const fixedNow = Date.parse("2026-12-03T04:00:00.000Z");
  globalThis.Date = class extends OriginalDate {
    constructor(...args) { super(...(args.length ? args : [fixedNow])); }
    static now() { return fixedNow; }
  };
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response(JSON.stringify({ message: "temporary server error" }), { status: 503 });
  };

  try {
    const tasks = [];
    await worker.scheduled(
      { scheduledTime: fixedNow },
      { DB, GITHUB_TOKEN: "test-token" },
      { waitUntil(promise) { tasks.push(promise); } },
    );
    await Promise.all(tasks);
    const job = DB.sqlite.prepare(
      "SELECT status, attempts, available_at, result_status FROM sync_queue",
    ).get();
    assert.equal(calls, 2);
    assert.equal(job.status, "pending");
    assert.equal(job.attempts, 1);
    assert.equal(job.result_status, "error");
    assert.equal(job.available_at, Math.floor(fixedNow / 1000) + 60);
  } finally {
    globalThis.Date = OriginalDate;
    globalThis.fetch = originalFetch;
    DB.sqlite.close();
  }
});

test("Worker Cron 在上一轮仍持有 D1 调度锁时不会并发处理队列", async () => {
  const DB = createD1();
  DB.sqlite.prepare(
    "INSERT INTO users (github_user_id, login, last_login_at) VALUES (?, ?, ?)",
  ).run(303, "lock-test", "2026-12-03T00:00:00.000Z");
  DB.sqlite.prepare(
    "INSERT INTO installations (installation_id, account_login, account_type, github_user_id) VALUES (?, ?, ?, ?)",
  ).run(-1, "lock-test", "User", 303);
  const inserted = DB.sqlite.prepare(
    "INSERT INTO tracked_repositories (installation_id, github_repo_id, owner_login, repo_name, full_name, " +
    "upstream_owner, upstream_repo, branch, upstream_branch, auto_sync) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(-1, 9301, "lock-test", "fork", "lock-test/fork", "upstream", "project", "main", "main", 1);
  DB.sqlite.prepare(
    "INSERT INTO sync_queue (repository_id, schedule_date, status, attempts, available_at) VALUES (?, ?, 'pending', 0, ?)",
  ).run(Number(inserted.lastInsertRowid), "2026-12-03", Math.floor(Date.now() / 1000) - 1);
  DB.sqlite.prepare(
    "INSERT INTO scheduler_locks (lock_name, locked_until, lock_token) VALUES ('sync_queue', ?, 'another-run')",
  ).run(Math.floor(Date.now() / 1000) + 120);

  let compareCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    compareCalls++;
    return new Response(JSON.stringify({ ahead_by: 0, behind_by: 0 }), { status: 200 });
  };

  try {
    const tasks = [];
    await worker.scheduled(
      { scheduledTime: Date.parse("2026-12-03T04:05:00.000Z") },
      { DB, GITHUB_TOKEN: "test-token" },
      { waitUntil(promise) { tasks.push(promise); } },
    );
    await Promise.all(tasks);
    assert.equal(compareCalls, 0);
    assert.equal(
      DB.sqlite.prepare("SELECT status FROM sync_queue").get().status,
      "pending",
    );
    assert.equal(
      DB.sqlite.prepare("SELECT lock_token FROM scheduler_locks WHERE lock_name = 'sync_queue'").get().lock_token,
      "another-run",
    );
  } finally {
    globalThis.fetch = originalFetch;
    DB.sqlite.close();
  }
});


test("北京时间中午之后开启自动同步会立即加入当天队列", async () => {
  const DB = createD1();
  DB.sqlite.prepare(
    "INSERT INTO users (github_user_id, login, last_login_at) VALUES (?, ?, ?)",
  ).run(404, "late-enable", "2026-12-03T00:00:00.000Z");
  DB.sqlite.prepare(
    "INSERT INTO installations (installation_id, account_login, account_type, github_user_id) VALUES (?, ?, ?, ?)",
  ).run(-1, "late-enable", "User", 404);
  const inserted = DB.sqlite.prepare(
    "INSERT INTO tracked_repositories (installation_id, github_repo_id, owner_login, repo_name, full_name, " +
    "upstream_owner, upstream_repo, branch, upstream_branch, auto_sync) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)",
  ).run(-1, 9401, "late-enable", "fork", "late-enable/fork", "upstream", "project", "main", "main");
  const repoId = Number(inserted.lastInsertRowid);

  const OriginalDate = globalThis.Date;
  const fixedNow = Date.parse("2026-12-03T04:10:00.000Z");
  globalThis.Date = class extends OriginalDate {
    constructor(...args) { super(...(args.length ? args : [fixedNow])); }
    static now() { return fixedNow; }
  };
  try {
    const cookie = await createSessionCookie(
      { id: 404, login: "late-enable" },
      "s".repeat(48),
      "https://example.workers.dev/",
    );
    const request = new Request("https://example.workers.dev/api/repos/" + repoId, {
      method: "PATCH",
      headers: {
        Origin: "https://example.workers.dev",
        Cookie: cookie.split(";")[0],
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ auto_sync: true }),
    });
    const response = await worker.fetch(request, {
      DB,
      GITHUB_TOKEN: "test-token",
      SESSION_SECRET: "s".repeat(48),
    });
    assert.equal(response.status, 200);
    const job = DB.sqlite.prepare(
      "SELECT schedule_date, status FROM sync_queue WHERE repository_id = ?",
    ).get(repoId);
    assert.equal(job.schedule_date, "2026-12-03");
    assert.equal(job.status, "pending");
  } finally {
    globalThis.Date = OriginalDate;
    DB.sqlite.close();
  }
});


test("不同仓库的并发手动同步会通过 D1 全局时隙错开 GitHub 写请求", async () => {
  const DB = createD1();
  DB.sqlite.prepare(
    "INSERT INTO users (github_user_id, login, last_login_at) VALUES (?, ?, ?)",
  ).run(606, "write-gate", "2026-12-03T00:00:00.000Z");
  DB.sqlite.prepare(
    "INSERT INTO installations (installation_id, account_login, account_type, github_user_id) VALUES (?, ?, ?, ?)",
  ).run(-1, "write-gate", "User", 606);
  const insertRepo = DB.sqlite.prepare(
    "INSERT INTO tracked_repositories (installation_id, github_repo_id, owner_login, repo_name, full_name, " +
    "upstream_owner, upstream_repo, branch, upstream_branch, auto_sync) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)",
  );
  const repoIds = [
    Number(insertRepo.run(-1, 9601, "write-gate", "fork-one", "write-gate/fork-one",
      "upstream", "project-one", "main", "main").lastInsertRowid),
    Number(insertRepo.run(-1, 9602, "write-gate", "fork-two", "write-gate/fork-two",
      "upstream", "project-two", "main", "main").lastInsertRowid),
  ];

  const secret = "w".repeat(48);
  const cookie = await createSessionCookie(
    { id: 606, login: "write-gate" },
    secret,
    "https://example.workers.dev/",
  );
  const makeRequest = (id) => new Request("https://example.workers.dev/api/repos/" + id + "/sync", {
    method: "POST",
    headers: {
      Origin: "https://example.workers.dev",
      Cookie: cookie.split(";")[0],
    },
  });
  const env = { DB, GITHUB_TOKEN: "test-token", SESSION_SECRET: secret };
  const originalFetch = globalThis.fetch;
  const writeTimes = [];
  globalThis.fetch = async (_url, init) => {
    if (init.method === "POST") {
      writeTimes.push(performance.now());
      return new Response(JSON.stringify({ message: "fast-forwarded" }), { status: 200 });
    }
    return new Response(JSON.stringify({ ahead_by: 0, behind_by: 1 }), { status: 200 });
  };

  try {
    const results = await Promise.all(repoIds.map((id) => worker.fetch(makeRequest(id), env)));
    assert.deepEqual(results.map((response) => response.status), [200, 200]);
    assert.equal(writeTimes.length, 2);
    assert.ok(writeTimes[1] - writeTimes[0] >= 900,
      "两个独立同步入口的 GitHub 写请求间隔应接近或超过 1 秒");
  } finally {
    globalThis.fetch = originalFetch;
    DB.sqlite.close();
  }
});

test("Worker API 不接受使用弱 SESSION_SECRET 签名的会话", async () => {
  const response = await worker.fetch(
    new Request("https://example.workers.dev/api/me"),
    { SESSION_SECRET: "too-short" },
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { user: null, installation: null });
});

test("Worker 登录接口连续失败 5 次后锁定客户端", async () => {
  const DB = createD1();
  const env = {
    DB,
    GITHUB_TOKEN: "test-token",
    ADMIN_PASSWORD: "correct-password",
    SESSION_SECRET: "s".repeat(48),
  };
  const makeRequest = () => new Request("https://example.workers.dev/auth/login", {
    method: "POST",
    headers: {
      Origin: "https://example.workers.dev",
      "Content-Type": "application/json",
      "CF-Connecting-IP": "198.51.100.20",
    },
    body: JSON.stringify({ password: "incorrect-password" }),
  });

  try {
    for (let i = 0; i < 4; i++) {
      const response = await worker.fetch(makeRequest(), env);
      assert.equal(response.status, 401);
    }
    const fifth = await worker.fetch(makeRequest(), env);
    assert.equal(fifth.status, 429);
    const sixth = await worker.fetch(makeRequest(), env);
    assert.equal(sixth.status, 429);
    assert.equal(DB.sqlite.prepare("SELECT attempts FROM login_attempts").get().attempts, 5);
  } finally {
    DB.sqlite.close();
  }
});

test("Worker 登录接口串行化同一 IP 的并发密码验证", async () => {
  const DB = createD1();
  const env = {
    DB,
    GITHUB_TOKEN: "test-token",
    ADMIN_PASSWORD: "correct-password",
    SESSION_SECRET: "s".repeat(48),
  };
  let signalStarted;
  let releaseGitHub;
  const started = new Promise((resolve) => { signalStarted = resolve; });
  const waiting = new Promise((resolve) => { releaseGitHub = resolve; });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    signalStarted();
    await waiting;
    return new Response(JSON.stringify({ id: 202, login: "queue-test", avatar_url: null }), { status: 200 });
  };
  const makeRequest = () => new Request("https://example.workers.dev/auth/login", {
    method: "POST",
    headers: {
      Origin: "https://example.workers.dev",
      "Content-Type": "application/json",
      "CF-Connecting-IP": "198.51.100.21",
    },
    body: JSON.stringify({ password: "correct-password" }),
  });

  try {
    const firstPromise = worker.fetch(makeRequest(), env);
    await started;
    const second = await worker.fetch(makeRequest(), env);
    assert.equal(second.status, 409);
    releaseGitHub();
    const first = await firstPromise;
    assert.equal(first.status, 200);
    assert.equal(DB.sqlite.prepare("SELECT COUNT(*) AS count FROM login_attempt_locks").get().count, 0);
  } finally {
    releaseGitHub();
    globalThis.fetch = originalFetch;
    DB.sqlite.close();
  }
});


test("Durable Object 首次初始化会设置下一个北京时间中午闹钟，并且不会覆盖已有闹钟", async () => {
  const OriginalDate = globalThis.Date;
  const fixedNow = Date.parse("2026-12-03T03:30:00.000Z");
  globalThis.Date = class extends OriginalDate {
    constructor(...args) { super(...(args.length ? args : [fixedNow])); }
    static now() { return fixedNow; }
  };
  const DB = createD1();
  const ctx = createAlarmContext();
  const scheduler = new ForkSyncScheduler(ctx, { DB });
  try {
    const first = await scheduler.ensureScheduled();
    assert.equal(first.scheduledAt, Date.parse("2026-12-03T04:00:00.000Z"));
    const second = await scheduler.ensureScheduled();
    assert.equal(second.scheduledAt, first.scheduledAt);
    assert.equal(ctx.storage.alarm, first.scheduledAt);
  } finally {
    globalThis.Date = OriginalDate;
    DB.sqlite.close();
  }
});

test("Durable Object 中午之后首次初始化会尽快执行当天入队，并在队列完成后预约次日中午", async () => {
  const OriginalDate = globalThis.Date;
  const fixedNow = Date.parse("2026-12-03T04:10:00.000Z");
  globalThis.Date = class extends OriginalDate {
    constructor(...args) { super(...(args.length ? args : [fixedNow])); }
    static now() { return fixedNow; }
  };
  const DB = createD1();
  const ctx = createAlarmContext();
  const scheduler = new ForkSyncScheduler(ctx, { DB, GITHUB_TOKEN: "test-token" });
  try {
    await scheduler.ensureScheduled();
    assert.equal(ctx.storage.alarm, fixedNow + 1000);
    // Cloudflare consumes the fired alarm before invoking alarm().
    ctx.storage.alarm = null;
    await scheduler.alarm();
    assert.equal(
      DB.sqlite.prepare("SELECT state_value FROM scheduler_state WHERE state_key = 'daily_enqueue_date'").get().state_value,
      "2026-12-03",
    );
    assert.equal(ctx.storage.alarm, Date.parse("2026-12-04T04:00:00.000Z"));
  } finally {
    globalThis.Date = OriginalDate;
    DB.sqlite.close();
  }
});

test("Durable Object 有超过 6 个任务时会按需安排下一次闹钟，而不是每分钟空轮询", async () => {
  const OriginalDate = globalThis.Date;
  const fixedNow = Date.parse("2026-12-03T04:00:00.000Z");
  globalThis.Date = class extends OriginalDate {
    constructor(...args) { super(...(args.length ? args : [fixedNow])); }
    static now() { return fixedNow; }
  };
  const DB = createD1();
  DB.sqlite.prepare(
    "INSERT INTO users (github_user_id, login, last_login_at) VALUES (?, ?, ?)",
  ).run(707, "alarm-batch", "2026-12-03T00:00:00.000Z");
  DB.sqlite.prepare(
    "INSERT INTO installations (installation_id, account_login, account_type, github_user_id) VALUES (?, ?, ?, ?)",
  ).run(-1, "alarm-batch", "User", 707);
  const insertRepo = DB.sqlite.prepare(
    "INSERT INTO tracked_repositories (installation_id, github_repo_id, owner_login, repo_name, full_name, " +
    "upstream_owner, upstream_repo, branch, upstream_branch, auto_sync) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)",
  );
  for (let i = 1; i <= 7; i++) {
    insertRepo.run(-1, 9700 + i, "alarm-batch", "fork-" + i, "alarm-batch/fork-" + i,
      "upstream", "project-" + i, "main", "main");
  }

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ ahead_by: 0, behind_by: 0 }), { status: 200 });
  const scheduler = new ForkSyncScheduler(createAlarmContext(), { DB, GITHUB_TOKEN: "test-token" });
  const ctx = scheduler.ctx;
  try {
    await scheduler.alarm();
    assert.equal(DB.sqlite.prepare("SELECT COUNT(*) AS count FROM sync_queue WHERE status = 'completed'").get().count, 6);
    assert.equal(DB.sqlite.prepare("SELECT COUNT(*) AS count FROM sync_queue WHERE status = 'pending'").get().count, 1);
    assert.equal(ctx.storage.alarm, fixedNow + 60 * 1000);
  } finally {
    globalThis.Date = OriginalDate;
    globalThis.fetch = originalFetch;
    DB.sqlite.close();
  }
});

test("Durable Object wake 会把较晚的每日闹钟提前到队列唤醒时间", async () => {
  const OriginalDate = globalThis.Date;
  const fixedNow = Date.parse("2026-12-03T03:00:00.000Z");
  globalThis.Date = class extends OriginalDate {
    constructor(...args) { super(...(args.length ? args : [fixedNow])); }
    static now() { return fixedNow; }
  };
  const DB = createD1();
  const ctx = createAlarmContext();
  ctx.storage.alarm = Date.parse("2026-12-03T04:00:00.000Z");
  const scheduler = new ForkSyncScheduler(ctx, { DB });
  try {
    const result = await scheduler.wake();
    assert.equal(ctx.storage.alarm, fixedNow + 1000);
    assert.equal(result.scheduledAt, fixedNow + 1000);
  } finally {
    globalThis.Date = OriginalDate;
    DB.sqlite.close();
  }
});


test("Durable Object 处理队列时保留并发请求提前设置的闹钟", async () => {
  const OriginalDate = globalThis.Date;
  const fixedNow = Date.parse("2026-12-03T03:30:00.000Z");
  globalThis.Date = class extends OriginalDate {
    constructor(...args) { super(...(args.length ? args : [fixedNow])); }
    static now() { return fixedNow; }
  };
  const DB = createD1();
  const ctx = createAlarmContext();
  const requestedAlarm = fixedNow + 5000;
  ctx.storage.alarm = requestedAlarm;
  const scheduler = new ForkSyncScheduler(ctx, { DB });
  try {
    await scheduler.alarm();
    assert.equal(ctx.storage.alarm, requestedAlarm);
  } finally {
    globalThis.Date = OriginalDate;
    DB.sqlite.close();
  }
});

test("Durable Object 处理队列异常时会安排一分钟后重试", async () => {
  const OriginalDate = globalThis.Date;
  const fixedNow = Date.parse("2026-12-03T03:30:00.000Z");
  globalThis.Date = class extends OriginalDate {
    constructor(...args) { super(...(args.length ? args : [fixedNow])); }
    static now() { return fixedNow; }
  };
  const ctx = createAlarmContext();
  const scheduler = new ForkSyncScheduler(ctx, { DB: null });
  try {
    await scheduler.alarm({ retryCount: 6 });
    assert.equal(ctx.storage.alarm, fixedNow + 60 * 1000);
  } finally {
    globalThis.Date = OriginalDate;
  }
});


test("ForkSyncScheduler extends the Cloudflare DurableObject base required for RPC", () => {
  const DB = createD1();
  const ctx = createAlarmContext();
  try {
    const scheduler = new ForkSyncScheduler(ctx, { DB });
    assert.ok(scheduler instanceof TestDurableObject);
    assert.equal(scheduler.ctx, ctx);
    assert.equal(scheduler.env.DB, DB);
  } finally {
    DB.sqlite.close();
  }
});


test("Durable Object Alarm 同步成功后可以发送 Server酱³ 通知", async () => {
  const OriginalDate = globalThis.Date;
  const fixedNow = Date.parse("2026-12-03T04:00:00.000Z");
  globalThis.Date = class extends OriginalDate {
    constructor(...args) { super(...(args.length ? args : [fixedNow])); }
    static now() { return fixedNow; }
  };

  const DB = createD1();
  DB.sqlite.prepare(
    "INSERT INTO users (github_user_id, login, last_login_at) VALUES (?, ?, ?)",
  ).run(808, "alarm-notify", "2026-12-03T00:00:00.000Z");
  DB.sqlite.prepare(
    "INSERT INTO installations (installation_id, account_login, account_type, github_user_id) VALUES (?, ?, ?, ?)",
  ).run(-1, "alarm-notify", "User", 808);
  DB.sqlite.prepare(
    "INSERT INTO tracked_repositories (installation_id, github_repo_id, owner_login, repo_name, full_name, " +
    "upstream_owner, upstream_repo, branch, upstream_branch, auto_sync) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)",
  ).run(-1, 9801, "alarm-notify", "CloudSSH", "alarm-notify/CloudSSH",
    "upstream", "CloudSSH", "main", "main");

  const originalFetch = globalThis.fetch;
  const originalAbortSignalTimeout = Object.getOwnPropertyDescriptor(AbortSignal, "timeout");
  let compareCalls = 0;
  let mergeCalls = 0;
  let notificationCalls = 0;
  const notificationPayloads = [];

  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.includes("api.github.com") && target.includes("/compare/")) {
      compareCalls++;
      return new Response(JSON.stringify({ ahead_by: 0, behind_by: 1 }), { status: 200 });
    }
    if (target.includes("api.github.com") && target.includes("/merge-upstream")) {
      mergeCalls++;
      // The GitHub calls for this Alarm have completed. Simulate the runtime
      // constraint reported for the notification call only.
      Object.defineProperty(AbortSignal, "timeout", {
        configurable: true,
        writable: true,
        value() { throw new Error("AbortSignal.timeout requires an active Request context"); },
      });
      return new Response(JSON.stringify({ message: "fast-forwarded" }), { status: 200 });
    }
    if (target.includes(".push.ft07.com/send/")) {
      notificationCalls++;
      notificationPayloads.push(JSON.parse(init.body));
      assert.equal(init.method, "POST");
      assert.equal(init.signal instanceof AbortSignal, true);
      return new Response(JSON.stringify({ code: 0, message: "ok" }), { status: 200 });
    }
    throw new Error("Unexpected test fetch URL: " + target);
  };

  const scheduler = new ForkSyncScheduler(createAlarmContext(), {
    DB,
    GITHUB_TOKEN: "test-token",
    SC3_SENDKEY: "sctp123tSomeToken",
  });

  try {
    await scheduler.alarm();

    assert.equal(compareCalls, 1);
    assert.equal(mergeCalls, 1);
    assert.equal(notificationCalls, 2);
    const repositoryNotification = notificationPayloads.find((item) => item.title.includes("alarm-notify/CloudSSH"));
    const dailySummary = notificationPayloads.find((item) => item.title.includes("自动同步日报"));
    assert.ok(repositoryNotification);
    assert.match(repositoryNotification.desp, /自动定时任务/);
    assert.ok(dailySummary);
    assert.match(dailySummary.desp, /检查仓库：\*\* 1/);
    assert.match(dailySummary.desp, /同步成功：\*\* 1/);
    assert.equal(
      DB.sqlite.prepare("SELECT result_status FROM sync_queue").get().result_status,
      "success",
    );
    assert.equal(
      DB.sqlite.prepare("SELECT status FROM sync_logs ORDER BY id DESC LIMIT 1").get().status,
      "success",
    );
  } finally {
    globalThis.Date = OriginalDate;
    globalThis.fetch = originalFetch;
    if (originalAbortSignalTimeout) {
      Object.defineProperty(AbortSignal, "timeout", originalAbortSignalTimeout);
    } else {
      delete AbortSignal.timeout;
    }
    DB.sqlite.close();
  }
});


test("每日自动同步日报会等待所有批次完成，并在全部仓库已是最新时只推送一次", async () => {
  const OriginalDate = globalThis.Date;
  let nowMs = Date.parse("2026-12-03T04:00:00.000Z");
  globalThis.Date = class extends OriginalDate {
    constructor(...args) { super(...(args.length ? args : [nowMs])); }
    static now() { return nowMs; }
  };

  const DB = createD1();
  DB.sqlite.prepare(
    "INSERT INTO users (github_user_id, login, last_login_at) VALUES (?, ?, ?)",
  ).run(909, "daily-digest", "2026-12-03T00:00:00.000Z");
  DB.sqlite.prepare(
    "INSERT INTO installations (installation_id, account_login, account_type, github_user_id) VALUES (?, ?, ?, ?)",
  ).run(-1, "daily-digest", "User", 909);
  const insertRepo = DB.sqlite.prepare(
    "INSERT INTO tracked_repositories (installation_id, github_repo_id, owner_login, repo_name, full_name, " +
    "upstream_owner, upstream_repo, branch, upstream_branch, auto_sync) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)",
  );
  for (let i = 1; i <= 7; i++) {
    insertRepo.run(-1, 9900 + i, "daily-digest", "fork-" + i, "daily-digest/fork-" + i,
      "upstream", "project-" + i, "main", "main");
  }

  const originalFetch = globalThis.fetch;
  const pushes = [];
  let compareCalls = 0;
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.includes("api.github.com") && target.includes("/compare/")) {
      compareCalls++;
      return new Response(JSON.stringify({ ahead_by: 0, behind_by: 0 }), { status: 200 });
    }
    if (target.includes(".push.ft07.com/send/")) {
      pushes.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ code: 0, message: "ok" }), { status: 200 });
    }
    throw new Error("Unexpected test fetch URL: " + target);
  };

  const scheduler = new ForkSyncScheduler(createAlarmContext(), {
    DB,
    GITHUB_TOKEN: "test-token",
    SC3_SENDKEY: "sctp123tSomeToken",
  });

  try {
    await scheduler.alarm();
    assert.equal(compareCalls, 6);
    assert.equal(pushes.filter((item) => item.title.includes("自动同步日报")).length, 0);

    nowMs += 60 * 1000;
    await scheduler.alarm();
    assert.equal(compareCalls, 7);

    const summaries = pushes.filter((item) => item.title.includes("自动同步日报"));
    assert.equal(summaries.length, 1);
    assert.match(summaries[0].title, /2026-12-03/);
    assert.match(summaries[0].desp, /检查仓库：\*\* 7/);
    assert.match(summaries[0].desp, /同步成功：\*\* 0/);
    assert.match(summaries[0].desp, /已经是最新：\*\* 7/);
    assert.match(summaries[0].desp, /所有仓库均已是最新/);

    nowMs += 60 * 1000;
    await scheduler.alarm();
    assert.equal(pushes.filter((item) => item.title.includes("自动同步日报")).length, 1);
    assert.ok(
      DB.sqlite.prepare("SELECT state_value FROM scheduler_state WHERE state_key = ?")
        .get("daily_summary_sent_2026-12-03").state_value,
    );
  } finally {
    globalThis.Date = OriginalDate;
    globalThis.fetch = originalFetch;
    DB.sqlite.close();
  }
});

test("没有开启自动同步的仓库时仍会发送零仓库日报", async () => {
  const OriginalDate = globalThis.Date;
  const fixedNow = Date.parse("2026-12-03T04:00:00.000Z");
  globalThis.Date = class extends OriginalDate {
    constructor(...args) { super(...(args.length ? args : [fixedNow])); }
    static now() { return fixedNow; }
  };

  const DB = createD1();
  const originalFetch = globalThis.fetch;
  const pushes = [];
  globalThis.fetch = async (url, init = {}) => {
    assert.ok(String(url).includes(".push.ft07.com/send/"));
    pushes.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ code: 0, message: "ok" }), { status: 200 });
  };

  const scheduler = new ForkSyncScheduler(createAlarmContext(), {
    DB,
    SC3_SENDKEY: "sctp123tSomeToken",
  });

  try {
    await scheduler.alarm();
    assert.equal(pushes.length, 1);
    assert.match(pushes[0].title, /自动同步日报/);
    assert.match(pushes[0].desp, /检查仓库：\*\* 0/);
    assert.match(pushes[0].desp, /今天没有开启自动同步的仓库/);
    assert.equal(
      DB.sqlite.prepare("SELECT state_value FROM scheduler_state WHERE state_key = ?")
        .get("daily_summary_sent_2026-12-03").state_value !== null,
      true,
    );
  } finally {
    globalThis.Date = OriginalDate;
    globalThis.fetch = originalFetch;
    DB.sqlite.close();
  }
});

test("日报推送失败后会记录重试时间，并在后续 Alarm 成功补发", async () => {
  const OriginalDate = globalThis.Date;
  let nowMs = Date.parse("2026-12-03T04:00:00.000Z");
  globalThis.Date = class extends OriginalDate {
    constructor(...args) { super(...(args.length ? args : [nowMs])); }
    static now() { return nowMs; }
  };

  const DB = createD1();
  const originalFetch = globalThis.fetch;
  let pushAttempts = 0;
  globalThis.fetch = async (url) => {
    assert.ok(String(url).includes(".push.ft07.com/send/"));
    pushAttempts++;
    if (pushAttempts === 1) throw new TypeError("simulated ServerChan outage");
    return new Response(JSON.stringify({ code: 0, message: "ok" }), { status: 200 });
  };

  const scheduler = new ForkSyncScheduler(createAlarmContext(), {
    DB,
    SC3_SENDKEY: "sctp123tSomeToken",
  });

  try {
    await scheduler.alarm();
    assert.equal(pushAttempts, 1);
    assert.equal(
      DB.sqlite.prepare("SELECT state_value FROM scheduler_state WHERE state_key = ?")
        .get("daily_summary_sent_2026-12-03")?.state_value ?? null,
      null,
    );
    const retry = DB.sqlite.prepare("SELECT state_value FROM scheduler_state WHERE state_key = ?")
      .get("daily_summary_retry_2026-12-03");
    assert.match(retry.state_value, /^1:/);
    assert.equal(scheduler.ctx.storage.alarm, nowMs + 60 * 1000);

    nowMs += 60 * 1000;
    await scheduler.alarm();
    assert.equal(pushAttempts, 2);
    assert.ok(
      DB.sqlite.prepare("SELECT state_value FROM scheduler_state WHERE state_key = ?")
        .get("daily_summary_sent_2026-12-03").state_value,
    );
    assert.equal(
      DB.sqlite.prepare("SELECT state_value FROM scheduler_state WHERE state_key = ?")
        .get("daily_summary_retry_2026-12-03")?.state_value ?? null,
      null,
    );
  } finally {
    globalThis.Date = OriginalDate;
    globalThis.fetch = originalFetch;
    DB.sqlite.close();
  }
});


test("日报发送后当天新增自动同步任务时会等待任务完成并发送更新版日报", async () => {
  const OriginalDate = globalThis.Date;
  let nowMs = Date.parse("2026-12-03T04:00:00.000Z");
  globalThis.Date = class extends OriginalDate {
    constructor(...args) { super(...(args.length ? args : [nowMs])); }
    static now() { return nowMs; }
  };

  const DB = createD1();
  const originalFetch = globalThis.fetch;
  const pushes = [];
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.includes("api.github.com") && target.includes("/compare/")) {
      return new Response(JSON.stringify({ ahead_by: 0, behind_by: 0 }), { status: 200 });
    }
    if (target.includes(".push.ft07.com/send/")) {
      pushes.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ code: 0, message: "ok" }), { status: 200 });
    }
    throw new Error("Unexpected test fetch URL: " + target);
  };
  const scheduler = new ForkSyncScheduler(createAlarmContext(), {
    DB,
    GITHUB_TOKEN: "test-token",
    SC3_SENDKEY: "sctp123tSomeToken",
  });

  try {
    await scheduler.alarm();
    assert.equal(pushes.length, 1);
    assert.match(pushes[0].desp, /今天没有开启自动同步的仓库/);

    DB.sqlite.prepare(
      "INSERT INTO users (github_user_id, login, last_login_at) VALUES (?, ?, ?)",
    ).run(919, "late-enable", "2026-12-03T00:00:00.000Z");
    DB.sqlite.prepare(
      "INSERT INTO installations (installation_id, account_login, account_type, github_user_id) VALUES (?, ?, ?, ?)",
    ).run(-1, "late-enable", "User", 919);
    const repo = DB.sqlite.prepare(
      "INSERT INTO tracked_repositories (installation_id, github_repo_id, owner_login, repo_name, full_name, " +
      "upstream_owner, upstream_repo, branch, upstream_branch, auto_sync) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)",
    ).run(-1, 9919, "late-enable", "fork", "late-enable/fork",
      "upstream", "project", "main", "main");
    nowMs += 1000;
    const insertedAt = new Date(nowMs).toISOString();
    DB.sqlite.prepare(
      "INSERT INTO sync_queue (repository_id, schedule_date, status, attempts, available_at, created_at, updated_at) " +
      "VALUES (?, '2026-12-03', 'pending', 0, ?, ?, ?)",
    ).run(Number(repo.lastInsertRowid), Math.floor(nowMs / 1000), insertedAt, insertedAt);

    await scheduler.alarm();

    assert.equal(pushes.length, 2);
    assert.match(pushes[1].title, /日报更新/);
    assert.match(pushes[1].desp, /检查仓库：\*\* 1/);
    assert.match(pushes[1].desp, /已经是最新：\*\* 1/);
    assert.equal(
      DB.sqlite.prepare("SELECT status || ':' || result_status AS value FROM sync_queue").get().value,
      "completed:up_to_date",
    );
  } finally {
    globalThis.Date = OriginalDate;
    globalThis.fetch = originalFetch;
    DB.sqlite.close();
  }
});

test("日报重试到期但队列任务尚未到期时不会每秒唤醒", async () => {
  const OriginalDate = globalThis.Date;
  const nowMs = Date.parse("2026-12-03T04:10:00.000Z");
  globalThis.Date = class extends OriginalDate {
    constructor(...args) { super(...(args.length ? args : [nowMs])); }
    static now() { return nowMs; }
  };

  const DB = createD1();
  DB.sqlite.prepare(
    "INSERT INTO users (github_user_id, login, last_login_at) VALUES (?, ?, ?)",
  ).run(929, "retry-wait", "2026-12-03T00:00:00.000Z");
  DB.sqlite.prepare(
    "INSERT INTO installations (installation_id, account_login, account_type, github_user_id) VALUES (?, ?, ?, ?)",
  ).run(-1, "retry-wait", "User", 929);
  const repo = DB.sqlite.prepare(
    "INSERT INTO tracked_repositories (installation_id, github_repo_id, owner_login, repo_name, full_name, " +
    "upstream_owner, upstream_repo, branch, upstream_branch, auto_sync) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)",
  ).run(-1, 9929, "retry-wait", "fork", "retry-wait/fork",
    "upstream", "project", "main", "main");
  const queueDueAt = Math.floor(nowMs / 1000) + 300;
  DB.sqlite.prepare(
    "INSERT INTO sync_queue (repository_id, schedule_date, status, attempts, available_at) " +
    "VALUES (?, '2026-12-03', 'pending', 0, ?)",
  ).run(Number(repo.lastInsertRowid), queueDueAt);
  DB.sqlite.prepare(
    "INSERT INTO scheduler_state (state_key, state_value) VALUES (?, ?), (?, ?)",
  ).run(
    "daily_enqueue_date", "2026-12-03",
    "daily_summary_retry_2026-12-03", "1:" + (Math.floor(nowMs / 1000) - 30),
  );

  const scheduler = new ForkSyncScheduler(createAlarmContext(), {
    DB,
    SC3_SENDKEY: "sctp123tSomeToken",
  });
  try {
    await scheduler.alarm();
    assert.equal(scheduler.ctx.storage.alarm, queueDueAt * 1000);
    assert.ok(scheduler.ctx.storage.alarm > nowMs + 60 * 1000);
  } finally {
    globalThis.Date = OriginalDate;
    DB.sqlite.close();
  }
});

test("日报包含跳过任务时不会误报所有仓库均已是最新", async () => {
  const OriginalDate = globalThis.Date;
  const fixedNow = Date.parse("2026-12-03T04:00:00.000Z");
  globalThis.Date = class extends OriginalDate {
    constructor(...args) { super(...(args.length ? args : [fixedNow])); }
    static now() { return fixedNow; }
  };

  const DB = createD1();
  DB.sqlite.prepare(
    "INSERT INTO users (github_user_id, login, last_login_at) VALUES (?, ?, ?)",
  ).run(939, "skipped-digest", "2026-12-03T00:00:00.000Z");
  DB.sqlite.prepare(
    "INSERT INTO installations (installation_id, account_login, account_type, github_user_id) VALUES (?, ?, ?, ?)",
  ).run(-1, "skipped-digest", "User", 939);
  const repo = DB.sqlite.prepare(
    "INSERT INTO tracked_repositories (installation_id, github_repo_id, owner_login, repo_name, full_name, " +
    "upstream_owner, upstream_repo, branch, upstream_branch, auto_sync) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)",
  ).run(-1, 9939, "skipped-digest", "fork", "skipped-digest/fork",
    "upstream", "project", "main", "main");
  DB.sqlite.prepare(
    "INSERT INTO sync_queue (repository_id, schedule_date, status, attempts, available_at, result_status) " +
    "VALUES (?, '2026-12-03', 'completed', 1, ?, 'skipped')",
  ).run(Number(repo.lastInsertRowid), Math.floor(fixedNow / 1000));
  DB.sqlite.prepare(
    "INSERT INTO scheduler_state (state_key, state_value) VALUES ('daily_enqueue_date', '2026-12-03')",
  ).run();

  const originalFetch = globalThis.fetch;
  const pushes = [];
  globalThis.fetch = async (url, init = {}) => {
    assert.ok(String(url).includes(".push.ft07.com/send/"));
    pushes.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ code: 0, message: "ok" }), { status: 200 });
  };
  const scheduler = new ForkSyncScheduler(createAlarmContext(), {
    DB,
    SC3_SENDKEY: "sctp123tSomeToken",
  });

  try {
    await scheduler.alarm();
    assert.equal(pushes.length, 1);
    assert.match(pushes[0].desp, /跳过任务：\*\* 1/);
    assert.doesNotMatch(pushes[0].desp, /所有仓库均已是最新/);
  } finally {
    globalThis.Date = OriginalDate;
    globalThis.fetch = originalFetch;
    DB.sqlite.close();
  }
});

test("已经发送日报的日期会清理残留重试状态且不安排无意义闹钟", async () => {
  const OriginalDate = globalThis.Date;
  const nowMs = Date.parse("2026-12-03T04:00:00.000Z");
  globalThis.Date = class extends OriginalDate {
    constructor(...args) { super(...(args.length ? args : [nowMs])); }
    static now() { return nowMs; }
  };

  const DB = createD1();
  DB.sqlite.prepare(
    "INSERT INTO scheduler_state (state_key, state_value) VALUES (?, ?), (?, ?)",
  ).run(
    "daily_enqueue_date", "2026-12-03",
    "daily_summary_sent_2026-12-03", new Date(nowMs - 60_000).toISOString(),
  );
  DB.sqlite.prepare(
    "INSERT INTO scheduler_state (state_key, state_value) VALUES (?, ?)",
  ).run("daily_summary_retry_2026-12-03", "2:" + (Math.floor(nowMs / 1000) - 30));

  const scheduler = new ForkSyncScheduler(createAlarmContext(), {
    DB,
    SC3_SENDKEY: "sctp123tSomeToken",
  });
  try {
    await scheduler.alarm();
    assert.equal(
      DB.sqlite.prepare("SELECT state_value FROM scheduler_state WHERE state_key = ?")
        .get("daily_summary_retry_2026-12-03") ?? null,
      null,
    );
    assert.equal(scheduler.ctx.storage.alarm, Date.parse("2026-12-04T04:00:00.000Z"));
  } finally {
    globalThis.Date = OriginalDate;
    DB.sqlite.close();
  }
});
