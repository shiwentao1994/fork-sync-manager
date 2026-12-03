-- 管理员密码登录失败次数限制（只保存客户端 IP 的单向摘要，不保存原始 IP）。
CREATE TABLE IF NOT EXISTS login_attempts (
  ip_hash TEXT PRIMARY KEY,
  attempts INTEGER NOT NULL DEFAULT 0,
  window_started_at INTEGER NOT NULL,
  locked_until INTEGER
);
CREATE INDEX IF NOT EXISTS idx_login_attempts_locked_until ON login_attempts(locked_until);

-- 从 v0.3 GitHub App 单用户模式升级时，保留已导入仓库和历史记录。
INSERT OR IGNORE INTO installations (installation_id, account_login, account_type, github_user_id)
SELECT -1, account_login, 'User', github_user_id
  FROM installations
 ORDER BY created_at DESC
 LIMIT 1;

-- 将旧 GitHub App 安装编号下的跟踪仓库迁移到 PAT 专用内部编号 -1。
UPDATE tracked_repositories
   SET installation_id = -1,
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
 WHERE installation_id <> -1
   AND EXISTS (SELECT 1 FROM installations WHERE installation_id = -1);