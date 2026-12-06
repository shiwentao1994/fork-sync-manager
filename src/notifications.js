const SC3_SENDKEY_PATTERN = /^sctp(\\d+)t[A-Za-z0-9._~-]+$/;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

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
 *
 * 使用 AbortController + setTimeout，而不是 AbortSignal.timeout()，
 * 以便明确控制请求和响应体读取的超时，并保留底层网络异常信息。
 */
export async function sendServerChanNotification(env, payload = {}, options = {}) {
  if (!env.SC3_SENDKEY) {
    return { ok: false, skipped: true, message: "未配置 SC3_SENDKEY" };
  }

  const {
    title,
    desp,
    tags = "Fork",
    short = "分叉仓库自动同步管理器",
  } = payload;
  const requestedTimeout = Number(options?.timeoutMs);
  const timeoutMs = Number.isFinite(requestedTimeout) && requestedTimeout > 0
    ? Math.ceil(requestedTimeout)
    : DEFAULT_REQUEST_TIMEOUT_MS;

  const endpoint = getServerChanEndpoint(env.SC3_SENDKEY);
  const controller = new AbortController();
  let timeoutId;
  let response;
  let responseText;

  try {
    timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8", Accept: "application/json" },
      body: JSON.stringify({
        title: String(title || "分叉仓库自动同步管理器").slice(0, 100),
        desp: String(desp || "").slice(0, 8000),
        tags: String(tags || "Fork").slice(0, 100),
        short: String(short || "分叉仓库自动同步管理器").slice(0, 120),
      }),
      signal: controller.signal,
    });
    responseText = await response.text();
  } catch (cause) {
    const timedOut = controller.signal.aborted;
    const causeName = cause?.name || "Error";
    const causeMessage = cause?.message || "未知网络异常";
    const error = new Error(
      timedOut
        ? `无法连接 Server酱³：请求超时（${timeoutMs}ms）。`
        : `无法连接 Server酱³：${causeName}: ${causeMessage}`,
    );
    error.name = timedOut ? "ServerChanTimeoutError" : "ServerChanNetworkError";
    error.code = timedOut ? "SC3_TIMEOUT" : "SC3_NETWORK_ERROR";
    error.cause = cause;
    error.timeoutMs = timeoutMs;
    // 不记录完整 endpoint，因为 URL 路径中包含 SendKey。
    error.endpointHost = new URL(endpoint).host;
    throw error;
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }

  let data;
  try { data = responseText ? JSON.parse(responseText) : {}; }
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
