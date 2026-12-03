const SC3_SENDKEY_PATTERN = /^sctp(\d+)t[A-Za-z0-9._~-]+$/;

export function getServerChanEndpoint(sendkey) {
  const value = String(sendkey || "").trim();
  const match = value.match(SC3_SENDKEY_PATTERN);
  if (!match) {
    throw new Error("SC3 SendKey 格式不正确，应为 sctp{数字}t...，请从 Server酱³ 的 SendKey 页面复制完整密钥。");
  }
  const uid = match[1];
  return `https://${uid}.push.ft07.com/send/${encodeURIComponent(value)}.send`;
}

/**
 * 发送 Server酱³ 通知。
 * 官方接口地址：https://<uid>.push.ft07.com/send/<sendkey>.send
 * UID 编码在 SendKey 前缀 sctp{uid}t... 中。
 */
export async function sendServerChanNotification(env, { title, desp, tags = "分叉仓库同步", short = "分叉仓库自动同步管理器" }) {
  if (!env.SC3_SENDKEY) {
    return { ok: false, skipped: true, message: "未配置 SC3_SENDKEY" };
  }

  const endpoint = getServerChanEndpoint(env.SC3_SENDKEY);
  let response;
  try {
    response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8", Accept: "application/json" },
      body: JSON.stringify({
        title: String(title || "分叉仓库自动同步管理器").slice(0, 100),
        desp: String(desp || "").slice(0, 8000),
        tags: String(tags || "分叉仓库同步").slice(0, 100),
        short: String(short || "分叉仓库自动同步管理器").slice(0, 120),
      }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new Error("无法连接 Server酱³，请检查网络连接或稍后重试。");
  }

  const text = await response.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; }
  catch { data = {}; }

  const apiCode = Number(data?.code ?? data?.errno);
  const ok = response.ok && apiCode === 0;
  return {
    ok,
    httpStatus: response.status,
    code: Number.isFinite(apiCode) ? apiCode : null,
    message: ok ? "推送成功" : "Server酱³ 返回异常，请检查 SendKey 配置或稍后重试。",
  };
}
