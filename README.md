# 分叉仓库自动同步管理器（Fork Sync Manager）

这是一个运行在 Cloudflare Workers 上的 GitHub 分叉仓库（Fork）自动同步管理面板。整个管理页面和使用说明均为中文。你可以通过网页登录 GitHub、选择自己账号下的 Fork、为每个仓库单独设置检查间隔，并查看自动同步记录。

本项目的部署教程以 **GitHub 网页控制台 + Cloudflare 网页控制台** 为主，不需要安装 Node.js、Wrangler、Git 命令行或使用终端。

> 项目 Worker 名称和代码目录仍保留 `fork-sync-manager` 作为技术标识；网页中的产品名称已改为「分叉仓库自动同步管理器」。

## 一、功能概览

- 全中文管理页面。
- 使用 GitHub 账号登录。
- 安装 GitHub App，并读取授权范围内的 Fork 仓库。
- 勾选需要管理的仓库并导入。
- 每个仓库独立开启或暂停自动同步。
- 每个仓库独立选择检查间隔：**1 小时、6 小时、12 小时或 24 小时**。
- 总调度器改为 **每小时整点运行一次**，不再每 5 分钟唤醒。
- 支持单仓立即同步和批量立即同步。
- 使用 GitHub Compare API 判断上游是否领先，确实有新提交时再调用 Merge Upstream API 直接快进同步。
- 使用 Cloudflare D1 保存仓库配置、同步状态和执行记录。
- 同步成功、冲突、执行失败时通过 Server酱³ 推送通知。
- 页面可测试 Server酱³ 通知是否配置成功。
- 同步日志保留最近 90 天。
- GitHub 下载的 RSA 私钥可以直接填入 Cloudflare Secret；Worker 会在运行时转换格式，不需要使用命令行或 OpenSSL。

## 二、同步频率如何工作

总调度器使用 Cloudflare Cron Trigger，每小时 UTC 整点运行一次，Cron 表达式为：

```text
0 * * * *
```

每个仓库仍然可以独立选择检查间隔：

| 仓库设置 | 含义 |
|---|---|
| 每 1 小时检查 | 每个小时的调度周期都检查 |
| 每 6 小时检查 | 上次检查后至少间隔 6 小时，再由后续整点调度执行 |
| 每 12 小时检查 | 上次检查后至少间隔 12 小时，再由后续整点调度执行 |
| 每 24 小时检查 | 上次检查后至少间隔 24 小时，再由后续整点调度执行 |

自动定时同步使用 Cloudflare 提供的计划触发时间计算下一次到期时间，因此「每 1 小时」通常会在每个整点周期检查；「每 6/12/24 小时」则分别每隔对应数量的整点周期检查。若某仓库的到期时刻不是整点（例如你在 12:35 手动同步后重新计算间隔），它会在间隔到期后的下一个整点执行，额外延迟最多接近 1 小时。Cron 时间使用 UTC，不采用浏览器所在时区。

## 三、部署前准备

需要准备：

1. 一个 GitHub 个人账号。
2. 一个 Cloudflare 账号，并能使用 Workers 和 D1。
3. 一个 Server酱³ 账号（可选；不配置也能同步，只是不发送通知）。
4. 一台电脑，用于下载 ZIP 并解压文件；后续代码上传、配置和部署都在网页中完成。

项目当前版本有以下边界：

- 目前只支持个人 GitHub 账号安装，不支持 Organization（组织）安装。
- 只导入 Fork 与上游默认分支名称相同的仓库。
- 目前同步每个仓库的默认分支，不提供多分支选择。
- 只做 GitHub 支持的快进同步，不 Force Push，不覆盖 Fork 中的独有提交。
- 如果 Fork 和上游发生分叉或冲突，记录为同步冲突并推送失败通知，需要人工检查。
- 私有上游仓库需要 GitHub App 本身能够访问；只授权 Fork 不代表一定能读取私有上游。
- 每小时最多自动处理 10 个到期仓库，超出的仓库会在后续小时调度中继续处理。

---

# 四、使用 GitHub 网页控制台创建源码仓库

## 第 1 步：下载并解压项目

下载本项目 ZIP 压缩包，并在电脑上解压。解压后会看到以下内容：

```text
fork-sync-manager-v0.3.0/
├── migrations/
│   └── 0001_init.sql
├── public/
│   ├── index.html
│   ├── app.js
│   └── styles.css
├── src/
│   ├── github.js
│   ├── index.js
│   ├── notifications.js
│   └── security.js
├── tests/
├── package.json
└── wrangler.jsonc
```

不要把 GitHub App 私钥、Server酱³ SendKey 或其他真实密钥放进源码目录。

## 第 2 步：在 GitHub 创建一个新仓库

1. 打开 [GitHub 新建仓库页面](https://github.com/new)。
2. Repository name（仓库名称）填写：`fork-sync-manager`。
3. Description（描述）可以填写：`分叉仓库自动同步管理器（Cloudflare Workers）`。
4. 建议选择 **Private（私有）**，避免无关人员查看你的部署配置和代码。
5. 不要勾选 Add a README、`.gitignore` 或 License，保持仓库为空。
6. 点击 **Create repository（创建仓库）**。

## 第 3 步：通过网页上传项目文件

1. 打开刚创建的空仓库。
2. 点击 **Add file（添加文件）→ Upload files（上传文件）**。
3. 在电脑上打开解压后的 `fork-sync-manager-v0.3.0` 文件夹。
4. 将该文件夹中的内容拖入 GitHub 上传区域。请上传文件夹内部的内容，不要多套一层 `fork-sync-manager-v0.3.0` 目录。
5. 确认上传后，仓库根目录能直接看到 `public`、`src`、`migrations`、`tests` 文件夹，以及 `package.json`、`wrangler.jsonc` 文件。
6. 在页面下方 Commit changes（提交更改）区域，填写 `创建分叉仓库自动同步管理器`，点击 **Commit changes**。

如果网页未上传以点号开头的隐藏文件（例如 `.gitignore`），不影响首次部署；但请务必确认 `wrangler.jsonc` 和 `package.json` 已上传。

GitHub 官方网页上传说明：[向仓库添加文件](https://docs.github.com/en/repositories/working-with-files/managing-files/adding-a-file-to-a-repository)。

---

# 五、在 Cloudflare 控制台创建 D1 数据库

## 第 4 步：创建数据库

1. 打开 [Cloudflare 控制台](https://dash.cloudflare.com/) 并选择你的账号。
2. 在左侧菜单找到 **Storage & Databases（存储与数据库）→ D1 SQL Database**。不同账号界面可能把 D1 放在 Workers & Pages 下的存储区域。
3. 点击 **Create database（创建数据库）**。
4. Database name（数据库名称）填写：`fork-sync-manager`。
5. 点击创建。
6. 打开刚创建的数据库详情页，复制 **Database ID（数据库 ID）**。这是一个类似 UUID 的长字符串，后面需要填入 GitHub 仓库中的配置文件。

Cloudflare 官方说明：[创建和使用 D1 数据库](https://developers.cloudflare.com/d1/get-started/)。

## 第 5 步：把数据库 ID 填入项目配置

这一步在 GitHub 网页完成，不需要终端：

1. 返回 GitHub 的 `fork-sync-manager` 源码仓库。
2. 点击打开根目录的 `wrangler.jsonc`。
3. 点击文件右上方的铅笔图标（Edit this file，编辑文件）。
4. 找到下面这段配置：

```jsonc
"d1_databases": [
  {
    "binding": "DB",
    "database_name": "fork-sync-manager",
    "database_id": "REPLACE_WITH_D1_DATABASE_ID",
    "migrations_dir": "./migrations"
  }
]
```

5. 将 `REPLACE_WITH_D1_DATABASE_ID` 替换为第 4 步复制的真实 Database ID。只替换引号里面的文字，不要删掉引号。
6. 确认配置中的 `database_name` 是 `fork-sync-manager`，与刚创建的数据库同名。
7. 确认文件中定时任务配置为：

```jsonc
"triggers": {
  "crons": ["0 * * * *"]
}
```

8. 页面下方选择直接提交到 `main` 分支，提交信息填写 `填写 D1 数据库 ID 并设置每小时调度`。
9. 点击 **Commit changes**。

**重要：** Worker 的 D1 绑定和 Cron Trigger 由 `wrangler.jsonc` 管理，Cloudflare 部署时会读取该文件。不要再在控制台另外创建第二条 Cron，以免配置互相覆盖。Cloudflare 控制台可查看实际生效的 Cron；如需调整，应回到 GitHub 网页编辑 `wrangler.jsonc` 并提交。

## 第 6 步：在 D1 网页 Console 初始化数据表

1. 返回 Cloudflare 控制台，打开刚创建的 `fork-sync-manager` 数据库。
2. 点击 **Console（控制台）** 或 **SQL Console**。
3. 在 GitHub 源码仓库中打开 `migrations/0001_init.sql`。
4. 复制文件中的全部 SQL 内容。
5. 返回 Cloudflare D1 Console，将 SQL 粘贴到查询编辑区域。
6. 点击 **Execute（执行）**。
7. 执行完成后，打开 **Tables（数据表）**，确认出现以下数据表：
   - `users`
   - `oauth_states`
   - `installations`
   - `tracked_repositories`
   - `sync_logs`

如果控制台显示 SQL 执行错误，不要反复执行不完整的片段；先检查是否复制了整个 `0001_init.sql` 文件。该文件使用 `CREATE TABLE IF NOT EXISTS`，完整执行可安全重复创建缺失的表和索引。

---

# 六、通过 Cloudflare 网页连接 GitHub 并部署 Worker

## 第 7 步：创建并连接 Worker

1. 打开 Cloudflare 控制台的 **Workers & Pages**。
2. 点击 **Create application（创建应用）**。
3. 选择 **Workers**，再选择从 GitHub 导入或连接 GitHub 仓库的选项。
4. 如果 Cloudflare 提示连接 GitHub，点击授权，并允许 Cloudflare 访问刚才创建的 `fork-sync-manager` 仓库。建议只授权这个仓库。
5. 在仓库列表中选择 `fork-sync-manager`。
6. 选择生产分支 `main`。
7. 项目名称 / Worker name 使用：`fork-sync-manager`。它必须与 `wrangler.jsonc` 顶部的 `name` 完全一致。
8. Root directory（根目录）留空，表示项目文件就在仓库根目录。
9. Build command（构建命令）留空，本项目没有前端打包步骤。
10. Deploy command（部署命令）填写：

```text
npx wrangler deploy
```

11. 如果界面提供 Preview deployments（预览部署）配置，首次部署建议只启用 `main` 生产分支，暂时关闭其他分支的预览部署，避免不熟悉时误把预览版本连接到正式 D1 数据库。
12. 检查配置后点击 **Save and Deploy（保存并部署）**。
13. 等待 Cloudflare 构建成功。在 Worker 详情页找到 `workers.dev` 地址并复制，例如：

```text
https://fork-sync-manager.你的账号子域名.workers.dev
```

请以 Cloudflare 实际分配的域名为准，不要照抄示例域名。如果 `workers.dev` 尚未启用，先在 Worker 的 Settings / Domains & Routes 中启用。

Cloudflare 官方说明：[使用 Git 仓库自动构建和部署 Workers](https://developers.cloudflare.com/workers/ci-cd/builds/)。

## 第 8 步：检查 D1 绑定和每小时 Cron

1. 在 Cloudflare Workers & Pages 列表中打开 `fork-sync-manager`。
2. 打开 Worker 详情页顶部或侧边栏中的 **Bindings（绑定）** 标签页（不同控制台布局位置可能略有不同）。
3. 应能看到 D1 Database 绑定，变量名称为 `DB`，目标数据库为 `fork-sync-manager`。此绑定由仓库中的 `wrangler.jsonc` 自动声明；如果这里没有显示，优先检查配置文件中的 `database_id` 和 Cloudflare 最近一次构建结果，不要再重复添加同名绑定。
4. 在 Worker 的 **Settings → Triggers（触发器）→ Cron Triggers** 中查看定时任务。
5. 应能看到：`0 * * * *`，代表每小时 UTC 整点运行一次。

如果未显示 D1 绑定，检查 GitHub 仓库的 `wrangler.jsonc` 是否已填入真实 Database ID，然后回到 GitHub 提交一次更改触发重新部署。

如果未显示 Cron，确认 `wrangler.jsonc` 中 `triggers.crons` 是 `0 * * * *`，再提交一次更改并等待部署完成。Cron 配置更新可能需要几分钟传播后才开始执行。

---

# 七、在 GitHub 网页创建 GitHub App

先部署 Worker，再创建 GitHub App，这样你已经知道准确的 `workers.dev` 地址，可以直接填写 OAuth 回调地址。

## 第 9 步：新建 GitHub App

1. 打开 [GitHub 账号设置](https://github.com/settings/profile)。
2. 进入 **Developer settings（开发者设置）→ GitHub Apps**。
3. 点击 **New GitHub App（新建 GitHub App）**。
4. 按下面的内容填写。假设你的 Worker 地址为 `https://fork-sync-manager.你的账号子域名.workers.dev`，请用你自己的真实域名替换示例。

| GitHub App 设置项 | 填写内容 |
|---|---|
| GitHub App name | `我的分叉仓库自动同步管理器`（名称需要全站唯一） |
| Description | `用于检查并直接同步我账号下的 GitHub Fork 仓库` |
| Homepage URL | `https://你的Worker域名/` |
| Callback URL | `https://你的Worker域名/auth/callback` |
| Setup URL | `https://你的Worker域名/auth/installed` |
| Redirect on update | 建议勾选 |
| Webhook Active | **取消勾选 / 关闭** |
| Request user authorization (OAuth) during installation | **不要勾选** |
| Where can this GitHub App be installed? | `Only on this account` |

注意：

- Callback URL 与 Setup URL 不是同一个地址，不能互换。
- 必须关闭安装时的 OAuth 授权选项，否则 GitHub 不会提供本项目使用的 Setup URL 流程。
- 本版本不使用 Webhook，所以不要启用 Webhook Active。
- 本版本只支持安装在当前个人账号，不要选择组织账号。

## 第 10 步：设置 GitHub App 仓库权限

在创建页面找到 **Repository permissions（仓库权限）**，设置：

| 权限 | 设置 |
|---|---|
| Contents（内容） | Read and write（读取和写入） |
| Metadata（元数据） | Read-only（只读，通常为默认必选） |

其他权限保持 No access（无权限）。不需要订阅 Webhook 事件。

检查填写无误后，点击 **Create GitHub App（创建 GitHub App）**。

GitHub 官方说明：[注册 GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app)。

## 第 11 步：记录 App ID、Client ID、Client Secret 和应用地址

创建完成后进入 GitHub App 设置页：

1. 在 General（常规）页面找到 **App ID**，记录数字 ID。
2. 在同一页面找到 **Client ID**，记录以 `Iv` 等字符开头的客户端编号。
3. 找到 Client secrets（客户端密钥），点击 **Generate a new client secret**，复制并妥善保存生成的值。客户端密钥通常只在创建时完整显示。
4. 找到应用的公开地址，形式为 `https://github.com/apps/应用网址名称`。其中 `/apps/` 后面的部分就是 `GITHUB_APP_SLUG`，只记录这一段，不要填完整 URL。

请注意 App ID、Client ID、Client Secret 和 App Slug 是四个不同的值，不能相互替代。

## 第 12 步：生成并保存 GitHub App 私钥

1. 在 GitHub App 设置页找到 **Private keys（私钥）**。
2. 点击 **Generate a private key（生成私钥）**。
3. 浏览器会下载一个 `.pem` 文件。
4. 用电脑上的文本编辑器打开该文件，复制从 `-----BEGIN RSA PRIVATE KEY-----` 到 `-----END RSA PRIVATE KEY-----` 的全部内容（若文件显示为 `BEGIN PRIVATE KEY`，也请复制完整内容）。
5. 暂时把这段内容保存在密码管理器或安全位置，下一步粘贴进 Cloudflare Secret。

**不要把 `.pem` 文件上传到 GitHub 源码仓库，也不要把私钥发给其他人。** 本项目已支持 GitHub 下载的 RSA 私钥格式，直接粘贴即可，无需使用 OpenSSL 转换。

---

# 八、在 Cloudflare 控制台设置加密变量

## 第 13 步：打开 Worker 的变量和加密变量页面

1. 返回 Cloudflare 控制台 → Workers & Pages。
2. 打开 `fork-sync-manager`。
3. 进入 **Settings（设置）→ Variables and Secrets（变量和加密变量）**。
4. 点击 **Add（添加）**。
5. 类型选择 **Secret（加密变量）**，不要选普通明文变量。
6. 每次填写一个名称和值，添加完毕后再添加下一项。

需要添加以下 6 个必填 Secret：

| 变量名称 | 值从哪里获取 |
|---|---|
| `GITHUB_APP_ID` | 第 11 步记录的 GitHub App ID |
| `GITHUB_APP_CLIENT_ID` | 第 11 步记录的 Client ID |
| `GITHUB_APP_CLIENT_SECRET` | 第 11 步生成的 Client Secret |
| `GITHUB_APP_SLUG` | GitHub App 地址 `/apps/` 后面的名称 |
| `GITHUB_APP_PRIVATE_KEY` | 第 12 步 `.pem` 文件的全部文本内容 |
| `SESSION_SECRET` | 使用密码管理器生成一条至少 32 个字符的随机字符串，建议 48 个字符以上 |

`SESSION_SECRET` 用于签名登录会话 Cookie。请使用全新随机值，不要重复使用 GitHub 密钥或 Server酱³ SendKey。

## 第 14 步：添加 Server酱³ 通知密钥（可选）

如果需要手机通知：

1. 打开 [Server酱³](https://sc3.ft07.com/) 并登录。
2. 进入 SendKey 页面，复制完整 SendKey，格式类似 `sctp123456t...`。
3. 回到 Cloudflare 的 Variables and Secrets 页面。
4. 再添加一个类型为 **Secret** 的变量：
   - 名称：`SC3_SENDKEY`
   - 值：你的完整 Server酱³ SendKey
5. 点击页面中的 **Deploy（部署）**，使新加的加密变量生效。

如果暂时不配置 `SC3_SENDKEY`，自动同步功能仍然可以运行，只是不发送手机通知。

Cloudflare 官方说明：[为 Worker 添加加密变量](https://developers.cloudflare.com/workers/configuration/secrets/)。

---

# 九、首次登录和安装 GitHub App

## 第 15 步：检查 Worker 配置

在浏览器打开：

```text
https://你的Worker域名/api/health
```

正常情况下返回类似：

```json
{"ok":true,"missingSecrets":[]}
```

如果 `missingSecrets` 中列出变量名称，回到 Cloudflare Worker 的 Variables and Secrets，检查对应 Secret 是否已添加并部署。

## 第 16 步：登录管理面板

1. 打开 Worker 首页：`https://你的Worker域名/`。
2. 页面应显示全中文登录页面。
3. 点击 **使用 GitHub 账号登录**。
4. 在 GitHub 页面确认授权。
5. 授权完成后会自动返回管理面板。

## 第 17 步：安装 GitHub App

1. 登录成功后，页面会提示安装 GitHub 应用。
2. 点击 **安装 GitHub 应用**。
3. GitHub 会显示仓库选择页面。
4. 建议选择 **Only select repositories（仅选择仓库）**。
5. 勾选你希望纳入管理的 Fork 仓库。
6. 点击 Install（安装）。
7. GitHub 会跳回 Worker 的 `/auth/installed` 页面，完成账号关联。

出于安全考虑，应用只会看到你在安装页面授权的仓库。以后要增加仓库，可以在 GitHub → Settings → Applications → Installed GitHub Apps 中修改该应用的仓库访问范围。

## 第 18 步：选择要自动同步的仓库

1. 回到管理面板，点击 **从 GitHub 选择仓库**。
2. 页面会列出 GitHub App 已获授权的 Fork。
3. 勾选需要管理的仓库。
4. 点击 **添加所选仓库**。
5. 仓库会出现在「我管理的分叉仓库」列表中。

如果某个仓库显示「暂不支持」，通常是 Fork 默认分支与上游默认分支名称不一致。当前版本为避免同步错分支，会跳过该仓库。

## 第 19 步：为每个仓库设置检查间隔

在仓库列表中，每行有一个自动同步开关和检查间隔下拉框：

1. 打开需要自动同步的仓库右侧开关。
2. 在旁边选择检查频率：每 1 小时、每 6 小时、每 12 小时或每 24 小时。
3. 不需要自动同步的仓库可以关闭开关；关闭后仍可以随时点击「立即同步」。
4. 对于特别重要的仓库可以选择每 1 小时；更新不频繁的仓库可以选择每 12 或 24 小时。

改变频率后会重新计算下一次到期时间。由于总调度每小时运行一次，仓库不会在任意分钟准点执行，而是在间隔到期后的后续整点检查。

---

# 十、验证同步和手机通知

## 第 20 步：测试 Server酱³ 通知

1. 在管理面板找到「手机推送通知」卡片。
2. 如果显示「尚未配置」，检查 Cloudflare 是否添加了 `SC3_SENDKEY` 并完成部署。
3. 如果显示「已配置」，点击 **发送测试通知**。
4. 检查 Server酱³ 手机应用是否收到「分叉仓库自动同步管理器：通知测试」。

通知规则：

- GitHub 同步成功：推送成功通知。
- GitHub 返回同步冲突：推送失败通知。
- GitHub API、令牌或网络执行失败：推送失败通知。
- 上游没有更新：不推送。
- 仓库正在执行、因此跳过：不推送。
- 通知服务暂时不可用不会改变 GitHub 同步本身的结果。

## 第 21 步：手动验证同步

1. 在仓库列表找到一个测试 Fork。
2. 点击该仓库的 **立即同步**。
3. 若上游没有新提交，状态会显示「已是最新」。
4. 若上游有新提交且可以快进，状态会显示「同步成功」。
5. 若仓库发生分叉或冲突，状态会显示「同步冲突」，不会强制覆盖 Fork。
6. 在下方「同步执行记录」中查看时间、仓库、结果、详细消息和触发来源。

## 第 22 步：确认自动检查正在工作

1. 在 Cloudflare Worker 的 Settings → Triggers → Cron Triggers 中，确认 `0 * * * *` 已生效。
2. 在 Worker 的 Logs / Observability 中查看定时任务执行记录。
3. 在管理面板开启一个仓库的自动同步，并选择「每 1 小时检查」。
4. 等待后续整点调度周期，查看同步执行记录是否增加。

Cloudflare 的 Cron Trigger 使用 UTC 时间。新建或修改 Cron 后可能需要数分钟传播；不要只根据保存后的第一分钟没有日志就判断调度失败。

---

# 十一、以后如何通过网页更新项目

Cloudflare Workers Builds 已连接 GitHub 仓库后，后续不需要重新上传 ZIP：

1. 打开 GitHub 的 `fork-sync-manager` 仓库。
2. 找到需要修改的文件。
3. 点击文件右上角铅笔图标，在网页编辑。
4. 点击 Commit changes 提交到 `main`。
5. Cloudflare Workers Builds 会自动检测提交、构建并部署新版本。
6. 在 Cloudflare Worker 的 Deployments / Builds 页面查看构建状态。

如果只是调整总调度频率，修改 `wrangler.jsonc` 中的 Cron 表达式。例如：

| 表达式 | 含义 |
|---|---|
| `0 * * * *` | 每小时整点 |
| `0 */2 * * *` | 每 2 小时 |
| `0 0 * * *` | 每天 UTC 00:00 |

本项目当前使用 `0 * * * *`。如果改动 Cron，请保留每个仓库自己的 1/6/12/24 小时检查间隔逻辑。

---

# 十二、常见问题排查

### 1. 打开页面后提示 Worker 尚未配置

访问 `/api/health`，查看 `missingSecrets`。将列出的 Secret 添加到 Cloudflare Worker，并点击 Deploy。

### 2. Cloudflare 构建失败，提示 D1 数据库 ID 无效

回到 GitHub 网页编辑 `wrangler.jsonc`，检查 `database_id` 是否已替换为 Cloudflare D1 详情页中的真实 ID，而不是示例占位文字。

### 3. 页面能打开，但登录后显示数据表不存在

说明 D1 数据库可能尚未执行初始化 SQL。打开 Cloudflare D1 Console，再次确认 `0001_init.sql` 中的全部语句均已执行，并检查五张数据表是否存在。

### 4. GitHub 安装后没有返回管理页面

检查 GitHub App 的 Setup URL 是否准确填写为 `https://你的Worker域名/auth/installed`，并确认没有启用「Request user authorization (OAuth) during installation」。

### 5. 登录时提示 Client ID、Client Secret 或 App ID 配置错误

确认 GitHub App 的 App ID 和 Client ID 没有填反；Client Secret 要使用新生成的完整值；App Slug 只填写应用网址 `/apps/` 后面的部分。

### 6. 登录后无法读取 Fork 仓库

检查 GitHub App 是否已安装到当前个人账号，安装时是否勾选了目标 Fork，以及 Repository permissions 中是否授予 Contents Read and write、Metadata Read-only。添加新仓库后，也要在 GitHub 已安装应用的设置中把它加入授权范围。

### 7. 显示同步冲突

本项目不会 Force Push。冲突意味着 Fork 与上游的提交历史发生分叉或 GitHub 无法快进同步。请打开 Fork 和上游仓库检查差异，人工处理后再执行同步。

### 8. 没有收到 Server酱³ 通知

检查 `SC3_SENDKEY` 是否完整、是否为 Server酱³（SC3）的密钥、是否存为 Secret，以及添加后是否点击 Deploy。然后在面板里点击「发送测试通知」。Server酱³ 与旧版 Server酱 Turbo 的密钥并不通用。

### 9. 自动同步没有在设置的小时数准点执行

这是预期行为。Cloudflare 调度器每小时整点运行一次，单个仓库的 1、6、12 或 24 小时检查间隔到期后，会在下一轮整点调度中执行，因此可能额外延迟接近 1 小时。

### 10. Cloudflare 构建一直未触发

检查 Workers & Pages → Worker → Settings → Builds 中是否已连接正确的 GitHub 仓库和 `main` 分支；再检查 GitHub 提交是否确实进入 `main`。确保 Cloudflare Workers Builds 对该私有仓库有访问权限。

---

# 十三、安全注意事项

- 不要把 GitHub App `.pem` 私钥、Client Secret、Session Secret 或 Server酱³ SendKey 提交到 GitHub。
- 这些值只应放在 Cloudflare Worker 的 Secret 中。
- `SC3_SENDKEY` 是可选项；其他六个 GitHub / 会话 Secret 是登录和同步所需配置。
- GitHub App 只授予本项目所需的最小权限：Contents 读写、Metadata 只读。
- 建议 GitHub App 只安装在自己的个人账号，并只勾选确实要管理的 Fork。
- 同步只使用 GitHub Merge Upstream，不会 Force Push，也不会删除 GitHub 上的仓库。
- 管理面板的「移除」只删除本项目中的跟踪配置和关联日志，不会删除 GitHub 仓库。

## 技术组成

- Cloudflare Workers：网页 API、GitHub 登录回调、定时调度。
- Cloudflare Worker Static Assets：托管全中文网页。
- Cloudflare D1：保存账号关联、仓库配置和同步记录。
- GitHub App：授权读取 Fork 并直接同步上游。
- Server酱³：可选的成功和失败手机通知。

## 许可证

项目采用 MIT License。根目录的 `LICENSE` 保留 MIT 许可证的标准英文法律文本；项目页面、部署教程和操作说明均为中文。
