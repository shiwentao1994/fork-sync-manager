import {
  compareForkToUpstream,
  exchangeOAuthCode,
  getAppInstallation,
  getAuthenticatedGitHubUser,
  getInstallationToken,
  listInstallationRepositories,
  mergeUpstream,
} from "./github.js";
import { sendServerChanNotification } from "./notifications.js";
import {
  clearSessionCookie,
  createSessionCookie,
  isSameOrigin,
  json,
  randomToken,
  readSession,
  redirect,
} from "./security.js";

const ALLOWED_INTERVALS = new Set([60, 360, 720, 1440]);
const CRON_BATCH_SIZE = 10;
const LOCK_SECONDS = 120;
const OAUTH_STATE_COOKIE = "forksync_oauth_state";

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

function cookieValue(request, name) {
  const header = request.headers.get("Cookie") || "";
  const item = header.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${name}=`));
  return item ? item.slice(name.length + 1) : null;
}

function requiredSecrets(env) {
  const missing = [
    "GITHUB_APP_ID",
    "GITHUB_APP_CLIENT_ID",
    "GITHUB_APP_CLIENT_SECRET",
    "GITHUB_APP_SLUG",
    "GITHUB_APP_PRIVATE_KEY",
    "SESSION_SECRET",
  ].filter((key) => !env[key]);
  return missing;
}

async function currentSession(request, env) {
  if (!env.SESSION_SECRET) return null;
  return readSession(request, env.SESSION_SECRET);
}

async function installationForUser(env, session) {
  if (!session) return null;
  return env.DB.prepare(
    "SELECT installation_id, account_login, account_type, github_user_id FROM installations WHERE github_user_id = ? ORDER BY created_at DESC LIMIT 1",
  ).bind(session.id).first();
}

async function requireInstallation(env, session) {
  const installation = await installationForUser(env, session);
  if (!installation) {
    const error = new Error("请先安装并关联 GitHub App。");
    error.status = 409;
    throw error;
  }
  return installation;
}

function routeId(pathname, prefix) {
  if (!pathname.startsWith(`${prefix}/`)) return null;
  const parts = pathname.slice(prefix.length + 1).split("/");
  if (!/^\d+$/.test(parts[0]) || parts.length > 2) return null;
  if (parts.length === 2 && parts[1] !== "sync") return null;
  return { id: Number(parts[0]), action: parts[1] || null };
}

async function listForks(env, installationId) {
  const token = await getInstallationToken(env, installationId);
  const repositories = await listInstallationRepositories(token);
  return repositories
    .filter((repo) => repo.fork && repo.parent && repo.owner?.login)
    .map((repo) => ({
      id: repo.id,
      name: repo.name,
      full_name: repo.full_name,
      owner_login: repo.owner.login,
      default_branch: repo.default_branch,
      upstream_full_name: repo.parent.full_name,
      upstream_owner: repo.parent.owner?.login || repo.parent.full_name.split("/")[0],
      upstream_repo: repo.parent.name,
      upstream_default_branch: repo.parent.default_branch,
      compatible: repo.default_branch === repo.parent.default_branch,
      private: Boolean(repo.private),
      html_url: repo.html_url,
      description: repo.description || "",
    }))
    .sort((a, b) => a.full_name.localeCompare(b.full_name));
}

async function getTrackedRepositories(env, session) {
  const installation = await requireInstallation(env, session);
  const result = await env.DB.prepare(
    `SELECT id, github_repo_id, owner_login, repo_name, full_name,
            upstream_owner, upstream_repo, branch, upstream_branch,
            auto_sync, interval_minutes, next_check_at, last_sync_at,
            last_status, last_message, created_at
       FROM tracked_repositories
      WHERE installation_id = ?
      ORDER BY full_name COLLATE NOCASE`,
  ).bind(installation.installation_id).all();
  return result.results || [];
}

async function getTrackedRepositoryForUser(env, session, id) {
  const installation = await requireInstallation(env, session);
  const repo = await env.DB.prepare(
    "SELECT * FROM tracked_repositories WHERE id = ? AND installation_id = ?",
  ).bind(id, installation.installation_id).first();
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
    `INSERT INTO sync_logs
      (repository_id, trigger_type, status, http_status, ahead_by, behind_by, message)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    repo.id,
    triggerType,
    status,
    extra.httpStatus ?? null,
    extra.aheadBy ?? null,
    extra.behindBy ?? null,
    safeMessage,
  ).run();
  await env.DB.prepare(
    `UPDATE tracked_repositories
        SET last_sync_at = ?, last_status = ?, last_message = ?, updated_at = ?
      WHERE id = ?`,
  ).bind(new Date().toISOString(), status, safeMessage, new Date().toISOString(), repo.id).run();
}

function notificationTriggerLabel(triggerType) {
  return ({ cron: "自动定时任务", manual: "手动同步", manual_all: "批量手动同步" })[triggerType] || triggerType;
}

async function notifySyncResult(env, repo, triggerType, status, message, details = {}) {
  if (!env.SC3_SENDKEY || !["success", "conflict", "error"].includes(status)) return;

  const succeeded = status === "success";
  const title = `${succeeded ? "✅ 分叉仓库同步成功" : "❌ 分叉仓库同步失败"}：${repo.full_name}`;
  const lines = [
    `**仓库：** [${repo.full_name}](https://github.com/${encodeURIComponent(repo.owner_login)}/${encodeURIComponent(repo.repo_name)})`,
    `**上游：** ${repo.upstream_owner}/${repo.upstream_repo}`,
    `**分支：** ${repo.branch}`,
    `**触发方式：** ${notificationTriggerLabel(triggerType)}`,
    `**结果：** ${status === "success" ? "同步成功" : status === "conflict" ? "同步冲突" : "执行失败"}`,
    `**详情：** ${message}`,
    `**时间：** ${new Date().toISOString()}`,
  ];
  if (Number.isFinite(details.behindBy)) lines.push(`**上游领先提交数：** ${details.behindBy}`);

  try {
    const result = await sendServerChanNotification(env, {
      title,
      desp: lines.join("\n\n"),
      tags: succeeded ? "分叉仓库同步|同步成功" : "分叉仓库同步|同步失败",
      short: `${repo.full_name} · ${succeeded ? "同步成功" : "同步失败"}`,
    });
    if (!result.ok) {
      console.warn("Server酱³ 推送发送失败", {
        repository: repo.full_name,
        httpStatus: result.httpStatus || null,
        code: result.code,
        message: result.message,
      });
    }
  } catch (error) {
    // 推送服务暂时不可用时，不能回滚或误报 GitHub 同步本身的结果。
    console.warn("Server酱³ 推送调用异常", {
      repository: repo.full_name,
      message: error.message || "未知推送错误",
    });
  }
}

async function claimRepositoryLock(env, repoId) {
  const now = nowSeconds();
  const result = await env.DB.prepare(
    `UPDATE tracked_repositories
        SET locked_until = ?
      WHERE id = ? AND (locked_until IS NULL OR locked_until < ?)`,
  ).bind(now + LOCK_SECONDS, repoId, now).run();
  return (result.meta?.changes || 0) > 0;
}

async function syncRepository(env, repo, triggerType, token = null, referenceTimeSeconds = nowSeconds()) {
  const claimed = await claimRepositoryLock(env, repo.id);
  if (!claimed) {
    return { id: repo.id, status: "skipped", message: "仓库正在同步，跳过本次任务。" };
  }

  const installationId = repo.installation_id;
  let finalStatus = "error";
  let response = { id: repo.id, status: "error", message: "同步失败" };
  try {
    const installationToken = token || await getInstallationToken(env, installationId);
    const comparison = await compareForkToUpstream(installationToken, repo);
    const aheadBy = Number(comparison.data?.ahead_by || 0);
    const behindBy = Number(comparison.data?.behind_by || 0);

    if (behindBy <= 0) {
      finalStatus = "up_to_date";
      const message = aheadBy > 0
        ? `上游没有新提交；Fork 领先上游 ${aheadBy} 个提交。`
        : "上游没有新提交，当前 Fork 已是最新。";
      await insertSyncLog(env, repo, triggerType, finalStatus, message, {
        httpStatus: comparison.status,
        aheadBy,
        behindBy,
      });
      response = { id: repo.id, status: finalStatus, message, aheadBy, behindBy };
      return response;
    }

    try {
      const synced = await mergeUpstream(installationToken, repo);
      finalStatus = "success";
      const message = synced.data?.message || `同步成功，上游领先 ${behindBy} 个提交。`;
      await insertSyncLog(env, repo, triggerType, finalStatus, message, {
        httpStatus: synced.status,
        aheadBy,
        behindBy,
      });
      await notifySyncResult(env, repo, triggerType, finalStatus, message, { aheadBy, behindBy });
      response = { id: repo.id, status: finalStatus, message, aheadBy, behindBy };
      return response;
    } catch (error) {
      if (error.status === 409) {
        finalStatus = "conflict";
        const message = `同步冲突：上游领先 ${behindBy} 个提交，GitHub 无法快进同步。请检查 Fork 中的独有提交。`;
        await insertSyncLog(env, repo, triggerType, finalStatus, message, {
          httpStatus: error.status,
          aheadBy,
          behindBy,
        });
        await notifySyncResult(env, repo, triggerType, finalStatus, message, { aheadBy, behindBy });
        response = { id: repo.id, status: finalStatus, message, aheadBy, behindBy };
        return response;
      }
      throw error;
    }
  } catch (error) {
    finalStatus = "error";
    const message = `同步失败（${error.status || "网络/运行时"}）：${error.message || "未知错误"}`;
    await insertSyncLog(env, repo, triggerType, finalStatus, message, {
      httpStatus: error.status || null,
    });
    await notifySyncResult(env, repo, triggerType, finalStatus, message);
    response = { id: repo.id, status: finalStatus, message };
    return response;
  } finally {
    // 自动 Cron 同步使用 Cloudflare 计划触发时间作为基准，避免实际执行的几秒偏差错过下一轮整点。
    // 手动同步则使用调用时刻作为基准，下一次自动检查在所选间隔到期后进行。
    const nextCheckAt = repo.auto_sync
      ? referenceTimeSeconds + (Number(repo.interval_minutes) || 60) * 60
      : null;
    await env.DB.prepare(
      "UPDATE tracked_repositories SET locked_until = NULL, next_check_at = ?, updated_at = ? WHERE id = ?",
    ).bind(nextCheckAt, new Date().toISOString(), repo.id).run();
  }
}

async function processCron(env, scheduledTimeSeconds = nowSeconds()) {
  const now = nowSeconds();
  await env.DB.prepare("DELETE FROM oauth_states WHERE expires_at < ?").bind(now).run();
  await env.DB.prepare("DELETE FROM sync_logs WHERE created_at < datetime('now', '-90 days')").run();

  const due = await env.DB.prepare(
    `SELECT * FROM tracked_repositories
      WHERE auto_sync = 1
        AND next_check_at IS NOT NULL
        AND next_check_at <= ?
        AND (locked_until IS NULL OR locked_until < ?)
      ORDER BY next_check_at ASC
      LIMIT ?`,
  ).bind(now, now, CRON_BATCH_SIZE).all();

  const tokenCache = new Map();
  for (const repo of (due.results || [])) {
    try {
      let token = tokenCache.get(repo.installation_id);
      if (!token) {
        token = await getInstallationToken(env, repo.installation_id);
        tokenCache.set(repo.installation_id, token);
      }
      await syncRepository(env, repo, "cron", token, scheduledTimeSeconds);
    } catch (error) {
      const message = `自动同步任务失败：${error.message || "未知错误"}`;
      await insertSyncLog(env, repo, "cron", "error", message, { httpStatus: error.status || null });
      await notifySyncResult(env, repo, "cron", "error", message);
      await env.DB.prepare(
        "UPDATE tracked_repositories SET next_check_at = ?, locked_until = NULL WHERE id = ?",
      ).bind(nowSeconds() + 15 * 60, repo.id).run();
    }
  }
}

async function handleAuth(request, env, url) {
  const pathname = url.pathname;
  if (pathname === "/auth/login" && request.method === "GET") {
    const missing = requiredSecrets(env);
    if (missing.length) return json({ error: `Worker 尚未配置：${missing.join(", ")}` }, 500);
    const state = randomToken(32);
    const expiresAt = nowSeconds() + 600;
    await env.DB.prepare("INSERT INTO oauth_states (state, expires_at) VALUES (?, ?)").bind(state, expiresAt).run();
    const callback = new URL("/auth/callback", request.url).toString();
    const authorize = new URL("https://github.com/login/oauth/authorize");
    authorize.searchParams.set("client_id", env.GITHUB_APP_CLIENT_ID);
    authorize.searchParams.set("redirect_uri", callback);
    authorize.searchParams.set("state", state);
    authorize.searchParams.set("allow_signup", "false");
    const secure = url.protocol === "https:" ? "; Secure" : "";
    const stateCookie = `${OAUTH_STATE_COOKIE}=${state}; Path=/auth/callback; HttpOnly; SameSite=Lax; Max-Age=600${secure}`;
    return redirect(authorize.toString(), 302, { "Set-Cookie": stateCookie });
  }

  if (pathname === "/auth/callback" && request.method === "GET") {
    const state = url.searchParams.get("state");
    const code = url.searchParams.get("code");
    if (!state || !code) return redirect("/?auth_error=missing_oauth_parameters");
    if (cookieValue(request, OAUTH_STATE_COOKIE) !== state) return redirect("/?auth_error=oauth_state_cookie_mismatch");
    const saved = await env.DB.prepare("SELECT state FROM oauth_states WHERE state = ? AND expires_at >= ?")
      .bind(state, nowSeconds()).first();
    await env.DB.prepare("DELETE FROM oauth_states WHERE state = ?").bind(state).run();
    if (!saved) return redirect("/?auth_error=invalid_or_expired_state");
    try {
      const callback = new URL("/auth/callback", request.url).toString();
      const userToken = await exchangeOAuthCode(env, code, callback);
      const user = await getAuthenticatedGitHubUser(userToken);
      await env.DB.prepare(
        `INSERT INTO users (github_user_id, login, avatar_url, last_login_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(github_user_id) DO UPDATE SET
           login = excluded.login,
           avatar_url = excluded.avatar_url,
           last_login_at = excluded.last_login_at`,
      ).bind(user.id, user.login, user.avatar_url || null, new Date().toISOString()).run();
      const cookie = await createSessionCookie(user, env.SESSION_SECRET, request.url);
      return redirect("/", 302, { "Set-Cookie": cookie });
    } catch (error) {
      return redirect(`/?auth_error=${encodeURIComponent(error.message || "oauth_failed")}`);
    }
  }

  if (pathname === "/auth/install" && request.method === "GET") {
    const session = await currentSession(request, env);
    if (!session) return redirect("/auth/login");
    if (!env.GITHUB_APP_SLUG) return json({ error: "GITHUB_APP_SLUG 未配置" }, 500);
    return redirect(`https://github.com/apps/${encodeURIComponent(env.GITHUB_APP_SLUG)}/installations/new`);
  }

  if (pathname === "/auth/installed" && request.method === "GET") {
    const session = await currentSession(request, env);
    const installationId = url.searchParams.get("installation_id");
    if (!session) return redirect(`/?auth_error=${encodeURIComponent("请先登录后再安装 GitHub 应用。")}`);
    if (!installationId || !/^\d+$/.test(installationId)) return redirect("/?auth_error=missing_installation_id");
    try {
      // 不能直接信任查询参数中的 installation_id；必须用应用 JWT 向 GitHub 验证，
      // 并确认该安装确实属于当前登录的个人 GitHub 账号。
      const installation = await getAppInstallation(env, installationId);
      const account = installation.data?.account;
      if (!account?.login || account.login.toLowerCase() !== session.login.toLowerCase()) {
        return redirect("/?auth_error=installation_account_mismatch");
      }
      await env.DB.prepare(
        `INSERT INTO installations (installation_id, account_login, account_type, github_user_id)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(installation_id) DO UPDATE SET
           account_login = excluded.account_login,
           account_type = excluded.account_type,
           github_user_id = excluded.github_user_id`,
      ).bind(Number(installationId), account.login, account.type || "User", session.id).run();
      return redirect("/?installed=1");
    } catch (error) {
      return redirect(`/?auth_error=${encodeURIComponent(error.message || "installation_validation_failed")}`);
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
    return json({ ok: missing.length === 0, missingSecrets: missing });
  }

  if (pathname === "/api/me" && method === "GET") {
    if (!session) return json({ user: null, installation: null });
    const user = await env.DB.prepare(
      "SELECT github_user_id AS id, login, avatar_url FROM users WHERE github_user_id = ?",
    ).bind(session.id).first();
    const installation = await installationForUser(env, session);
    return json({ user, installation: installation ? {
      installation_id: installation.installation_id,
      account_login: installation.account_login,
      account_type: installation.account_type,
    } : null });
  }

  if (!session) return json({ error: "请先使用 GitHub 登录。" }, 401);
  if (["POST", "PATCH", "DELETE", "PUT"].includes(method) && !isSameOrigin(request)) {
    return json({ error: "Origin 校验失败" }, 403);
  }

  if (pathname === "/api/notifications/status" && method === "GET") {
    const configured = Boolean(env.SC3_SENDKEY);
    const validFormat = configured && /^sctp\d+t[A-Za-z0-9._~-]+$/.test(env.SC3_SENDKEY.trim());
    return json({ configured, validFormat });
  }

  if (pathname === "/api/notifications/test" && method === "POST") {
    if (!env.SC3_SENDKEY) return json({ error: "尚未配置 SC3_SENDKEY。请先在 Cloudflare Worker 的 Settings → Variables and Secrets 中添加 Secret。" }, 400);
    try {
      const result = await sendServerChanNotification(env, {
        title: "分叉仓库自动同步管理器：通知测试",
        desp: "✅ **Server酱³ 通知已成功连接。**\n\n之后仓库同步成功或发生同步失败时，将通过此渠道发送通知。",
        tags: "ForkSync|测试",
        short: "Server酱³ 通知测试成功",
      });
      if (!result.ok) return json({ error: result.message, httpStatus: result.httpStatus || null, code: result.code }, 502);
      return json({ ok: true, message: "测试通知已发送，请检查 Server酱³ App。" });
    } catch (error) {
      return json({ error: error.message || "发送测试通知失败" }, 400);
    }
  }

  if (pathname === "/api/github/forks" && method === "GET") {
    const installation = await requireInstallation(env, session);
    const forks = await listForks(env, installation.installation_id);
    const tracked = await env.DB.prepare(
      "SELECT github_repo_id FROM tracked_repositories WHERE installation_id = ?",
    ).bind(installation.installation_id).all();
    const trackedIds = new Set((tracked.results || []).map((item) => Number(item.github_repo_id)));
    return json({ repositories: forks.map((repo) => ({ ...repo, tracked: trackedIds.has(Number(repo.id)) })) });
  }

  if (pathname === "/api/repos" && method === "GET") {
    const repositories = await getTrackedRepositories(env, session);
    return json({ repositories });
  }

  if (pathname === "/api/repos/import" && method === "POST") {
    const installation = await requireInstallation(env, session);
    const body = await request.json().catch(() => ({}));
    const ids = Array.isArray(body.repository_ids)
      ? [...new Set(body.repository_ids.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))]
      : [];
    if (!ids.length || ids.length > 200) return json({ error: "请选择 1 到 200 个仓库。" }, 400);
    const forks = await listForks(env, installation.installation_id);
    const lookup = new Map(forks.map((repo) => [Number(repo.id), repo]));
    let imported = 0;
    const skipped = [];
    for (const id of ids) {
      const repo = lookup.get(id);
      if (!repo) {
        skipped.push({ id, reason: "仓库不在当前 GitHub App 安装授权范围内，或已不是 Fork。" });
        continue;
      }
      if (!repo.compatible) {
        skipped.push({ id, reason: `Fork 默认分支 ${repo.default_branch} 与上游默认分支 ${repo.upstream_default_branch} 不同，暂不自动导入。` });
        continue;
      }
      await env.DB.prepare(
        `INSERT INTO tracked_repositories
          (installation_id, github_repo_id, owner_login, repo_name, full_name,
           upstream_owner, upstream_repo, branch, upstream_branch, auto_sync,
           interval_minutes, next_check_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 60, NULL)
         ON CONFLICT(github_repo_id) DO UPDATE SET
           installation_id = excluded.installation_id,
           owner_login = excluded.owner_login,
           repo_name = excluded.repo_name,
           full_name = excluded.full_name,
           upstream_owner = excluded.upstream_owner,
           upstream_repo = excluded.upstream_repo,
           branch = excluded.branch,
           upstream_branch = excluded.upstream_branch,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
      ).bind(
        installation.installation_id,
        repo.id,
        repo.owner_login,
        repo.name,
        repo.full_name,
        repo.upstream_owner,
        repo.upstream_repo,
        repo.default_branch,
        repo.default_branch,
      ).run();
      imported++;
    }
    return json({ imported, skipped });
  }

  const repoRoute = routeId(pathname, "/api/repos");
  if (repoRoute && repoRoute.action === "sync" && method === "POST") {
    const repo = await getTrackedRepositoryForUser(env, session, repoRoute.id);
    return json(await syncRepository(env, repo, "manual"));
  }

  if (repoRoute && !repoRoute.action && method === "PATCH") {
    const repo = await getTrackedRepositoryForUser(env, session, repoRoute.id);
    const body = await request.json().catch(() => ({}));
    const autoSync = typeof body.auto_sync === "boolean" ? (body.auto_sync ? 1 : 0) : Number(repo.auto_sync);
    const interval = body.interval_minutes === undefined ? Number(repo.interval_minutes) : Number(body.interval_minutes);
    if (!ALLOWED_INTERVALS.has(interval)) return json({ error: "同步间隔只支持 1、6、12 或 24 小时。" }, 400);
    const nextCheckAt = autoSync ? nowSeconds() : null;
    await env.DB.prepare(
      `UPDATE tracked_repositories
          SET auto_sync = ?, interval_minutes = ?, next_check_at = ?, updated_at = ?
        WHERE id = ?`,
    ).bind(autoSync, interval, nextCheckAt, new Date().toISOString(), repo.id).run();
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
    const targets = repositories.slice(offset, offset + 10);
    const fullRows = [];
    for (const item of targets) {
      const row = await env.DB.prepare("SELECT * FROM tracked_repositories WHERE id = ?").bind(item.id).first();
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
      `SELECT l.id, l.repository_id, r.full_name, l.trigger_type, l.status,
              l.http_status, l.ahead_by, l.behind_by, l.message, l.created_at
         FROM sync_logs l
         JOIN tracked_repositories r ON r.id = l.repository_id
        WHERE r.installation_id = ?
        ORDER BY l.id DESC
        LIMIT ?`,
    ).bind(installation.installation_id, limit).all();
    return json({ logs: result.results || [] });
  }

  if (pathname === "/api/dashboard" && method === "GET") {
    const repositories = await getTrackedRepositories(env, session);
    const installation = await installationForUser(env, session);
    const stats = {
      total: repositories.length,
      enabled: repositories.filter((repo) => Number(repo.auto_sync) === 1).length,
      conflicts: repositories.filter((repo) => repo.last_status === "conflict").length,
      errors: repositories.filter((repo) => repo.last_status === "error").length,
    };
    return json({ stats, account: installation?.account_login || null });
  }

  return json({ error: "API 路由不存在。" }, 404);
}

function withSecurityHeaders(response) {
  const headers = new Headers(response.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  headers.set("Content-Security-Policy", "default-src 'self'; img-src 'self' https://avatars.githubusercontent.com data:; style-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'self'; frame-ancestors 'none'; form-action 'self' https://github.com");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    try {
      if (url.pathname.startsWith("/auth/")) {
        const response = await handleAuth(request, env, url);
        if (response) return withSecurityHeaders(response);
      }
      if (url.pathname.startsWith("/api/")) {
        const response = await handleApi(request, env, url);
        return withSecurityHeaders(response);
      }
      if (!env.ASSETS) return json({ error: "网页静态资源配置缺失，请检查 Worker 的静态资源绑定。" }, 500);
      const response = await env.ASSETS.fetch(request);
      return withSecurityHeaders(response);
    } catch (error) {
      console.error("请求处理失败", error);
      const status = Number(error.status) || 500;
      return withSecurityHeaders(json({ error: error.message || "服务器内部错误，请稍后重试。" }, status));
    }
  },

  async scheduled(controller, env, ctx) {
    ctx.waitUntil(processCron(env, Math.floor(controller.scheduledTime / 1000)));
  },
};
