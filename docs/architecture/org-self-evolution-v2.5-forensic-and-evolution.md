# v24-en50 实测缺陷法医诊断与 v2.5 止血修复及系统性演进定稿方案

- **状态**：已拍板定稿（Part A + Part B 全量锁定），进入代码实施与回归验证
- **日期**：2026-11-13
- **实证来源**：`v24-en50`（DRB-56..61 实测，Postgres schema `harness_drb_v24_en50` + Worker/Harness 运行日志 + `.data/bench/v24-en50/REPORT.md`）
- **关联文档**：[`docs/architecture/org-self-evolution-v2.4-rank-handover-and-two-layer-dream.md`](./org-self-evolution-v2.4-rank-handover-and-two-layer-dream.md)

---

## 一、背景与实测概览

`v24-en50` 承接 `v23-en50`（#51–#55）及首次 `global_org_dream` 整编后状态（11 名常驻专才），连续实测 `#56–#61`：
- **保持稳固的指标**：L0/L1/L2 三层脱壳泄漏全 `0`（0/10 篇），输出截断 `0` 篇，官方 `gpt-5.5` 里程碑 7 已出分（#56 `60.70%` vs Step0 `59.03%`，#57 `55.56%` vs Step0 `56.00%`）。
- **暴露的突出问题**：
  - **DRB-61 90 分钟超时失败**：3 个 P0 状态机/协作硬 Bug 在 `w2` 上首尾相连，引发换人弹回、旧标准打回与租约回收并发冲撞的死亡循环。
  - **多副本竞态与遥测失明**：`#56`、`#59` 发生 4 次双 Harness 副本 80–160ms 内重复派单 fence 活 Worker；`#60` 宿主机休眠导致 4 条租约过期，却被失败复盘集体误诊为预算耗尽并污染全局 Team Playbook。
  - **组织进化与工具使用漂移**：`project_dream` 越权合岗、「当轮现雇→结项即吞并升级」导致段-级通胀与资历倒挂、技能膨胀至 21.7K 字且合岗堆砌 4 份孤立技能、24 人花名池耗尽出现 `·2` 同屏撞名、Worker 高频绕过 `anysearch`/`deep_read` 写 `bash+curl` 循环撞 404/403。

本文分为两部分：
- **Part A（已锁定待修）**：P0-1 / P0-2 / P0-3 / P1-4 / P1-5 / P1-6 的精确根因、代码改造方案与回归测试设计。
- **Part B（待讨论定稿）**：针对「Worker 滥用 `bash+curl`」、P1-7（组织自进化与段-级体系）及 P2（技能收敛、花名池、活契约、效率与评测链路）的系统性、自然优雅的推荐演进方案。

---

## Part A：已锁定待修的工程硬缺陷（P0-1..3 + P1-4..6）

> 本节所列 6 项均已定位至精确代码行与数据库证据，将在 Part B 方案敲定后统一实施并全量通过单测与端到端回归。

### A.1 [P0-1] `bindings` 跨成员按 `generation` 排序错误：`rework` 弹回旧成员并泄漏新成员 `active` binding

#### 实测证据（DRB-61 `w2`）
- `谢清` 在 `w2` 上连败两次（binding `d13f3537`, `gen=1` 18:32 / `gen=2` 18:46, 均 `released`）。
- `19:13:09` Leader 执行 `reassign_worker` 改派给 `周澈`（新建 binding `3e7c3ab7`, `gen=1`, `rev=3`, `active`），`周澈` 正常完工提交。
- `19:28:48` Reviewer 判 `rework`（已写入 `meta.preferred_member_id = 周澈`），但同秒 `AssignmentCreated` 却把 `w2` 派回了 `谢清`（`d13f3537`, `gen=3`），且 `周澈` 的 `3e7c3ab7` 永久残留为 `state='active'`。

#### 代码根因
`generation` 是单个 `binding_id` 内部的自增代数，**不是**跨不同成员 `binding` 的全局序；以下两处 SQL 都把 `generation` 放在 `created_at` 之前排序，导致旧成员的 `gen=2`（`released`）覆盖了新成员的 `gen=1`（`active`）：
1. `apps/harness/src/dispatch/ready-set.ts:399-401`：
   ```sql
   SELECT workitem_id,member_id,work_revision,state FROM bindings
   WHERE tenant_id=$1 AND project_id=$2
   ORDER BY generation ASC, created_at ASC
   ```
2. `apps/harness/src/execution.ts:58`：
   ```sql
   SELECT * FROM bindings
   WHERE tenant_id=$1 AND project_id=$2 AND workitem_id=$3
   ORDER BY generation DESC LIMIT 1 FOR UPDATE
   ```
3. 同时 `apps/harness/src/dispatch/ready-set.ts:240-264` 在 `isSameSessionReopen === true`（如 `review_rework`）时无条件采用 `preferredBindingOwner`，忽略了 `review.ts:640` 明确写入的 `item.meta.preferred_member_id`。

#### 修复方案
1. **修正 `loadDispatchInput` 的最新归属查询**（`apps/harness/src/dispatch/ready-set.ts:399`）：
   - 改为按时间与活跃态决定最新归属：`ORDER BY created_at ASC, generation ASC, id ASC`，并优先将当前未释放（`state <> 'released'`）的 binding 视为 `preferred`（只有全部已释放时才取 `created_at` 最晚的一条）。
2. **修正 `assign()` 的最新 binding 查询**（`apps/harness/src/execution.ts:58`）：
   - 改为 `ORDER BY (state <> 'released') DESC, created_at DESC, generation DESC, id DESC LIMIT 1 FOR UPDATE`；确保若存在活跃 binding 永远先命中当前活跃 owner（如 `周澈`），否则命中最近创建的 binding。
3. **修正 `computeReadySet` 的同会话重开优先级**（`apps/harness/src/dispatch/ready-set.ts:240-264`）：
   - 当 `isSameSessionReopen === true` 且 `item.meta?.preferred_member_id` 指向一个当前活跃成员时，优先校验该成员是否就是当前未释放 binding owner；若与历史已释放 binding 冲突，以 `item.meta.preferred_member_id`（刚刚提交并被打回的执行者）为准，不再回跳到已退役或已被换下的历史成员。
4. **补充防泄漏约束**：在 `assign()` 新建 binding 接管工作项时（`b = undefined` 分支），兜底确认该 `(project_id, workitem_id)` 下不存在无活跃可写 attempt 的残留 `active` binding，若有则同步释放。

#### 回归单测
- 新增单测：成员 A 失败 2 次（`gen=1, gen=2` 均 `released`）→ Leader `reassign_worker` 给成员 B（新 binding `gen=1`）→ B 提交并被 Reviewer 判 `rework` → 断言派发给 **B** 而非 A，且 A/B 均无残留僵尸 `active` binding。

---

### A.2 [P0-2] 租约回收后放任 `ready-set` 与 `__fail_reflect__` 并发冲撞，绕过 Leader 故障恢复

#### 实测证据（DRB-61 `19:52:44`）
- `seq 13866`：`2006ad32`（`w2`, `谢清`）因 `lease_expired` 被回收且 `released_binding: true`。
- **同秒**：`seq 13874` 创建了 `__fail_reflect__:w2:2006ad32`，同时 `seq 13881` 的 `tickReadyDispatch` 抢跑直接重派了业务项 `w2`（`d3f91419`，还是 `谢清`），绕过复盘与 Leader 恢复决策。

#### 代码根因
- `apps/harness/src/dispatch/lease-reclaim.ts:161-166` 仅将 `attempts.phase='failed'`、`bindings.state='released'`，**没有阻止** `ready-set` 在 `tickWorkerFailureReflections` 把 `w2` 置为 `paused` 之前立即重新派单。
- 在双 Harness 副本或跨 phase 调度中，`tickExpiredLeases`（紧贴 `tickReadyDispatch` 开头运行，见 `gateway.ts:355`！）回收完租约的下一毫秒，同一 tick 就紧接着跑 `dispatchReadySet`——此时 `tickWorkerFailureReflections` 甚至还没轮到下一轮！

#### 修复方案（两道防线，彻底封死竞态）
1. **源头闭环（`apps/harness/src/dispatch/ready-set.ts` `loadDispatchInput`）**：
   - 在计算 `openWorkitems` / 跳过集时，检查业务工作项在当前 `work_revision` 上是否存在**尚未完成故障恢复闭环的失败 attempt**（即：存在 `attempts.phase IN ('failed','cancelled')` 且对应 `bindings.work_revision = item.revision`，且项目事件中尚无对应的 `worker_failure_reflection_completed` 后由 Leader 推进的更高 `work_revision`）：
     - 若存在，将该工作项加入 `skipped`（`reason: 'awaiting_failure_recovery'`），**绝不派发新业务 attempt**，静待 `tickWorkerFailureReflections` → Leader `manage_failed_workitem` 推进 `revision + 1`（或明确恢复）后再放行。
2. **调度顺序修复（`apps/harness/src/gateway.ts:354` & `main.ts:116`）**：
   - 保持 `tickExpiredLeases` 在 `tickWorkerFailureReflections` 之前运行（而不是仅挂在 `tickReadyDispatch` 开头），确保过期租约回收后第一时间进入失败复盘而不是直通派单。

#### 回归单测
- 新增单测：业务项 `w1` 活跃租约过期 → 调用 `tickExpiredLeases` 后紧接着调用 `tickReadyDispatch` → 断言 `w1` 被 `awaiting_failure_recovery` 拦截而不产生并发业务 attempt；待 `failure_recovery` 推进 `revision + 1` 后正常派发。

---

### A.3 [P0-3] Leader 故障恢复降级/收窄范围后，Reviewer 仍按旧 `acceptance_criteria` 打回

#### 实测证据（DRB-61 `w2`）
- `19:13:09` Leader 在 `leader_retry_guidance` 明确指示「范围已被 Leader 强制收窄（高于原始描述）」。
- `19:28:48` `周澈` 按收窄范围高质量交付后，Reviewer 仍以原 `acceptance_criteria` 判 `rework`。

#### 代码根因
- `apps/harness/src/leader/failure-recovery.ts:683-699` 仅写入 `meta.leader_retry_guidance`，不提供更新 `acceptance_criteria` 的路径；
- `apps/harness/src/leader/review.ts:170-185` 构造评审 prompt 时未注入 `workitem.meta.leader_retry_guidance`（以及同类 Leader 过程纠偏指令 `direct_worker` 留痕）。

#### 修复方案
1. **Reviewer 提示词注入 Leader 最新恢复/降级授权（`apps/harness/src/leader/review.ts`）**：
   - 在 `LeaderReviewInput.workitem` 透传 `leader_retry_guidance?: string | null`（由调用方从 `workitem.meta.leader_retry_guidance` 读取）。
   - 在 `review.ts:176-184` 的评审 prompt 中紧接 `验收标准` 之后注入：
     - 若存在 `leader_retry_guidance`，明确呈现为 `Leader 最新恢复/范围调整指示（若与原始验收标准有冲突，以本条 Leader 授权为准）：...`；
     - 在【评审准则】中明确：严禁以已被 Leader 书面收窄/降级的原始条款打回已按调整后范围完成的交付。
2. **增强 `manage_failed_workitem` 可选字段（`apps/worker/src/role-host.ts`、`sdk.ts`、`failure-recovery.ts`）**：
   - 为 `manage_failed_workitem` 增加可选字段 `updated_acceptance_criteria?: string[]`；当 Leader 在故障恢复中明确收窄交付范围时，可直接同步刷新工作项的 `acceptance_criteria`（未传则保持原值，完全向后兼容）。

#### 回归单测
- 单测验证：`workitem.meta.leader_retry_guidance` 存在时，传入 Reviewer 的 prompt 包含该授权条款；`manage_failed_workitem` 传 `updated_acceptance_criteria` 时正确落盘到工作项元数据。

---

### A.4 [P1-4] 双 Harness 副本派单竞态：80–160ms 内连建 `epoch=1` / `epoch=2` 并留下 300s 僵尸租约

#### 实测证据（`#56` 3 次、`#59` 1 次）
- `#56` `14:03:27` 的 `w1/w2/w4` 及 `#59` `16:49:31` 的 `天光罗盘`，两个 Harness 副本在 80–166ms 内对同一 `binding (gen=1)` 分别建出 `epoch=1` 与 `epoch=2`；`epoch=1` 被 `worker-2/3/5/4` 领取后立刻遭遇 `attempt_fenced`，且其 `execution_leases` 保持 `active` 整整 300s 才被回收。

#### 代码根因
1. `apps/harness/src/dispatch/ready-set.ts:539-540`：`assignmentKey` 取 `max(generation) + 1`。当副本 1 插入 `gen=1` 后，副本 2 拿着过期内存快照计算出的 key 从 `:1` 变成 `:2`，完美绕过命令幂等键！
2. `apps/harness/src/dispatch/ready-set.ts:502`：`revalidateCandidate` 未检查目标工作项是否已有可写 attempt 或未释放的当前版本 binding。
3. `apps/harness/src/execution.ts:78-81`：`assign()` 幂等短路仅检查 `phase='created'`，当 `epoch=1` 已被 Worker 抢先 claim 进入 `phase='running'` 时，直接穿透调用 `createAttempt()`，把正在正常干活的 `epoch=1` 强行 fence 为 `recovering`！
4. `apps/harness/src/execution.ts:159`：`createAttempt()` 在 fence 旧 attempt 时只改了 `attempts.writable=false`，未将旧 attempt 的 `execution_leases` 置为 `expired`。

#### 修复方案（三层纵深防御）
1. **稳定幂等键（`apps/harness/src/dispatch/ready-set.ts:538-541`）**：
   - `assignmentKey` 改为按**已释放（`state='released'`）的 binding 数量**编号（`SELECT count(*)::int FROM bindings WHERE ... AND state='released'`），这样在没有任何 binding 被释放前，任意多副本并发派单都会生成**完全相同的幂等键**。
2. **出队重验补全活跃占位检查（`apps/harness/src/dispatch/ready-set.ts:502`）**：
   - `revalidateCandidate` 增加数据库实时检查：若该工作项已存在 `writable=true` 的 attempt，或存在 `state<>'released' AND work_revision >= candidate.work_revision` 的 binding，直接返回 `attempt_already_active` 拒绝重复提交。
3. **执行层保护活租约 + fence 同步闭租约（`apps/harness/src/execution.ts:78-81, 159`）**：
   - `assign()` 在 `b.state !== 'released'` 且 `Number(b.work_revision) === work.revision` 时，检查是否存在 `writable=true` 且对应租约仍健康（`l.state='queued'` 或 `l.state='active' AND l.deadline > clock_timestamp()`）的 attempt；若有则**幂等返回该 attempt**，绝不 fence 健康运行中的 Worker。
   - `createAttempt()` 在确实需要 fence 旧 writable attempt 时，在同一事务内同步执行 `UPDATE execution_leases SET state='expired' WHERE tenant_id=$1 AND attempt_id=$2 AND state IN ('queued','active')`，杜绝 300s 僵尸租约。

#### 回归单测
- 并发测试：两个 `dispatchReadySet` / `assign` 并发派发同一工作项（且 `epoch=1` 已被 Worker claim 进入 `running`），断言只保留 `epoch=1`，不产生 `epoch=2` 与 `attempt_fenced`；当确实发生合法 recovery fence 时，旧租约立即转为 `expired`。

---

### A.5 [P1-5] 失败遥测对 `lease_expired` 失明，导致休眠断租被集体幻觉误诊并污染 Team Playbook

#### 实测证据（DRB-60 `17:59:52`）
- 宿主机休眠恢复后一次性回收 4 个过期租约；4 个 `__fail_reflect__` 看不到真实死因，集体脑补为「整文件通读吃光预算」，最终被写入全局 Team Playbook 第 6 条。

#### 代码根因
- `apps/harness/src/execution.ts:527-555`（构建 `failureTelemetry`）与 `apps/harness/src/leader/failure-recovery.ts:95-124`（`extractDeterministicFailureReport`）都只查询 `worker_events`，不查询 `project_events` 中的 `execution_lease_reclaimed` / `run.phase_changed(reason_code='execution_lease_expired')`。

#### 修复方案
1. **补齐失败遥测数据源（`apps/harness/src/execution.ts:522-575` & `apps/harness/src/leader/failure-recovery.ts:95-145`）**：
   - 查询 `project_events` 中针对 `reflectSourceAttempt` 的 `execution_lease_reclaimed` 与 `run.phase_changed` 事件，以及 `execution_leases` 表的 `(state, deadline)`。
   - 若命中 `execution_lease_expired` / `lease_expired`：
     - 明确在 `failureTelemetry` 中注入结构化死因：`failure_category = 'infra_lease_expired'`，标明租约过期时间、实际回收时间及滞后秒数（若滞后明显，提示「极可能为宿主机休眠、进程中断或网络断连导致心跳中断，**非任务策略或上下文预算问题**」）。
2. **轻量止损机制（针对纯基础设施断租，避免浪费 4 轮假复盘）**：
   - 当 `tickWorkerFailureReflections` 检测到失败原因为 `execution_lease_expired` 且该 attempt 无 `budget_exhausted` / `stagnation_loop_detected` 事件时：
     - **方案选项**：直接通过确定性 `extractDeterministicFailureReport`（标明 `failure_category: 'infra_lease_expired'`、列出沙箱已留存草稿、建议 `retry_same_worker + preserve_drafts=true`）向 Leader 汇报，**跳过昂贵且极易脑补的 LLM `__fail_reflect__` 回合**；同时明确告知 Leader「此类宿主机/基础设施中断属于外部环境异常，**不得作为方法论教训写入 Team Playbook 或技能**」。
3. **运行期宿主机防休眠（`scripts/bench/drb-zh.ts` 或 runner 启动脚本）**：
   - macOS 环境自动通过 `caffeinate -dims` 持有防休眠断言（跟随 runner 进程生命周期退出），从根源减少宿主机息屏导致的集体断租。

#### 回归单测
- 单测模拟 `execution_lease_reclaimed(reason='lease_expired')` → 验证 `failureTelemetry` 与确定性失败报告准确识别为 `infra_lease_expired` 且不再归因为 `other` / 预算耗尽。

---

### A.6 [P1-6] 停滞护栏 `probe_stagnation` 盲视 `/tmp` 落盘，误杀真实拉数解析中的 Worker

#### 实测证据（DRB-61 `w2`, attempt `33ef6f83`）
- `谢清` 在 `/tmp` 中用 `curl` + `python3` 已真实抓取并解析出 JAFIC / NOAA / UN Comtrade 多国一手数据，因未写入工作区目录，被 `computeWorkspaceSignature` 判定 10 分钟「零进展」后硬熔断，真实数据全部蒸发。

#### 代码根因
- `apps/worker/src/runtime-guardrail.ts:98-128` 仅扫描 `rootDir`（工作区），对 `/tmp` 完全盲视；
- Worker 的 `bash` 执行环境未将临时目录收拢到工作区内，导致 Worker 习惯写 `/tmp`，既躲过护栏进展检测，又在跨轮草稿继承（VFS attempt diff）中丢失全部中间数据。

#### 修复方案
1. **统一 `bash` 工作临时区（收拢而非放任写系统 `/tmp`）**：
   - 在 Worker 沙箱 `bash` 执行环境变量中注入 `TMPDIR=<workDir>/.work_tmp`（自动创建目录），并在沙箱提示中简明告知：所有中间数据、脚本和下载文件请直接存放在工作区 `work/` 或 `$TMPDIR`（勿写入系统 `/tmp`，以便草稿可跨轮继承且进度可被感知）。
   - VFS 交付物与最终提交审计过滤掉 `.work_tmp/`，但 `computeWorkspaceSignature` **纳入** `work/`（保留对真实数据采集落盘的进展感知，同时不污染对外交付物）。
2. **护栏软告警信息精准化（`apps/worker/src/runtime-guardrail.ts`）**：
   - `stagnation_loop_warning` 软告警触发时，明确提醒 Worker：「系统仅通过当前工作区文件变化判定推进进展；若你已抓到数据或脚本在工作区外（如 `/tmp`），请立即落盘到工作区 `work/` 或 `deliverables/`，并停止重复探测、转入整理撰写。」
   - 同时：若 `bash` 在工作区外修改了被明确输出的大块有效解析结果（或工作区已有新增文件/非空改动），不把真实解析脚本与无意义重复读混为一谈；硬熔断阈值前确保软告警确实给了 Worker 足够的有效回合响应（避免在一次 180s 命令阻塞后直接跳过纠偏窗口就被秒杀）。

---

## Part B：已拍板定稿的 v2.5 系统性演进方案

> 本节已按评审讨论最终定稿，遵循 **Agent-Native、自然激励、少硬规矩、治本不治标** 原则，与 Part A 一起统一落地。

---

### B.1 议题一：Worker 高频无视「优先 `anysearch`/`deep_read`」指令、写 `bash+curl` 循环撞 404/403

#### 实测深层诊断（为什么纯靠写 Prompt 没用？）
从 `harness_drb_v24_en50` 抽查 `#56–#61` 的高频 `bash+curl` 真实命令，发现 Worker **并不是无端违抗指令**，而是撞上了现有 `anysearch` / `deep_read` 工具链的 **4 个真实能力缺口**：
1. **结构化数据与开放 API 缺口**：Worker 需要访问 Crossref / OpenAlex / UN Comtrade / CKAN JSON API 或下载 `.xls/.xlsx/.csv` 统计表；`deep_read` 仅处理 HTML/PDF 转 Markdown，无法下载原始结构化数据文件。
2. **门户索引页的下载链接被清洗丢失**：政府统计局页面往往是目录页，内嵌 `<a href="...2024.xlsx">` 或 `.pdf` 链接；`deep_read` 转成纯正文 Markdown 后丢失或截断了原始附件链接，逼得 Worker 自己 `curl page.html && python3 re.findall(...)`。
3. **`deep_read` 单次超时偏短（~28s）**：面对慢速政府站/大 PDF 报错超时后，Worker 本能回退到 `bash + curl -m 45`。
4. **`bash` 撞 404/403 零摩擦反馈**：写 `for year in 2018..2025; do curl ...` 即使连续返回 8 个 404/403，`bash` 依然返回 `outcome="ok"`，模型感受不到阻力。

#### 推荐的系统性优雅方案：「疏堵结合、把正门修得比偏门更好用」

| 层次 | 做法 | 设计美学 / 为什么自然 |
| --- | --- | --- |
| **1. 补齐 `deep_read` 的真实最后一公里** | ① `deep_read(action="fetch")` 抓取 HTML 时，在缓存文件末尾自动附带一个紧凑段落 **`## Discovered Data & Document Links`**（提取页面上前 20 条 `.pdf/.xls/.xlsx/.csv/.zip/api` 链接及锚文本）；<br>② 新增 **`deep_read(action="download")`**（批量 1–4 个 URL），安全下载原始 `.csv/.xls/.xlsx/.json/.xml` 到工作区 `.sources/data/` 并自动返回文件大小、格式与前 15 行/顶层 schema 预览；<br>③ 放宽大 PDF/慢政府站的单次拉取超时（如 28s → 45s）。 | **从根源消除 Worker 写 `curl` 扒链接和下表格的刚需**。形成极其清晰的工具分工：`anysearch/academic_search` 找入口 → `deep_read` 统一联网取正文/PDF/数据文件/核验 URL → `bash` 专注本地 Python 数值计算与分析。 |
| **2. 在 `bash` 侧加「上下文条件式软摩擦」，而非粗暴断网或写满屏禁令** | 不禁止 `bash` 联网（保留访问小众 REST API 的逃生能力），而是在 Worker 工具封装层维护极轻量的**网络探测计数器**：仅当同一 attempt 中 `bash` 连续 ≥3 次执行网络命令（`curl/wget/urllib/requests`）且输出呈现高比例失败（HTTP `403/404/429/5xx`、`size=0`、超时）时，在该次 tool result 末尾附带 1 条即时提醒：<br>*「检测到连续通过 bash 探测外部链接且反复返回 403/404/超时；建议立刻停止猜路径，改用 `anysearch` 精准检索或 `deep_read(action="fetch"/"download"/"resolve_urls")` 获取原文与数据文件。」* | **平时零噪音、不误伤合法脚本；只在真正陷入盲扫泥潭的那一刻精准轻推一把**，远比在 System Prompt 里反复唠叨更有效。 |
| **3. 收拢工具心智描述** | 精简 `role-host` 的禁止口号，改为把上述分工直接写进 `deep_read` 与 `bash` 的 Tool Description。 | 工具定义就在模型选工具的注意力焦点上，引导自然发生。 |

---

### B.2 议题二：[P1-7] 组织自进化机制失真（`project_dream` 越权合岗、当轮合岗段-级通胀与资历倒挂、高频大整编）

#### 实测深层诊断
1. **升级通道单一导致「资历倒挂」**：在 v2.4 中，合岗吞并同事是 `rank_level + 1` 的**唯一入口**。结果 10 题全勤零返工的骨干 `虞山`、`顾微`、`唐寻` 卡死在 `1-1`，而 1 题刚现雇的新白板（`夏禾 / 纪星 / 裴度·2 / 沈知·2 / 韩序·2`）靠当晚吞并同题新白板瞬间全升 `1-2`。
2. **两层做梦边界模糊**：`project_dream` 仍开放 `manage_team_roster` 且 prompt 主动提及合岗（`team-dream.ts:434`），导致 `#59`（`project_dream`）照样发起 `3→1` 大合岗。
3. **切赛道即触发高频大整编，新人在复用数据尚未显现前就被硬拼**：切入 Science & Technology 后每题新雇 4–5 人，几乎每 1–2 题就撞上「净增 `>= 5`」阈值，夜间做梦从 `23s` 暴涨至 `120–194s`，且匆忙拼出挂着 4 份孤立技能的「缝合怪」。

#### 已定稿方案：「保留单轮即时合岗能力 + 校准 Leader/Worker 双侧思维 + 实战整段晋升 + 启用储备池」

1. **两层做梦分工与 Leader 合岗思路校准**：
   - **Layer 1 `project_dream`（保留 `manage_team_roster` 权限）**：
     - 允许 Leader 对本轮发现的可合并成员立即发起合岗，无需苦等到 `global_org_dream`；同时排除纯基础设施 `infra_lease_expired` 误触发协作摩擦。
     - **校准 Leader 合岗思路**：明确只有当多名成员实质上在扮演**同一个长期专业角色**（如单题按章节切出的同质子任务）时才合岗；若某专才方法独特但领域偏窄、近期未被复用，优先使用 `move_to_reserve` 转入储备池，严禁硬拼成四不像。
     - **校准 `role_expectation` 写法**：`role_expectation` **只描述留任者未来要演进成的单一、清晰的长期专业角色定位**，严禁把所有待退役同事的子任务/能力串成一张「同时承接 A 的 X、B 的 Y、C 的 Z」大满贯承接清单（实测表明该写法直接诱使留任 Worker 把 3 名同事的技能机械复制为 4 份平行技能拼盘）。
   - **Layer 2 `global_org_dream`（冷却窗 + 人数门槛 + 周期兜底）**：
     - 触发条件改为：**`(projects_since_last_global_dream >= 4 && net_new_core >= 5) || projects_since_last_global_dream >= 8`**（在 `team_playbooks` 维护 `projects_since_last_global_dream` 计数，每次全局整编完成后归零并刷新 `last_global_dream_core_baseline`）。

2. **「段-级」体系升级：新增实战里程碑「整段晋升」（不设合岗新人硬拦截）**：
   - **通道 A（实战里程碑整段晋升，纯确定性结算）**：
     - 专才每累计在 **`K = 3` 个不同项目**中实现干净一次通过（业务项 `accepted` 且无 `rework`/失败记录），**直接晋升 1 整段（`rank_level += 3`，即 `1-1 → 2-1`、`1-2 → 2-2` 等）**，在 `member_profiles.clean_project_tiers_awarded` 幂等记账并写入 `member_lifecycle_events`。
     - 用 `v24-en50` 实测验算：`虞山`（10 题全勤一次过）自然升至 **4 段**，`顾微 / 唐寻` 升至 **2 段**，而单题合岗仅升 1 小级（仍属 1 段），彻底且自然地终结资历倒挂。
   - **不设通道 B 硬拦截**：允许 Leader 依实际需要在本轮对刚毕业的同质新专才立即发起合岗交接。
   - **保留 v2.4 核心隔离原则**：Leader 视角始终**只见「段」不见「级」**，跨段合岗依然只允许低段并入高段。

3. **真正激活已建好的 `reserve`（储备池）四态机制**：
   - 在 `manage_team_roster` 开放 `action="move_to_reserve"`：允许 Leader 在做梦阶段将高度垂直、近期零复用且与现有骨干不搭界的常驻专才温和转入 `reserve`（不退役、技能与笔记完整保留）。
   - `# 全队能力名片` 主体聚焦 `core` 常驻专才，`reserve` 专才以极紧凑的折叠索引行附于名片末尾（列出花名 + 短 ID + 专长标签，仍可 `inspect_member_dossier` 调阅）；一旦未来项目指派该 `reserve` 专才并验收通过，宿主自动将其回流升回 `core`。

---

### B.3 议题三：[P2-8 & P2-9] 技能收敛、花名池扩容、活契约左移体检、报表与评测链路

#### 1. 技能水位回执 + Leader/Worker 合岗提示系统重构（「主动择优、果断做减法」）
- **主文件软硬水位回执**：
  - 将 `SKILL_BLOAT_DIAGNOSTIC_CHARS` 调整为 **`10,000` 字**，`SKILL_BLOAT_TRIGGER_CHARS` 调整为 **`14,000` 字**。
  - `skill_manage` 每次写入（`create`/`patch`/`rewrite`/`write_file`）在回执中附带客观账本（`current_skill_md_chars`、`active_skill_count`、`supporting_files_count`），当主文件超过 `10,000` 字时温和提示将案例/领域变体/长表下沉到 `references/<topic>.md`。
- **Worker `worker_merge_absorption` 与 `LEADER_EXPECTATION.md` 系统重构**：
  - 彻底移除「待承接交接同事清单」「承接全部经验」带来的心理包袱，改为**「择优吸收与做减法」**：
    1. 明确告知留任 Worker **没有义务保留或搬运退役同事的全部经验**，同事档案只是供参考的一手素材库——只挑选真正有助于支撑自己新角色、补齐自身短板的高价值精华；重复、单题偶发或无实质增益的内容**果断舍弃**。
    2. **主干优先、严控平行拼盘**：优先将筛选出的精华融合进自身已有主干技能（通用骨架入 `SKILL.md`，细分案例/范式入 `references/`），严禁机械把每位退役同事的技能逐个 `create` 成平行副本；仅当某段经验确实代表完全正交且长期复用的新维度时才审慎新建技能。
    3. 保持「严禁凭空自创」底线（所留内容必须严格源自自己与同事的真实已有资产）。

#### 2. 中文花名池扩容——彻底消除 `周澈` / `周澈·2` 同屏撞名
- 在 `packages/db/src/member-names.ts` 中：
  - 将 `WORKER_DISPLAY_NAMES` 从 **24 个**扩充至 **120+ 个**风格统一、互不混淆的双字自然中文名（`LEADER_DISPLAY_NAMES` 扩至 24+ 个）；
  - 兜底生成器改为从独立的「姓氏池 × 名字池」确定性无碰撞组合生成自然中文双字名（可支撑 1,000+ 不重名成员），彻底淘汰 `·2` / `·3` 数字后缀。

#### 3. 活契约 `verify_command` 口径修正与 `submit_deliverable` 轻量静态体检
- **报表口径纠偏**：在 `scripts/bench/drb-zh.ts` 中将「共享契约引用（`contract_refs`）」与「可执行自检命令（`verify_command`）」拆开统计展示；将新版 `member_merge_groups` 列名由旧「`归并×N`」更正为「`合岗×N`」。
- **零配置内置左移体检（`submit_deliverable`）**：
  - `deep_read(action="resolve_urls")` 将探测结果（含 HTTP `403/404` 失效 URL）轻量记录至工作区 `.sources/url-check-ledger.json`；
  - `submit_deliverable` 校验提交文件时自动检查：① 空文件；② 明显未替换占位符（`[TBD]` / `TODO:` / `FIXME:`）；③ 正文中原样引用了已确认 `403/404` 失效的 URL（若不在明确标明的失效/排除说明段内）。**首次命中拦截一次并列出具体问题供 Worker 修正**；若二次提交已说明或已修正则放行，绝不造成死锁。

#### 4. 交付耗时自然回落、外围评测与续跑数据卫生
- **坚持 v2.3 铁律**：绝不向模型注入速度/耗时压力。
- **宿主机防休眠**：在 `scripts/bench/drb-zh.ts` / macOS runner 启动路径默认启用 `caffeinate -dims`（随子进程自动退出）。
- **官方评测脚本健壮性**：为 `eval-milestone.py` / 评测封装增加本地代理端口可达性探测、清晰告警与指数退避重试。
- **续跑前数据卫生（`harness_drb_v24_en50`）**：回滚 `#60` 因休眠断租误诊写入 Team Playbook 的第 6 条，并清理 DRB-61 未完结脏状态，确保后续从 `#61` 干净续跑。

---

## 三、实施与验收检查清单

- [x] **Migration 018**：`member_profiles.clean_project_tiers_awarded` + `team_playbooks.projects_since_last_global_dream` + 扩展 `team_dream_ledger.action` 支持 `member_moved_to_reserve` / `member_promoted_to_core`
- [x] **P0-1 / P0-2 / P0-3 / P1-4 / P1-5**：Harness 核心状态机、派单幂等、租约隔离、失败遥测与评审降级授权全量修复 + 单测
- [x] **P1-6 + B.1**：`deep_read`（45s 超时 + HTML 下载链接发现 + `download` 原始数据直存 + URL 核验账本）+ `bash`（`TMPDIR` 收拢 + 连续 403/404 条件软摩擦）+ `runtime-guardrail` 提示优化 + 单测
- [x] **B.2 + B.3**：花名池 120+ 扩容、实战满 3 题整段晋升、`global_org_dream` 冷却窗、`move_to_reserve` 与自动回流 `core`、技能水位 `10K/14K` 与回执账本、Leader/Worker 合岗双侧 Prompt 重构、`submit_deliverable` 静态体检 + 单测
- [x] **外围与数据卫生**：`drb-zh.ts` 报表口径修正与 macOS `caffeinate`、评测脚本重试与代理探测、`harness_drb_v24_en50` Playbook #6 回滚与 DRB-61 清理
- [x] **全量验证**：`npm run typecheck` + `npm run build` + `npm test` 全部通过
