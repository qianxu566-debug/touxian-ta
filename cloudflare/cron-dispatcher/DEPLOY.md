# 偷闲獭 Cloudflare Worker 准点调度器部署说明

本 Worker 仅占用 Cloudflare Free Plan **2 个 Cron Triggers**（免费额度上限为 5 个），即可准点替代 GitHub Actions 内置经常漂移 5–26 小时的 `on.schedule`，按北京时间精准调用 `workflow_dispatch`：

- `53 19 * * 6`：周日 `03:53` CST → `pages.yml` (`mode: deep, only_if_needed: true`)
- `23 1,2,5,9,11,13,15,17,21,23 * * *`：每天对应 10 个准点槽位（覆盖主库 05:23 / 10:23、首秀 07:23 / 19:23 / 23:23、主库 4 小时加密续命 09:23 / 13:23 / 17:23 / 21:23 / 01:23）。

## 部署步骤

1. **先确保已在 GitHub 网页更新 `.github/workflows/pages.yml`、`debut-radar.yml`、`refresh-12h.yml`**（含 `only_if_needed` 输入参数，否则 API 调用会报 422）。
2. 在 GitHub 创建一个 **Fine-grained Personal Access Token (PAT)**：
   - Repository access：只勾选 **`Only select repositories` → `qianxu566-debug/touxian-ta`**
   - Repository permissions：**`Actions` → `Read and write`**（其余全部保持 No access）
3. 部署 Worker（二选一）：
   - **方式一（命令行 Wrangler，需先登录 Cloudflare）**：
     ```powershell
     cd cloudflare/cron-dispatcher
     npx wrangler secret put GITHUB_TOKEN
     npx wrangler deploy
     ```
   - **方式二（Cloudflare 网页控制台零 CLI）**：
     - Workers & Pages → Create → Create Worker（命名 `touxianta-cron-dispatcher`）→ 粘贴 `src/index.mjs`；
     - Settings → Variables and Secrets → 添加 Secret：`GITHUB_TOKEN` = 第 2 步的 PAT；添加普通变量 `GITHUB_OWNER=qianxu566-debug`、`GITHUB_REPO=touxian-ta`、`GITHUB_REF=main`；
     - Settings → Triggers → Cron Triggers → 添加以下两条：
       1. `23 1,2,5,9,11,13,15,17,21,23 * * *`
       2. `53 19 * * 6`
