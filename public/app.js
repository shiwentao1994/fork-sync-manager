const $ = (selector) => document.querySelector(selector);
const state = { user: null, installation: null, repositories: [], forks: [], notification: null, busy: false };

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    credentials: "same-origin",
    headers: {
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers || {}),
    },
    ...options,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `请求失败（HTTP ${response.status}）`);
  return data;
}

function showToast(message) {
  const toast = $("#toast");
  toast.textContent = message;
  toast.hidden = false;
  window.clearTimeout(showToast.timer);
  showToast.timer = window.setTimeout(() => { toast.hidden = true; }, 3200);
}

function showNoticeFromUrl() {
  const params = new URLSearchParams(location.search);
  const notice = $("#notice");
  const authMessages = {
    missing_oauth_parameters: "GitHub 未返回完整的登录参数，请重新登录。",
    oauth_state_cookie_mismatch: "登录校验未通过，请确认浏览器允许 Cookie 后重新登录。",
    invalid_or_expired_state: "登录状态已过期或无效，请重新登录。",
    missing_installation_id: "未收到 GitHub 应用安装编号，请重新安装。",
    installation_account_mismatch: "安装的 GitHub 账号与当前登录账号不一致，请检查安装账号。",
  };
  if (params.has("installed")) {
    notice.textContent = "GitHub 应用已关联成功。现在可以选择要管理的分叉仓库。";
    notice.hidden = false;
  } else if (params.has("auth_error")) {
    const reason = params.get("auth_error");
    notice.textContent = `授权提示：${authMessages[reason] || reason}`;
    notice.hidden = false;
  }
  if (params.has("installed") || params.has("auth_error")) {
    history.replaceState({}, "", "/");
  }
}

function formatDate(value) {
  if (!value) return "暂无执行记录";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" }).format(date);
}

function statusLabel(status) {
  const labels = {
    success: ["同步成功", "success"],
    up_to_date: ["已是最新", "muted"],
    conflict: ["同步冲突", "warning"],
    error: ["执行失败", "danger"],
    skipped: ["已跳过", "muted"],
  };
  return labels[status] || ["未执行", "muted"];
}

function intervalLabel(minutes) {
  return ({ 60: "每 1 小时检查", 360: "每 6 小时检查", 720: "每 12 小时检查", 1440: "每 24 小时检查" })[Number(minutes)] || "每 1 小时检查";
}

function repoStatus(repo) {
  if (repo.last_status === "conflict") return ["同步冲突", "warning"];
  if (repo.last_status === "error") return ["最近失败", "danger"];
  if (repo.last_status === "success") return ["已同步", "success"];
  if (repo.last_status === "up_to_date") return ["已是最新", "muted"];
  return ["等待首次检查", "muted"];
}

function renderStats() {
  const total = state.repositories.length;
  $("#stat-total").textContent = total;
  $("#stat-enabled").textContent = state.repositories.filter((repo) => Number(repo.auto_sync) === 1).length;
  $("#stat-conflicts").textContent = state.repositories.filter((repo) => repo.last_status === "conflict").length;
  $("#stat-errors").textContent = state.repositories.filter((repo) => repo.last_status === "error").length;
}

function renderRepositories() {
  const container = $("#repo-list");
  if (!state.repositories.length) {
    container.innerHTML = '<div class="empty-state">还没有添加仓库。点击右上角「从 GitHub 选择仓库」开始。</div>';
    return;
  }
  container.innerHTML = state.repositories.map((repo) => {
    const [label, variant] = repoStatus(repo);
    const active = Number(repo.auto_sync) === 1;
    return `
      <article class="repo-row" data-repo-id="${repo.id}">
        <div class="repo-main">
          <a class="repo-name" href="https://github.com/${encodeURIComponent(repo.owner_login)}/${encodeURIComponent(repo.repo_name)}" target="_blank" rel="noreferrer">${escapeHtml(repo.full_name)}</a>
          <span class="repo-upstream">上游：${escapeHtml(repo.upstream_owner)}/${escapeHtml(repo.upstream_repo)}</span>
        </div>
        <span class="repo-branch">⌁ ${escapeHtml(repo.branch)}</span>
        <span class="badge ${variant}">${label}</span>
        <div class="repo-controls">
          <button class="switch ${active ? "on" : ""}" data-action="toggle" aria-label="${active ? "暂停" : "开启"}自动同步" aria-pressed="${active}"></button>
          <select class="interval-select" data-action="interval" aria-label="检查间隔" ${active ? "" : "disabled"}>
            <option value="60" ${Number(repo.interval_minutes) === 60 ? "selected" : ""}>每 1 小时检查</option>
            <option value="360" ${Number(repo.interval_minutes) === 360 ? "selected" : ""}>每 6 小时检查</option>
            <option value="720" ${Number(repo.interval_minutes) === 720 ? "selected" : ""}>每 12 小时检查</option>
            <option value="1440" ${Number(repo.interval_minutes) === 1440 ? "selected" : ""}>每 24 小时检查</option>
          </select>
        </div>
        <div class="repo-actions">
          <button class="icon-button" data-action="sync">立即同步</button>
          <button class="icon-button danger-text" data-action="delete">移除</button>
        </div>
      </article>`;
  }).join("");
}

function renderLogs(logs) {
  const container = $("#log-list");
  if (!logs.length) {
    container.innerHTML = '<div class="empty-state">还没有同步日志。开启自动同步或手动执行一次同步后，记录会显示在这里。</div>';
    return;
  }
  container.innerHTML = logs.map((log) => {
    const [label, variant] = statusLabel(log.status);
    const trigger = ({ cron: "自动任务", manual: "手动执行", manual_all: "批量执行" })[log.trigger_type] || log.trigger_type;
    const detail = log.behind_by > 0 ? `上游领先 ${log.behind_by} 个提交。` : "";
    return `
      <article class="log-row">
        <span class="log-time">${escapeHtml(formatDate(log.created_at))}</span>
        <span class="badge ${variant}">${label}</span>
        <div>
          <div class="log-repo">${escapeHtml(log.full_name)}</div>
          <div class="log-message">${escapeHtml(log.message)} ${escapeHtml(detail)}</div>
        </div>
        <span class="log-origin">${escapeHtml(trigger)}${log.http_status ? ` · HTTP ${Number(log.http_status)}` : ""}</span>
      </article>`;
  }).join("");
}

async function loadNotificationStatus() {
  const status = await api("/api/notifications/status");
  state.notification = status;
  const badge = $("#notification-status");
  const description = $("#notification-description");
  const testButton = $("#notification-test-button");

  if (!status.configured) {
    badge.className = "badge warning";
    badge.textContent = "尚未配置";
    description.textContent = "请在 Cloudflare 控制台 → Workers & Pages → 你的 Worker → Settings（设置）→ Variables and Secrets（变量和加密变量）中添加加密变量 SC3_SENDKEY。保存并部署后，再回来发送测试通知。";
    testButton.disabled = true;
  } else if (!status.validFormat) {
    badge.className = "badge danger";
    badge.textContent = "密钥格式错误";
    description.textContent = "已检测到 SC3_SENDKEY，但格式不符合 Server酱³ 的 sctp{UID}t... 格式。请检查 Worker 加密变量并重新部署。";
    testButton.disabled = true;
  } else {
    badge.className = "badge success";
    badge.textContent = "已配置";
    description.textContent = "Server酱³ SendKey 格式正确。点击下方按钮发送测试消息，确认手机应用可以收到通知。";
    testButton.disabled = false;
  }
}

async function loadDashboard() {
  const [repoData, logData] = await Promise.all([
    api("/api/repos"),
    api("/api/logs?limit=50"),
    loadNotificationStatus(),
  ]);
  state.repositories = repoData.repositories || [];
  renderStats();
  renderRepositories();
  renderLogs(logData.logs || []);
}

async function loadForkPicker() {
  const panel = $("#picker-card");
  panel.hidden = false;
  $("#fork-list").innerHTML = '<div class="empty-state">正在从 GitHub 读取分叉仓库…</div>';
  $("#import-selected-button").disabled = true;
  try {
    const data = await api("/api/github/forks");
    state.forks = data.repositories || [];
    renderForkPicker();
  } catch (error) {
    $("#fork-list").innerHTML = `<div class="empty-state">${escapeHtml(error.message)}</div>`;
  }
}

function renderForkPicker() {
  const container = $("#fork-list");
  if (!state.forks.length) {
    container.innerHTML = '<div class="empty-state">当前 GitHub 应用授权范围内没有可导入的分叉仓库。</div>';
    updateSelectedCount();
    return;
  }
  container.innerHTML = state.forks.map((repo) => {
    const disabled = repo.tracked || !repo.compatible;
    const subtitle = repo.compatible
      ? `上游：${repo.upstream_full_name} · 默认分支：${repo.default_branch}`
      : `上游：${repo.upstream_full_name} · 分支不匹配：分叉仓库 ${repo.default_branch} / 上游 ${repo.upstream_default_branch}`;
    return `
      <label class="fork-row ${disabled ? "disabled" : ""}">
        <input type="checkbox" data-repo-id="${Number(repo.id)}" ${disabled ? "disabled" : ""}>
        <span class="fork-info"><strong>${escapeHtml(repo.full_name)}</strong><small>${escapeHtml(subtitle)}</small></span>
        ${repo.tracked ? '<span class="badge success">已添加</span>' : !repo.compatible ? '<span class="incompatible-note">暂不支持</span>' : repo.private ? '<span class="badge muted">私有仓库</span>' : ""}
      </label>`;
  }).join("");
  updateSelectedCount();
}

function updateSelectedCount() {
  const selected = document.querySelectorAll('#fork-list input[type="checkbox"]:checked').length;
  $("#selected-count").textContent = `已选择 ${selected} 个仓库`;
  $("#import-selected-button").disabled = selected === 0;
}

async function refreshAll() {
  const me = await api("/api/me");
  state.user = me.user;
  state.installation = me.installation;
  $("#login-view").hidden = Boolean(state.user);
  $("#install-view").hidden = !state.user || Boolean(state.installation);
  $("#dashboard-view").hidden = !state.user || !state.installation;
  $("#user-area").hidden = !state.user;
  $("#connection-status").classList.toggle("connected", Boolean(state.installation));
  $("#connection-status").innerHTML = `<i></i>${state.installation ? "GitHub 已连接" : state.user ? "等待安装应用" : "未连接"}`;
  if (state.user) {
    $("#user-login").textContent = `@${state.user.login}`;
    if (state.user.avatar_url) $("#user-avatar").src = state.user.avatar_url;
  }
  if (state.user && state.installation) {
    $("#manage-installation-link").href = `https://github.com/settings/installations/${encodeURIComponent(state.installation.installation_id)}`;
    await loadDashboard();
  }
}

async function handleRepoAction(event) {
  const button = event.target.closest("[data-action]");
  if (!button) return;
  const row = button.closest("[data-repo-id]");
  if (!row) return;
  const id = Number(row.dataset.repoId);
  const repo = state.repositories.find((item) => Number(item.id) === id);
  if (!repo) return;

  if (button.dataset.action === "toggle") {
    const enabled = Number(repo.auto_sync) !== 1;
    await api(`/api/repos/${id}`, { method: "PATCH", body: JSON.stringify({ auto_sync: enabled }) });
    showToast(enabled ? "已开启自动同步" : "已暂停自动同步");
    await loadDashboard();
  } else if (button.dataset.action === "interval") {
    await api(`/api/repos/${id}`, { method: "PATCH", body: JSON.stringify({ interval_minutes: Number(button.value) }) });
    showToast(`同步频率已设置为${intervalLabel(button.value)}`);
    await loadDashboard();
  } else if (button.dataset.action === "sync") {
    button.disabled = true;
    button.textContent = "正在同步…";
    try {
      const result = await api(`/api/repos/${id}/sync`, { method: "POST" });
      showToast(result.message || "同步任务已完成");
      await loadDashboard();
    } finally {
      button.disabled = false;
      button.textContent = "立即同步";
    }
  } else if (button.dataset.action === "delete") {
    if (!confirm(`确定从管理列表移除 ${repo.full_name}？不会删除 GitHub 上的仓库。`)) return;
    await api(`/api/repos/${id}`, { method: "DELETE" });
    showToast("仓库已从管理列表移除");
    await loadDashboard();
  }
}

async function init() {
  showNoticeFromUrl();
  try {
    await refreshAll();
  } catch (error) {
    $("#notice").textContent = `加载失败：${error.message}`;
    $("#notice").hidden = false;
  }

  $("#logout-button").addEventListener("click", async () => {
    await api("/auth/logout", { method: "POST" });
    location.reload();
  });
  $("#refresh-button").addEventListener("click", async () => {
    try { await refreshAll(); showToast("已刷新"); }
    catch (error) { showToast(error.message); }
  });
  $("#logs-refresh-button").addEventListener("click", async () => {
    try {
      const data = await api("/api/logs?limit=50");
      renderLogs(data.logs || []);
      showToast("执行记录已刷新");
    } catch (error) { showToast(error.message); }
  });
  $("#notification-test-button").addEventListener("click", async () => {
    const button = $("#notification-test-button");
    button.disabled = true;
    button.textContent = "正在发送…";
    try {
      const result = await api("/api/notifications/test", { method: "POST" });
      showToast(result.message || "测试通知已发送");
    } catch (error) {
      showToast(`通知测试失败：${error.message}`);
    } finally {
      button.textContent = "发送测试通知";
      button.disabled = !state.notification?.validFormat;
    }
  });
  $("#browse-forks-button").addEventListener("click", loadForkPicker);
  $("#close-picker-button").addEventListener("click", () => { $("#picker-card").hidden = true; });
  $("#fork-list").addEventListener("change", updateSelectedCount);
  $("#import-selected-button").addEventListener("click", async () => {
    const ids = [...document.querySelectorAll('#fork-list input[type="checkbox"]:checked')].map((item) => Number(item.dataset.repoId));
    if (!ids.length) return;
    const button = $("#import-selected-button");
    button.disabled = true;
    button.textContent = "正在添加…";
    try {
      const result = await api("/api/repos/import", { method: "POST", body: JSON.stringify({ repository_ids: ids }) });
      showToast(`已添加 ${result.imported} 个仓库${result.skipped?.length ? `，跳过 ${result.skipped.length} 个` : ""}`);
      $("#picker-card").hidden = true;
      await loadDashboard();
    } catch (error) {
      showToast(error.message);
    } finally {
      button.textContent = "添加所选仓库";
    }
  });
  $("#repo-list").addEventListener("click", async (event) => {
    try { await handleRepoAction(event); }
    catch (error) { showToast(error.message); await loadDashboard().catch(() => {}); }
  });
  $("#repo-list").addEventListener("change", async (event) => {
    if (event.target.matches('[data-action="interval"]')) {
      try { await handleRepoAction(event); }
      catch (error) { showToast(error.message); }
    }
  });
  $("#sync-all-button").addEventListener("click", async () => {
    const button = $("#sync-all-button");
    button.disabled = true;
    let offset = 0;
    let processed = 0;
    let success = 0;
    let conflicts = 0;
    let errors = 0;
    try {
      while (true) {
        button.textContent = `批量同步中… ${processed}/${state.repositories.length}`;
        const result = await api("/api/sync-all", {
          method: "POST",
          body: JSON.stringify({ offset }),
        });
        const results = result.results || [];
        processed += results.length;
        success += results.filter((item) => item.status === "success").length;
        conflicts += results.filter((item) => item.status === "conflict").length;
        errors += results.filter((item) => item.status === "error").length;
        if (result.next_offset === null || result.next_offset === undefined) break;
        offset = result.next_offset;
      }
      showToast(`执行完成：${processed} 个仓库，${success} 个同步成功，${conflicts} 个冲突，${errors} 个错误`);
      await loadDashboard();
    } catch (error) { showToast(`批量执行中断：${error.message}（已处理 ${processed} 个）`); await loadDashboard().catch(() => {}); }
    finally { button.disabled = false; button.textContent = "立即同步全部"; }
  });
}

document.addEventListener("DOMContentLoaded", init);

// 页面保持打开时，定期刷新管理面板和执行记录。
window.setInterval(() => {
  if (state.user && state.installation && !state.busy && !document.hidden) {
    loadDashboard().catch((error) => console.warn("后台刷新管理面板失败", error));
  }
}, 60_000);
