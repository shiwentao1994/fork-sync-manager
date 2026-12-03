PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  github_user_id INTEGER PRIMARY KEY,
  login TEXT NOT NULL UNIQUE,
  avatar_url TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  last_login_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS oauth_states (
  state TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS installations (
  installation_id INTEGER PRIMARY KEY,
  account_login TEXT NOT NULL,
  account_type TEXT NOT NULL,
  github_user_id INTEGER NOT NULL REFERENCES users(github_user_id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS tracked_repositories (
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
  interval_minutes INTEGER NOT NULL DEFAULT 60 CHECK (interval_minutes IN (60, 360, 720, 1440)),
  next_check_at INTEGER,
  locked_until INTEGER,
  last_sync_at TEXT,
  last_status TEXT,
  last_message TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS sync_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repository_id INTEGER NOT NULL REFERENCES tracked_repositories(id) ON DELETE CASCADE,
  trigger_type TEXT NOT NULL CHECK (trigger_type IN ('cron', 'manual', 'manual_all')),
  status TEXT NOT NULL CHECK (status IN ('success', 'up_to_date', 'conflict', 'error', 'skipped')),
  http_status INTEGER,
  ahead_by INTEGER,
  behind_by INTEGER,
  message TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_tracked_due ON tracked_repositories(auto_sync, next_check_at, locked_until);
CREATE INDEX IF NOT EXISTS idx_tracked_installation ON tracked_repositories(installation_id, full_name);
CREATE INDEX IF NOT EXISTS idx_logs_created ON sync_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_logs_repo_created ON sync_logs(repository_id, created_at DESC);
