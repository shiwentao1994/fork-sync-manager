-- 扩展同步日志状态和触发类型，以支持只检查、不执行同步的手动检查操作。
CREATE TABLE sync_logs_new (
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

INSERT INTO sync_logs_new (
  id, repository_id, trigger_type, status, http_status, ahead_by, behind_by, message, created_at
)
SELECT
  id, repository_id, trigger_type, status, http_status, ahead_by, behind_by, message, created_at
FROM sync_logs;

DROP TABLE sync_logs;
ALTER TABLE sync_logs_new RENAME TO sync_logs;

CREATE INDEX IF NOT EXISTS idx_logs_created ON sync_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_logs_repo_created ON sync_logs(repository_id, created_at DESC);
