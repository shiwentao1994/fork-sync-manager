import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const migrationFiles = [
  "0001_init.sql",
  "0002_auth_rate_limit.sql",
  "0003_manual_check.sql",
  "0004_intervals_2h_3h.sql",
  "0005_daily_noon_schedule.sql",
  "0006_persistent_sync_queue.sql",
  "0007_login_attempt_lock.sql",
];

test("全部 D1 migrations 可从空库执行并保留既有仓库和日志", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");

  for (const file of migrationFiles) {
    db.exec(readFileSync(new URL("../migrations/" + file, import.meta.url), "utf8"));

    if (file === "0001_init.sql") {
      db.prepare(
        "INSERT INTO users (github_user_id, login, last_login_at) VALUES (?, ?, ?)",
      ).run(101, "release-test", "2026-12-03T00:00:00.000Z");
      db.prepare(
        "INSERT INTO installations (installation_id, account_login, account_type, github_user_id) VALUES (?, ?, ?, ?)",
      ).run(42, "release-test", "User", 101);
      db.prepare(
        "INSERT INTO tracked_repositories " +
        "(installation_id, github_repo_id, owner_login, repo_name, full_name, upstream_owner, upstream_repo, " +
        "branch, upstream_branch, auto_sync, interval_minutes, next_check_at, last_status, last_message) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        42, 9001, "release-test", "sample-fork", "release-test/sample-fork",
        "upstream", "sample", "main", "main", 1, 720, 123456,
        "success", "迁移前测试记录",
      );
      db.prepare(
        "INSERT INTO sync_logs (repository_id, trigger_type, status, message) VALUES (?, ?, ?, ?)",
      ).run(1, "cron", "success", "迁移前历史日志");
    }
  }

  const repo = db.prepare(
    "SELECT id, installation_id, auto_sync, last_status, last_message, lock_token FROM tracked_repositories WHERE github_repo_id = ?",
  ).get(9001);
  assert.ok(repo);
  assert.equal(repo.installation_id, -1);
  assert.equal(repo.auto_sync, 1);
  assert.equal(repo.last_status, "success");
  assert.equal(repo.last_message, "迁移前测试记录");
  assert.equal(repo.lock_token, null);

  const log = db.prepare(
    "SELECT trigger_type, status, message FROM sync_logs WHERE repository_id = ?",
  ).get(repo.id);
  assert.deepEqual({ ...log }, {
    trigger_type: "cron",
    status: "success",
    message: "迁移前历史日志",
  });

  const columns = db.prepare("PRAGMA table_info(tracked_repositories)").all().map((row) => row.name);
  assert.ok(columns.includes("lock_token"));
  assert.ok(!columns.includes("interval_minutes"));
  assert.ok(!columns.includes("next_check_at"));

  const queueColumns = db.prepare("PRAGMA table_info(sync_queue)").all().map((row) => row.name);
  for (const column of ["schedule_date", "status", "attempts", "available_at", "lease_until", "lease_token"]) {
    assert.ok(queueColumns.includes(column), "sync_queue 缺少字段 " + column);
  }

  const enqueueEnabled = db.prepare(
    "INSERT OR IGNORE INTO sync_queue (repository_id, schedule_date, status, attempts, available_at) " +
    "SELECT id, ?, 'pending', 0, ? FROM tracked_repositories " +
    "WHERE installation_id = ? AND auto_sync = 1",
  );
  assert.equal(Number(enqueueEnabled.run("2026-12-03", 1000, -1).changes), 1);
  assert.equal(Number(enqueueEnabled.run("2026-12-03", 1000, -1).changes), 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sync_queue").get().count, 1);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);

  const lockInsert = db.prepare(
    "INSERT INTO login_attempt_locks (ip_hash, lock_token, locked_until) " +
    "SELECT ?, ?, ? WHERE NOT EXISTS (" +
    "SELECT 1 FROM login_attempts WHERE ip_hash = ? AND locked_until IS NOT NULL AND locked_until > ?) " +
    "ON CONFLICT(ip_hash) DO UPDATE SET lock_token = excluded.lock_token, " +
    "locked_until = excluded.locked_until WHERE login_attempt_locks.locked_until <= ? " +
    "RETURNING lock_token",
  );
  assert.equal(lockInsert.get("ip-hash", "token-a", 1100, "ip-hash", 1000, 1000).lock_token, "token-a");
  assert.equal(lockInsert.get("ip-hash", "token-b", 1100, "ip-hash", 1000, 1000), undefined);
  db.prepare("DELETE FROM login_attempt_locks WHERE ip_hash = ? AND lock_token = ?").run("ip-hash", "token-b");
  assert.equal(lockInsert.get("ip-hash", "token-c", 1200, "ip-hash", 1100, 1100).lock_token, "token-c");
  assert.equal(
    db.prepare("DELETE FROM login_attempt_locks WHERE ip_hash = ? AND lock_token = ?").run("ip-hash", "token-a").changes,
    0,
    "过期任务不得释放新任务持有的登录锁",
  );
  assert.equal(lockInsert.get("ip-hash", "token-d", 1200, "ip-hash", 1100, 1100), undefined);
  db.prepare("DELETE FROM login_attempt_locks WHERE ip_hash = ? AND lock_token = ?").run("ip-hash", "token-c");
  db.prepare("INSERT INTO login_attempts (ip_hash, attempts, window_started_at, locked_until) VALUES (?, 5, ?, ?)")
    .run("blocked-ip", 1000, 2000);
  assert.equal(lockInsert.get("blocked-ip", "token-e", 1200, "blocked-ip", 1100, 1100), undefined);


  db.close();
});
