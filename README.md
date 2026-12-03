# 分叉仓库自动同步管理器（Fork Sync Manager）

一个运行在 **Cloudflare Workers + D1** 上的 GitHub Fork 自动同步面板。网页、提示和部署教程均为中文。支持选择自己拥有的 Fork 仓库、按每日北京时间 12:00 自动检查并快进同步上游更新、手动检查与同步、查看历史记录，并通过 Server酱³ 接收通知。

## 快速部署

> **重要：Cloudflare Deploy to Cloudflare 按钮要求源 GitHub 仓库为公开仓库。** 当前仓库 shiwentao1994/fork-sync-manager 如果仍为 Private，按钮无法读取源码。你可以自行决定是否改为 Public；本项目不会擅自更改仓库可见性。如果要保留 Private，请使用后文「私有仓库部署方式」。

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/shiwentao1994/fork-sync-manager)

点击按钮后，Cloudflare 会把源码复制到你自己的 GitHub 账号、自动配置 Workers Builds，并根据 Wrangler 配置创建 D1、更新资源 ID。项目的 deploy 脚本会先应用 D1 migrations，再部署 Worker。第一次部署后仍需在 Cloudflare 中设置 PAT、管理员密码等 Secret；这些值不会存入 GitHub 仓库。

## v0.5.0 本次更新

- 自动检查统一为每天 **北京时间 12:00**；Cloudflare Cron 按 UTC 执行，因此 Wrangler 配置为 `0 4 * * *`。
- 移除每仓库检查间隔设置。每个仓库只保留「开启 / 暂停自动同步」开关；只有开启的仓库才会进入每日自动检查与同步。
- 新增 D1 迁移 `0005_daily_noon_schedule.sql`，移除旧的 `interval_minutes` 和 `next_check_at` 字段，同时保留仓库数据、自动同步开关和历史日志。
- Server酱³ 推送时间显示为北京时间，所有通知类型统一使用标签 `Fork`。
- 保留手动「检查更新」、单仓「立即同步」和「立即同步全部」功能；手动检查仍只比较上游差异，不执行同步。

## v0.4.4 历史更新

- 移除 GitHub App、OAuth 回调、App ID、私钥和安装步骤。
- 改为 **GitHub Fine-grained Personal Access Token（细粒度个人访问令牌，Fine-grained PAT）**。
- PAT 只保存在 Cloudflare Worker Secret `GITHUB_TOKEN`，不发送到浏览器，也不保存到 D1。
- 用独立的 `ADMIN_PASSWORD` 登录面板；Worker 验证 PAT 并创建安全会话。
- 新增登录失败限制：15 分钟窗口内连续输错 5 次，暂时锁定 15 分钟。
- 保留自动同步、手动同步、同步日志、Server酱³ 成功/失败通知。
- 新增单仓库「检查更新」按钮：只调用 GitHub Compare API，记录是否发现上游新提交，不调用 Merge Upstream、不改变自动检查计划，也不会发送推送通知。
- 同步成功、检查失败和通知测试反馈统一使用中文，不直接显示 GitHub / Server酱³ 返回的英文消息。
- 执行记录将操作类型映射为中文，并将 HTTP 状态码改为易懂的「成功 / 失败 / 已跳过」。
- 自动检查间隔新增 2 小时、3 小时选项，支持 1、2、3、6、12、24 小时。
- 修复检查间隔下拉框点击后立即关闭的问题：下拉框点击只展开原生选项，选择完成后再保存设置。
- 保留每仓库 1、2、3、6、12、24 小时检查间隔；全局 Cron 每小时 UTC 整点运行。
- v0.3 迁移至 v0.4 时会将旧单用户安装记录和仓库关联迁移到 PAT 内部账户编号，尽量保留仓库及历史日志。
- 修复 Fork 发现流程：列表接口未返回 `parent` 时，会自动请求仓库详情补全上游信息；仓库选择窗口会显示 PAT 可见仓库数、Fork 数、上游解析结果及失败原因。
- 管理员密码最低长度调整为 **10 位**，后端和网页输入限制保持一致。

## 自动同步到 Cloudflare 部署仓库（GitHub Actions）

如果你通过 Deploy to Cloudflare 创建了独立的 `fork-sync-manager-deploy` 仓库，可以让本源仓库的代码更新自动同步过去，并由 Cloudflare Workers Builds 继续部署。

### 一次性配置

1. 确认 `shiwentao1994/fork-sync-manager-deploy` 已存在，且默认分支为 `main`。先完成一次 Cloudflare 部署，让 Cloudflare Workers Builds 连接这个仓库。
2. 在 GitHub 打开源仓库 `fork-sync-manager` → Settings → Secrets and variables → Actions → New repository secret。
3. 创建 Secret，名称必须为 `DEPLOY_REPO_TOKEN`，值为一个有权限向目标私有仓库写入内容的 Fine-grained PAT。
4. 创建 PAT 时，Resource owner 选择目标仓库所有者；Repository access 选择 Only select repositories，并只勾选 `fork-sync-manager-deploy`；Repository permissions 设置 `Contents: Read and write`、`Metadata: Read-only`。
5. 将 `fork-sync-manager-deploy` 设为 Private。并确认 Cloudflare 的 GitHub App / Workers Builds 集成仍获准访问这个私有仓库；否则 Cloudflare 无法读取后续提交。
6. 回到源仓库 → Actions，启用 Actions（如 GitHub 要求），手动运行 **源项目专用：同步到 Cloudflare 部署仓库** 工作流进行首次验证。该工作流仅在原仓库 `shiwentao1994/fork-sync-manager` 中执行；其他人 Fork 后即使启用 Actions，任务也会跳过。

### 后续工作方式

以后只需向源仓库 `main` 分支提交代码。GitHub Actions 会把文件同步到部署仓库的 `main`，产生一个新提交；Cloudflare Workers Builds 监听到该提交后会自动重新构建和部署。也可以在 Actions 页面手动运行工作流。

### 重要保护规则

- 同步时**保留部署仓库自己的 `wrangler.jsonc`**，其中可能包含 Cloudflare 创建 D1 时生成的真实 `database_id`。源仓库里的全零占位 ID 不会覆盖它。
- 不复制源仓库的 `.github/workflows/`，避免将同步工作流本身传播到部署仓库并形成循环触发。
- 同步会删除部署仓库中已从源仓库移除的普通项目文件；但会保留 `.git/`、`.github/workflows/` 和 `wrangler.jsonc`。
- `DEPLOY_REPO_TOKEN` 只保存在源仓库 GitHub Actions Secret 中，不会写入任一仓库文件。不要把 PAT、Cloudflare API Token 或应用 Secret 提交到仓库。
- GitHub 会将 `.github/workflows/` 文件随 Fork 一并复制，因此无法让该工作流在 Fork 仓库的 Actions 页面彻底隐身；本项目通过仓库名称条件限制执行，其他 Fork 不会运行同步任务。GitHub 默认也不会自动运行 Fork 仓库中的工作流，除非 Fork 所有者启用 Actions。
- 私有仓库可减少源码和配置的公开暴露，但仓库私有并不替代 Secret 管理；不要把任何认证凭据写入 `wrangler.jsonc`。

## 一、创建 GitHub Fine-grained PAT

创建地址：[GitHub Fine-grained Personal Access Tokens](https://github.com/settings/personal-access-tokens/new)

1. Token name：`Fork Sync Manager`。
2. Expiration：建议 90 天或 1 年，并设置到期提醒。
3. Resource owner：选择你的个人账号，例如 `shiwentao1994`。
4. Repository access：选择 **Only select repositories**，只勾选需要自动同步的 Fork。
5. Repository permissions：
   | 权限 | 设置 | 用途 |
   |---|---|---|
   | Contents | **Read and write** | 比较提交并调用 Merge Upstream 快进同步 |
   | Metadata | **Read-only** | 读取仓库元数据 |
   | 其他 | No access | 本项目不需要 |
6. 生成令牌并复制。GitHub 通常只在生成时显示完整令牌。

GitHub 官方文档确认，列出本人仓库需要 Metadata 只读；Merge Upstream / 内容写入需要 Contents 写入；查询当前用户的 `GET /user` 不需要额外权限。参见 [仓库 REST API](https://docs.github.com/en/rest/repos/repos) 和 [用户 REST API](https://docs.github.com/en/rest/users/users)。

**私有上游：** 若 Fork 的上游本身是私有仓库，当前 GitHub 账号必须有上游读取权限，并且 PAT 也必须授权该私有上游仓库的读取。公开上游一般无需额外授权。

**安全提醒：** Fine-grained PAT 限制了可访问仓库，但 Contents: Read and write 也意味着令牌在已授权仓库中具有其他内容写入能力。只选择确实需要同步的 Fork，不要把 PAT 粘贴到管理网页或提交到 GitHub。

## 二、部署方式 A：Deploy to Cloudflare 按钮（源码仓库必须公开）

Cloudflare 官方限制：Deploy to Cloudflare 按钮只支持公开 GitHub/GitLab 源仓库。若当前仓库仍为 Private，请使用部署方式 B。

### 第 1 步：确认仓库可见性

1. 打开 <https://github.com/shiwentao1994/fork-sync-manager>。
2. 进入 Settings → General。
3. 在 Danger Zone 找到 Change repository visibility。
4. 只有在确认愿意公开项目源码时，才切换为 Public。
5. 如果不愿公开，保持 Private，跳到部署方式 B。

源码公开不会自动公开 Cloudflare Secrets；但不要把 PAT、管理员密码、Session Secret、Server酱³ SendKey 写进代码文件。

### 第 2 步：点击部署按钮

打开仓库 README，点击 **Deploy to Cloudflare**；或直接打开：

<https://deploy.workers.cloudflare.com/?url=https://github.com/shiwentao1994/fork-sync-manager>

### 第 3 步：授权并复制项目

1. 登录 Cloudflare。
2. 按页面提示授权 Cloudflare 访问 GitHub。
3. 选择 Cloudflare 账号。
4. Cloudflare 会将源码复制到你的 GitHub 账号，目标仓库建议填写 `fork-sync-manager-deploy`。
5. Worker 名称填写 `fork-sync-manager`。
6. Root directory 留空。
7. Cloudflare 会从 `package.json` 自动检测自定义 `deploy` 脚本，并预填 `npm run deploy`。该脚本先执行 D1 迁移，再执行 `wrangler deploy`。
8. 如果部署向导显示 `GITHUB_TOKEN`、`ADMIN_PASSWORD`、`SESSION_SECRET` 或 `SC3_SENDKEY` 等绑定配置项，可以在向导中按后文说明填写；若向导未显示这些项，则先完成部署，再按第 5 步在 Worker Settings 中添加 Secrets。
9. 确认并部署。

### 第 4 步：自动创建 D1 并迁移数据库

Deploy to Cloudflare 会读取 `wrangler.jsonc`，自动创建 D1 并回填新的数据库 ID。项目已声明 D1 绑定名称为 `DB`。Deploy 脚本会执行：

```bash
wrangler d1 migrations apply DB --remote
wrangler deploy
```

部署后可在 Cloudflare → Workers & Pages → fork-sync-manager → Settings → Bindings 确认 D1 绑定名称为 `DB`；Settings → Triggers 确认 Cron 为 `0 4 * * *`（每天北京时间 12:00）。

### 第 5 步：配置 Cloudflare Secrets

进入 Workers & Pages → fork-sync-manager → Settings → Variables and Secrets，添加以下加密变量（Type 选 Secret）：

| Secret 名称 | 内容 |
|---|---|
| `GITHUB_TOKEN` | 刚创建的 Fine-grained PAT（通常以 `github_pat_` 开头） |
| `ADMIN_PASSWORD` | 管理页面独立密码，至少 10 位，建议使用随机字符 |
| `SESSION_SECRET` | 至少 32 字符，建议 48 位以上随机值，用来签名会话 Cookie |
| `SC3_SENDKEY` | 可选，Server酱³ 完整 SendKey |

逐项保存并部署。不要把真实密钥填进 GitHub 文件或提交记录。

### 第 6 步：检查部署

打开：

```text
https://你的Worker域名/api/health
```

成功时返回：

```json
{"ok":true,"missingSecrets":[],"authMode":"fine-grained-pat"}
```

如果 `missingSecrets` 不为空，回到 Worker Secrets 检查并保存对应值。

## 三、部署方式 B：保留当前 Private 仓库

如果不愿公开源码，可在 Cloudflare Workers Builds 中连接现有私有仓库。它不使用 Deploy 按钮，但之后提交 GitHub 会自动部署。

### 第 1 步：创建 D1

1. 打开 [Cloudflare Dashboard](https://dash.cloudflare.com/)。
2. 进入 Storage & Databases → D1 SQL Database。
3. 点击 Create database，名称填写 `fork-sync-manager`。
4. 创建后复制 Database ID。

### 第 2 步：更新 wrangler.jsonc

1. 打开 GitHub 私有仓库。
2. 编辑根目录 `wrangler.jsonc`。
3. 将 `d1_databases` 中的全零占位数据库 ID 替换成 Cloudflare 复制的真实 ID。
4. 保留 `binding: "DB"`、`database_name: "fork-sync-manager"` 和 `migrations_dir: "./migrations"`。
5. Commit changes 到 `main`。

### 第 3 步：连接 Workers Builds

1. Cloudflare → Workers & Pages → Create application。
2. 选择 Workers → Connect to Git / Import a repository。
3. 授权 Cloudflare GitHub App 访问你的 GitHub 私有仓库（这是 Cloudflare 读取源码的 Git 集成授权，不是本项目用于访问 GitHub API 的 GitHub App）。
4. 选择 `shiwentao1994/fork-sync-manager` 和 `main` 分支。
5. Root directory 留空。
6. Build command 留空。
7. Deploy command 填写 `npm run deploy`。
8. Worker 名称填 `fork-sync-manager`，必须与 `wrangler.jsonc` 中的 `name` 一致。
9. Save and Deploy。

### 第 4 步：D1 迁移

如果 Deploy command 已成功运行 `npm run deploy`，D1 migrations 会自动执行，无需再手工创建表。

若需手动执行：Cloudflare → D1 → fork-sync-manager → Console，依次复制并执行 `migrations/0001_init.sql`、`migrations/0002_auth_rate_limit.sql`、`migrations/0003_manual_check.sql`、`migrations/0004_intervals_2h_3h.sql` 与 `migrations/0005_daily_noon_schedule.sql` 的全部 SQL。

### 第 5 步：添加 Secrets

按部署方式 A 的第 5 步添加 `GITHUB_TOKEN`、`ADMIN_PASSWORD`、`SESSION_SECRET`，以及可选 `SC3_SENDKEY`。

## 四、首次使用

1. 打开 Cloudflare 分配的 Worker 地址，例如 `https://fork-sync-manager.你的账号.workers.dev/`。
2. 输入 Cloudflare Secret 中设置的 `ADMIN_PASSWORD` 登录。
3. Worker 会在服务器端用 `GITHUB_TOKEN` 请求 GitHub `/user` 验证令牌，页面不会接触 PAT。
4. 点击「从 GitHub 选择仓库」。
5. 勾选需要管理的 Fork，点击「添加所选仓库」。
6. 对需要自动更新的仓库开启「自动同步」开关；关闭的仓库不会参与每日定时检查。
7. 需要立即更新时，点击单仓「立即同步」或「立即同步全部」。

当前只显示 PAT 授权范围内、且属于本人账号的 Fork。只支持 Fork 与上游默认分支名称一致的仓库；目前同步默认分支，不提供多分支选择。

## 五、同步方式与边界

- 「检查更新」只读取上游与 Fork 的提交差异；发现更新时显示「发现更新」并写入执行记录，不会自动拉取或合并上游提交。需要更新时，再点击「立即同步」。
- 手动「检查更新」只检查上游差异，不会执行合并，也不会改变自动同步开关；暂停自动同步时仍可手动检查。

- 使用 GitHub Compare API 比较上游和 Fork 的默认分支。
- 只有上游确实领先时，才调用 `POST /repos/{owner}/{repo}/merge-upstream`。
- GitHub 执行快进同步；不 Force Push，不覆盖 Fork 中的独有提交。
- HTTP 409 记录为同步冲突并推送失败通知，不会误报为「已是最新」。
- 无更新和任务锁定跳过不推送；同步成功、冲突、执行失败通过 Server酱³ 通知。
- D1 日志保留最近 90 天。
- Cron 每天 04:00 UTC（北京时间 12:00）运行，自动处理所有已开启自动同步且当前未被其他任务锁定的仓库。
- 令牌过期或撤销后，在 GitHub 重新生成 PAT，并在 Cloudflare 更新 Secret `GITHUB_TOKEN`。
- 登录失败限制：15 分钟窗口内连续 5 次输错，锁定 15 分钟。
- `0005_daily_noon_schedule.sql` 会移除旧检查间隔字段，并完整保留现有仓库配置、自动同步开关及历史日志。

## 六、从 v0.3 升级

1. 备份 Cloudflare D1。
2. 更新 Worker 代码并部署 v0.4。
3. 部署脚本会运行 `0002_auth_rate_limit.sql`，建立登录限流表，并将旧 GitHub App 单用户数据关联迁移到 PAT 内部账户编号 -1。
4. 新增 Cloudflare Secrets：`GITHUB_TOKEN`、`ADMIN_PASSWORD`。原 `SESSION_SECRET` 和可选 `SC3_SENDKEY` 可继续使用。
5. 使用新管理员密码登录。确认新版本正常后，可删除旧的 `GITHUB_APP_*` Secrets。

本版本是单用户个人账号设计，不支持多用户共享同一套 Worker。

## 七、常见问题

**按钮提示找不到仓库：** Cloudflare Deploy to Cloudflare 要求源仓库公开。私有仓库请按部署方式 B 手动连接。

**登录提示 PAT 无效：** 检查令牌是否过期、撤销或复制不完整。

**GitHub API 返回 403：** 检查 Fine-grained PAT 是否已批准、是否授权目标 Fork，以及是否有 Contents 写入和 Metadata 只读。组织仓库可能需要组织管理员批准。

**列表为空：** 先看选择仓库窗口顶部的「诊断结果」：
- `GitHub 当前返回 0 个仓库`：检查 PAT 的 Resource owner 是否为 `shiwentao1994`，并确认 Repository access 已授权目标仓库。
- `识别到 0 个 Fork`：在 Fine-grained PAT 的 Only select repositories 中勾选你实际 Fork 的项目仓库；只勾选 `fork-sync-manager` 管理器仓库不会有用，因为管理器本身不是 Fork。
- `识别到 Fork，但可读取上游信息为 0`：检查 Metadata 是否为 Read-only，确认 GitHub 仓库页面仍显示 `forked from ...`；如果详情读取失败，诊断框会列出仓库名称和 HTTP 错误。
- 修改 PAT 授权范围或重新生成 PAT 后，回 Cloudflare Worker → Settings → Variables and Secrets，将新令牌更新到 Secret `GITHUB_TOKEN` 并 Deploy；退出管理面板后重新登录，再点击「从 GitHub 选择仓库」。

PAT 最小配置：Resource owner 选 Fork 的所有者账号 `shiwentao1994`；Repository access 选 Only select repositories 并勾选要同步的每一个 Fork；Repository permissions 设置 `Metadata: Read-only`、`Contents: Read and write`。

**私有上游无法读取：** 还需要账号有上游读取权限，且 PAT 授权范围包含该私有上游。

**同步冲突：** Fork 和上游已发生分叉，GitHub 无法快进。项目不会强行覆盖，请人工处理 Fork 的独有提交。

**提交未自动部署：** 检查 Workers Builds 连接的仓库、生产分支、Worker 名称和 Build history。

## 技术组成

Cloudflare Workers、Worker Static Assets、D1、GitHub Fine-grained PAT、GitHub REST API、Server酱³（可选）。

## 许可证

MIT License。