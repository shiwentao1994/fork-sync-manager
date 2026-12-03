-- Fork Sync Manager 当前版本的完整 D1 初始化结构。
-- 本文件用于全新、空的 D1 数据库；已有数据库请勿直接套用。
CREATE TABLE users (
  github_user_id INTEGER PRIMARY KEY,
  login TEXT NOT NULL UNIQUE,
  avatar_url TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  last_login_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE installations (
  installation_id INTEGER PRIMARY KEY,
  account_login TEXT NOT NULL,
  account_type TEXT NOT NULL,
  github_user_id INTEGER NOT NULL REFERENCES users(github_user_id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE tracked_repositories (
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
  lock_token TEXT,
  last_sync_at TEXT,
  last_status TEXT,
  last_message TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE sync_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repository_id INTEGER NOT NULL REFERENCES tracked_repositories(id) ON DELETE CASCADE,
  trigger_type TEXT NOT NULL CHECK (trigger_type IN ('cron', 'manual', 'manual_all', 'manual_check')),
  status TEXT NOT NULL CHECK (status IN ('success', 'up_to_date', 'update_available', 'conflict', 'error', 'skipped')),
  http_status INTEGER,
  ahead_by INTEGER,
  behind_by INTEGER,
  message TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE login_attempts (
  ip_hash TEXT PRIMARY KEY,
  attempts INTEGER NOT NULL DEFAULT 0,
  window_started_at INTEGER NOT NULL,
  locked_until INTEGER
);

CREATE TABLE login_attempt_locks (
  ip_hash TEXT PRIMARY KEY,
  lock_token TEXT NOT NULL,
  locked_until INTEGER NOT NULL
);

CREATE TABLE scheduler_locks (
  lock_name TEXT PRIMARY KEY,
  locked_until INTEGER,
  lock_token TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE scheduler_state (
  state_key TEXT PRIMARY KEY,
  state_value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE github_write_throttle (
  singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
  lock_until_ms INTEGER NOT NULL DEFAULT 0,
  lock_token TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE sync_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repository_id INTEGER NOT NULL REFERENCES tracked_repositories(id) ON DELETE CASCADE,
  schedule_date TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'completed', 'failed')),
  result_status TEXT
    CHECK (result_status IS NULL OR result_status IN ('success', 'up_to_date', 'conflict', 'error', 'skipped')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at INTEGER NOT NULL,
  lease_until INTEGER,
  lease_token TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE(repository_id, schedule_date)
);

CREATE INDEX idx_tracked_installation_auto_sync
  ON tracked_repositories(installation_id, auto_sync);

CREATE INDEX idx_tracked_installation
  ON tracked_repositories(installation_id, full_name COLLATE NOCASE);

CREATE INDEX idx_logs_created
  ON sync_logs(created_at DESC);

CREATE INDEX idx_logs_repo_created
  ON sync_logs(repository_id, created_at DESC);

CREATE INDEX idx_login_attempts_window_started
  ON login_attempts(window_started_at);

CREATE INDEX idx_login_attempt_locks_locked_until
  ON login_attempt_locks(locked_until);

CREATE INDEX idx_sync_queue_pending
  ON sync_queue(status, available_at, id);

CREATE INDEX idx_sync_queue_lease
  ON sync_queue(status, lease_until, id);

