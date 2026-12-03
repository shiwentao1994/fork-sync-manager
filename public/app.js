const $ = (selector) => document.querySelector(selector);
const state = { user: null, repositories: [], forks: [], forkDiagnostics: null, notification: null, busy: false };

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);
}

function requestErrorMessage(status, serverMessage) {
  if (typeof serverMessage === "string" && /[\u3400-\u9fff]/.test(serverMessage)) return serverMessage;
  const messages = {
    400: "请求参数有误，请刷新页面后重试。",
    401: "登录状态已失效，请重新登录。",
    403: "请求被拒绝，请检查登录状态和访问权限。",
    404: "请求的资源不存在，请刷新页面后重试。",
    409: "当前操作存在冲突，请稍后重试。",
    422: "请求内容无法处理，请检查设置后重试。",
    429: "操作过于频繁，请稍后再试。",
  };
  return messages[status] || "请求失败，请稍后重试（服务状态码：" + status + "）。";
}

async function api(path, options = {}) {
  let response;
  try {
    response = await fetch(path, {
      credentials: "same-origin",
      headers: {
        ...(options.body ? { "Content-Type": "application/json" } : {}),
        ...(options.headers || {}),
      },
      ...options,
    });
  } catch {
    throw new Error("网络连接失败，请检查网络后重试。");
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(requestErrorMessage(response.status, data.error));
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
  if (params.has("login_error")) {
    const message = params.get("login_error") || "";
    notice.textContent = "登录失败：" + (/[\u3400-\u9fff]/.test(message) ? message : "登录验证未通过，请检查管理员密码和 Worker 配置。");
    notice.hidden = false;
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
    update_available: ["发现更新", "warning"],
    conflict: ["同步冲突", "warning"],
    error: ["执行失败", "danger"],
    skipped: ["已跳过", "muted"],
  };
  return labels[status] || ["其他状态", "muted"];
}

function localizedLogMessage(log) {
  const message = String(log.message || "");
  const hintIndex = message.indexOf("GitHub 提示：");
  if (hintIndex >= 0) return message.slice(0, hintIndex).trim() + " 请检查 PAT 授权权限。";
  if (message.includes("GitHub 未找到仓库或当前 PAT 无权访问")) return "GitHub 未找到目标仓库，或当前 PAT 无权读取该仓库。";
  if (/[\u3400-\u9fff]/.test(message)) return message;
  const defaults = {
    success: "同步成功。",
    up_to_date: "上游没有新提交，当前 Fork 已是最新。",
    update_available: "检测到上游有新提交，本次仅检查，未执行同步。",
    conflict: "同步冲突，请检查 Fork 中的独有提交。",
    error: "操作失败，请检查 PAT 授权、仓库配置和网络连接后重试。",
    skipped: "仓库正在执行其他任务，本次操作已跳过。",
  };
  return defaults[log.status] || "操作已完成。";
}

function intervalLabel(minutes) {
  return ({ 60: "每 1 小时检查", 120: "每 2 小时检查", 180: "每 3 小时检查", 360: "每 6 小时检查", 720: "每 12 小时检查", 1440: "每 24 小时检查" })[Number(minutes)] || "每 1 小时检查";
}

function repoStatus(repo) {
  if (repo.last_status === "conflict") return ["同步冲突", "warning"];
  if (repo.last_status === "error") return ["最近失败", "danger"];
  if (repo.last_status === "update_available") return ["发现更新", "warning"];
  if (repo.last_status === "success") return ["已同步", "success"];
  if (repo.last_status === "up_to_date") return ["已是最新", "muted"];
  return ["等待首次检查", "muted"];
}

function renderStats() {
  $("#stat-total").textContent = state.repositories.length;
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
    return '<article class="repo-row" data-repo-id="' + Number(repo.id) + '">' +
      '<div class="repo-main"><a class="repo-name" href="https://github.com/' + encodeURIComponent(repo.owner_login) + '/' + encodeURIComponent(repo.repo_name) + '" target="_blank" rel="noreferrer">' + escapeHtml(repo.full_name) + '</a>' +
      '<span class="repo-upstream">上游：' + escapeHtml(repo.upstream_owner) + '/' + escapeHtml(repo.upstream_repo) + '</span></div>' +
      '<span class="repo-branch">⌁ ' + escapeHtml(repo.branch) + '</span>' +
      '<span class="badge ' + variant + '">' + label + '</span>' +
      '<div class="repo-controls"><button class="switch ' + (active ? "on" : "") + '" data-action="toggle" aria-label="' + (active ? "暂停" : "开启") + '自动同步" aria-pressed="' + active + '"></button>' +
      '<select class="interval-select" data-action="interval" aria-label="检查间隔" ' + (active ? "" : "disabled") + '>' +
      '<option value="60" ' + (Number(repo.interval_minutes) === 60 ? "selected" : "") + '>每 1 小时检查</option>' +
      '<option value="120" ' + (Number(repo.interval_minutes) === 120 ? "selected" : "") + '>每 2 小时检查</option>' +
      '<option value="180" ' + (Number(repo.interval_minutes) === 180 ? "selected" : "") + '>每 3 小时检查</option>' +
      '<option value="360" ' + (Number(repo.interval_minutes) === 360 ? "selected" : "") + '>每 6 小时检查</option>' +
      '<option value="720" ' + (Number(repo.interval_minutes) === 720 ? "selected" : "") + '>每 12 小时检查</option>' +
      '<option value="1440" ' + (Number(repo.interval_minutes) === 1440 ? "selected" : "") + '>每 24 小时检查</option></select></div>' +
      '<div class="repo-actions"><button class="icon-button" data-action="check">检查更新</button><button class="icon-button" data-action="sync">立即同步</button><button class="icon-button danger-text" data-action="delete">移除</button></div></article>';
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
    const trigger = ({ cron: "自动任务", manual: "手动同步", manual_all: "批量手动同步", manual_check: "手动检查" })[log.trigger_type] || "其他操作";
    const outcome = ["error", "conflict"].includes(log.status) ? "失败" : log.status === "skipped" ? "已跳过" : "成功";
    return '<article class="log-row"><span class="log-time">' + escapeHtml(formatDate(log.created_at)) + '</span>' +
      '<span class="badge ' + variant + '">' + label + '</span><div><div class="log-repo">' + escapeHtml(log.full_name) + '</div>' +
      '<div class="log-message">' + escapeHtml(localizedLogMessage(log)) + '</div></div>' +
      '<span class="log-origin">' + escapeHtml(trigger) + ' · ' + outcome + '</span></article>';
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
    description.textContent = "请在 Cloudflare Worker 的 Variables and Secrets 中添加加密变量 SC3_SENDKEY。保存并部署后，再回来发送测试通知。";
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
  const values = await Promise.all([
    api("/api/repos"),
    api("/api/logs?limit=50"),
    loadNotificationStatus(),
  ]);
  state.repositories = values[0].repositories || [];
  renderStats();
  renderRepositories();
  renderLogs(values[1].logs || []);
}

async function loadForkPicker() {
  $("#picker-card").hidden = false;
  $("#fork-list").innerHTML = '<div class="empty-state">正在从 GitHub 读取分叉仓库…</div>';
  $("#import-selected-button").disabled = true;
  try {
    const data = await api("/api/github/forks");
    state.forks = data.repositories || [];
    state.forkDiagnostics = data.diagnostics || null;
    renderForkPicker();
  } catch (error) {
    $("#fork-list").innerHTML = '<div class="empty-state">' + escapeHtml(error.message) + '</div>';
  }
}

function renderForkPicker() {
  const container = $("#fork-list");
  const diagnostics = state.forkDiagnostics || {};
  const visible = Number(diagnostics.visible_repository_count || 0);
  const forkCount = Number(diagnostics.fork_flag_count || 0);
  const resolved = Number(diagnostics.resolved_fork_count || 0);
  const diagnosticBox = $("#fork-diagnostics");
  let diagnosis = "GitHub 当前返回 " + visible + " 个仓库，其中识别到 " + forkCount + " 个 Fork，可读取上游信息的 " + resolved + " 个。";
  if (visible === 0) {
    diagnosis += " 当前 PAT 没有列出任何本人仓库。请检查 Resource owner 是否为 Fork 所属账号，以及 Repository access 是否包含目标 Fork。";
  } else if (forkCount === 0) {
    diagnosis += " 当前授权范围内没有被 GitHub 标记为 Fork 的仓库。注意：fork-sync-manager 管理器自身不是 Fork，不会出现在这里。请把实际 Fork 的仓库加入 PAT 的 Only select repositories。";
  } else if (resolved === 0) {
    diagnosis += " GitHub 已标记 Fork，但未能读取上游 parent 信息。请检查 PAT 的 Metadata 读取权限，以及下方列出的仓库是否仍保留 Fork 关系。";
  }
  const unresolved = Array.isArray(diagnostics.unresolved_forks) ? diagnostics.unresolved_forks : [];
  if (unresolved.length) {
    diagnosis += "<br><br>未能读取上游信息的仓库：<br>" + unresolved.map((item) =>
      escapeHtml(item.full_name + "：" + item.reason)
    ).join("<br>");
  }
  diagnosticBox.innerHTML = '<div class="diagnostic-summary">' + escapeHtml("诊断结果") + "：" + diagnosis + '</div>' +
    '<div class="diagnostic-help">PAT 设置入口：<a href="https://github.com/settings/personal-access-tokens" target="_blank" rel="noreferrer">GitHub Fine-grained tokens</a>。请使用下方最小权限配置。</div>';
  diagnosticBox.hidden = false;

  if (!state.forks.length) {
    container.innerHTML = '<div class="empty-state">当前没有可导入的 Fork。请根据上方诊断结果检查 PAT 授权范围和仓库 Fork 状态。</div>';
    updateSelectedCount();
    return;
  }
  container.innerHTML = state.forks.map((repo) => {
    const disabled = repo.tracked || !repo.compatible;
    const subtitle = repo.compatible
      ? "上游：" + repo.upstream_full_name + " · 默认分支：" + repo.default_branch
      : "上游：" + repo.upstream_full_name + " · 分支不匹配：分叉仓库 " + repo.default_branch + " / 上游 " + repo.upstream_default_branch;
    return '<label class="fork-row ' + (disabled ? "disabled" : "") + '">' +
      '<input type="checkbox" data-repo-id="' + Number(repo.id) + '" ' + (disabled ? "disabled" : "") + '>' +
      '<span class="fork-info"><strong>' + escapeHtml(repo.full_name) + '</strong><small>' + escapeHtml(subtitle) + '</small></span>' +
      (repo.tracked ? '<span class="badge success">已添加</span>' : !repo.compatible ? '<span class="incompatible-note">暂不支持</span>' : repo.private ? '<span class="badge muted">私有仓库</span>' : "") +
      '</label>';
  }).join("");
  updateSelectedCount();
}

function updateSelectedCount() {
  const selected = document.querySelectorAll('#fork-list input[type="checkbox"]:checked').length;
  $("#selected-count").textContent = "已选择 " + selected + " 个仓库";
  $("#import-selected-button").disabled = selected === 0;
}

async function refreshAll() {
  const me = await api("/api/me");
  state.user = me.user;
  $("#login-view").hidden = Boolean(state.user);
  $("#dashboard-view").hidden = !state.user;
  $("#user-area").hidden = !state.user;
  $("#connection-status").classList.toggle("connected", Boolean(state.user));
  $("#connection-status").innerHTML = '<i></i>' + (state.user ? "GitHub PAT 已连接" : "GitHub PAT 未连接");
  if (state.user) {
    $("#user-login").textContent = "@" + state.user.login;
    if (state.user.avatar_url) $("#user-avatar").src = state.user.avatar_url;
    await loadDashboard();
  }
}

async function handleRepoAction(event) {
  const button = event.target.closest("[data-action]");
  if (!button) return;
  // select 的点击事件仅用于展开原生选项；真正保存值由 change 事件处理。
  if (event.type === "click" && button.matches("select")) return;
  const row = button.closest("[data-repo-id]");
  if (!row) return;
  const id = Number(row.dataset.repoId);
  const repo = state.repositories.find((item) => Number(item.id) === id);
  if (!repo) return;
  if (button.dataset.action === "toggle") {
    const enabled = Number(repo.auto_sync) !== 1;
    await api("/api/repos/" + id, { method: "PATCH", body: JSON.stringify({ auto_sync: enabled }) });
    showToast(enabled ? "已开启自动同步" : "已暂停自动同步");
    await loadDashboard();
  } else if (button.dataset.action === "interval") {
    await api("/api/repos/" + id, { method: "PATCH", body: JSON.stringify({ interval_minutes: Number(button.value) }) });
    showToast("同步频率已设置为" + intervalLabel(button.value));
    await loadDashboard();
  } else if (button.dataset.action === "check") {
    button.disabled = true;
    button.textContent = "检查中…";
    try {
      const result = await api("/api/repos/" + id + "/check", { method: "POST" });
      showToast(result.message || "检查完成");
      await loadDashboard();
    } finally {
      button.disabled = false;
      button.textContent = "检查更新";
    }
  } else if (button.dataset.action === "sync") {
    button.disabled = true;
    button.textContent = "正在同步…";
    try {
      const result = await api("/api/repos/" + id + "/sync", { method: "POST" });
      showToast(result.message || "同步任务已完成");
      await loadDashboard();
    } finally {
      button.disabled = false;
      button.textContent = "立即同步";
    }
  } else if (button.dataset.action === "delete") {
    if (!confirm("确定从管理列表移除 " + repo.full_name + "？不会删除 GitHub 上的仓库。")) return;
    await api("/api/repos/" + id, { method: "DELETE" });
    showToast("仓库已从管理列表移除");
    await loadDashboard();
  }
}

async function init() {
  showNoticeFromUrl();
  try {
    await refreshAll();
  } catch (error) {
    $("#notice").textContent = "加载失败：" + error.message;
    $("#notice").hidden = false;
  }

  $("#login-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = event.submitter || $("#login-form button[type=submit]");
    const password = $("#admin-password").value;
    button.disabled = true;
    button.textContent = "正在验证…";
    try {
      await api("/auth/login", { method: "POST", body: JSON.stringify({ password }) });
      $("#admin-password").value = "";
      $("#notice").hidden = true;
      await refreshAll();
      showToast("登录成功");
    } catch (error) {
      const notice = $("#notice");
      notice.textContent = "登录失败：" + error.message;
      notice.hidden = false;
    } finally {
      button.disabled = false;
      button.textContent = "登录管理面板";
    }
  });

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
      showToast("通知测试失败：" + error.message);
    } finally {
      button.textContent = "发送测试通知";
      button.disabled = !state.notification?.validFormat;
    }
  });
  $("#browse-forks-button").addEventListener("click", loadForkPicker);
  $("#close-picker-button").addEventListener("click", () => { $("#picker-card").hidden = true; });
  $("#fork-list").addEventListener("change", updateSelectedCount);
  $("#import-selected-button").addEventListener("click", async () => {
    const ids = Array.from(document.querySelectorAll('#fork-list input[type="checkbox"]:checked'))
      .map((item) => Number(item.dataset.repoId));
    if (!ids.length) return;
    const button = $("#import-selected-button");
    button.disabled = true;
    button.textContent = "正在添加…";
    try {
      const result = await api("/api/repos/import", { method: "POST", body: JSON.stringify({ repository_ids: ids }) });
      showToast("已添加 " + result.imported + " 个仓库" + (result.skipped?.length ? "，跳过 " + result.skipped.length + " 个" : ""));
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
        button.textContent = "批量同步中… " + processed + "/" + state.repositories.length;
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
      showToast("执行完成：" + processed + " 个仓库，" + success + " 个同步成功，" + conflicts + " 个冲突，" + errors + " 个错误");
      await loadDashboard();
    } catch (error) {
      showToast("批量执行中断：" + error.message + "（已处理 " + processed + " 个）");
      await loadDashboard().catch(() => {});
    } finally {
      button.disabled = false;
      button.textContent = "立即同步全部";
    }
  });
}

document.addEventListener("DOMContentLoaded", init);

window.setInterval(() => {
  if (state.user && !state.busy && !document.hidden) {
    loadDashboard().catch((error) => console.warn("后台刷新管理面板失败", error));
  }
}, 60_000);