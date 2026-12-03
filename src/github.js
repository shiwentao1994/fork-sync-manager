const API = "https://api.github.com";
const API_VERSION = "2026-03-10";

function toBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function concatenateBytes(...arrays) {
  const length = arrays.reduce((sum, item) => sum + item.length, 0);
  const output = new Uint8Array(length);
  let offset = 0;
  for (const item of arrays) {
    output.set(item, offset);
    offset += item.length;
  }
  return output;
}

function derLength(length) {
  if (length < 0x80) return new Uint8Array([length]);
  const bytes = [];
  let remaining = length;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining >>>= 8;
  }
  return new Uint8Array([0x80 | bytes.length, ...bytes]);
}

function derElement(tag, value) {
  return concatenateBytes(new Uint8Array([tag]), derLength(value.length), value);
}

function pkcs1ToPkcs8(pkcs1Bytes) {
  // PKCS#8 私钥信息由版本号、RSA 算法标识和包含 PKCS#1 私钥的 OCTET STRING 组成。
  const version = derElement(0x02, new Uint8Array([0]));
  const rsaEncryptionOid = new Uint8Array([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01]);
  const algorithm = derElement(0x30, concatenateBytes(
    derElement(0x06, rsaEncryptionOid),
    derElement(0x05, new Uint8Array()),
  ));
  const privateKey = derElement(0x04, pkcs1Bytes);
  return derElement(0x30, concatenateBytes(version, algorithm, privateKey));
}

function pemToBytes(pem) {
  const normalized = String(pem).replace(/\\n/g, "\n").replace(/\\r/g, "\r").trim();
  const isPkcs1 = normalized.includes("-----BEGIN RSA PRIVATE KEY-----");
  const body = normalized
    .replace(/-----BEGIN RSA PRIVATE KEY-----/g, "")
    .replace(/-----END RSA PRIVATE KEY-----/g, "")
    .replace(/-----BEGIN PRIVATE KEY-----/g, "")
    .replace(/-----END PRIVATE KEY-----/g, "")
    .replace(/\s+/g, "");
  if (!body) throw new Error("GitHub 应用私钥内容为空，请重新下载并复制完整的 PEM 文件。");
  let binary;
  try {
    binary = atob(body);
  } catch {
    throw new Error("GitHub 应用私钥格式无法识别，请确认复制了完整的 PEM 文件。");
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  // GitHub 下载的 RSA 私钥通常以 BEGIN RSA PRIVATE KEY（PKCS#1）开头。
  // 在 Worker 内转换为 Web Crypto 所需的 PKCS#8，免去用户使用命令行转换。
  return isPkcs1 ? pkcs1ToPkcs8(bytes) : bytes;
}

export async function createAppJwt(env) {
  if (!env.GITHUB_APP_ID || !env.GITHUB_APP_PRIVATE_KEY) {
    throw new Error("尚未配置 GITHUB_APP_ID 或 GITHUB_APP_PRIVATE_KEY，请检查 Cloudflare Worker 的加密变量。");
  }
  const now = Math.floor(Date.now() / 1000);
  const header = toBase64Url(new TextEncoder().encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const payload = toBase64Url(new TextEncoder().encode(JSON.stringify({
    iat: now - 60,
    exp: now + 540,
    iss: String(env.GITHUB_APP_ID),
  })));
  const unsigned = `${header}.${payload}`;
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToBytes(env.GITHUB_APP_PRIVATE_KEY),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned));
  return `${unsigned}.${toBase64Url(new Uint8Array(signature))}`;
}

export async function githubRequest(path, token, options = {}) {
  const response = await fetch(`${API}${path}`, {
    method: options.method || "GET",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": API_VERSION,
      "User-Agent": "Fork-Sync-Manager/1.0",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers || {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });

  const text = await response.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); }
    catch { data = { message: text.slice(0, 500) }; }
  }
  if (!response.ok) {
    const error = new Error(data?.message || `GitHub 接口请求失败（HTTP ${response.status}）`);
    error.status = response.status;
    error.data = data;
    error.headers = response.headers;
    throw error;
  }
  return { status: response.status, data, headers: response.headers };
}

export async function getAppInstallation(env, installationId) {
  const jwt = await createAppJwt(env);
  return githubRequest(`/app/installations/${encodeURIComponent(installationId)}`, jwt);
}

export async function getInstallationToken(env, installationId) {
  const jwt = await createAppJwt(env);
  const result = await githubRequest(
    `/app/installations/${encodeURIComponent(installationId)}/access_tokens`,
    jwt,
    {
      method: "POST",
      body: {
        permissions: {
          contents: "write",
          metadata: "read",
        },
      },
    },
  );
  return result.data.token;
}

export async function listInstallationRepositories(token) {
  const repositories = [];
  for (let page = 1; page <= 10; page++) {
    const result = await githubRequest(`/installation/repositories?per_page=100&page=${page}`, token);
    const batch = result.data?.repositories || [];
    repositories.push(...batch);
    if (batch.length < 100 || repositories.length >= (result.data?.total_count || 0)) break;
  }
  return repositories;
}

export async function compareForkToUpstream(token, repo) {
  // 在上游仓库的比较接口中，将带有 Fork 所有者前缀的分支作为 head。
  // behind_by 表示分叉仓库缺少的上游提交数量。
  const baseHead = `${repo.upstream_branch}...${repo.owner_login}:${repo.branch}`;
  const path = `/repos/${encodeURIComponent(repo.upstream_owner)}/${encodeURIComponent(repo.upstream_repo)}/compare/${encodeURIComponent(baseHead)}`;
  return githubRequest(path, token);
}

export async function mergeUpstream(token, repo) {
  return githubRequest(
    `/repos/${encodeURIComponent(repo.owner_login)}/${encodeURIComponent(repo.repo_name)}/merge-upstream`,
    token,
    { method: "POST", body: { branch: repo.branch } },
  );
}

export async function exchangeOAuthCode(env, code, redirectUri) {
  const response = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: env.GITHUB_APP_CLIENT_ID,
      client_secret: env.GITHUB_APP_CLIENT_SECRET,
      code,
      redirect_uri: redirectUri,
    }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.error || !data.access_token) {
    throw new Error(data.error_description || data.error || "GitHub 登录授权失败，请重新登录并检查应用配置。");
  }
  return data.access_token;
}

export async function getAuthenticatedGitHubUser(userToken) {
  const result = await githubRequest("/user", userToken);
  return result.data;
}
