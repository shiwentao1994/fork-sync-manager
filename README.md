# Fork Sync Manager

基于 **Cloudflare Workers + D1** 的 GitHub Fork 自动同步管理器，提供中文网页控制台。集中管理自己的 Fork 仓库，每天检查上游更新，并在有更新时安全快进同步。

## 功能介绍

- **Fork 仓库管理：** 从 GitHub 账号中选择并添加有权访问的 Fork 仓库。
- **每日自动同步：** 每天北京时间 **12:00** 检查开启了「自动同步」的仓库；关闭开关的仓库不会参与自动任务。
- **手动操作：** 支持只检查上游更新，也支持单仓库或全部仓库立即同步。
- **安全同步：** 使用 GitHub Merge Upstream 快进合并，不执行 Force Push；遇到无法快进的冲突时记录结果，不覆盖 Fork 独有提交。
- **执行记录：** 查看仓库同步状态和最近 90 天的操作记录。
- **手机通知：** 可选接入 Server酱³；成功、冲突和执行失败时推送，统一使用 `Fork` 标签，消息时间为北京时间。

## 界面示意

下图为模拟数据，仅用于展示控制台布局和功能位置。

![Fork Sync Manager 管理面板示意图](docs/dashboard-preview.svg)

## 部署教程

项目采用「源码仓库 + 部署仓库」的方式：源码保存在本仓库，Cloudflare Workers Builds 连接你自己的部署仓库（例如 `fork-sync-manager-deploy`）。部署仓库中的 `wrangler.jsonc` 保存该环境的 Worker 名称和 D1 数据库 ID，部署时应保留部署仓库自己的配置文件。

1. **准备部署仓库。** 将项目源码放入自己的 GitHub 部署仓库。保留部署仓库现有的 `wrangler.jsonc`，并确认其中的 D1 `database_id`、Worker `name` 和 Cron 配置正确。每日北京时间 12:00 对应 Cron：`0 4 * * *`。
2. **连接 Cloudflare。** 打开 Cloudflare Dashboard → Workers & Pages → Create application → Connect to Git，选择部署仓库及 `main` 分支。Root directory 留空，Build command 留空，Deploy command 填写 `npm run deploy`，然后保存并部署。
3. **配置 Worker Secrets。** 在 Worker → Settings → Variables and Secrets 中添加：

   | Secret | 用途 |
   |---|---|
   | `GITHUB_TOKEN` | GitHub Fine-grained PAT；对目标 Fork 授予 Metadata Read-only、Contents Read and write |
   | `ADMIN_PASSWORD` | 管理页面登录密码，至少 10 位 |
   | `SESSION_SECRET` | 会话签名密钥，至少 32 个字符 |
   | `SC3_SENDKEY` | 可选；Server酱³ SendKey |

4. **完成初始化。** 部署脚本会先执行 D1 migrations，再部署 Worker。部署完成后打开 Worker 域名，使用 `ADMIN_PASSWORD` 登录，从 GitHub 选择 Fork，并为需要自动更新的仓库开启开关。

后续更新源码后，将变更同步到部署仓库；Cloudflare Workers Builds 会根据部署仓库的提交执行构建和部署。源仓库不包含自动同步到部署仓库的 Action，部署仓库的同步工作流可按自己的发布流程单独配置。

## 技术组成

Cloudflare Workers、D1、GitHub REST API、Fine-grained PAT、Server酱³（可选）。
