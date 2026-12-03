import test from "node:test";
import assert from "node:assert/strict";
import { createPrivateKey } from "node:crypto";
import { compareForkToUpstream, createAppJwt, mergeUpstream } from "../src/github.js";

function decodeBase64Url(value) {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - value.length % 4) % 4);
  return Buffer.from(padded, "base64");
}

test("App JWT is signed with the configured PKCS#8 private key", async () => {
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  const privateDer = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  const pemBody = Buffer.from(privateDer).toString("base64").match(/.{1,64}/g).join("\\n");
  const pem = `-----BEGIN PRIVATE KEY-----\\n${pemBody}\\n-----END PRIVATE KEY-----`;
  const jwt = await createAppJwt({ GITHUB_APP_ID: "12345", GITHUB_APP_PRIVATE_KEY: pem });
  const [header, payload, signature] = jwt.split(".");
  assert.equal(JSON.parse(decodeBase64Url(header).toString()).alg, "RS256");
  assert.equal(JSON.parse(decodeBase64Url(payload).toString()).iss, "12345");
  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    pair.publicKey,
    decodeBase64Url(signature),
    new TextEncoder().encode(`${header}.${payload}`),
  );
  assert.equal(valid, true);
});

test("GitHub 下载的 RSA PRIVATE KEY（PKCS#1）无需命令行转换也能签名", async () => {
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  const pkcs1Pem = createPrivateKey({ key: Buffer.from(pkcs8), format: "der", type: "pkcs8" })
    .export({ format: "pem", type: "pkcs1" }).toString();
  const jwt = await createAppJwt({ GITHUB_APP_ID: "12345", GITHUB_APP_PRIVATE_KEY: pkcs1Pem });
  assert.equal(jwt.split(".").length, 3);
});

test("compare API constructs an upstream-base to fork-head comparison", async () => {
  const originalFetch = globalThis.fetch;
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = { url: String(url), init };
    return new Response(JSON.stringify({ ahead_by: 2, behind_by: 3 }), { status: 200 });
  };
  try {
    const result = await compareForkToUpstream("token", {
      upstream_owner: "upstream",
      upstream_repo: "project",
      upstream_branch: "main",
      owner_login: "my-user",
      branch: "main",
    });
    assert.match(captured.url, /repos\/upstream\/project\/compare\/main\.\.\.my-user%3Amain$/);
    assert.equal(captured.init.headers.Authorization, "Bearer token");
    assert.equal(result.data.behind_by, 3);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("merge-upstream sends the configured fork branch without force push", async () => {
  const originalFetch = globalThis.fetch;
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = { url: String(url), init };
    return new Response(JSON.stringify({ message: "fast-forwarded", merge_type: "fast-forward" }), { status: 200 });
  };
  try {
    const result = await mergeUpstream("token", {
      owner_login: "my-user",
      repo_name: "project-fork",
      branch: "main",
    });
    assert.equal(captured.url, "https://api.github.com/repos/my-user/project-fork/merge-upstream");
    assert.equal(captured.init.method, "POST");
    assert.deepEqual(JSON.parse(captured.init.body), { branch: "main" });
    assert.equal(result.data.merge_type, "fast-forward");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
