-- 为仓库锁增加唯一令牌，防止过期任务释放后来任务持有的锁。
ALTER TABLE tracked_repositories ADD COLUMN lock_token TEXT;

-- 每天北京时间 12:00 为启用自动同步的仓库建立队列任务。
-- 每 5 分钟处理有限批次；唯一约束保证同一仓库每天只入队一次。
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

CREATE INDEX idx_sync_queue_pending
  ON sync_queue(status, available_at, id);

CREATE INDEX idx_sync_queue_lease
  ON sync_queue(status, lease_until, id);

CREATE INDEX idx_sync_queue_repository
  ON sync_queue(repository_id, schedule_date);
