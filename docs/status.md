# 当前实现状态（滚动更新）

本文件只记录**可验证的事实**：每条带命令或测试名称。未验证的写在最末一节，不与已验证项混排。

## 1. 三层 Agent 体系与组织自进化（v2.5）

| 层 / 机制 | 状态 | 证据 |
|---|---|---|
| Superagent（对话入口） | 真 Pi 会话，受限工具 `list_projects/list_teams/propose_decision/ask_user`，宿主校验后落库，规则回退 | `npm run smoke:superagent`；`apps/harness/src/superagent.ts` |
| Leader（规划与验收） | 真 Pi 会话，仅见专才纯净画像与「段」（不见「级」）；支持 `role_expectation`、故障恢复降级授权透传至 Reviewer | `npm run smoke:leader-plan`；`apps/harness/src/leader/review.ts` |
| Worker（执行与自进化） | 零预置按需现雇（`zero_preseed` + `always_fresh_hire`），120+ 无偏置中文人名池；同专才可并行多业务项、个人演化按成员串行；Hermes 三层记忆（伞形 `SKILL.md` + `MEMORY.md` + `member_notes`）+ KV-Cache 三段前缀 | `apps/harness/src/org-self-evolution-v2.test.ts`、`apps/worker/src/role-host.test.ts` |
| 段-级晋升 & 自主交接合岗 | 每段 3 级，实战满 3 个不同项目干净一次过直晋 1 整段（`rank_level += 3`）；多组并行 `worker_merge_absorption` 挂载只读 `handover/` VFS 择优吸收、原子退役并归档源技能与笔记 | `apps/harness/src/org-self-evolution-v24.test.ts`、`apps/harness/src/leader/team-merge.ts` |
| 两层夜间做梦整编 | Layer 1 `project_dream`（即时合岗 + `move_to_reserve`）+ Layer 2 `global_org_dream`（冷却窗 ≥4 题且净增 ≥5，或周期 ≥8 题）；`Team Playbook` 硬上限 ≤2,000 字 | `apps/harness/src/v25-forensic-and-evolution.test.ts`、`apps/harness/src/leader/team-dream.ts` |
| 三维度运行时护栏 & 检索工具链 | 硬墙钟（40/15/10 min）+ 75% 软提醒 + 停滞循环哨兵 + `TMPDIR` 收拢；`anysearch` + `academic_search` + `deep_read`（45s、HTML 附件发现、`download`、URL 账本）+ `submit_deliverable` 左移静态体检 + `bash` 403/404 软摩擦 | `apps/worker/src/runtime-guardrail.test.ts`、`packages/role-extensions/src/deep-read.test.ts` |

## 2. 端到端闭环与基准评测

- **脚本路径**：`npm run e2e:closure`（真 PG + 真 HTTP + 真模型）→ 规划 / 派发 / 执行 / 验收全链路闭环。
- **DeepResearch Bench 100 题官方 GPT-5.5 评测**：
  - 全量 100 题成绩（评测全程零人工介入、`deepseek-v4.1-flash`、从 0 个 Worker 起步）：**`56.37%`**（精确均值 `56.3665%`；Comp `56.62%` / Insight **`58.05%`** / Inst `56.06%` / Read `52.00%`；100/100 >50%），排名官方 GPT-5.5 榜单 **第 3**，可审计结果见 [`benchmarks/deepresearch-bench/results/race/`](../benchmarks/deepresearch-bench/results/race/)。
  - 12 题同底座三臂配对消融：Overall `+1.37pp`、Insight `+2.30pp`、热团队 `1.78×` 提速、`2.51×` 独立 URL。

## 3. 接口与鉴权

- 会话与消息：`POST /v1/conversations/:id/messages`（202 幂等）、`GET /v1/conversations/:id/messages?after=`、`GET /v1/conversations/:id/events`（SSE，`Last-Event-ID` 续读）
- 运行投影：`GET /v1/projects/:id/run-summary`、`/workitems/:wid/run`；单一 `run-view`，100 工作项时 SQL ≤3（`apps/api/src/runs.test.ts`）
- 公开流：从 `public_stream_events` 回放，白名单裁剪并自动脱敏密钥与路径
- 产品血缘 UI/UX 聚合投影：`/v1/teams/directory`、`/v1/members/:id/profile`、`/v1/projects/:id/workitems-board`、`/v1/projects/:id/workitems/:wid/activities`、`/v1/projects/:id/deliverables`
- **BFF**：`POST /bff/session` 用 Plane 会话换 15 分钟凭证；`/bff/harness/*` 按项目作用域收敛，浏览器不持有共享 token

## 4. 持久化与不变量

迁移 `001–018` 全部可 up/down：`schema_migrations` 1..18。
- `decisions`、`approval_requests`、`public_stream_events`（008）；资产意图与传输校验（009）；成员生命周期与经验版本（010）；成员画像与 Hermes 技能库（011）；`team_playbooks` 与 `team_dream_ledger`（012）；交付投影与归档加固（013–015）
- `member_notes` 与 `roster_tier` 扩展（016）；`rank_level`、`member_merge_groups`、`one_member_evolution_occupancy`（017）；`clean_project_tiers_awarded`、`projects_since_last_global_dream` 与 `reserve` 储备池流转账本（018）
- 多副本防竞态：跨成员 `bindings` 排序修正、按已释放 binding 计数稳定幂等键、保护运行中活租约、租约过期优先走故障恢复闭环、确定性识别 `infra_lease_expired`（`apps/harness/src/v25-forensic-and-evolution.test.ts`）

## 5. 部署形态：单机多进程（已验证 2×2）

**1 主机 + 1 Postgres + 1 API + N harness + M worker**，用 `scripts/stack.mjs`（`npm run stack`）编排，`npm run check:stack` 验证 `2 harness × 2 worker` 不变量（无双激活、无重复派单、死信 0，详见 [`docs/guides/single-host.md`](./guides/single-host.md)）。

## 6. 自动化测试基线

- **主仓全量验证**：`npm run verify` → **77 测试文件 / 673 用例全通过**（含真实 PostgreSQL 17 约束/迁移 001–018/并发、HTTP/SSE、Worker 三维度护栏、段-级晋升与自主交接合岗、多副本防竞态、React DOM 与第 0 环红线检查）。
- **容器与 K8s 清单校验**：`node scripts/check-manifests.mjs` → 5 YAML / 21 文档合法。

## 7. 尚未完成 / 未验证（不得当作通过）

1. **v2.5 持续刷新 100 题评测**：基于 v2.5 完整架构的长程评测仍在持续推进，后续成绩将继续更新至 `benchmarks/deepresearch-bench/results/race/`。
2. **FACT 网页引用验真**：尚未接入 `JINA_API_KEY` 跑通 DeepResearch Bench FACT 网页抓取验真链路。
3. **按复杂度自适应扇出路由**：简单/轻叙事型任务尚未自动切换至轻量团队或单会话。
4. **真实作业后端（Slurm / K8s）与多 Pod 压测**：Slurm 契约已在 `fake-slurm` 验证，真集群联调、多 Pod 生产压测与公平性配额尚未在真实生产集群完成。
