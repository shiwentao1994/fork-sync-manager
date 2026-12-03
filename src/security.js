const SESSION_COOKIE = "forksync_session";

function base64UrlEncode(value) {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlDecode(value) {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - value.length % 4) % 4);
  const binary = atob(padded);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

async function hmac(value, secret) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value));
  return base64UrlEncode(new Uint8Array(signature));
}

export function randomToken(bytes = 32) {
  const random = crypto.getRandomValues(new Uint8Array(bytes));
  return base64UrlEncode(random);
}

export function isValidSessionSecret(secret) {
  return typeof secret === "string" && secret.length >= 32;
}

/**
 * 原子递增登录失败次数，避免并发请求基于同一个旧计数覆盖更新。
 * 此语句使用 SQLite UPSERT，可直接运行于 Cloudflare D1。
 */
export async function recordLoginFailure(db, ipHash, now, windowSeconds = 900, maxAttempts = 5, lockSeconds = 900) {
  await db.prepare(
    "INSERT INTO login_attempts (ip_hash, attempts, window_started_at, locked_until) VALUES (?, 1, ?, NULL) " +
    "ON CONFLICT(ip_hash) DO UPDATE SET " +
    "attempts = CASE WHEN excluded.window_started_at - login_attempts.window_started_at >= ? " +
    "THEN 1 ELSE login_attempts.attempts + 1 END, " +
    "window_started_at = CASE WHEN excluded.window_started_at - login_attempts.window_started_at >= ? " +
    "THEN excluded.window_started_at ELSE login_attempts.window_started_at END, " +
    "locked_until = CASE WHEN (CASE WHEN excluded.window_started_at - login_attempts.window_started_at >= ? " +
    "THEN 1 ELSE login_attempts.attempts + 1 END) >= ? " +
    "THEN excluded.window_started_at + ? ELSE NULL END",
  ).bind(ipHash, now, windowSeconds, windowSeconds, windowSeconds, maxAttempts, lockSeconds).run();

  return db.prepare(
    "SELECT attempts, window_started_at, locked_until FROM login_attempts WHERE ip_hash = ?",
  ).bind(ipHash).first();
}

/**
 * 为同一客户端 IP 串行化密码验证，避免并发请求全部通过只读限流检查。
 * 租约在 Worker 异常退出后自动过期；令牌确保只有持有者可以释放。
 */
export async function acquireLoginAttempt(db, ipHash, lockToken, now, leaseSeconds = 60) {
  const acquired = await db.prepare(
    "INSERT INTO login_attempt_locks (ip_hash, lock_token, locked_until) " +
    "SELECT ?, ?, ? WHERE NOT EXISTS (" +
    "SELECT 1 FROM login_attempts WHERE ip_hash = ? AND locked_until IS NOT NULL AND locked_until > ?) " +
    "ON CONFLICT(ip_hash) DO UPDATE SET lock_token = excluded.lock_token, " +
    "locked_until = excluded.locked_until " +
    "WHERE login_attempt_locks.locked_until <= ? RETURNING lock_token",
  ).bind(ipHash, lockToken, now + leaseSeconds, ipHash, now, now).first();

  if (acquired?.lock_token === lockToken) return { allowed: true };

  const attempts = await db.prepare(
    "SELECT locked_until FROM login_attempts WHERE ip_hash = ?",
  ).bind(ipHash).first();
  if (Number(attempts?.locked_until) > now) {
    return {
      allowed: false,
      reason: "rate_limited",
      retryAfter: Number(attempts.locked_until) - now,
    };
  }

  const active = await db.prepare(
    "SELECT locked_until FROM login_attempt_locks WHERE ip_hash = ?",
  ).bind(ipHash).first();
  return {
    allowed: false,
    reason: "in_progress",
    retryAfter: Math.max(1, Number(active?.locked_until || now + 1) - now),
  };
}

export async function releaseLoginAttempt(db, ipHash, lockToken) {
  await db.prepare(
    "DELETE FROM login_attempt_locks WHERE ip_hash = ? AND lock_token = ?",
  ).bind(ipHash, lockToken).run();
}

export async function createSessionCookie(user, secret, requestUrl, maxAgeSeconds = 60 * 60 * 24 * 14) {
  const payload = base64UrlEncode(JSON.stringify({
    id: user.id,
    login: user.login,
    exp: Math.floor(Date.now() / 1000) + maxAgeSeconds,
  }));
  const signature = await hmac(payload, secret);
  const secure = new URL(requestUrl).protocol === "https:" ? "; Secure" : "";
  return `${SESSION_COOKIE}=${payload}.${signature}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`;
}

export async function clearSessionCookie(requestUrl) {
  const secure = new URL(requestUrl).protocol === "https:" ? "; Secure" : "";
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
}

export async function readSession(request, secret) {
  if (!secret) throw new Error("尚未配置 SESSION_SECRET，请检查 Cloudflare Worker 的加密变量。");
  const cookieHeader = request.headers.get("Cookie") || "";
  const cookie = cookieHeader.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${SESSION_COOKIE}=`));
  if (!cookie) return null;
  const value = cookie.slice(SESSION_COOKIE.length + 1);
  const separator = value.lastIndexOf(".");
  if (separator < 1) return null;
  const payload = value.slice(0, separator);
  const signature = value.slice(separator + 1);
  const expected = await hmac(payload, secret);
  if (signature.length !== expected.length) return null;
  const a = new TextEncoder().encode(signature);
  const b = new TextEncoder().encode(expected);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  if (diff !== 0) return null;
  try {
    const parsed = JSON.parse(base64UrlDecode(payload));
    if (!parsed.id || !parsed.login || parsed.exp <= Math.floor(Date.now() / 1000)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function isSameOrigin(request) {
  const expectedOrigin = new URL(request.url).origin;
  const origin = request.headers.get("Origin");
  if (origin) return origin === expectedOrigin;

  const referer = request.headers.get("Referer");
  if (referer) {
    try { return new URL(referer).origin === expectedOrigin; }
    catch { return false; }
  }
  return request.headers.get("Sec-Fetch-Site") === "same-origin";
}

export function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...headers,
    },
  });
}

export function redirect(url, status = 302, headers = {}) {
  return new Response(null, { status, headers: { Location: url, ...headers } });
}
