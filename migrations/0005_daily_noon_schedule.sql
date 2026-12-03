-- 移除每仓检查间隔和 next_check_at，自动同步统一由每日北京时间 12:00 的 Cron 触发。
-- 保留仓库配置、自动同步开关、锁状态及所有历史日志。

CREATE TABLE tracked_repositories_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  installation_id INTEGER NOT NULL REFERENCES installations(installation_id) ON DELETE CASCADE,
  github_repo_id INTEGER NOT NULL UNIQUE,
  owner_login TEXT NOT NULL,
  repo_name TEXT NOT NULL,
  full_name TEXT NOT NULL,
  upstream_owner TEXT NOT NULL,
  upstream_repo TEXT NOT NULL,
  branch TEXT NOT NULL,
  upstream_branch TEXT NOT NULL,
  auto_sync INTEGER NOT NULL DEFAULT 0 CHECK (auto_sync IN (0, 1)),
  locked_until INTEGER,
  last_sync_at TEXT,
  last_status TEXT,
  last_message TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

INSERT INTO tracked_repositories_new (
  id, installation_id, github_repo_id, owner_login, repo_name, full_name,
  upstream_owner, upstream_repo, branch, upstream_branch, auto_sync, locked_until,
  last_sync_at, last_status, last_message, created_at, updated_at
)
SELECT
  id, installation_id, github_repo_id, owner_login, repo_name, full_name,
  upstream_owner, upstream_repo, branch, upstream_branch, auto_sync, locked_until,
  last_sync_at, last_status, last_message, created_at, updated_at
FROM tracked_repositories;

CREATE TABLE sync_logs_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repository_id INTEGER NOT NULL REFERENCES tracked_repositories_new(id) ON DELETE CASCADE,
  trigger_type TEXT NOT NULL CHECK (trigger_type IN ('cron', 'manual', 'manual_all', 'manual_check')),
  status TEXT NOT NULL CHECK (status IN ('success', 'up_to_date', 'update_available', 'conflict', 'error', 'skipped')),
  http_status INTEGER,
  ahead_by INTEGER,
  behind_by INTEGER,
  message TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

INSERT INTO sync_logs_new (
  id, repository_id, trigger_type, status, http_status, ahead_by, behind_by, message, created_at
)
SELECT
  id, repository_id, trigger_type, status, http_status, ahead_by, behind_by, message, created_at
FROM sync_logs;

DROP TABLE sync_logs;
DROP TABLE tracked_repositories;

ALTER TABLE tracked_repositories_new RENAME TO tracked_repositories;
ALTER TABLE sync_logs_new RENAME TO sync_logs;

CREATE INDEX IF NOT EXISTS idx_tracked_auto_sync ON tracked_repositories(auto_sync, locked_until);
CREATE INDEX IF NOT EXISTS idx_tracked_installation ON tracked_repositories(installation_id, full_name);
CREATE INDEX IF NOT EXISTS idx_logs_created ON sync_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_logs_repo_created ON sync_logs(repository_id, created_at DESC);
