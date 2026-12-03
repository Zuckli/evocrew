# 多副本安全与全局并发预算（PI-MULTIPOD）

Harness 允许两个（或更多）进程连同一个 Postgres 同时跑：K8s 的 `replicas: 2`、滚动发布期间的新旧 Pod、运维手工起的第二个实例，都是这个形态。这些进程没有主从关系，谁都可能抢到同一条 outbox、同一个 Leader 车道、同一个 ready 工作项。

本文件记录 5 条必须在任何时刻成立的约束、它们在代码里的落点、新增的两处修复，以及如何用两个真实进程验证。结论是：**5 条约束全部成立，且都是数据库事实，不依赖任何实例的自述。**

## 1. 五条约束

| # | 约束 | 仲裁者 | 代码 | 测试 |
| --- | --- | --- | --- | --- |
| 1 | 一条 outbox 记录只会被一个实例消费一次 | `claimOutbox` 的 `FOR UPDATE SKIP LOCKED` + `claim_generation` 围栏 | `packages/db/src/index.ts:87`、`gateway.ts:20`（续租/收尾都带 generation） | `outbox: one row is consumed by exactly one instance` |
| 2 | Leader 车道同时只有一个持有者，落败方得到 `leader_lane_busy` | `leader_sessions` 上的 per-project 车道行 + epoch | `apps/harness/src/leader/activation.ts` | `leader lane: concurrent claims from two instances admit exactly one holder` |
| 3 | `MAX_ACTIVE_ATTEMPTS` 是**部署级**预算，不随实例数放大 | `attempts WHERE writable` 计数 + `pg_advisory_xact_lock('concurrency:attempt')` | `apps/harness/src/execution.ts`（`assertConcurrencyBudget`）、`dispatch/ready-set.ts`（`active_attempt_count`） | `concurrency budget: two instances across two projects never exceed the configured 2` |
| 4 | 同一个 ready 工作项不会被两个实例各派一次 | `assign:<project>:<workitem>` 咨询锁 + 已有 binding/attempt 的采纳（adopt）路径 | `apps/harness/src/execution.ts` `assign()` | `dispatch: the same ready workitem is never assigned twice…`、`dispatch: a stale-generation retry adopts…` |
| 5 | 租约回收与 job 对账在跨实例时幂等 | 回收：`UPDATE … WHERE state=… RETURNING`（状态谓词即幂等闸门）；对账：行锁 + `source_revision` + mailbox 唯一键 | `apps/harness/src/dispatch/lease-reclaim.ts:154`、`apps/harness/src/job-reconciler.ts` | `lease reclaim: …`、`job reconcile: …` |

约束 1、2、5 是既有机制的验证；3、4 是本次发现的两个真实缺陷，见下节。

## 2. 修复一：并发预算从「进程内数字」变成「数据库事实」

**缺陷**。`MAX_ACTIVE_ATTEMPTS` 原本只被 `dispatchReadySet` 用来算一个 tick 最多派几个工作项，且减的是**本项目**的活跃工作项数；`attempts` 的写入路径上没有任何全局闸门。于是：

- 2 个实例 × 2 个项目 × 每 tick 2 个 → 4 个并发 attempt（检查脚本实测 `max_concurrent_attempts=4`，超过 `MAX_ACTIVE_ATTEMPTS=2`）；
- 即使只有 1 个项目，两个实例的 tick 快照错开时也会各自派满。

**修法**。预算改为在写路径上、以数据库为准：

1. `HarnessCore.maxActiveAttempts`（`core.ts`）解析配置一次，取值 1..16，越界得 `max_active_attempts_invalid`；默认仍取 `MAX_ACTIVE_ATTEMPTS`（默认 2）。
2. `ExecutionHarness.assertConcurrencyBudget`（`execution.ts`）在**创建新 attempt 之前**执行：先 `lockScope(c, tenant, 'concurrency:attempt')`（tenant 级 advisory 锁），再 `SELECT count(*) FROM attempts WHERE writable`，`requireRule(active < maxActiveAttempts, 'concurrency_budget_exhausted')`。两条分别对应「新绑定」和「回收后重开」的路径。
3. `loadDispatchInput`（`dispatch/ready-set.ts`）多算一个 `active_attempt_count`（tenant 全域 writable attempt 数），tick 的可用额度改成 `limit - active_attempt_count`，让派发侧和写路径用同一个口径。
4. `concurrency_budget_exhausted` 进 `ScheduleAssignment` 的 transient 列表（`gateway.ts`）：预算满不是错误，是「稍后再试」。工作项保持 ready，`AssignmentWaiting` 记录原因，额度释放后由 outbox 重试完成。

**代价**：所有 attempt 的创建在同一 tenant 内串行（advisory 锁）；这是正确性换吞吐，锁区间只包住一次计数和一次插入。

## 3. 修复二：陈旧快照的 `AssignWorkItem` 不再重开 epoch

**缺陷**。`AssignWorkItem` 的幂等键包含 binding 的 `generation`。两个实例并发 tick 同一个 ready 工作项时，后提交者的快照里 binding 还是旧 generation，于是它算出的是 `generation+1`——键不同，`assign` 走到「新绑定」分支，把前一个刚建、尚未被任何 worker claim 的 attempt 写成 `superseded`（`recovering`），再开 epoch 2。结果是：**同一工作项出现两个 attempt、第一个没有任何结果就被写掉**，`bindings` 也只保留一个赢家。

**修法**。`assign()` 在既有 binding 仍 `active`、且存在 `writable AND phase='created'`（即已建但还没 claim）的最新 attempt 时，**直接返回该 attempt**（adopt），不再 supersede。真正被 claim 过的 attempt 仍按原规则 supersede（`TR-01` 的重试语义不变），所以「过期重试换 epoch」的合法路径没有被破坏。

**证据**：把 `if (live) return live;` 改成恒假，`stale-generation retry` 用例立刻报 2 个 attempt、epoch 2；恢复后是 1 个 attempt、`epoch:1, phase:'created', writable:true`。

## 4. 如何验证

### 4.1 单元/集成测试

```bash
npx vitest run tests/multipod.test.ts
```

7 个用例，都在同一个 fixture 数据库上开两个 `HarnessService`（`pod-a`/`pod-b`），断言只查数据库：

1. outbox：12 次并发 `processOne` 抢 6 条命令，每条只有 1 个 command / 1 个 effect / 1 条 `CommandAccepted`，`sum(attempt_count)=6`；
2. leader 车道：8 次并发 `claimLeader`，恰好 1 个成功、7 个 `leader_lane_busy`，epoch=1；
3. 并发预算：2 实例 × 2 项目、预算 2，最终 `writable=2`（未修时为 4）；
4. 重复派发：两个实例各 tick 一次，`attempts=1`、`bindings=1`、`AssignmentCreated=1`；
5. 采纳：绕过 tick 用一个陈旧 `request_id` 直接 `assign`，仍只有 1 个 attempt，epoch 停在 1；
6. 租约回收：两个实例扫同一条过期租约，产生 1 条 `execution_lease_reclaimed`、1 条 `run.phase_changed`，第三次扫描返回 `[]`；
7. job 对账：两个 `JobReconciler` 观察同一条 job 记录，`project_events` 与 `mailbox` 各 1 条 `JobStateObserved`。

第 3、4 条用例在被修代码上会失败（4 个 attempt / 2 个 epoch），这是它们存在的意义。

### 4.2 两个真实进程

```bash
npm run check:multipod        # 约 30 秒
```

脚本只接受 `/harness_test` 库（否则直接抛错），在每次运行时新建 `multipod_<uuid>` 临时 schema 并在 `finally` 里 drop，不碰任何真实部署。它做这些事：

- 播种 2 个项目、各 3 个 ready 工作项（含 action）、全局策略（不额外要求）+ 每个项目各自的 `full_access` 策略、12 条排队 `Message` 命令；每条播种命令必须 `confirmed`，否则立刻失败（播种静默失败会让后面所有数字失去意义）；
- 起 **2 个独立 OS 进程**（`--import tsx`），各自 `processOne` ×3、`tickReadyDispatch(两个项目)`、`tickExpiredLeases`，每轮再用 `claimLeader(..., 'decision')` 探一次车道；父进程持续提交新的 `Message` 命令制造真实负载，并采样 `attempts WHERE writable` 的峰值；
- 结束后只查数据库：outbox 状态、`AssignWorkItem` 命令数与去重数、峰值并发、双激活/epoch 复用、回收次数、dead-letter。

实测输出（两个进程，预算 2，30 秒）：

```
elapsed_ms=30696 workers=2 exit=0,0
outbox_done=61 outbox_open=1 outbox_dead=0 seeded_commands=16 live_commands=37
assign_commands=3 unique_workitems=3 attempt_workitems=2 plan_workitems=6
max_concurrent_attempts=2 max_active_attempts=2
leader_conflicts=114 (probe=114 dispatch=0) lane_acquisitions=1612
double_activation=0 epoch_reuse=0 reclaimed_leases=0
processed_jobs=48 reported_dispatches=5
OK all invariants hold
```

同一脚本把两处修复临时回退后：`assign_commands=4 attempt_workitems=4 max_concurrent_attempts=4`，`FAIL max_concurrent_attempts=4 exceeds 2`。注意这是竞态，是否被触发取决于两个进程的交错；单元测试用固定交错把它钉死。

各数字的含义：

- `outbox_done/outbox_open/outbox_dead`：消费进度。`outbox_open=1` 属正常——预算满时被拒的 `ScheduleAssignment` 处于 pending 退避，额度释放后自己会完成；只有 `dead` 才是缺陷。
- `assign_commands` 与 `unique_workitems`：同一口径（`commands.kind='AssignWorkItem'` 的命令数 vs `DISTINCT (project_id, workitem_id)`）。两者不等就意味着某个工作项被派了两次。`attempt_workitems` 是真正拿到 attempt 的工作项数，受预算限制必然 ≤ 预算 + 1 个待办。
- `max_concurrent_attempts`：父进程采样到的峰值，必须 ≤ `max_active_attempts`。
- `leader_conflicts`：探测式抢车道的失败次数，两个进程下必然 > 0（这正是约束 2 在工作）；`dispatch=0` 表示真正的派发路径没有因为车道被拒。
- `double_activation=0`、`epoch_reuse=0`：复制的语义错误计数，必须恒为 0。

## 5. 单进程与双进程的差别

| 现象 | 单进程 | 两个进程 |
| --- | --- | --- |
| outbox 竞争 | 不存在 | 常态；靠 `SKIP LOCKED` + `claim_generation` 保证一次消费 |
| 车道冲突 | 只可能来自同进程内并发 | 常态（探测数即冲突数），落败方必须拿到 `leader_lane_busy` 而不是静默失败 |
| 并发预算 | 每个项目各自的数字就够用 | 必须从 `attempts` 反推，否则放大成 实例数 × 项目数 × 预算 |
| ready 工作项 | 快照不会互相过期 | 会；靠咨询锁 + adopt 收敛到同一个 attempt |
| 回收/对账 | 幂等容易误判为「不会发生」 | 两个实例都会扫；状态谓词与唯一键是唯一保证 |

## 6. 已知限制与非目标

- **没有跨库/跨地域协议**：所有保证都建立在「同一个 Postgres、同一套时钟」上，`clock_timestamp()` 是唯一时间源。
- **预算不做公平性/老化**：候选顺序就是计划顺序；饿死只可能发生在预算被长期占满时，此时唯一的补救是等 attempt 结束或被回收。
- **派发侧仍可能多提交一条命令**：tick 的快照与写路径之间有 TOCTOU 窗口，写路径会正确拒绝（`concurrency_budget_exhausted`），代价是一条 pending 的 outbox 重试，而不是多一个 attempt。
- **Leader 探测会持续制造冲突**：这是检查脚本故意为之（用来证明车道互斥），不是故障信号。
- **对账的外部读取会重复**：两个实例都会 `observe` 同一 job，外部读取各一次；写路径幂等，但外部适配器需要容忍重复读取。
- **检查脚本用文件 fixture**：`FilePmFixture`/`FileToolFixture` 有单写者文件锁，冲突以 `fixture_state_locked` 重试掩盖；它验证的是 Harness 的仲裁，不是适配器的并发能力。
- **不负责停止已经在跑的 job**：本约束集合只保证「不会多跑」，不保证「跑起来之后能被多实例之一收掉」——那属于 job 生命周期，见 `docs/operations/jobs.md`。