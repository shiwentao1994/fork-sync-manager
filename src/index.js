import { DurableObject } from "cloudflare:workers";
import {
  compareForkToUpstream,
  getAuthenticatedGitHubUser,
  getRepository,
  listUserRepositories,
  mergeUpstream,
} from "./github.js";
import { sendServerChanNotification } from "./notifications.js";
import {
  acquireLoginAttempt,
  clearSessionCookie,
  createSessionCookie,
  isSameOrigin,
  isValidSessionSecret,
  json,
  readSession,
  recordLoginFailure as recordLoginFailureAtomic,
  releaseLoginAttempt,
} from "./security.js";
import {
  beijingDateKey,
  isAfterDailyEnqueueTime,
  nextBeijingNoonTimestamp,
  MANUAL_SYNC_BATCH_SIZE,
  queueRetryDelaySeconds,
  GITHUB_WRITE_INTERVAL_SECONDS,
  GITHUB_WRITE_LOCK_LEASE_SECONDS,
  SYNC_QUEUE_BATCH_SIZE,
  SYNC_QUEUE_BUSY_RETRY_SECONDS,
  SYNC_QUEUE_LEASE_SECONDS,
  SYNC_QUEUE_MAX_ATTEMPTS,
  SYNC_QUEUE_RUN_LEASE_SECONDS,
} from "./scheduling.js";

const LOCK_SECONDS = 180;
const PAT_INSTALLATION_ID = -1;
const LOGIN_WINDOW_SECONDS = 15 * 60;
const LOGIN_MAX_ATTEMPTS = 5;
const LOGIN_LOCK_SECONDS = 15 * 60;

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function withGitHubWriteSlot(env, operation) {
  await env.DB.prepare(
    "INSERT OR IGNORE INTO github_write_throttle (singleton_id, lock_until_ms) VALUES (1, 0)",
  ).run();

  const lockToken = crypto.randomUUID();
  let acquired = false;
  while (!acquired) {
    const now = Date.now();
    const lease = await env.DB.prepare(
      "UPDATE github_write_throttle SET lock_token = ?, lock_until_ms = ?, updated_at = ? " +
      "WHERE singleton_id = 1 AND lock_until_ms <= ? RETURNING lock_token",
    ).bind(
      lockToken,
      now + GITHUB_WRITE_LOCK_LEASE_SECONDS * 1000,
      new Date().toISOString(),
      now,
    ).first();
    acquired = lease?.lock_token === lockToken;
    if (!acquired) {
      const current = await env.DB.prepare(
        "SELECT lock_until_ms FROM github_write_throttle WHERE singleton_id = 1",
      ).first();
      const waitMs = Math.max(10, Math.min(1000, Number(current?.lock_until_ms) - Date.now()));
      await sleep(waitMs);
    }
  }

  try {
    return await operation();
  } finally {
    await env.DB.prepare(
      "UPDATE github_write_throttle SET lock_token = NULL, lock_until_ms = ?, updated_at = ? " +
      "WHERE singleton_id = 1 AND lock_token = ?",
    ).bind(
      Date.now() + GITHUB_WRITE_INTERVAL_SECONDS * 1000,
      new Date().toISOString(),
      lockToken,
    ).run();
  }
}

export function formatBeijingTime(date = new Date()) {
  const parts = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return values.year + "-" + values.month + "-" + values.day + " " +
    values.hour + ":" + values.minute + ":" + values.second + "（北京时间）";
}

function requiredSecrets(env) {
  const missing = ["GITHUB_TOKEN", "ADMIN_PASSWORD", "SESSION_SECRET"].filter((key) => !env[key]);
  if (env.ADMIN_PASSWORD && String(env.ADMIN_PASSWORD).length < 10) {
    missing.push("ADMIN_PASSWORD（至少需要 10 位）");
  }
  if (env.SESSION_SECRET && !isValidSessionSecret(String(env.SESSION_SECRET))) {
    missing.push("SESSION_SECRET（至少需要 32 个字符）");
  }
  return missing;
}

async function currentSession(request, env) {
  if (!isValidSessionSecret(String(env.SESSION_SECRET || ""))) return null;
  return readSession(request, env.SESSION_SECRET);
}

function safeEqual(left, right) {
  const a = new TextEncoder().encode(String(left));
  const b = new TextEncoder().encode(String(right));
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function hashClientIp(request, secret) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const bytes = new TextEncoder().encode(secret + ":" + ip);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest)).map((value) => value.toString(16).padStart(2, "0")).join("");
}

async function loginRateLimit(env, request) {
  const ipHash = await hashClientIp(request, env.SESSION_SECRET);
  const row = await env.DB.prepare(
    "SELECT locked_until FROM login_attempts WHERE ip_hash = ?",
  ).bind(ipHash).first();
  const now = nowSeconds();
  if (Number(row?.locked_until) > now) {
    return { allowed: false, retryAfter: Number(row.locked_until) - now, ipHash };
  }
  return { allowed: true, ipHash };
}


async function clearLoginFailures(env, ipHash) {
  await env.DB.prepare("DELETE FROM login_attempts WHERE ip_hash = ?").bind(ipHash).run();
}

async function installationForUser(env, session) {
  if (!session) return null;
  return env.DB.prepare(
    "SELECT installation_id, account_login, account_type, github_user_id " +
    "FROM installations WHERE installation_id = ? AND github_user_id = ? LIMIT 1",
  ).bind(PAT_INSTALLATION_ID, session.id).first();
}

async function requireInstallation(env, session) {
  const installation = await installationForUser(env, session);
  if (!installation) {
    const error = new Error("当前会话尚未关联 GitHub Fine-grained PAT，请退出后重新登录并检查 GITHUB_TOKEN。");
    error.status = 401;
    throw error;
  }
  return installation;
}

function routeId(pathname, prefix) {
  if (!pathname.startsWith(prefix + "/")) return null;
  const parts = pathname.slice(prefix.length + 1).split("/");
  if (!/^\d+$/.test(parts[0]) || parts.length > 2) return null;
  if (parts.length === 2 && !["sync", "check"].includes(parts[1])) return null;
  return { id: Number(parts[0]), action: parts[1] || null };
}

async function listForks(env) {
  const visible = await listUserRepositories(env.GITHUB_TOKEN);
  const candidates = visible.filter((repo) => repo.fork && repo.owner && repo.owner.login);
  const repositories = [];
  const unresolved = [];

  for (const listedRepo of candidates) {
    let repo = listedRepo;
    // GitHub 的仓库列表在部分响应中不包含 parent；单仓详情接口会返回完整 Fork 上游信息。
    if (!repo.parent || !repo.parent.full_name) {
      try {
        const detail = await getRepository(env.GITHUB_TOKEN, repo.owner.login, repo.name);
        repo = detail.data || repo;
      } catch (error) {
        unresolved.push({
          full_name: listedRepo.full_name,
          status: error.status || null,
          reason: error.message || "读取仓库详情失败",
        });
        continue;
      }
    }

    if (!repo.parent || !repo.parent.full_name) {
      unresolved.push({
        full_name: listedRepo.full_name,
        status: null,
        reason: "GitHub 未返回 Fork 的 parent 上游仓库信息",
      });
      continue;
    }

    repositories.push({
      id: repo.id,
      name: repo.name,
      full_name: repo.full_name,
      owner_login: repo.owner.login,
      default_branch: repo.default_branch,
      upstream_full_name: repo.parent.full_name,
      upstream_owner: (repo.parent.owner && repo.parent.owner.login) || repo.parent.full_name.split("/")[0],
      upstream_repo: repo.parent.name || repo.parent.full_name.split("/").pop(),
      upstream_default_branch: repo.parent.default_branch,
      compatible: repo.default_branch === repo.parent.default_branch,
      private: Boolean(repo.private),
      html_url: repo.html_url,
      description: repo.description || "",
    });
  }

  repositories.sort((a, b) => a.full_name.localeCompare(b.full_name));
  return {
    repositories,
    diagnostics: {
      visible_repository_count: visible.length,
      fork_flag_count: candidates.length,
      resolved_fork_count: repositories.length,
      unresolved_forks: unresolved,
    },
  };
}

async function getTrackedRepositories(env, session) {
  await requireInstallation(env, session);
  const result = await env.DB.prepare(
    "SELECT id, github_repo_id, owner_login, repo_name, full_name, upstream_owner, upstream_repo, " +
    "branch, upstream_branch, auto_sync, last_sync_at, " +
    "last_status, last_message, created_at FROM tracked_repositories " +
    "WHERE installation_id = ? ORDER BY full_name COLLATE NOCASE",
  ).bind(PAT_INSTALLATION_ID).all();
  return result.results || [];
}

async function getTrackedRepositoryForUser(env, session, id) {
  await requireInstallation(env, session);
  const repo = await env.DB.prepare(
    "SELECT * FROM tracked_repositories WHERE id = ? AND installation_id = ?",
  ).bind(id, PAT_INSTALLATION_ID).first();
  if (!repo) {
    const error = new Error("仓库不存在，或当前账号无权访问。");
    error.status = 404;
    throw error;
  }
  return repo;
}

async function insertSyncLog(env, repo, triggerType, status, message, extra = {}) {
  const safeMessage = String(message || "").slice(0, 1000);
  await env.DB.prepare(
    "INSERT INTO sync_logs (repository_id, trigger_type, status, http_status, ahead_by, behind_by, message) " +
    "VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).bind(
    repo.id, triggerType, status,
    extra.httpStatus ?? null, extra.aheadBy ?? null, extra.behindBy ?? null, safeMessage,
  ).run();
  const timestamp = new Date().toISOString();
  await env.DB.prepare(
    "UPDATE tracked_repositories SET last_sync_at = ?, last_status = ?, last_message = ?, updated_at = ? WHERE id = ?",
  ).bind(timestamp, status, safeMessage, timestamp, repo.id).run();
}

function notificationTriggerLabel(triggerType) {
  return ({ cron: "自动定时任务", manual: "手动同步", manual_all: "批量手动同步", manual_check: "手动检查" })[triggerType] || "其他操作";
}

async function notifySyncResult(env, repo, triggerType, status, message, details = {}) {
  if (!["success", "conflict", "error"].includes(status)) return;
  if (!env.SC3_SENDKEY) {
    console.warn("Server酱³ 未配置 SC3_SENDKEY，跳过通知", {
      repository: repo.full_name,
      triggerType,
      syncStatus: status,
    });
    return;
  }
  const succeeded = status === "success";
  const title = (succeeded ? "✅ 分叉仓库同步成功：" : "❌ 分叉仓库同步失败：") + repo.full_name;
  const lines = [
    "**仓库：** [" + repo.full_name + "](https://github.com/" + encodeURIComponent(repo.owner_login) + "/" + encodeURIComponent(repo.repo_name) + ")",
    "**上游：** " + repo.upstream_owner + "/" + repo.upstream_repo,
    "**分支：** " + repo.branch,
    "**触发方式：** " + notificationTriggerLabel(triggerType),
    "**结果：** " + (status === "success" ? "同步成功" : status === "conflict" ? "同步冲突" : "执行失败"),
    "**详情：** " + message,
    "**时间：** " + formatBeijingTime(),
  ];
  if (Number.isFinite(details.behindBy)) lines.push("**上游领先提交数：** " + details.behindBy);
  try {
    const result = await sendServerChanNotification(env, {
      title,
      desp: lines.join("\n\n"),
      tags: "Fork",
      short: repo.full_name + " · " + (succeeded ? "同步成功" : "同步失败"),
    });
    if (!result.ok) {
      console.warn("Server酱³ 推送发送失败", {
        repository: repo.full_name,
        triggerType,
        syncStatus: status,
        skipped: Boolean(result.skipped),
        httpStatus: result.httpStatus || null,
        code: result.code ?? null,
        message: result.message,
      });
    } else {
      console.info("Server酱³ 推送发送成功", {
        repository: repo.full_name,
        triggerType,
        syncStatus: status,
        httpStatus: result.httpStatus,
        code: result.code,
      });
    }
  } catch (error) {
    console.warn("Server酱³ 推送调用异常", {
      repository: repo.full_name,
      triggerType,
      syncStatus: status,
      name: error.name || "Error",
      code: error.code || null,
      message: error.message || "未知推送错误",
      cause: error.cause?.message || null,
      endpointHost: error.endpointHost || null,
      timeoutMs: error.timeoutMs || null,
    });
  }
}

async function claimRepositoryLock(env, repoId) {
  const now = nowSeconds();
  const lockToken = crypto.randomUUID();
  const result = await env.DB.prepare(
    "UPDATE tracked_repositories SET locked_until = ?, lock_token = ? " +
    "WHERE id = ? AND (locked_until IS NULL OR locked_until <= ?)",
  ).bind(now + LOCK_SECONDS, lockToken, repoId, now).run();
  return (result.meta && result.meta.changes || 0) > 0 ? lockToken : null;
}

async function releaseRepositoryLock(env, repoId, lockToken) {
  await env.DB.prepare(
    "UPDATE tracked_repositories SET locked_until = NULL, lock_token = NULL, updated_at = ? " +
    "WHERE id = ? AND lock_token = ?",
  ).bind(new Date().toISOString(), repoId, lockToken).run();
}

function userFacingOperationError(error, fallback) {
  const message = typeof error?.message === "string" ? error.message : "";
  return /[\u3400-\u9fff]/.test(message) ? message : fallback;
}

async function syncRepository(env, repo, triggerType) {
  const lockToken = await claimRepositoryLock(env, repo.id);
  if (!lockToken) return { id: repo.id, status: "skipped", message: "仓库正在同步，跳过本次任务。" };

  try {
    if (triggerType === "cron") {
      const current = await env.DB.prepare(
        "SELECT auto_sync FROM tracked_repositories WHERE id = ?",
      ).bind(repo.id).first();
      if (!current || Number(current.auto_sync) !== 1) {
        return {
          id: repo.id,
          status: "skipped",
          completed: true,
          message: "仓库已暂停自动同步，已取消本次任务。",
        };
      }
    }
    const comparison = await compareForkToUpstream(env.GITHUB_TOKEN, repo);
    const aheadBy = Number(comparison.data && comparison.data.ahead_by || 0);
    const behindBy = Number(comparison.data && comparison.data.behind_by || 0);

    if (behindBy <= 0) {
      const message = aheadBy > 0
        ? "上游没有新提交；Fork 领先上游 " + aheadBy + " 个提交。"
        : "上游没有新提交，当前 Fork 已是最新。";
      await insertSyncLog(env, repo, triggerType, "up_to_date", message, {
        httpStatus: comparison.status, aheadBy, behindBy,
      });
      return { id: repo.id, status: "up_to_date", message, aheadBy, behindBy };
    }

    try {
      // D1 互斥租约覆盖 Cron、批量手动操作和多个浏览器标签页。
      const synced = await withGitHubWriteSlot(
        env,
        () => mergeUpstream(env.GITHUB_TOKEN, repo),
      );
      const message = "同步成功，已将上游的 " + behindBy + " 个新提交快进合并到 Fork。";
      await insertSyncLog(env, repo, triggerType, "success", message, {
        httpStatus: synced.status, aheadBy, behindBy,
      });
      await notifySyncResult(env, repo, triggerType, "success", message, { aheadBy, behindBy });
      return { id: repo.id, status: "success", message, aheadBy, behindBy };
    } catch (error) {
      if (error.status !== 409) throw error;
      const message = "同步冲突：上游领先 " + behindBy + " 个提交，GitHub 无法快进同步。请检查 Fork 中的独有提交。";
      await insertSyncLog(env, repo, triggerType, "conflict", message, {
        httpStatus: error.status, aheadBy, behindBy,
      });
      await notifySyncResult(env, repo, triggerType, "conflict", message, { aheadBy, behindBy });
      return { id: repo.id, status: "conflict", message, aheadBy, behindBy };
    }
  } catch (error) {
    const message = "同步失败：" + userFacingOperationError(error, "GitHub 或数据库操作暂时失败，请检查 Worker 配置和网络连接后重试。");
    await insertSyncLog(env, repo, triggerType, "error", message, { httpStatus: error.status || null });
    await notifySyncResult(env, repo, triggerType, "error", message);
    return {
      id: repo.id,
      status: "error",
      message,
      retryable: Boolean(error.retryable),
      retryAfterSeconds: Number(error.retryAfterSeconds) || 0,
      httpStatus: error.status || null,
    };
  } finally {
    await releaseRepositoryLock(env, repo.id, lockToken);
  }
}

async function checkRepository(env, repo) {
  const lockToken = await claimRepositoryLock(env, repo.id);
  if (!lockToken) return { id: repo.id, status: "skipped", message: "仓库正在执行其他任务，跳过本次检查。" };

  try {
    const comparison = await compareForkToUpstream(env.GITHUB_TOKEN, repo);
    const aheadBy = Number(comparison.data && comparison.data.ahead_by || 0);
    const behindBy = Number(comparison.data && comparison.data.behind_by || 0);
    const status = behindBy > 0 ? "update_available" : "up_to_date";
    const message = behindBy > 0
      ? "检测到上游有 " + behindBy + " 个新提交。本次仅检查，未执行同步。"
      : aheadBy > 0
        ? "上游没有新提交；Fork 领先上游 " + aheadBy + " 个提交。本次仅完成检查。"
        : "上游没有新提交，当前 Fork 已是最新。本次仅完成检查。";

    await insertSyncLog(env, repo, "manual_check", status, message, {
      httpStatus: comparison.status, aheadBy, behindBy,
    });
    return { id: repo.id, status, message, aheadBy, behindBy };
  } catch (error) {
    const message = "检查失败：" + userFacingOperationError(error, "GitHub 或数据库操作暂时失败，请检查 Worker 配置和网络连接后重试。");
    await insertSyncLog(env, repo, "manual_check", "error", message, { httpStatus: error.status || null });
    return {
      id: repo.id,
      status: "error",
      message,
      retryable: Boolean(error.retryable),
      retryAfterSeconds: Number(error.retryAfterSeconds) || 0,
      httpStatus: error.status || null,
    };
  } finally {
    // 手动检查不会触发同步，也不会改变自动同步开关。
    await releaseRepositoryLock(env, repo.id, lockToken);
  }
}

async function enqueueDailySyncJobs(env, scheduleDate) {
  const now = nowSeconds();
  const result = await env.DB.prepare(
    "INSERT OR IGNORE INTO sync_queue (repository_id, schedule_date, status, attempts, available_at) " +
    "SELECT id, ?, 'pending', 0, ? FROM tracked_repositories " +
    "WHERE installation_id = ? AND auto_sync = 1",
  ).bind(scheduleDate, now, PAT_INSTALLATION_ID).run();
  return Number(result.meta && result.meta.changes) || 0;
}

async function ensureDailySchedule(env, scheduleDate) {
  if (!scheduleDate) return 0;
  const state = await env.DB.prepare(
    "SELECT state_value FROM scheduler_state WHERE state_key = 'daily_enqueue_date'",
  ).first();
  if (state?.state_value === scheduleDate) return 0;

  // Mark the day only after enqueue and maintenance succeed. If a run is interrupted,
  // the next minute safely retries; the queue's UNIQUE key makes enqueue idempotent.
  const queued = await enqueueDailySyncJobs(env, scheduleDate);
  await env.DB.prepare("DELETE FROM sync_logs WHERE created_at < datetime('now', '-90 days')").run();
  await env.DB.prepare("DELETE FROM login_attempts WHERE window_started_at < ?").bind(nowSeconds() - 24 * 60 * 60).run();
  await env.DB.prepare("DELETE FROM login_attempt_locks WHERE locked_until <= ?").bind(nowSeconds()).run();
  await env.DB.prepare(
    "DELETE FROM sync_queue WHERE status IN ('completed', 'failed') AND created_at < datetime('now', '-30 days')",
  ).run();
  await env.DB.prepare(
    "INSERT INTO scheduler_state (state_key, state_value, updated_at) VALUES ('daily_enqueue_date', ?, ?) " +
    "ON CONFLICT(state_key) DO UPDATE SET state_value = excluded.state_value, updated_at = excluded.updated_at",
  ).bind(scheduleDate, new Date().toISOString()).run();
  return queued;
}

async function saveSchedulerState(env, stateKey, stateValue) {
  await env.DB.prepare(
    "INSERT INTO scheduler_state (state_key, state_value, updated_at) VALUES (?, ?, ?) " +
    "ON CONFLICT(state_key) DO UPDATE SET state_value = excluded.state_value, updated_at = excluded.updated_at",
  ).bind(stateKey, String(stateValue), new Date().toISOString()).run();
}

async function dailySummaryHasNewQueueItems(env, scheduleDate, sentStateValue) {
  const value = String(sentStateValue || "");
  const separator = value.lastIndexOf("|");
  if (separator >= 0) {
    const previousMaxId = Number(value.slice(separator + 1));
    if (Number.isSafeInteger(previousMaxId) && previousMaxId >= 0) {
      const latest = await env.DB.prepare(
        "SELECT MAX(id) AS max_id FROM sync_queue WHERE schedule_date = ?",
      ).bind(scheduleDate).first();
      return (Number(latest?.max_id) || 0) > previousMaxId;
    }
  }

  // Backward compatibility for sent markers written before the queue watermark existed.
  const sentAt = separator >= 0 ? value.slice(0, separator) : value;
  if (!sentAt) return true;
  const later = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM sync_queue WHERE schedule_date = ? AND created_at > ?",
  ).bind(scheduleDate, sentAt).first();
  return Number(later?.count) > 0;
}

async function maybeSendDailySyncSummary(env, scheduleDate) {
  if (!scheduleDate) return false;

  const sentKey = "daily_summary_sent_" + scheduleDate;
  const retryKey = "daily_summary_retry_" + scheduleDate;
  const sent = await env.DB.prepare(
    "SELECT state_value FROM scheduler_state WHERE state_key = ?",
  ).bind(sentKey).first();
  const isUpdate = Boolean(
    sent && await dailySummaryHasNewQueueItems(env, scheduleDate, sent.state_value),
  );

  if (sent && !isUpdate) {
    // A successful delivery always wins over an obsolete retry marker.
    await env.DB.prepare("DELETE FROM scheduler_state WHERE state_key = ?").bind(retryKey).run();
    return true;
  }

  if (!env.SC3_SENDKEY) {
    console.warn("每日自动同步总结未发送：未配置 SC3_SENDKEY", { scheduleDate });
    return false;
  }

  const unfinished = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM sync_queue WHERE schedule_date = ? AND status IN ('pending', 'processing')",
  ).bind(scheduleDate).first();
  if (Number(unfinished?.count) > 0) return false;

  const grouped = await env.DB.prepare(
    "SELECT result_status, COUNT(*) AS count FROM sync_queue WHERE schedule_date = ? GROUP BY result_status",
  ).bind(scheduleDate).all();
  const counts = {
    success: 0,
    up_to_date: 0,
    conflict: 0,
    error: 0,
    skipped: 0,
  };
  for (const row of grouped.results || []) {
    if (Object.hasOwn(counts, row.result_status)) {
      counts[row.result_status] = Number(row.count) || 0;
    }
  }

  // Store a queue-id watermark with the successful send marker. This detects jobs
  // added later on the same Beijing date without relying on timestamp precision.
  const latestQueue = await env.DB.prepare(
    "SELECT MAX(id) AS max_id FROM sync_queue WHERE schedule_date = ?",
  ).bind(scheduleDate).first();
  const queueWatermark = Number(latestQueue?.max_id) || 0;

  // Recheck after reading the counts. If a job was added while the summary was
  // being assembled, its queue wake-up will run the next attempt after completion.
  const unfinishedAfterRead = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM sync_queue WHERE schedule_date = ? AND status IN ('pending', 'processing')",
  ).bind(scheduleDate).first();
  if (Number(unfinishedAfterRead?.count) > 0) return false;

  const retryState = await env.DB.prepare(
    "SELECT state_value FROM scheduler_state WHERE state_key = ?",
  ).bind(retryKey).first();
  const retryParts = String(retryState?.state_value || "").split(":");
  const previousAttempts = Math.max(0, Number(retryParts[0]) || 0);
  const retryAt = Math.max(0, Number(retryParts[1]) || 0);
  if (retryAt > nowSeconds()) return false;

  const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
  const lines = [
    "**日期：** " + scheduleDate,
    "**检查仓库：** " + total,
    "✅ **同步成功：** " + counts.success,
    "🟢 **已经是最新：** " + counts.up_to_date,
    "⚠️ **同步冲突：** " + counts.conflict,
    "❌ **执行失败：** " + counts.error,
    "⏭ **跳过任务：** " + counts.skipped,
  ];
  if (total === 0) {
    lines.push("", "今天没有开启自动同步的仓库，定时任务已完成检查。");
  } else if (counts.up_to_date === total) {
    lines.push("", "所有仓库均已是最新，没有发现需要同步的上游新提交。");
  } else if (counts.conflict > 0 || counts.error > 0) {
    lines.push("", "部分仓库需要关注，请查看管理页面中的同步记录。");
  } else if (counts.skipped > 0) {
    lines.push("", "有 " + counts.skipped + " 个自动同步任务被跳过，跳过的仓库无法确认是否为最新状态。");
  } else {
    lines.push("", "今日自动同步任务已全部完成。");
  }
  lines.push("", "**完成时间：** " + formatBeijingTime());

  try {
    const result = await sendServerChanNotification(env, {
      title: (isUpdate ? "📊 Fork 自动同步日报更新：" : "📊 Fork 自动同步日报：") + scheduleDate,
      desp: lines.join("\n\n"),
      tags: "Fork",
      short: (isUpdate ? "每日自动同步总结更新 · " : "每日自动同步总结 · ") + scheduleDate,
    });
    if (!result.ok) {
      throw new Error(result.message || "Server酱³ 未确认日报推送成功。");
    }

    await saveSchedulerState(
      env,
      sentKey,
      new Date().toISOString() + "|" + queueWatermark,
    );
    await env.DB.prepare("DELETE FROM scheduler_state WHERE state_key = ?").bind(retryKey).run();
    console.info("每日自动同步总结推送成功", {
      scheduleDate,
      isUpdate,
      queueWatermark,
      total,
      ...counts,
      httpStatus: result.httpStatus || null,
      code: result.code ?? null,
    });
    return true;
  } catch (error) {
    const attempts = previousAttempts + 1;
    const retryDelaySeconds = Math.min(60 * 60, 60 * (2 ** Math.min(attempts - 1, 6)));
    const nextRetryAt = nowSeconds() + retryDelaySeconds;
    await saveSchedulerState(env, retryKey, attempts + ":" + nextRetryAt);
    console.warn("每日自动同步总结推送失败，将自动重试", {
      scheduleDate,
      attempts,
      retryAfterSeconds: retryDelaySeconds,
      name: error?.name || "Error",
      code: error?.code || null,
      message: error?.message || "未知推送错误",
    });
    return false;
  }
}

async function sendReadyDailySyncSummaries(env, currentScheduleDate = null) {
  const dates = new Set();
  if (currentScheduleDate) dates.add(currentScheduleDate);

  const retryRows = await env.DB.prepare(
    "SELECT state_key FROM scheduler_state WHERE substr(state_key, 1, 20) = 'daily_summary_retry_'",
  ).all();
  for (const row of retryRows.results || []) {
    const date = String(row.state_key || "").slice(20);
    if (/^\d{4}-\d{2}-\d{2}$/.test(date)) dates.add(date);
  }

  for (const date of [...dates].sort()) {
    await maybeSendDailySyncSummary(env, date);
  }
}

async function claimQueueJob(env, queueId) {
  const now = nowSeconds();
  const leaseToken = crypto.randomUUID();
  const updated = await env.DB.prepare(
    "UPDATE sync_queue SET status = 'processing', attempts = attempts + 1, lease_until = ?, " +
    "lease_token = ?, updated_at = ? WHERE id = ? AND (" +
    "(status = 'pending' AND available_at <= ?) OR " +
    "(status = 'processing' AND lease_until IS NOT NULL AND lease_until <= ? AND attempts < ?))",
  ).bind(
    now + SYNC_QUEUE_LEASE_SECONDS,
    leaseToken,
    new Date().toISOString(),
    queueId,
    now,
    now,
    SYNC_QUEUE_MAX_ATTEMPTS,
  ).run();

  if (!(Number(updated.meta && updated.meta.changes) > 0)) return null;
  return env.DB.prepare(
    "SELECT q.id AS queue_id, q.schedule_date, q.attempts, q.lease_token AS queue_lease_token, r.* " +
    "FROM sync_queue q JOIN tracked_repositories r ON r.id = q.repository_id " +
    "WHERE q.id = ? AND q.lease_token = ?",
  ).bind(queueId, leaseToken).first();
}

async function settleQueueJob(env, job, result) {
  const now = nowSeconds();
  let status = "completed";
  let availableAt = now;
  let attempts = Number(job.attempts) || 0;
  let lastError = null;

  if (result.completed) {
    status = "completed";
  } else if (result.status === "skipped") {
    status = "pending";
    attempts = Math.max(0, attempts - 1);
    availableAt = now + SYNC_QUEUE_BUSY_RETRY_SECONDS;
    lastError = result.message || "仓库正在执行其他任务。";
  } else if (result.status === "error" && result.retryable && attempts < SYNC_QUEUE_MAX_ATTEMPTS) {
    status = "pending";
    const backoff = queueRetryDelaySeconds(attempts);
    const serverDelay = Number.isFinite(Number(result.retryAfterSeconds))
      ? Math.max(0, Math.ceil(Number(result.retryAfterSeconds)))
      : 0;
    availableAt = now + Math.max(backoff, serverDelay);
    lastError = result.message || "临时错误，等待重试。";
  } else if (result.status === "error") {
    status = "failed";
    lastError = result.message || "任务失败，已达到最大重试次数或错误不可重试。";
  }

  await env.DB.prepare(
    "UPDATE sync_queue SET status = ?, result_status = ?, attempts = ?, available_at = ?, " +
    "lease_until = NULL, lease_token = NULL, last_error = ?, updated_at = ? " +
    "WHERE id = ? AND lease_token = ?",
  ).bind(
    status,
    result.status || "error",
    attempts,
    availableAt,
    lastError ? String(lastError).slice(0, 1000) : null,
    new Date().toISOString(),
    job.queue_id,
    job.queue_lease_token,
  ).run();
}

async function acquireQueueProcessorLock(env) {
  const now = nowSeconds();
  const lockToken = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT OR IGNORE INTO scheduler_locks (lock_name) VALUES ('sync_queue')",
  ).run();
  const result = await env.DB.prepare(
    "UPDATE scheduler_locks SET lock_token = ?, locked_until = ?, updated_at = ? " +
    "WHERE lock_name = 'sync_queue' AND (locked_until IS NULL OR locked_until <= ?)",
  ).bind(
    lockToken,
    now + SYNC_QUEUE_RUN_LEASE_SECONDS,
    new Date().toISOString(),
    now,
  ).run();
  return Number(result.meta && result.meta.changes) > 0 ? lockToken : null;
}

async function releaseQueueProcessorLock(env, lockToken) {
  await env.DB.prepare(
    "UPDATE scheduler_locks SET lock_token = NULL, locked_until = NULL, updated_at = ? " +
    "WHERE lock_name = 'sync_queue' AND lock_token = ?",
  ).bind(new Date().toISOString(), lockToken).run();
}

async function processSyncQueue(env, scheduleDate = null) {
  const processorLockToken = await acquireQueueProcessorLock(env);
  if (!processorLockToken) return;
  try {
    const queued = await ensureDailySchedule(env, scheduleDate);
    if (queued > 0) console.info("已创建每日自动同步队列", { scheduleDate, queued });

    const now = nowSeconds();
    // 此状态需要每分钟检查：最后一次尝试期间 Worker 若中断，到期后标记失败。
    await env.DB.prepare(
      "UPDATE sync_queue SET status = 'failed', result_status = 'error', lease_until = NULL, " +
      "lease_token = NULL, last_error = COALESCE(last_error, '任务执行超时且已达到最大尝试次数。'), updated_at = ? " +
      "WHERE status = 'processing' AND lease_until IS NOT NULL AND lease_until <= ? AND attempts >= ?",
    ).bind(new Date().toISOString(), now, SYNC_QUEUE_MAX_ATTEMPTS).run();

    const candidates = await env.DB.prepare(
      "SELECT id FROM sync_queue WHERE " +
      "(status = 'pending' AND available_at <= ?) OR " +
      "(status = 'processing' AND lease_until IS NOT NULL AND lease_until <= ? AND attempts < ?) " +
      "ORDER BY id ASC LIMIT ?",
    ).bind(now, now, SYNC_QUEUE_MAX_ATTEMPTS, SYNC_QUEUE_BATCH_SIZE).all();

    for (const candidate of candidates.results || []) {
      const job = await claimQueueJob(env, candidate.id);
      if (!job) continue;

      if (Number(job.auto_sync) !== 1) {
        await settleQueueJob(env, job, {
          status: "skipped",
          completed: true,
          message: "仓库已暂停自动同步，已取消本次排队任务。",
        });
        continue;
      }

      try {
        const result = await syncRepository(env, job, "cron");
        await settleQueueJob(env, job, result);
      } catch (error) {
        const retryable = Boolean(error.retryable);
        await settleQueueJob(env, job, {
          status: "error",
          retryable,
          retryAfterSeconds: Number(error.retryAfterSeconds) || 0,
          message: "队列任务异常：" + (error.message || "未知错误"),
        });
        console.error("自动同步队列任务异常", {
          repository: job.full_name,
          attempt: job.attempts,
          message: error.message || "未知错误",
        });
      }
    }

    // The daily digest is emitted only after every queue item for that date is terminal.
    // Older failed digest attempts are retried on later alarms as well.
    await sendReadyDailySyncSummaries(env, scheduleDate);
  } finally {
    await releaseQueueProcessorLock(env, processorLockToken);
  }
}
async function processScheduledTasks(controller, env) {
  const scheduledTime = Number(controller && controller.scheduledTime) || Date.now();
  const scheduleDate = isAfterDailyEnqueueTime(scheduledTime)
    ? beijingDateKey(new Date(scheduledTime))
    : null;
  // 中午之后每分钟检查当天是否已完成入队。D1 状态表保证当天只扫描一次；
  // 若 12:00 的 Cron 未运行成功，后续分钟会补建任务。
  await processSyncQueue(env, scheduleDate);
}



async function getNextQueueWakeTime(env, nowMs = Date.now()) {
  const queue = await env.DB.prepare(
    "SELECT MIN(CASE WHEN status = 'pending' THEN available_at ELSE lease_until END) AS next_at " +
    "FROM sync_queue WHERE status = 'pending' OR (status = 'processing' AND lease_until IS NOT NULL)",
  ).first();
  const nextAtSeconds = Number(queue?.next_at);
  if (!Number.isFinite(nextAtSeconds) || nextAtSeconds <= 0) return null;

  let nextAtMs = nextAtSeconds * 1000;
  const schedulerLock = await env.DB.prepare(
    "SELECT locked_until FROM scheduler_locks WHERE lock_name = 'sync_queue'",
  ).first();
  const lockedUntilMs = Number(schedulerLock?.locked_until) * 1000;
  if (Number.isFinite(lockedUntilMs) && lockedUntilMs > nowMs) {
    nextAtMs = Math.max(nextAtMs, lockedUntilMs);
  }

  // If there is still due work after this batch, avoid a tight loop and continue in one minute.
  return nextAtMs <= nowMs ? nowMs + 60 * 1000 : Math.max(nowMs + 1000, nextAtMs);
}

async function getNextDailySummaryRetryTime(env, nowMs = Date.now()) {
  if (!env.SC3_SENDKEY) return null;
  const retries = await env.DB.prepare(
    "SELECT state_key, state_value FROM scheduler_state WHERE substr(state_key, 1, 20) = 'daily_summary_retry_'",
  ).all();
  let nextRetryMs = null;
  for (const row of retries.results || []) {
    const date = String(row.state_key || "").slice(20);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;

    const sent = await env.DB.prepare(
      "SELECT state_value FROM scheduler_state WHERE state_key = ?",
    ).bind("daily_summary_sent_" + date).first();
    if (sent && !await dailySummaryHasNewQueueItems(env, date, sent.state_value)) {
      await env.DB.prepare("DELETE FROM scheduler_state WHERE state_key = ?").bind(row.state_key).run();
      continue;
    }

    // Queue wake-ups already cover pending and leased jobs. Do not let an expired
    // digest retry override the queue's real due time with a one-second alarm.
    const unfinished = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM sync_queue WHERE schedule_date = ? AND status IN ('pending', 'processing')",
    ).bind(date).first();
    if (Number(unfinished?.count) > 0) continue;

    const retryAtSeconds = Number(String(row.state_value || "").split(":")[1]);
    if (!Number.isFinite(retryAtSeconds) || retryAtSeconds <= 0) continue;
    const retryAtMs = Math.max(nowMs + 1000, retryAtSeconds * 1000);
    nextRetryMs = nextRetryMs === null ? retryAtMs : Math.min(nextRetryMs, retryAtMs);
  }
  return nextRetryMs;
}

async function getNextSchedulerAlarmTime(env, nowMs = Date.now()) {
  const dailyAt = nextBeijingNoonTimestamp(nowMs);
  const queueAt = await getNextQueueWakeTime(env, nowMs);
  const summaryAt = await getNextDailySummaryRetryTime(env, nowMs);
  return Math.min(dailyAt, queueAt ?? dailyAt, summaryAt ?? dailyAt);
}

async function ensureBackgroundScheduler(env) {
  if (!env.SCHEDULER) return;
  const id = env.SCHEDULER.idFromName("global-fork-sync-scheduler");
  await env.SCHEDULER.get(id).ensureScheduled();
}

async function wakeBackgroundScheduler(env) {
  if (!env.SCHEDULER) return;
  const id = env.SCHEDULER.idFromName("global-fork-sync-scheduler");
  await env.SCHEDULER.get(id).wake();
}

/**
 * A single, durable scheduler for the application. The alarm is normally set
 * for the next Beijing noon, and is moved forward whenever work is queued.
 * Queue retries and batches are scheduled from their actual due times rather
 * than polling every minute.
 */
export class ForkSyncScheduler extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
  }

  async ensureScheduled() {
    const currentAlarm = await this.ctx.storage.getAlarm();
    if (currentAlarm !== null) return { scheduled: true, scheduledAt: currentAlarm };

    const now = Date.now();
    const initialAlarm = isAfterDailyEnqueueTime(now)
      ? now + 1000
      : await getNextSchedulerAlarmTime(this.env, now);
    await this.ctx.storage.setAlarm(initialAlarm);
    return { scheduled: true, scheduledAt: initialAlarm };
  }

  async wake() {
    const wakeAt = Date.now() + 1000;
    const currentAlarm = await this.ctx.storage.getAlarm();
    if (currentAlarm === null || currentAlarm > wakeAt) {
      await this.ctx.storage.setAlarm(wakeAt);
    }
    return { scheduled: true, scheduledAt: Math.min(currentAlarm ?? wakeAt, wakeAt) };
  }

  async alarm(alarmInfo) {
    try {
      await processScheduledTasks({ scheduledTime: Date.now() }, this.env);
      const nextAlarm = await getNextSchedulerAlarmTime(this.env, Date.now());

      // A repository can be enabled while this alarm is processing. Its API
      // request may already have moved the alarm earlier; never overwrite it.
      const requestedAlarm = await this.ctx.storage.getAlarm();
      if (requestedAlarm === null || requestedAlarm > nextAlarm) {
        await this.ctx.storage.setAlarm(nextAlarm);
      }
    } catch (error) {
      console.error("Durable Object 自动同步调度失败", {
        retryCount: Number(alarmInfo?.retryCount) || 0,
        message: error?.message || "未知错误",
      });

      // Alarms are retried automatically for a limited number of attempts.
      // Schedule our own retry as well so a prolonged D1/GitHub outage does
      // not leave automatic sync dormant until tomorrow's daily alarm.
      const retryAt = Date.now() + 60 * 1000;
      const requestedAlarm = await this.ctx.storage.getAlarm();
      if (requestedAlarm === null || requestedAlarm > retryAt) {
        await this.ctx.storage.setAlarm(retryAt);
      }
    }
  }
}

async function handleAuth(request, env) {
  const pathname = new URL(request.url).pathname;
  if (pathname === "/auth/login" && request.method === "POST") {
    if (!isSameOrigin(request)) return json({ error: "Origin 校验失败" }, 403);
    const missing = requiredSecrets(env);
    if (missing.length) return json({ error: "Worker 尚未配置：" + missing.join(", ") }, 500);

    const rate = await loginRateLimit(env, request);
    if (!rate.allowed) {
      return json({ error: "登录尝试次数过多，请 " + Math.ceil(rate.retryAfter / 60) + " 分钟后再试。" }, 429, {
        "Retry-After": String(rate.retryAfter),
      });
    }

    const loginLockToken = crypto.randomUUID();
    const loginLock = await acquireLoginAttempt(env.DB, rate.ipHash, loginLockToken, nowSeconds());
    if (!loginLock.allowed) {
      const retryAfter = Math.max(1, Number(loginLock.retryAfter) || 1);
      const locked = loginLock.reason === "rate_limited";
      return json({
        error: locked
          ? "登录尝试次数过多，请 " + Math.ceil(retryAfter / 60) + " 分钟后再试。"
          : "正在验证此客户端的登录请求，请稍后重试。",
      }, locked ? 429 : 409, { "Retry-After": String(retryAfter) });
    }

    const body = await request.json().catch(() => ({}));
    const password = typeof body.password === "string" ? body.password : "";
    if (!password || password.length > 512 || !safeEqual(password, env.ADMIN_PASSWORD)) {
      const failure = await recordLoginFailureAtomic(
        env.DB,
        rate.ipHash,
        nowSeconds(),
        LOGIN_WINDOW_SECONDS,
        LOGIN_MAX_ATTEMPTS,
        LOGIN_LOCK_SECONDS,
      );
      const lockedUntil = Number(failure && failure.locked_until) || 0;
      if (lockedUntil > nowSeconds()) {
        const retryAfter = lockedUntil - nowSeconds();
        await releaseLoginAttempt(env.DB, rate.ipHash, loginLockToken);
        return json({ error: "登录尝试次数过多，请 " + Math.ceil(retryAfter / 60) + " 分钟后再试。" }, 429, {
          "Retry-After": String(retryAfter),
        });
      }
      await releaseLoginAttempt(env.DB, rate.ipHash, loginLockToken);
      return json({ error: "管理员密码错误。连续输错 5 次后会暂时锁定登录。" }, 401);
    }

    try {
      const user = await getAuthenticatedGitHubUser(env.GITHUB_TOKEN);
      await env.DB.prepare(
        "INSERT INTO users (github_user_id, login, avatar_url, last_login_at) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT(github_user_id) DO UPDATE SET login = excluded.login, " +
        "avatar_url = excluded.avatar_url, last_login_at = excluded.last_login_at",
      ).bind(user.id, user.login, user.avatar_url || null, new Date().toISOString()).run();
      await env.DB.prepare(
        "INSERT INTO installations (installation_id, account_login, account_type, github_user_id) VALUES (?, ?, 'User', ?) " +
        "ON CONFLICT(installation_id) DO UPDATE SET account_login = excluded.account_login, " +
        "account_type = 'User', github_user_id = excluded.github_user_id",
      ).bind(PAT_INSTALLATION_ID, user.login, user.id).run();
      await clearLoginFailures(env, rate.ipHash);
      await releaseLoginAttempt(env.DB, rate.ipHash, loginLockToken);
      const cookie = await createSessionCookie(user, env.SESSION_SECRET, request.url);
      return json({ ok: true, user: { id: user.id, login: user.login, avatar_url: user.avatar_url || null } }, 200, {
        "Set-Cookie": cookie,
      });
    } catch (error) {
      await releaseLoginAttempt(env.DB, rate.ipHash, loginLockToken).catch(() => {});
      console.error("GitHub PAT 验证失败", { status: error.status || null, message: error.message });
      const detail = typeof error.message === "string" && /[\u3400-\u9fff]/.test(error.message)
        ? error.message
        : "请检查 PAT、数据库配置和网络连接。";
      return json({ error: "无法验证 GITHUB_TOKEN：" + detail }, error.status === 401 ? 401 : 502);
    }
  }

  if (pathname === "/auth/logout" && request.method === "POST") {
    if (!isSameOrigin(request)) return json({ error: "Origin 校验失败" }, 403);
    return json({ ok: true }, 200, { "Set-Cookie": await clearSessionCookie(request.url) });
  }
  return null;
}

async function handleApi(request, env, url) {
  const pathname = url.pathname;
  const session = await currentSession(request, env);
  const method = request.method;

  if (pathname === "/api/health" && method === "GET") {
    const missing = requiredSecrets(env);
    return json({ ok: missing.length === 0, missingSecrets: missing, authMode: "fine-grained-pat" });
  }

  if (pathname === "/api/me" && method === "GET") {
    if (!session) return json({ user: null, installation: null });
    try {
      await ensureBackgroundScheduler(env);
    } catch (error) {
      console.error("自动同步调度器初始化失败", { message: error.message || "未知错误" });
    }
    const user = await env.DB.prepare(
      "SELECT github_user_id AS id, login, avatar_url FROM users WHERE github_user_id = ?",
    ).bind(session.id).first();
    const installation = await installationForUser(env, session);
    return json({
      user,
      installation: installation ? {
        installation_id: installation.installation_id,
        account_login: installation.account_login,
        account_type: installation.account_type,
      } : null,
    });
  }

  if (!session) return json({ error: "请先使用管理员密码登录。" }, 401);
  if (["POST", "PATCH", "DELETE", "PUT"].includes(method) && !isSameOrigin(request)) {
    return json({ error: "Origin 校验失败" }, 403);
  }

  if (pathname === "/api/notifications/status" && method === "GET") {
    const configured = Boolean(env.SC3_SENDKEY);
    const validFormat = configured && /^sctp\d+t[A-Za-z0-9._~-]+$/.test(env.SC3_SENDKEY.trim());
    return json({ configured, validFormat });
  }

  if (pathname === "/api/notifications/test" && method === "POST") {
    if (!env.SC3_SENDKEY) return json({ error: "尚未配置 SC3_SENDKEY。请先在 Cloudflare Worker 的 Variables and Secrets 中添加 Secret。" }, 400);
    const result = await sendServerChanNotification(env, {
      title: "分叉仓库自动同步管理器：通知测试",
      desp: "✅ **Server酱³ 通知已成功连接。**\n\n之后仓库同步成功或发生同步失败时，将通过此渠道发送通知。",
      tags: "Fork",
      short: "Server酱³ 通知测试成功",
    });
    if (!result.ok) return json({ error: result.message, httpStatus: result.httpStatus || null, code: result.code }, 502);
    return json({ ok: true, message: "测试通知已发送，请检查 Server酱³ App。" });
  }

  if (pathname === "/api/github/forks" && method === "GET") {
    const installation = await requireInstallation(env, session);
    const discovered = await listForks(env);
    const tracked = await env.DB.prepare(
      "SELECT github_repo_id FROM tracked_repositories WHERE installation_id = ?",
    ).bind(installation.installation_id).all();
    const trackedIds = new Set((tracked.results || []).map((item) => Number(item.github_repo_id)));
    return json({
      repositories: discovered.repositories.map((repo) => ({ ...repo, tracked: trackedIds.has(Number(repo.id)) })),
      diagnostics: discovered.diagnostics,
    });
  }

  if (pathname === "/api/repos" && method === "GET") {
    return json({ repositories: await getTrackedRepositories(env, session) });
  }

  if (pathname === "/api/repos/import" && method === "POST") {
    const installation = await requireInstallation(env, session);
    const body = await request.json().catch(() => ({}));
    const ids = Array.isArray(body.repository_ids)
      ? Array.from(new Set(body.repository_ids.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0)))
      : [];
    if (!ids.length || ids.length > 200) return json({ error: "请选择 1 到 200 个仓库。" }, 400);

    const discovered = await listForks(env);
    const lookup = new Map(discovered.repositories.map((repo) => [Number(repo.id), repo]));
    let imported = 0;
    const skipped = [];
    for (const id of ids) {
      const repo = lookup.get(id);
      if (!repo) {
        skipped.push({ id, reason: "该仓库不在当前 Fine-grained PAT 的授权范围内，或已不是 Fork。" });
        continue;
      }
      if (!repo.compatible) {
        skipped.push({ id, reason: "Fork 默认分支 " + repo.default_branch + " 与上游默认分支 " +
          repo.upstream_default_branch + " 不同，暂不自动导入。" });
        continue;
      }
      await env.DB.prepare(
        "INSERT INTO tracked_repositories " +
        "(installation_id, github_repo_id, owner_login, repo_name, full_name, upstream_owner, upstream_repo, " +
        "branch, upstream_branch, auto_sync) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0) " +
        "ON CONFLICT(github_repo_id) DO UPDATE SET installation_id = excluded.installation_id, " +
        "owner_login = excluded.owner_login, repo_name = excluded.repo_name, full_name = excluded.full_name, " +
        "upstream_owner = excluded.upstream_owner, upstream_repo = excluded.upstream_repo, " +
        "branch = excluded.branch, upstream_branch = excluded.upstream_branch, " +
        "updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
      ).bind(
        installation.installation_id, repo.id, repo.owner_login, repo.name, repo.full_name,
        repo.upstream_owner, repo.upstream_repo, repo.default_branch, repo.default_branch,
      ).run();
      imported++;
    }
    return json({ imported, skipped });
  }

  const repoRoute = routeId(pathname, "/api/repos");
  if (repoRoute && repoRoute.action === "check" && method === "POST") {
    const repo = await getTrackedRepositoryForUser(env, session, repoRoute.id);
    return json(await checkRepository(env, repo));
  }

  if (repoRoute && repoRoute.action === "sync" && method === "POST") {
    const repo = await getTrackedRepositoryForUser(env, session, repoRoute.id);
    return json(await syncRepository(env, repo, "manual"));
  }

  if (repoRoute && !repoRoute.action && method === "PATCH") {
    const repo = await getTrackedRepositoryForUser(env, session, repoRoute.id);
    const body = await request.json().catch(() => ({}));
    const autoSync = typeof body.auto_sync === "boolean" ? (body.auto_sync ? 1 : 0) : Number(repo.auto_sync);
    await env.DB.prepare(
      "UPDATE tracked_repositories SET auto_sync = ?, updated_at = ? WHERE id = ?",
    ).bind(autoSync, new Date().toISOString(), repo.id).run();
    if (autoSync === 1 && Number(repo.auto_sync) !== 1 && isAfterDailyEnqueueTime(Date.now())) {
      await env.DB.prepare(
        "INSERT OR IGNORE INTO sync_queue (repository_id, schedule_date, status, attempts, available_at) " +
        "SELECT id, ?, 'pending', 0, ? FROM tracked_repositories " +
        "WHERE id = ? AND installation_id = ? AND auto_sync = 1",
      ).bind(beijingDateKey(), nowSeconds(), repo.id, PAT_INSTALLATION_ID).run();
      try {
        await wakeBackgroundScheduler(env);
      } catch (error) {
        console.error("自动同步队列唤醒失败", { message: error.message || "未知错误" });
      }
    }
    return json({ ok: true });
  }

  if (repoRoute && !repoRoute.action && method === "DELETE") {
    const repo = await getTrackedRepositoryForUser(env, session, repoRoute.id);
    await env.DB.prepare("DELETE FROM tracked_repositories WHERE id = ?").bind(repo.id).run();
    return json({ ok: true });
  }

  if (pathname === "/api/sync-all" && method === "POST") {
    const repositories = await getTrackedRepositories(env, session);
    const body = await request.json().catch(() => ({}));
    const offset = Math.floor(Math.max(0, Math.min(repositories.length, Number(body.offset) || 0)));
    const targets = repositories.slice(offset, offset + MANUAL_SYNC_BATCH_SIZE);
    const fullRows = [];
    for (const item of targets) {
      const row = await env.DB.prepare(
        "SELECT * FROM tracked_repositories WHERE id = ? AND installation_id = ?",
      ).bind(item.id, PAT_INSTALLATION_ID).first();
      if (row) fullRows.push(row);
    }
    const results = [];
    for (const repo of fullRows) results.push(await syncRepository(env, repo, "manual_all"));
    const nextOffset = offset + targets.length < repositories.length ? offset + targets.length : null;
    return json({ results, total: repositories.length, next_offset: nextOffset });
  }

  if (pathname === "/api/logs" && method === "GET") {
    const installation = await requireInstallation(env, session);
    const requestedLimit = Number(url.searchParams.get("limit") || 50);
    const limit = Math.min(100, Math.max(1, Number.isFinite(requestedLimit) ? requestedLimit : 50));
    const result = await env.DB.prepare(
      "SELECT l.id, l.repository_id, r.full_name, l.trigger_type, l.status, l.http_status, " +
      "l.ahead_by, l.behind_by, l.message, l.created_at FROM sync_logs l " +
      "JOIN tracked_repositories r ON r.id = l.repository_id " +
      "WHERE r.installation_id = ? ORDER BY l.id DESC LIMIT ?",
    ).bind(installation.installation_id, limit).all();
    return json({ logs: result.results || [] });
  }

  return json({ error: "API 路由不存在。" }, 404);
}

function withSecurityHeaders(response) {
  const headers = new Headers(response.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  headers.set("Content-Security-Policy", "default-src 'self'; img-src 'self' https://avatars.githubusercontent.com data:; style-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname.startsWith("/auth/")) {
        const response = await handleAuth(request, env);
        if (response) return withSecurityHeaders(response);
      }
      if (url.pathname.startsWith("/api/")) {
        return withSecurityHeaders(await handleApi(request, env, url));
      }
      if (!env.ASSETS) return json({ error: "网页静态资源配置缺失，请检查 Worker 的静态资源绑定。" }, 500);
      return withSecurityHeaders(await env.ASSETS.fetch(request));
    } catch (error) {
      console.error("请求处理失败", error);
      const message = typeof error.message === "string" && /[\u3400-\u9fff]/.test(error.message)
        ? error.message
        : "服务器处理请求时发生错误，请稍后重试。";
      return withSecurityHeaders(json({ error: message }, Number(error.status) || 500));
    }
  },

  async scheduled(controller, env, ctx) {
    ctx.waitUntil(processScheduledTasks(controller, env).catch((error) => {
      console.error("定时调度执行失败", error);
    }));
  },
};