import test from "node:test";
import assert from "node:assert/strict";
import { compareForkToUpstream, getAuthenticatedGitHubUser, getRepository, listUserRepositories, mergeUpstream } from "../src/github.js";

const repo = {
  upstream_owner: "upstream",
  upstream_repo: "project",
  upstream_branch: "main",
  owner_login: "my-user",
  repo_name: "project-fork",
  branch: "main",
};

test("Compare API 对比上游分支与 Fork 分支", async () => {
  const originalFetch = globalThis.fetch;
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = { url: String(url), init };
    return new Response(JSON.stringify({ ahead_by: 2, behind_by: 3 }), { status: 200 });
  };
  try {
    const result = await compareForkToUpstream("fine-grained-token", repo);
    assert.match(captured.url, /repos\/upstream\/project\/compare\/upstream%3Amain\.\.\.my-user%3Amain$/);
    assert.equal(captured.init.headers.Authorization, "Bearer fine-grained-token");
    assert.equal(result.data.behind_by, 3);
  } finally { globalThis.fetch = originalFetch; }
});

test("Merge Upstream 只提交目标分支，不执行强制推送", async () => {
  const originalFetch = globalThis.fetch;
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = { url: String(url), init };
    return new Response(JSON.stringify({ message: "fast-forwarded", merge_type: "fast-forward" }), { status: 200 });
  };
  try {
    const result = await mergeUpstream("fine-grained-token", repo);
    assert.equal(captured.url, "https://api.github.com/repos/my-user/project-fork/merge-upstream");
    assert.equal(captured.init.method, "POST");
    assert.deepEqual(JSON.parse(captured.init.body), { branch: "main" });
    assert.equal(result.data.merge_type, "fast-forward");
  } finally { globalThis.fetch = originalFetch; }
});

test("GET /user 验证 PAT，不需要额外用户权限", async () => {
  const originalFetch = globalThis.fetch;
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = { url: String(url), init };
    return new Response(JSON.stringify({ id: 7, login: "octocat" }), { status: 200 });
  };
  try {
    const user = await getAuthenticatedGitHubUser("token");
    assert.equal(captured.url, "https://api.github.com/user");
    assert.equal(captured.init.headers.Authorization, "Bearer token");
    assert.equal(user.login, "octocat");
  } finally { globalThis.fetch = originalFetch; }
});

test("当 Fork 列表需要补全上游信息时可单独读取仓库详情", async () => {
  const originalFetch = globalThis.fetch;
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = { url: String(url), init };
    return new Response(JSON.stringify({
      id: 9,
      full_name: "my-user/project-fork",
      fork: true,
      parent: { full_name: "upstream/project", name: "project", default_branch: "main" },
    }), { status: 200 });
  };
  try {
    const result = await getRepository("fine-grained-token", "my-user", "project-fork");
    assert.equal(captured.url, "https://api.github.com/repos/my-user/project-fork");
    assert.equal(captured.init.headers.Authorization, "Bearer fine-grained-token");
    assert.equal(result.data.parent.full_name, "upstream/project");
  } finally { globalThis.fetch = originalFetch; }
});

test("仓库列表只读取 PAT 有权访问的本人仓库", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return new Response(JSON.stringify([{ id: 2, full_name: "octocat/fork", fork: true }]), { status: 200 });
  };
  try {
    const repos = await listUserRepositories("token");
    assert.equal(repos.length, 1);
    assert.match(calls[0], /user\/repos\?affiliation=owner&per_page=100&page=1/);
  } finally { globalThis.fetch = originalFetch; }
});

test("GitHub HTTP 409 会作为冲突上抛", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ message: "Conflict" }), { status: 409 });
  try {
    await assert.rejects(() => mergeUpstream("token", repo), (error) => error.status === 409);
  } finally { globalThis.fetch = originalFetch; }
});

test("GitHub API 错误反馈使用中文，不透传上游英文错误正文", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ message: "Resource not accessible by integration" }), { status: 403 });
  try {
    await assert.rejects(
      () => compareForkToUpstream("token", repo),
      (error) => error.status === 403
        && error.message.includes("请检查 PAT 授权范围")
        && !error.message.includes("Resource not accessible"),
    );
  } finally { globalThis.fetch = originalFetch; }
});
