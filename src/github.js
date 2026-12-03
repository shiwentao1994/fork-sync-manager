const API = "https://api.github.com";
const API_VERSION = "2026-03-10";

export async function githubRequest(path, token, options = {}) {
  if (!token) throw new Error("尚未配置 GitHub Fine-grained PAT（GITHUB_TOKEN）。");
  let response;
  try {
    response = await fetch(API + path, {
      method: options.method || "GET",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: "Bearer " + token,
        "X-GitHub-Api-Version": API_VERSION,
        "User-Agent": "Fork-Sync-Manager/0.4.4",
        ...(options.body ? { "Content-Type": "application/json" } : {}),
        ...(options.headers || {}),
      },
      body: options.body ? JSON.stringify(options.body) : undefined,
    });
  } catch {
    throw new Error("无法连接 GitHub API，请检查网络连接或稍后重试。");
  }
  const raw = await response.text();
  let data = null;
  if (raw) { try { data = JSON.parse(raw); } catch { data = { message: raw.slice(0, 500) }; } }
  if (!response.ok) {
    const messages = {
      401: "GitHub PAT 无效、已过期或已撤销，请在 Cloudflare 中更新 GITHUB_TOKEN。",
      403: "GitHub 拒绝了请求，请检查 PAT 授权范围、仓库访问权限以及 Contents 和 Metadata 权限。",
      404: "GitHub 未找到目标仓库，或当前 PAT 无权读取该仓库，请检查仓库名称和授权范围。",
      409: "GitHub 检测到操作冲突，未执行更改。",
      422: "GitHub 无法处理此请求，请检查 Fork 与上游分支设置。",
      429: "GitHub API 请求过于频繁，请稍后再试。",
    };
    const message = messages[response.status]
      || "GitHub API 暂时无法完成请求（状态码 " + response.status + "），请稍后重试。";
    const error = new Error(message);
    error.status = response.status;
    error.data = data;
    error.headers = response.headers;
    throw error;
  }
  return { status: response.status, data, headers: response.headers };
}

export async function getAuthenticatedGitHubUser(token) {
  const result = await githubRequest("/user", token);
  return result.data;
}

export async function listUserRepositories(token) {
  const repositories = [];
  // Fine-grained PAT 的仓库授权范围决定此处可见的仓库；最多读取 2,000 个。
  for (let page = 1; page <= 20; page++) {
    const result = await githubRequest("/user/repos?affiliation=owner&per_page=100&page=" + page + "&sort=full_name", token);
    const batch = Array.isArray(result.data) ? result.data : [];
    repositories.push(...batch);
    if (batch.length < 100) break;
  }
  return repositories;
}

export async function getRepository(token, owner, repository) {
  return githubRequest("/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repository), token);
}

export async function compareForkToUpstream(token, repo) {
  // 在上游仓库中比较：base=上游分支，head=Fork 所属者:分支。
  // behind_by 表示 Fork 缺少的上游提交数。
  const baseHead = repo.upstream_owner + ":" + repo.upstream_branch + "..." + repo.owner_login + ":" + repo.branch;
  const path = "/repos/" + encodeURIComponent(repo.upstream_owner) + "/" + encodeURIComponent(repo.upstream_repo) + "/compare/" + encodeURIComponent(baseHead);
  return githubRequest(path, token);
}

export async function mergeUpstream(token, repo) {
  return githubRequest(
    "/repos/" + encodeURIComponent(repo.owner_login) + "/" + encodeURIComponent(repo.repo_name) + "/merge-upstream",
    token,
    { method: "POST", body: { branch: repo.branch } },
  );
}