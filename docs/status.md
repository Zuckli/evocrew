# 当前实现状态（滚动更新）

本文件只记录**可验证的事实**：每条带命令或测试名称。未验证的写在最末一节，不与已验证项混排。

## 1. 三层 agent 体系

| 层 | 状态 | 证据 |
|---|---|---|
| Superagent（对话入口） | 真 Pi 会话，受限工具 `list_projects/list_teams/propose_decision/ask_user`，宿主校验后落库，规则回退 | `npm run smoke:superagent` → `propose_decision outcome: ok`；`apps/harness/src/superagent.ts` |
| Leader（规划） | 真 Pi 会话，只能 `propose_plan`；计划经 `RevisePlan` 落库，宿主校验尺寸/环/范围/自批 | `npm run smoke:leader-plan` → 5 工作项、`propose_operation: 0` |
| Worker（成员） | 真 Pi 会话，角色宿主按角色下发工具与预算；`propose_operation` 走工具网关 | `PI_ENGINE=pi MEMBER_ENGINE=pi npm run e2e:closure` → 3 工作项各 `propose_operations: 1` |

## 2. 端到端闭环

**脚本路径**：`npm run e2e:closure`（真 PG + 真 HTTP + 真模型）→ `planned 3 / dispatched 3 / accepted 3`，`model: pi`，`member_engine: pi`。

**浏览器路径（真机，逐段验证）**：
1. Plane 会话换 BFF 凭证 → 页面发送需求 → 13.1s 后收到真模型回复 + 决策卡（`localStorage` 无 token）
2. 点确认 → Leader 规划 → 页面出现 4 个工作项与依赖（`plan_revision` 递增、`plan.recorded` 落库）
3. 审批 `requested → presented → approved`（公开接口 `/v1/approval-requests/:id/{present,decide}`）
4. 派发 `AssignWorkItem`（confirmed ×9）→ 成员执行 → binding `released`
5. Leader 复核 `accept` → 工作项 `accepted`（真机 9/9，`run-summary.progress.percent` 反映真实进度）

真机修掉的 7 个缺陷（都是单测抓不到的）：幂等键卡死规划、派发静默跳过（`policy_not_admitted`）、过期租约不回收导致 capacity=0、审批接口未对外（present/decide）、复核不落投影、保留工作项被计入进度、Leader binding 不释放。

计划膨胀已收敛：修复后静置 3 分钟，`plan_revision` 与 `workitems_total` 不变，期间新增 `RevisePlan` 命令数 = 0（此前的 23 项/46 版是修复前的历史数据）。

## 3. 接口与鉴权

- 会话与消息：`POST /v1/conversations/:id/messages`（202 幂等）、`GET /v1/conversations/:id/messages?after=`、`GET /v1/conversations/:id/events`（SSE，`Last-Event-ID` 续读，`message.created/delta/completed`）
- 运行投影：`GET /v1/projects/:id/run-summary`、`/workitems/:wid/run`；单一 `run-view`，100 工作项时 SQL ≤3（`apps/api/src/runs.test.ts:137`）
- 公开流：从 `public_stream_events` 回放，白名单裁剪，老数据 `legacy:true` 回落
- 成员/经验/资产：`/v1/teams/:id/members`、`/v1/members/:id/memory`、`/v1/projects/:id/assets`（下载需 verified）
- **产品血缘 UI/UX 聚合投影**：`GET /v1/teams/directory`（组织广场 + 非白板专长名录 + 团队交付资产）、`GET /v1/members/:id/profile`（数字员工主页 + 母体/分身血缘树）、`GET /v1/projects/:id/workitems-board`（实时控制环泳道 / Worker 人物泳道 / DAG 波次拓扑）、`GET /v1/projects/:id/workitems/:wid/activities`（派单/换人交接/复盘/验收关键活动流）、`GET /v1/projects/:id/deliverables` 与 `/assets/:aid/preview`（双栏在线成果阅读器）
- **BFF**：浏览器不再持有共享 token。`POST /bff/session` 用 Plane 会话换 15 分钟凭证；`/bff/harness/*` 代理注入内部 token 并按项目作用域收敛。真机验证：`GET /bff/harness/v1/projects` → 10 个项目，`actor.id` 为真实 Plane user id

## 4. 持久化与不变量

迁移 001–015 全部可 up/down：`schema_migrations` 1..15。
- `decisions`（含 `attempts/applied_at/unknown_state`）、`approval_requests`、`public_stream_events`（008）
- 资产：`asset_intents` + `asset_transfers` 扩展（009）
- 成员生命周期与经验版本：`memory_entries` 扩展 + `member_lifecycle_events`（010）
- 成员画像库与技能自进化：`member_profiles`、`member_skills`、`member_skill_ledger`（011）
- 通用活契约与团队做梦整编：`team_playbooks`（`<=2000` 字有界团队公约 + `shared_assets`）、`member_profiles.roster_tier`（`core | ephemeral_fork`）、`team_dream_ledger` 不可变账本（012，见 [`docs/architecture/living-contracts-and-team-dream.md`](./architecture/living-contracts-and-team-dream.md)）
- 交付与工作区投影、成员归档与迁移加固（013–015）
- fence/幂等/outbox/SKIP LOCKED/快照恢复均有集成测试（`apps/harness/src/harness.test.ts` 等）

## 4.0 浏览器端到端（`npm run e2e:browser`）

真 Plane 登录 → BFF 短期凭证 → 建会话 → 发消息 → Superagent 决策 `new_project` → 项目页三个读取（project / run-summary / workitem run）全部 200 → 真浏览器打开会话页，断言无「未授权」、计划卡渲染、**页面零 4xx/5xx**。任何断言失败或任一失败请求即 exit 1。

本轮据此修掉四个只能在浏览器里看到的缺陷：新项目未同步 Plane 时读计划 403、项目列表被 Plane 关联表过滤掉、会话 SSE 被代理缓冲成 46ms 的 JSON（UI 退回轮询）、Plane 限流时身份校验失败导致 503。另外把探测脚本的写入节奏放慢到 800ms 并重试掉连接，避免把限流误报成「能力不可用」。

## 4.1 部署形态：单机多进程（已验证 2×2）

不要求多 Pod：**1 主机 + 1 Postgres + 1 API + N harness + M worker**，用 `scripts/stack.mjs`（`npm run stack`）编排；浏览器直接打 API 托管的前端。为什么不扩 harness：瓶颈是模型调用与外部作业，不是控制循环（见 [`docs/guides/single-host.md`](./guides/single-host.md)）。

`npm run check:stack`（2 harness × 2 worker，约 40 秒，真进程 + 真 Postgres）：

```
harness_processes=2 worker_processes=2
max_concurrent_attempts=2 max_active_attempts=2   ← 部署级预算，不随进程数放大
double_activation=0  epoch_reuse=0                 ← leader lane 唯一
assign_commands=6  unique_workitems=6              ← 不重复派发
outbox_dead=0  worker_lease_owners=worker-1:6,worker-2:1
OK single-host invariants hold
```

`npm run check:multipod`（2 个独立 OS 进程 + 独立 schema，约 30 秒）仍然适用——它验证的是“多进程”，与 Pod 无关：

```
workers=2  max_concurrent_attempts=2  max_active_attempts=2   ← 不放大
assign_commands=4  unique_workitems=4                          ← 不重复派发
double_activation=0  epoch_reuse=0                             ← leader lane 唯一
outbox_done=62  outbox_dead=0                                  ← 不重复消费
OK all invariants hold
```

## 4.1.1 运行预算：把「轮次/墙钟」交还给 Pi

早期真机压测（某次真实复杂项目共 9 个失败 attempt）拆开只有三类，全部来自宿主自己加的限制，不是 Pi 异常：

| 类别 | 数量 | 触发点 |
|---|---|---|
| `execution_failed` / `limit=max_turns` | 4 | 沙箱档 24 轮（fixture 档 8 轮 ×3 的常数），实测 25 轮被硬切 |
| `execution_failed` / `limit=timeout` | 1 | 300s 墙钟，其中 293s 花在一次抓 400KB 财报原页上 |
| `execution_lease_expired` | 3 | 90s 租约 + 单次续租失败即放弃，抓长页面期间被判死 |

现在的语义（单测：`apps/worker/src/stall-detector.test.ts`、`role-host.test.ts` 的 `sandbox attempts inherit Pi defaults`）：

- **轮次/工具调用不设上限**：沙箱档 `maxTurns=0`、`maxToolCalls=0`（0 = 不限制，`createBudgetGuard` 跳过判定），等价于 Pi 的「模型不再调工具才结束」。labels 记为 `unlimited`。
- **`timeout_ms` 不再是墙钟预算，而是静默窗口**：`PiSdkAdapter` 用 `createStallDetector` 只判两种情况——完全没有引擎事件 600s（`run_stalled`），或单个工具无输出 900s（`tool_stalled`）。抓长页面、写大文件、长时间 bash 都不会被判失败；`PI_RUN_TIMEOUT_MS=0` 彻底关闭。
- **压缩完全用 Pi 默认**：`compaction.enabled`（沙箱）+ `reserveTokens=16384` / `keepRecentTokens=20000`。装配提示的 token 预算改为**按模型窗口取 45%、上限 60k**（128k 窗口 = 57.6k；`promptTokenBudget()`），并修正估算器——原来的 `length/4` 对中文低估约 3 倍（60k 名义预算实际能塞 24 万字符）。
- **重试回到 Pi 默认**：3 次 / 2s 起指数退避 / 单次最长 60s。
- **租约只负责「worker 还在不在」**：`LEASE_TTL_MS` 90s → 300s，`MAX_LEASE_TTL_MS=600000`；续租连续 3 次失败才放弃（原来一次失败就 abort），事件上报 4 次退避重试。
- **「跑完但没提交交付物」不再算失败**：`role_contract_unmet(deliverable_required, fatal:false)` 只记录，attempt 结算为 succeeded，由 Leader 复核给出 rework（`review.ts` 已有该分支，且有 required_changes）。宿主只在 Pi 真报错（`engine_error`）、静默卡死、或 Leader 角色没产出计划/交付报告时判失败。

## 4.2 Slurm 作业后端

`sbatch/sacct/scancel` 适配 + 状态映射 + 命令注入防护；本机用 `scripts/fake-slurm/*` 证明契约；`npm run smoke:slurm` 无 `SLURM_SSH_HOST` 时 **exit 2（unverified）**。**契约就绪，真集群由用户自行在自有机器联调**，本轮不在共享环境跑真 Slurm。

## 5. 作业与恢复

submit/observe/stop 状态机：掉响应 → `unknown` **禁止重提**，reconcile 先查后判；stop 需二次确认；租约释放要求终态或明确 unknown（`packages/adapters/src/jobs*`、[`docs/guides/jobs.md`](./guides/jobs.md)）。

## 6. 验收

统一 runner：`npm run acceptance -- --scenario ACT-01 --gate P0`；exit 0/1/2 分别代表通过/失败/缺前置；证据包在 `.data/acceptance/<run>/`。
最近：P0 `ACT-01 passed 80.5s`、`ACT-04 passed 24.1s`；P1 `ACT-02 passed 6.0s`、`ACT-03 passed 12.4s`。

## 7. 测试基线

- **主仓自动化验证**：`npm run verify` → **67 测试文件 / 614 用例全通过**（含真实 PostgreSQL 约束/并发、HTTP/SSE、Worker 租约结算、React DOM 与第 0 环红线检查）。
- **真模型跨项目自进化与夜间整编冒烟**：`PI_ENGINE=pi PI_MODEL_PROVIDER=litellm PI_MODEL_ID=deepseek-v4.1-flash npm run smoke:self-evolution` 与 `npm run smoke:team-dream` → `status: passed`；验收 P0 `ACT-01/04`、P1 `ACT-02/03/07` 均 `passed`。

## 8. 尚未完成 / 未验证（不得当作通过）

1. **个人 Skill 生命周期治理（剪枝 / 合并 / 衰减 / 相关性检索）与后期 REM 稳定性**：在 100 题 DeepResearch Bench 连续跑分中，9 名成员的 `SKILL.md` 从 `3 → 584` 项线性膨胀，且第 `#76–#100` 题 REM 去方言退化为 `0`；共享模板 `shared_assets` 与分身归并尚未在长程任务中充分跑通（详见 [`benchmarks/deepresearch-bench/README.zh-CN.md`](../benchmarks/deepresearch-bench/README.zh-CN.md)）。
2. **终局可读性压缩与按复杂度自适应路由**：尚未实现多专才合流后的结构压缩阶段，也未对简单/叙事型任务做轻量化路由。
3. **FACT 网页引用验真**：尚未接入 `JINA_API_KEY` 跑通 DeepResearch Bench FACT 验真链路。
4. **真实作业后端（Slurm / K8s）**：仍以命令/夹具后端为主，真实集群联调需用户在自有集群环境验证。
5. **多 Pod / K8s 灾备与成员并发压测**：单机多进程已通过 `npm run check:stack`（2×2）验证；多 Pod 生产压测、公平性配额与高并发成员压测尚未完成。