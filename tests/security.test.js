import test from "node:test";
import assert from "node:assert/strict";
import { createSessionCookie, isSameOrigin, isValidSessionSecret, readSession } from "../src/security.js";

test("session cookie is signed and can be read back", async () => {
  const secret = "a-test-secret-that-is-long-enough-for-hmac";
  const user = { id: 123, login: "octocat" };
  const cookie = await createSessionCookie(user, secret, "https://example.workers.dev/");
  const value = cookie.split(";")[0];
  const request = new Request("https://example.workers.dev/", { headers: { Cookie: value } });
  const session = await readSession(request, secret);
  assert.equal(session.id, 123);
  assert.equal(session.login, "octocat");
});

test("tampered session cookie is rejected", async () => {
  const secret = "a-test-secret-that-is-long-enough-for-hmac";
  const cookie = await createSessionCookie({ id: 123, login: "octocat" }, secret, "https://example.workers.dev/");
  const [name, signed] = cookie.split(";")[0].split("=");
  const changed = `${signed.slice(0, -1)}${signed.endsWith("a") ? "b" : "a"}`;
  const value = `${name}=${changed}`;
  const request = new Request("https://example.workers.dev/", { headers: { Cookie: value } });
  assert.equal(await readSession(request, secret), null);
});

test("same-origin check allows same origin and rejects cross origin", () => {
  assert.equal(isSameOrigin(new Request("https://example.workers.dev/api", { headers: { Origin: "https://example.workers.dev" } })), true);
  assert.equal(isSameOrigin(new Request("https://example.workers.dev/api", { headers: { Origin: "https://evil.example" } })), false);
  assert.equal(isSameOrigin(new Request("https://example.workers.dev/api")), false);
  assert.equal(isSameOrigin(new Request("https://example.workers.dev/api", {
    headers: { Referer: "https://example.workers.dev/page" },
  })), true);
});

test("SESSION_SECRET 必须至少 32 个字符", () => {
  assert.equal(isValidSessionSecret("short"), false);
  assert.equal(isValidSessionSecret("x".repeat(31)), false);
  assert.equal(isValidSessionSecret("x".repeat(32)), true);
});
