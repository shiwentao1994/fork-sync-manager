import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const migrationFile = "0001_initial_schema.sql";

test("完整 D1 初始结构可在空数据库创建，并包含运行所需表、字段和索引", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(readFileSync(new URL("../migrations/" + migrationFile, import.meta.url), "utf8"));

  const tables = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
  ).all().map((row) => row.name);
  for (const table of [
    "users",
    "installations",
    "tracked_repositories",
    "sync_logs",
    "login_attempts",
    "login_attempt_locks",
    "scheduler_locks",
    "scheduler_state",
    "github_write_throttle",
    "sync_queue",
  ]) {
    assert.ok(tables.includes(table), "缺少数据表 " + table);
  }
  assert.ok(!tables.includes("oauth_states"), "不应保留旧版 OAuth 状态表");
  const migrationSql = readFileSync(new URL("../migrations/" + migrationFile, import.meta.url), "utf8");
  assert.doesNotMatch(migrationSql, /PRAGMA foreign_keys/i, "D1 已默认启用外键，不应在迁移内切换该 PRAGMA");

  const trackedColumns = db.prepare("PRAGMA table_info(tracked_repositories)").all().map((row) => row.name);
  for (const column of [
    "github_repo_id", "installation_id", "auto_sync", "locked_until", "lock_token",
    "last_sync_at", "last_status", "last_message",
  ]) {
    assert.ok(trackedColumns.includes(column), "tracked_repositories 缺少字段 " + column);
  }
  assert.ok(!trackedColumns.includes("interval_minutes"));
  assert.ok(!trackedColumns.includes("next_check_at"));

  const writeThrottleColumns = db.prepare("PRAGMA table_info(github_write_throttle)").all().map((row) => row.name);
  for (const column of ["singleton_id", "lock_until_ms", "lock_token", "updated_at"]) {
    assert.ok(writeThrottleColumns.includes(column), "github_write_throttle 缺少字段 " + column);
  }

  const schedulerStateColumns = db.prepare("PRAGMA table_info(scheduler_state)").all().map((row) => row.name);
  for (const column of ["state_key", "state_value", "updated_at"]) {
    assert.ok(schedulerStateColumns.includes(column), "scheduler_state 缺少字段 " + column);
  }

  const schedulerLockColumns = db.prepare("PRAGMA table_info(scheduler_locks)").all().map((row) => row.name);
  for (const column of ["lock_name", "locked_until", "lock_token", "updated_at"]) {
    assert.ok(schedulerLockColumns.includes(column), "scheduler_locks 缺少字段 " + column);
  }

  const queueColumns = db.prepare("PRAGMA table_info(sync_queue)").all().map((row) => row.name);
  for (const column of [
    "repository_id", "schedule_date", "status", "attempts", "available_at",
    "lease_until", "lease_token", "last_error",
  ]) {
    assert.ok(queueColumns.includes(column), "sync_queue 缺少字段 " + column);
  }

  const indexNames = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'index'",
  ).all().map((row) => row.name);
  for (const index of [
    "idx_tracked_installation_auto_sync",
    "idx_tracked_installation",
    "idx_logs_created",
    "idx_logs_repo_created",
    "idx_login_attempts_window_started",
    "idx_login_attempt_locks_locked_until",
    "idx_sync_queue_pending",
    "idx_sync_queue_lease",
  ]) {
    assert.ok(indexNames.includes(index), "缺少索引 " + index);
  }

  assert.ok(!indexNames.includes("idx_sync_queue_repository"), "不应重复创建 UNIQUE(repository_id, schedule_date) 已覆盖的索引");

  db.prepare(
    "INSERT INTO users (github_user_id, login) VALUES (?, ?)",
  ).run(101, "schema-test");
  db.prepare(
    "INSERT INTO installations (installation_id, account_login, account_type, github_user_id) VALUES (?, ?, ?, ?)",
  ).run(-1, "schema-test", "User", 101);

  const insertRepo = db.prepare(
    "INSERT INTO tracked_repositories (installation_id, github_repo_id, owner_login, repo_name, full_name, " +
    "upstream_owner, upstream_repo, branch, upstream_branch, auto_sync) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  insertRepo.run(-1, 9001, "schema-test", "fork-one", "schema-test/fork-one",
    "upstream", "one", "main", "main", 1);
  insertRepo.run(-1, 9002, "schema-test", "fork-two", "schema-test/fork-two",
    "upstream", "two", "main", "main", 1);
  insertRepo.run(-1, 9003, "schema-test", "paused", "schema-test/paused",
    "upstream", "paused", "main", "main", 0);

  const enqueue = db.prepare(
    "INSERT OR IGNORE INTO sync_queue (repository_id, schedule_date, status, attempts, available_at) " +
    "SELECT id, ?, 'pending', 0, ? FROM tracked_repositories " +
    "WHERE installation_id = ? AND auto_sync = 1",
  );
  assert.equal(Number(enqueue.run("2026-12-03", 1000, -1).changes), 2);
  assert.equal(Number(enqueue.run("2026-12-03", 1000, -1).changes), 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sync_queue").get().count, 2);

  db.prepare(
    "INSERT INTO login_attempts (ip_hash, attempts, window_started_at, locked_until) VALUES (?, ?, ?, ?)",
  ).run("test-ip", 5, 1000, 1900);
  const acquireLock = db.prepare(
    "INSERT INTO login_attempt_locks (ip_hash, lock_token, locked_until) " +
    "SELECT ?, ?, ? WHERE NOT EXISTS (" +
    "SELECT 1 FROM login_attempts WHERE ip_hash = ? AND locked_until IS NOT NULL AND locked_until > ?) " +
    "ON CONFLICT(ip_hash) DO UPDATE SET lock_token = excluded.lock_token, " +
    "locked_until = excluded.locked_until WHERE login_attempt_locks.locked_until <= ? " +
    "RETURNING lock_token",
  );
  assert.equal(acquireLock.get("test-ip", "token", 1100, "test-ip", 1100, 1100), undefined);

  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  db.prepare("DELETE FROM tracked_repositories WHERE github_repo_id = ?").run(9001);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sync_queue").get().count, 1);

  db.close();
});
