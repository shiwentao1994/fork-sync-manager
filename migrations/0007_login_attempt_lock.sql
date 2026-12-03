-- 同一 IP 的管理员密码验证加锁，防止并发请求绕过失败次数限制。
-- 令牌租约会在 Worker 非正常退出后自动过期。
CREATE TABLE login_attempt_locks (
  ip_hash TEXT PRIMARY KEY,
  lock_token TEXT NOT NULL,
  locked_until INTEGER NOT NULL
);

CREATE INDEX idx_login_attempt_locks_locked_until
  ON login_attempt_locks(locked_until);
