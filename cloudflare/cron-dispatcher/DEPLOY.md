# 偷闲獭 Cloudflare Worker 准点调度器部署说明

本 Worker 仅占用 Cloudflare Free Plan **3 个 Cron Triggers**（免费额度上限为 5 个），即可准点替代 GitHub Actions 内置经常漂移 5–26 小时的 `on.schedule`，按北京时间精准调用 `workflow_dispatch`：

- `53 19 * * 6`：周日 `03:53` CST → `pages.yml` (`mode: deep, only_if_needed: true`)
- `23 1,2,5,9,11,13,14,15,17,21,23 * * *`：每天对应 11 个准点槽位（覆盖主库 05:23 / 10:23、首秀 07:23 / 19:23 / 22:23（条件补扫）/ 23:23、主库 4 小时加密续命 09:23 / 13:23 / 17:23 / 21:23 / 01:23）。

- `30 0,3 * * *` 对应北京时间 08:30 独立巡检与 11:30 有条件补巡检。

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
     - Settings → Triggers → Cron Triggers → 添加以下三条：
       1. `23 1,2,5,9,11,13,14,15,17,21,23 * * *`
       2. `53 19 * * 6`
       3. `30 0,3 * * *`

## 接收端修订

先在 GitHub 网页修改三个工作流。现有 `public-site` 串行组和 `cancel-in-progress: false` 继续使用。工作流新增 `actions: read`，保留现有权限。把以下两个可选字符串加入各自的 `on.workflow_dispatch.inputs`。

```yaml
scheduled_time:
  description: 外部调度的 UTC ISO 时间
  type: string
  required: false
task_key:
  description: 北京业务日、任务和计划时段
  type: string
  required: false
```

检出代码并启用 Node.js 24 后，将计划识别和重试检查放在下载滚动资产之前。每份工作流把 `TX_WORKFLOW` 改成自身文件名。计划识别从 Actions 的创建时间计算原定时段。若计划已跨北京自然日，记录异常并结束本轮业务。

```yaml
- name: 识别计划时段
  id: plan
  env:
    GH_TOKEN: ${{ github.token }}
    TX_WORKFLOW: refresh-12h.yml
    TX_EVENT: ${{ github.event_name }}
    TX_EVENT_CRON: ${{ github.event.schedule }}
    TX_SCHEDULED_TIME: ${{ inputs.scheduled_time }}
    TX_TASK_KEY: ${{ inputs.task_key }}
  run: |
    if [[ "$TX_EVENT" == "schedule" ]]; then
      TX_RUN_CREATED_AT="$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID" --jq .created_at)"
      export TX_RUN_CREATED_AT
    fi
    node scripts/run-health.mjs
- name: 检查同一计划时段的既有运行
  id: slot
  if: steps.plan.outputs.status == 'scheduled'
  env:
    GH_TOKEN: ${{ github.token }}
  run: |
    set -euo pipefail
    key="${TX_PLAN_KEY//\//-}"
    key="${key//:/}"
    name="slot-claim-$key"
    count=0
    last=0
    for n in 1 2; do
      data="$(gh api "repos/$GITHUB_REPOSITORY/actions/artifacts?name=$name-$n&per_page=100")"
      while IFS=$'\t' read -r id created; do
        [[ -n "$id" ]] || continue
        count=$((count + 1))
        at="$(date -d "$created" +%s)"
        if (( at > last )); then last=$at; fi
        tmp="$(mktemp -d)"
        gh run download "$id" --name "$name-$n" --dir "$tmp"
        read -r prior_key attempt < "$tmp/slot-claim.txt"
        [[ "$prior_key" == "$TX_PLAN_KEY" && "$attempt" =~ ^[0-9]+$ ]] || continue
        jobs="$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$id/attempts/$attempt/jobs")"
        if ! jq -e '.jobs[] | select(.name == "publish" and .conclusion == "success")' <<< "$jobs" >/dev/null; then
          continue
        fi
        if gh run download "$id" --name "health-run-$id-$attempt" --dir "$tmp"; then
          if jq -e --arg key "$TX_PLAN_KEY" '
            .key == $key and
            (if ($key | endswith("/refresh/13:23")) then .phases.midrange.status == "complete"
             elif ($key | endswith("/refresh/17:23")) then .phases.rotation.status == "complete" and .slotStatus == "complete"
             elif ($key | endswith("/debut/19:23")) then .phases.debutA.status == "complete" and .phases.debutB.status == "complete" and .phases.debutD.status == "complete"
             elif ($key | endswith("/debut/23:23")) then .phases.debutA.status == "complete" and .phases.debutB.status == "complete" and .phases.debutC.status == "complete" and .phases.debutD.status == "complete"
             elif ($key | contains("/deep/")) then .phases.deep.status == "complete"
             elif ($key | contains("/daily/")) then .phases.ranks.status == "complete" and .phases.watermark.status == "complete" and .phases.sdk.status == "complete"
             else true end)' "$tmp/health.json" >/dev/null; then
            echo "skip=true" >> "$GITHUB_OUTPUT"
            exit 0
          fi
        fi
      done < <(jq -r '.artifacts[] | select(.expired == false) | [.workflow_run.id, .created_at] | @tsv' <<< "$data")
    done
    if (( count >= 2 || $(date +%s) - last < 1800 )); then
      echo "skip=true" >> "$GITHUB_OUTPUT"
      exit 0
    fi
    printf '%s %s\n' "$TX_PLAN_KEY" "$GITHUB_RUN_ATTEMPT" > slot-claim.txt
    echo "name=$name-$((count + 1))" >> "$GITHUB_OUTPUT"
- uses: actions/upload-artifact@v4
  if: steps.slot.outputs.name != ''
  with:
    name: ${{ steps.slot.outputs.name }}
    path: slot-claim.txt
    retention-days: 2
    if-no-files-found: error
```

每个可能修改业务数据、打包或上传资产的步骤保留原有条件，并加上 `steps.plan.outputs.status != 'invalid' && steps.slot.outputs.skip != 'true'`。把相同条件并入原有 `skipped` 作业输出。快刷构建作业新增 `skipped` 输出和对应 `publish` 作业条件。正常手动入口没有元数据时，计划识别返回 `manual`，继续走既有路径。接收 `05:23` 的日更与快刷分别使用 `daily`、`refresh` 的任务键。

- `pages.yml` 保留现有日更和深扫模式。在原有幂等检查中保留 `TX_NEEDS_REVIEW` 和 `TX_REVIEW_ONLY`，允许同一轮补缺后继续复核。正式日快照仍由写入脚本校验处理窗口与日期。
- `refresh-12h.yml` 把 `TX_PLAN_SLOT` 传入榜单采集。原定 13:23 和 17:23 的任务继续各自处理中段和续扫。
- `debut-radar.yml` 保留现有封面模式，在 full 模式传入 `TX_PLAN_SLOT`。晚轮按计划时段选择需续跑的分组。
- 延续旧接法时，原 05:23 快刷来自 GitHub。生效前核对两个触发源的排程，保留 05:23 快刷入口。

以上重复执行检查通过 [Actions 制品接口](https://docs.github.com/en/rest/actions/artifacts) 和 [作业状态接口](https://docs.github.com/en/rest/actions/workflow-jobs) 校验既有运行。API 调用失败时，让接收步骤失败并保留故障。提交接收端和发布所需代码后，先用现有入口核验，再在 Worker 设置 `SCHEDULE_METADATA=true` 发送两项新输入。GitHub 排程和 Cloudflare 同时触发时，用共享任务键识别已有完成或近期尝试。回退时先将 Worker 的 `SCHEDULE_METADATA` 恢复为未配置，再回退 GitHub 网页端的输入和检查。

## 观测制品

将这段放到日更和快刷的业务步骤之后。只有 05:23 的日更和 09:23、13:23、17:23 的快刷可抢占各自时段。试验首日、基线 SHA-256、剩余请求额度分别来自仓库变量 `STUDY_START_DAY`、`STUDY_BASELINE_SHA256`、`STUDY_REQUEST_BUDGET`。预算变量留空时额外请求额度为零。设定日期前先用仅决策演练验证时段、占位制品、采样的独立输出和回退。快刷若没有检出试验基线和当天已核验的详情，记录缺测。计划日期之外和复用不到数据的情况由采样脚本检查。开始日未配置时跳过以下步骤。

```yaml
- name: 预留实验时段
  id: study
  if: success() && vars.STUDY_START_DAY != '' && steps.plan.outputs.status == 'scheduled' && steps.slot.outputs.skip != 'true' && steps.guard.outputs.skip != 'true'
  env:
    GH_TOKEN: ${{ github.token }}
    STUDY_START_DAY: ${{ vars.STUDY_START_DAY }}
  run: |
    case "$TX_PLAN_KEY" in
      */daily/05:23|*/refresh/09:23|*/refresh/13:23|*/refresh/17:23) ;;
      *) exit 0 ;;
    esac
    [[ "$STUDY_START_DAY" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || exit 0
    start="$(date -d "$STUDY_START_DAY" +%s)"
    day="$(date -d "$TX_PLAN_DAY" +%s)"
    if (( day < start || day >= start + 7*86400 )); then exit 0; fi
    name="reader-study-claim-$TX_PLAN_DAY-${TX_PLAN_SLOT//:/}"
    prior="$(gh api "repos/$GITHUB_REPOSITORY/actions/artifacts?name=$name" --jq '[.artifacts[] | select(.expired == false)] | length')"
    if (( prior > 0 )); then exit 0; fi
    printf '%s\n' "$TX_PLAN_KEY" > study-claim.txt
    echo "claim=$name" >> "$GITHUB_OUTPUT"
    echo "report=reader-study-$TX_PLAN_DAY-${TX_PLAN_SLOT//:/}-$GITHUB_RUN_ID" >> "$GITHUB_OUTPUT"
- uses: actions/upload-artifact@v4
  if: steps.study.outputs.claim != ''
  with:
    name: ${{ steps.study.outputs.claim }}
    path: study-claim.txt
    retention-days: 14
    if-no-files-found: error
- name: 记录同书分时对照
  if: steps.study.outputs.claim != ''
  env:
    STUDY_START_DAY: ${{ vars.STUDY_START_DAY }}
    STUDY_BASELINE_SHA256: ${{ vars.STUDY_BASELINE_SHA256 }}
    TX_STUDY_CLAIMED: 'true'
    TX_STUDY_BUSINESS_COMPLETE: 'true'
    TX_STUDY_REQUEST_BUDGET: ${{ vars.STUDY_REQUEST_BUDGET }}
  run: node scripts/reader-study.mjs reader-study.json
- uses: actions/upload-artifact@v4
  if: always() && steps.study.outputs.report != '' && hashFiles('reader-study.json') != ''
  with:
    name: ${{ steps.study.outputs.report }}
    path: reader-study.json
    retention-days: 14
```

在业务作业的第一步写入 `TX_STUDY_DEADLINE_MS`。日更构建使用现行 `timeout-minutes: 120`，快刷使用 45。示例给快刷预留一分钟运行器启动误差，采样脚本内部另外保留五分钟。如果无法确认作业截止时间，省略该变量，脚本只记录被动观测。

```yaml
- name: 记录快刷作业的保守截止时间
  run: echo "TX_STUDY_DEADLINE_MS=$(( $(date +%s%3N) + 44*60*1000 ))" >> "$GITHUB_ENV"
```
若业务中有限流、日更或补漏逾期，`TX_STUDY_BUSINESS_COMPLETE` 只在这些状态都已排除后才写 `true`。 采样脚本另行核对已到期的业务阶段、日更覆盖率和封面队列。原 13 点诊断由本试验步骤接替。为避免独立意外退出丢失全部证据，保留抢占制品，并在能生成观测文件时上传。

## 独立巡检

三条业务工作流在构建作业末尾执行以下步骤。若已有实测封面探测结果，传入 `--probe=cover-probe.json`。读取打包的 core/trends 以重建可搜集合。巡检通过 `publish` 作业结论核对实际发布。

```yaml
- name: 保留巡检证据
  if: always()
  env:
    TX_GUARDED: ${{ steps.guard.outputs.skip }}
  run: node scripts/health-audit.mjs --snapshot=health.json
- uses: actions/upload-artifact@v4
  if: always() && hashFiles('health.json') != ''
  with:
    name: health-run-${{ github.run_id }}-${{ github.run_attempt }}
    path: health.json
    retention-days: 16
```

在 GitHub 网页新建 `.github/workflows/health-audit.yml`。

```yaml
name: 偷闲獭独立巡检
on:
  schedule:
    - cron: '30 0 * * *'
  workflow_dispatch:
permissions:
  contents: read
  actions: read
concurrency:
  group: public-site-health-audit
  cancel-in-progress: false
jobs:
  audit:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: '24'
      - env:
          GH_TOKEN: ${{ github.token }}
        run: node scripts/health-audit.mjs --out=audit.json
      - uses: actions/upload-artifact@v4
        if: always() && hashFiles('audit.json') != ''
        with:
          name: health-audit-latest
          path: audit.json
          retention-days: 16
```

独立巡检在北京时间 08:30 检查前一日。恢复运行时追查近 14 天，已确认完成的日子按业务日保留。无法取证的封面实测、计划槽或实际发布状态分别记录。GitHub 整体中断后在下一次成功运行中补查。

网页端生效前跑两次仅记录计划和判断的演练。一次用准点时间，另一次让 13:23 快刷在 14:05 启动，并附带同槽重复触发。核对计划键、中段选择、重复判定、构建和发布作业是否符合预期，以及盘点前后日行哈希。 Worker 行为及三条发布作业须在同一验收记录中核对。
