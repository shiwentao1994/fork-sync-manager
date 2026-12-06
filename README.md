# Fork Sync Manager

基于 **Cloudflare Workers + D1** 的 GitHub Fork 自动同步管理器，提供全中文网页控制台。添加自己的 Fork 仓库后，可自动检查上游更新并安全快进同步。

## 功能介绍

- **Fork 仓库管理：** 从 GitHub 账号中选择并添加有权访问的 Fork 仓库。
- **每日自动同步：** 每天北京时间 **12:00** 为开启自动同步的仓库创建任务，由 Durable Objects Alarm 按需唤醒处理；每轮最多按顺序处理 6 个，任务多时自动排队。
- **手动操作：** 支持只检查上游更新，也支持单仓库或全部仓库立即同步。
- **安全同步：** 使用 GitHub Merge Upstream 快进合并，不执行 Force Push；遇到冲突时不会覆盖 Fork 独有提交。
- **队列与重试：** 使用 D1 持久化任务队列，由 Cloudflare Durable Objects Alarm 在北京时间每天 12:00 唤醒；有待处理任务或需要重试时按需安排下一次唤醒，不使用 Cron Trigger 轮询。每轮最多顺序处理 6 个任务，并通过 D1 调度锁避免重叠。队列按天去重，数据库清理也按天执行；任务合并写操作之间至少间隔 1 秒。网络中断、GitHub 限流或临时服务错误会按 1、3、10 分钟退避，最多尝试 4 次，并遵守 GitHub 返回的限流等待时间。暂停自动同步会取消尚未执行的排队任务。
- **执行记录：** 查看仓库同步状态和最近 90 天的操作记录。
- **手机通知：** 可选接入 Server酱³；单仓库同步成功、冲突和执行失败时可即时推送。每日自动同步队列全部完成后，额外发送一条每日总结，包含检查数量、同步成功、已是最新、冲突、失败和跳过数量；即使当天没有任何上游更新或没有开启自动同步的仓库，也会发送总结。总结按日期去重，发送失败会通过 Durable Object Alarm 自动重试。若日报发送后当天又有仓库开启自动同步并完成任务，会补发一条更新版日报，以免漏掉当天新增任务。统一使用 `Fork` 标签，消息时间为北京时间。

## 界面示意

下图为模拟数据，仅用于展示控制台布局和功能位置。

![Fork Sync Manager 管理面板示意图](docs/dashboard-preview.svg)

## 部署教程

### 一键部署（推荐）

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/shiwentao1994/fork-sync-manager)

点击上方 **Deploy to Cloudflare** 按钮，登录 Cloudflare 并按页面提示授权 GitHub。Cloudflare 会将项目复制到你的 GitHub 账号，创建对应的 Workers Builds 项目，并自动创建和绑定所需的 D1 数据库。项目的 `package.json` 已提供 `deploy` 脚本；Cloudflare 会识别并预填 `npm run deploy`，先执行 `wrangler d1 migrations apply DB --remote` 创建完整数据表，再发布 Worker。部署完成后，后续向该项目代码仓库的生产分支提交更新，Cloudflare 会自动构建和部署。

**从 Workers & Pages 手动连接 GitHub 仓库：** 请将 Deploy command（部署命令）设为 `npm run deploy`，不要使用默认的 `npx wrangler deploy`，否则不会先执行 D1 初始化迁移。若没有通过 Deploy to Cloudflare 自动创建数据库，则需先手动创建 D1、将其 ID 填入 `wrangler.jsonc`，并确认绑定名为 `DB`。

> Deploy to Cloudflare 要求作为部署来源的 GitHub 仓库为公开仓库。本项目主仓库目前为公开仓库，可以直接使用上方按钮。

**使用自己的 Fork 部署：** 你也可以先点击 GitHub 页面右上角的 Fork，将项目复制到自己的账号。如果希望 Cloudflare 使用你自己的 Fork 作为来源，请将按钮链接中的仓库地址替换为你的 Fork 地址，按钮图片地址保持不变。例如：

```text
https://deploy.workers.cloudflare.com/?url=https://github.com/你的用户名/你的Fork仓库名
```

### 配置必要的密钥

部署过程中，Cloudflare 可能会显示项目所需变量的配置项；也可以在部署完成后，进入 Cloudflare Dashboard → Workers & Pages → 你的 Worker → Settings → Variables and Secrets，添加以下变量，并将类型设置为 **Secret**：

| Secret 名称 | 配置说明 |
|---|---|
| `GITHUB_TOKEN` | 必填。GitHub Fine-grained PAT；仅授权需要管理的 Fork 仓库，权限设为 `Metadata: Read-only`、`Contents: Read and write`。 |
| `ADMIN_PASSWORD` | 必填。管理页面登录密码，至少 10 位。 |
| `SESSION_SECRET` | 必填。用于签名登录会话的随机密钥，至少 32 个字符。 |
| `SC3_SENDKEY` | 可选。Server酱³ SendKey；配置后可接收同步通知。 |

Fine-grained PAT 创建入口：[GitHub Personal Access Tokens](https://github.com/settings/personal-access-tokens/new)。

> **数据库说明：** 当前版本已将历史迁移整理为单份初始结构脚本，适用于全新创建的空 D1 数据库。重新部署时，请确认 Worker 的 D1 绑定指向这次新建的数据库。不要把这份初始化脚本直接用于仍保存旧数据的 D1；旧数据库需要保留原迁移链或先备份、导出数据后再迁移。

### 完成初始化

1. 等待 Cloudflare 首次构建和部署成功。项目会自动执行一份完整的 D1 初始结构脚本，创建账号、仓库、日志、登录限流和同步队列表，再发布 Worker，无需手工建表。
2. 打开 Cloudflare 分配的 Worker 域名，使用 `ADMIN_PASSWORD` 登录。
3. 点击「从 GitHub 选择仓库」，添加需要管理的 Fork。
4. 为需要自动更新的仓库开启「自动同步」。首次打开管理面板并加载已登录状态时，系统会自动初始化 Durable Object Alarm；无需额外配置。每天北京时间 12:00 入队；中午之后才开启自动同步的仓库会立即加入当天队列并唤醒调度器。每轮最多顺序处理 6 个任务；若仍有任务或需要重试，系统会根据队列到期时间安排下一次唤醒。当天所有自动同步任务进入终态后，系统会发送一条每日总结；即使没有上游新提交或没有启用自动同步的仓库，也会发送总结。推送失败会安排后续重试，并按日期避免重复发送。

## 技术组成

Cloudflare Workers、Durable Objects Alarm、D1 持久化任务队列、GitHub REST API、Fine-grained PAT、Server酱³（可选）。
