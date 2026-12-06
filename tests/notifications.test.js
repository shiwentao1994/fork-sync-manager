import test from "node:test";
import assert from "node:assert/strict";
import { getServerChanEndpoint, sendServerChanNotification } from "../src/notifications.js";

test("SC3 endpoint extracts the account UID from the SendKey", () => {
  assert.equal(
    getServerChanEndpoint("sctp123456tExampleToken_ABC-123"),
    "https://123456.push.ft07.com/send/sctp123456tExampleToken_ABC-123.send",
  );
});

test("invalid SC3 SendKey is rejected", () => {
  assert.throws(() => getServerChanEndpoint("invalid-key"), /SC3 SendKey 格式不正确/);
});

test("notification uses the documented JSON POST payload", async () => {
  const originalFetch = globalThis.fetch;
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = { url: String(url), init };
    return new Response(JSON.stringify({ code: 0, message: "ok", data: { pushid: "abc" } }), { status: 200 });
  };
  try {
    const result = await sendServerChanNotification(
      { SC3_SENDKEY: "sctp123tSomeToken" },
      { title: "同步成功", desp: "**owner/repo** 已同步", tags: "Fork", short: "同步完成" },
    );
    assert.equal(result.ok, true);
    assert.equal(captured.url, "https://123.push.ft07.com/send/sctp123tSomeToken.send");
    assert.equal(captured.init.method, "POST");
    assert.equal(captured.init.headers["Content-Type"], "application/json; charset=utf-8");
    assert.deepEqual(JSON.parse(captured.init.body), {
      title: "同步成功",
      desp: "**owner/repo** 已同步",
      tags: "Fork",
      short: "同步完成",
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("HTTP 200 with nonzero Server酱 code is treated as failure", async () => {
  const originalFetch = globalThis.fetch;
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = { url: String(url), init };
    return new Response(JSON.stringify({ code: 400, message: "invalid sendkey" }), { status: 200 });
  };
  try {
    const result = await sendServerChanNotification({ SC3_SENDKEY: "sctp123tSomeToken" }, { title: "test", desp: "test" });
    assert.equal(result.ok, false);
    assert.equal(result.code, 400);
    assert.equal(JSON.parse(captured.init.body).tags, "Fork");
    assert.equal(result.message, "Server酱³ 返回异常，请检查 SendKey 配置或稍后重试。");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("missing SendKey skips notification without making a network request", async () => {
  const result = await sendServerChanNotification({}, { title: "test", desp: "test" });
  assert.equal(result.skipped, true);
  assert.equal(result.ok, false);
});


test("Alarm 兼容：不依赖 AbortSignal.timeout 也能发送 Server酱³ 通知", async () => {
  const originalFetch = globalThis.fetch;
  const originalTimeout = Object.getOwnPropertyDescriptor(AbortSignal, "timeout");
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = { url: String(url), init };
    return new Response(JSON.stringify({ code: 0, message: "ok" }), { status: 200 });
  };
  Object.defineProperty(AbortSignal, "timeout", {
    configurable: true,
    writable: true,
    value() { throw new Error("AbortSignal.timeout requires an active Request context"); },
  });

  try {
    const result = await sendServerChanNotification(
      { SC3_SENDKEY: "sctp123tSomeToken" },
      { title: "Alarm 通知测试", desp: "来自 Durable Object Alarm 的通知", tags: "Fork" },
    );
    assert.equal(result.ok, true);
    assert.equal(captured.init.signal instanceof AbortSignal, true);
    assert.equal(captured.init.signal.aborted, false);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalTimeout) Object.defineProperty(AbortSignal, "timeout", originalTimeout);
    else delete AbortSignal.timeout;
  }
});

test("network failures preserve the underlying error for diagnosis", async () => {
  const originalFetch = globalThis.fetch;
  const networkCause = new TypeError("simulated DNS lookup failure");
  globalThis.fetch = async () => { throw networkCause; };
  try {
    await assert.rejects(
      sendServerChanNotification(
        { SC3_SENDKEY: "sctp123tSomeToken" },
        { title: "test", desp: "test" },
      ),
      (error) => {
        assert.equal(error.name, "ServerChanNetworkError");
        assert.equal(error.code, "SC3_NETWORK_ERROR");
        assert.equal(error.cause, networkCause);
        assert.match(error.message, /simulated DNS lookup failure/);
        assert.match(error.endpointHost, /123\\.push\\.ft07\\.com/);
        assert.equal(error.message.includes("SomeToken"), false);
        return true;
      },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("request timeout aborts the fetch and is reported separately", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => new Promise((resolve, reject) => {
    if (init.signal.aborted) {
      reject(new DOMException("The operation was aborted", "AbortError"));
      return;
    }
    init.signal.addEventListener("abort", () => {
      reject(new DOMException("The operation was aborted", "AbortError"));
    }, { once: true });
  });

  try {
    await assert.rejects(
      sendServerChanNotification(
        { SC3_SENDKEY: "sctp123tSomeToken" },
        { title: "test", desp: "test" },
        { timeoutMs: 5 },
      ),
      (error) => {
        assert.equal(error.name, "ServerChanTimeoutError");
        assert.equal(error.code, "SC3_TIMEOUT");
        assert.equal(error.timeoutMs, 5);
        assert.match(error.message, /请求超时/);
        return true;
      },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
