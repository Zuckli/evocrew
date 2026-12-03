# 作业提交、观测与停止（WBS-4.5）

本文描述 `CommandJobAdapter`（`packages/adapters/src/command-jobs.ts`）与 `JobReconciler`
（`apps/harness/src/job-reconciler.ts`）的真实作业状态机、命令契约、`unknown` 判定、租约关联与
`job_stale` 行为。默认后端是 fixture；只有显式配置 `JOB_RUNNER` 与四个命令模板后才走外部命令。

> 未验证范围：仓库附带 Slurm 适配器（`packages/adapters/src/slurm.ts`）与可跑的假集群，但**没有在
> 真实集群上验证过**提交、查询、停止、checkpoint 与租约权威；Kubernetes / Docker 仍没有包装程序。
> 下文平台映射是「接口契约 + 假集群验证」，不是真实集群集成。未对接真实集群时一律视为未验证。

## 1. 状态机

```
                    ┌──────────────────────────────────────────────┐
                    │  submit(request_key)                          │
                    │  1) 查本地 job 账本（request_key）            │
                    └──────────────┬───────────────────────────────┘
             已有同键同参          │ 已有同键异参            无记录
        ┌───────────────────────┐ │ ┌──────────────────┐  ┌──────────────────────────┐
        │ 复用 external_job_id  │ │ │job_key_payload_  │  │ 先落 unknown 保留记录     │
        │ 不再调用外部 submit   │ │ │conflict（拒绝）  │  │ 再调用外部 submit 命令    │
        └───────────────────────┘ │ └──────────────────┘  └────────────┬─────────────┘
                                  │                                    │
                                  │                    退出码 0 + 合法 JSON
                                  │                                    ▼
                                  │                    queued / running / succeeded /
                                  │                    failed / stopped（以外部为准）
                                  │
                                  │          超时 / 非 0 / 非法 JSON / 超长输出 / 状态 unknown
                                  │                                    ▼
                                  └────────────────────────────►  unknown
                                                       （记录保留，禁止重提）

observe（status，唯一可把 unknown 变成确定状态的动作）
  queued/running/succeeded/failed/stopped/unknown ──► 同名字段 + observed_at
  status 失败 ──► unknown（不推断 succeeded/failed）

stop(request_key)
  账本中已是终态 ──► 不再调用外部 stop，直接 status 复核
  否则调用 stop 命令；只接受 {"ok":true} 作为「已受理」，不当作「已停止」
       └─ 随后独立 status：
            终态 ──► stopped / succeeded / failed（stop 确认）
            非终态或 status 失败 ──► stop_unconfirmed（不释放租约）

release(lease)
  status 必须同时给出「作业终态」且「lease_state=invalid」；否则 release_not_confirmed。
  unknown 一律不能释放租约。
```

终态是单调的：适配器不会把 `succeeded/failed/stopped` 观测改写成其他状态；若后续读取与已记录
终态冲突（或 `external_job_id` 变化），该次观测降级为 `unknown`，保留旧 ID，等待人工核对。

## 2. 命令契约

四个模板（`JOB_SUBMIT_CMD`、`JOB_STATUS_CMD`、`JOB_STOP_CMD`、`JOB_CHECKPOINT_CMD`）都以
`/bin/sh -c`（`local`）或 SSH（`ssh`）执行。占位符只能是独立的、未加引号的白名单参数：
`{payload_json}`、`{job_id}`、`{request_key}`、`{spec_digest}`、`{lease_id}`、`{tenant}`。
模板中禁止换行、反引号、`$()` 和 heredoc；占位符值由适配器做 shell 转义。

`payload_json` 是一次调用的完整输入，至少包含 `tenant`、`requestKey`、`specDigest`、`leaseId`、
`payload`（工作项用户参数）。`job_id` 在 submit 时为空串；status/stop/checkpoints 时是已记录的
外部 ID；未知 ID 时为空串，包装程序必须能用 `request_key` 查找。

### submit

- 输入：`{payload_json}`（`job_id` 未定）。
- 成功：退出码 0，stdout 恰好一份 JSON：
  `{"job_id":"job-123","request_key":"<原请求键>","lease_id":"<原租约>","state":"queued|running|succeeded|failed|stopped|unknown","lease_state":"valid|invalid|unknown"}`
- `request_key` 与 `lease_id` 必须回显调用值；`state` 为 `queued`/`running` 时 `lease_state` 必须是 `valid`。
- stdout 不得混入日志；stderr 被丢弃且计入输出上限。

### status

- 输入：`{payload_json}` + `{job_id}`（可能为空串）。
- 成功：与 submit 相同的 JSON 结构。找不到作业或无法证明时必须返回 `state:"unknown"`，
  **不要**返回 `failed` 来打断候选；负查询不重提 submit。
- 同一 `request_key` 的观测结果必须稳定指向同一个 `job_id`。

### stop

- 输入：`{payload_json}` + `{job_id}`。
- 成功：退出码 0 且 stdout `{"ok":true}`，仅表示「受理了停止请求」。
- 停止是否生效只能由随后的 status 证明；`ok:true` 不足以进入 `stopped`。

### checkpoints

- 输入：`{payload_json}` + `{job_id}`。
- 成功：退出码 0 且 `{"checkpoints":[{"id":"ckpt-1","path":"/path/to/ckpt","step":100}]}`；
  `step` 可省略。最多 1000 条，字段非法或无法读取时为 unknown（只读操作，不触发重提）。

### 退出码与输出语义

| 情况 | 判定 |
| --- | --- |
| 退出码 0 且 stdout 是合法 JSON | 以 JSON 中的 `state` 为准 |
| 退出码非 0 | `unknown`（外部可能已经执行，不能当失败） |
| 超时（`JOB_TIMEOUT_MS`，默认 30000，上限 120000） | `unknown`，子进程组被 SIGKILL |
| 进程启动失败 / 被信号中断 | `unknown` |
| stdout+stderr 超过 `JOB_MAX_OUTPUT_BYTES`（默认 65536） | `unknown` |
| JSON 缺字段、回显的 `request_key`/`lease_id` 不符、ID 非法 | `unknown` |
| `JOB_DRY_RUN=1` | 只打印脱敏命令，返回 `unknown` |

`unknown` 的语义是「不知道外部发生了什么」，不是「失败」，也不是「可以重试」。账本在调用外部
命令**之前**就写入 `unknown` 保留记录，所以进程崩溃或掉响应后重启只会复用该记录，不会再次
submit。

## 3. request_key 幂等

- `request_key` 来自 Gateway 的 `effect_id`（`job_handles.request_key`），整个作业生命周期固定；
  停止使用独立的 effect 键，但停止标记按 `external_job_id` 关联，跨键也只发一次 stop。
- 适配器持久账本按 `(tenant,request_key)` 保存输入摘要；同键同参复用 `external_job_id`，
  同键异参抛 `job_key_payload_conflict`。
- 这是**本地持久账本**的幂等，不等同于外部平台的原子去重。包装程序仍必须用稳定标签/键查找
  已提交作业；平台侧是否原子、保留期多长属于 `unknownCapabilities`，未验证。
- 负查询（status 找不到）不会创建新的 `request_key`，也不会重新 submit。

## 4. 租约关联

Gateway 在外部 I/O 前写入 `job_handles`：`lease_ref` = 提交参数里的 `lease_id`，
`origin_attempt` = 持有该动作的 attempt；`desired_state`/`observed_state` 与
`reconciliation_state` 分开记录，`data.lease_state` 保存最近一次观测到的租约状态。

释放顺序固定为：作业终态（`succeeded`/`failed`/`stopped`）**且** `lease_state=invalid`。
`unknown`、`valid`、参数不匹配或缺少状态命令证明都返回 `release_not_confirmed`，租约保持占用。
`job_reconciler` 写回的 `job_stale` 事件携带 `lease_ref` 与 `origin_attempt`，便于从事件反查
是哪个租约/attempt 卡在 unknown。

## 5. Reconciler 与 job_stale

`JobReconciler.observeRunning()` 的选取条件是
`observed_state IN ('queued','running','unknown') OR data->>'lease_state' IS DISTINCT FROM 'invalid'`。
对每条 handle：

1. 调用 `observe`（内部一定先执行 status），成功则写 `observed_state`、`observed_at`、
   `data.source_revision`、`data.lease_state`；终态变化写入 `JobStateObserved` mailbox/event。
2. 首次进入 `unknown` 时在 `data.unknown_since` 记录时间；恢复确定状态时清除。
   `stop_unconfirmed` 也会写入 `data`，此类 handle 标记为 `quarantined`。
3. adapter 抛错或返回 `null`（status 超时/非法输出）时保持 unknown，并保留 `unknown_since`。
4. 当 `now - unknown_since >= stale` 时写入一次 `job_stale` 事件与 mailbox（`source=job-watcher`），
   同一段 unknown 只发一次；**不会自动调用 stop，也不会释放租约**。

`stale` 默认 10 分钟，可用 `JOB_UNKNOWN_STALE_MINUTES` 调整（0 表示下一次 tick 立即判定，
主要用于测试；上限 7 天）。事件载荷：

```json
{
  "job_id": "...", "project_id": "...", "external_job_id": "...",
  "lease_ref": "...", "origin_attempt": "...",
  "observed_state": "unknown", "unknown_since": "2024-01-01T00:00:00.000Z",
  "stale_after_ms": 600000
}
```

人工处置：先确认外部作业是否真的存在/在跑，需要停止时走 `stop_job`（不能被 stale 事件替代），
确认终态且租约 invalid 后再 `release_lease`。

## 6. Slurm 适配（`sbatch` / `sacct` / `scancel`）

`SlurmJobAdapter`（`packages/adapters/src/slurm.ts`）把集群 CLI 接到同一套 `JobObservation`
状态机上。命令以 **argv 数组**执行，本地模式从不经过 `/bin/sh -c`，SSH 模式也只把已经过白名单校验的
参数逐个 shell 转义，因此没有模板拼接面。默认后端仍是 fixture，只有显式构造 `SlurmJobAdapter`
才会调用集群。

### 6.1 命令契约

| 操作 | 命令 | 说明 |
| --- | --- | --- |
| submit | `sbatch --parsable --job-name=<name> --output=<dir>/slurm-%j.log --error=<dir>/slurm-%j.err <script>` | stdout 首行是 `<jobid>`（允许 `;<cluster>` 后缀）；非 0 退出或 ID 不是纯数字 → `unknown`，不重提 |
| status | `sacct -j <id> --format=JobID,State,ExitCode --noheader --parsable2` | 每行 `jobid\|state\|exitcode`；优先纯数字 JobID 行，忽略 `.batch` / `.extern` 步骤行 |
| stop | `scancel <id>` | 退出码 0 只代表「已受理」，必须再由 `sacct` 读到终态才算 `stopped` |
| checkpoints | 读 `<dir>/checkpoint-*.json` | `<dir>` 即 submit 时 `--output` 所在目录 |

`<dir>` = `$SLURM_OUTPUT_ROOT/<job_name>-<12 位请求摘要>`，因此 checkpoint 枚举不依赖 `sacct`，
也不需要额外的远端命令。submit 前适配器会本地 `mkdir -p` 该目录（Slurm 不会自动创建 `--output`
的父目录）。`<name>` 默认是 `job-<request_key 归一化>`，可用 `payload.jobName` 覆盖。

### 6.2 状态映射

| sacct State | harness State |
| --- | --- |
| `PENDING`、`CONFIGURING`、`REQUEUED` | `queued` |
| `RUNNING`、`COMPLETING`、`SUSPENDED`、`RESIZING`、`STAGE_OUT` | `running` |
| `COMPLETED` | `succeeded` |
| `FAILED`、`CANCELLED`、`TIMEOUT`、`NODE_FAIL`、`OUT_OF_MEMORY`、`PREEMPTED`、`BOOT_FAIL`、`DEADLINE`、`REVOKED` | `failed` |
| `UNKNOWN`、空输出、无法识别的 state | `unknown` |

- `CANCELLED by 1000`、`COMPLETED+` 这类后缀先归一化再查表；未识别的 state 一律 `unknown`（不猜测）。
- `stop` 确认时把 `CANCELLED` 记为 `stopped`（scancel 的预期结果）；其它终态保持原样。
- 终态单调：已记录的终态不会被改写成另一个终态；重读得到非终态则降级为 `unknown`（保留旧 ID）。
- `lease_state` 由状态派生：终态 → `invalid`，`queued` / `running` → `valid`，`unknown` → `unknown`。
  这是本地派生值，不是 Slurm 的资源权威证明（见 6.7）。

### 6.3 命令注入防护

所有外部输入在写账本和 spawn **之前**校验，违规抛 `DomainError`，因此不会执行任何命令：

- job 名：`^[A-Za-z0-9_.-]{1,64}$`，拒绝 `;`、空格、`$()`、反引号等（`job_name_invalid`）。
- 脚本路径：必须是绝对路径，字符集限 `[A-Za-z0-9._@+=/-]`（拒绝 `;|&<>$` 反引号引号括号通配符
  与空白）；`resolve` 后必须在 `SLURM_SCRIPT_ROOT` 内，`realpath` 后再校验一次以阻止符号链接逃逸，
  且必须是常规文件（`job_script_invalid` / `job_script_outside_root` / `job_script_unreadable`）。
- `tenant` / `requestKey` / `leaseId` / 外部 job id：`^[a-zA-Z0-9][a-zA-Z0-9_.:@-]{0,299}$`
  （`job_identifier_invalid`）。
- 本地模式不走 shell，参数即 argv；SSH 模式对每个参数单独转义，白名单之外的字符到不了命令。
- `SLURM_ENV_PASSTHROUGH`（逗号分隔）只透传显式列出的变量名，子进程环境默认只有 `PATH` / `LANG`。

### 6.4 配置

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `SLURM_RUNNER` | 必填 | `local` 或 `ssh` |
| `SLURM_SCRIPT_ROOT` | 必填 | 绝对路径；作业脚本必须在此根目录内 |
| `SLURM_OUTPUT_ROOT` | 必填 | 绝对路径；`--output` 日志与 `checkpoint-*.json` 的根 |
| `SLURM_BIN_DIR` | 空 | `sbatch` / `sacct` / `scancel` 所在目录，空则用 `PATH` |
| `SLURM_TIMEOUT_MS` | `30000` | 单条命令超时，上限 120000 |
| `SLURM_MAX_OUTPUT_BYTES` | `65536` | stdout+stderr 上限，超限即 `unknown` |
| `SLURM_STOP_POLL_ATTEMPTS` | `3` | scancel 之后最多独立 `sacct` 轮询次数（1–10） |
| `SLURM_STOP_POLL_DELAY_MS` | `1000` | 轮询间隔（上限 60000） |
| `SLURM_ENV_PASSTHROUGH` | 空 | 透传给子进程的变量名列表（如 `SLURM_CONF`） |
| `SLURM_DRY_RUN` | 空 | `1` 时只打印 argv，不执行，观测保持 `unknown` |
| `SLURM_SSH_HOST/USER/PORT/KEY_PATH` | — | `ssh` 模式必填（端口默认 22，密钥需绝对路径） |

### 6.5 假集群（无集群机器的契约验证）

`scripts/fake-slurm/{sbatch,sacct,scancel}` 用文件模拟队列，让 CI 在没有 Slurm 的机器上跑通
「提交 → 观测 → 停止」全链路。每个脚本都会把自己的调用追加到 `$FAKE_SLURM_DIR/calls.log`，
注入防护测试正是靠这个文件断言「零调用」。

| 变量 | 作用 |
| --- | --- |
| `FAKE_SLURM_DIR` | 必填；作业状态、计数器与 `calls.log` 都在这里 |
| `FAKE_SLURM_STEPS` | 默认 `PENDING,RUNNING,COMPLETED`；每次 `sacct` 前进一格，停在最后一格 |
| `FAKE_SLURM_INITIAL` | 初始状态（默认 `PENDING`） |
| `FAKE_SLURM_IGNORE_CANCEL` | `1` 时 `scancel` 被忽略，用于构造 `stop_unconfirmed` |

注入失败：把最后一格换成 `FAILED` / `TIMEOUT` / `OUT_OF_MEMORY`（如 `FAKE_SLURM_STEPS=PENDING,FAILED`）。
状态机落在 `$FAKE_SLURM_DIR/<id>.state`，元数据在 `<id>.meta`，进度计数在 `<id>.polls`，取消标记在
`<id>.cancelled`。`scripts/fake-slurm` 目录可以直接作为 `SLURM_BIN_DIR` 使用。

### 6.6 真实集群冒烟（`npm run smoke:slurm`）

`scripts/smoke-slurm.ts` 提交一个 `sleep 5` 作业，轮询到终态后打印真实回执：

- 缺 `SLURM_SSH_HOST` 且本机没有 `sbatch`（或 SSH 配置不全）时打印
  `{"status":"unverified",...}` 并 **exit 2**；这是 CI 与普通开发机的预期结果，绝不报成功。
- 有配置时 exit 0（`verified`）/ exit 1（作业终态不是 `succeeded`）/ exit 2（`unverified`，
  含提交未确认、终态未观测、适配器异常）；未观测到终态时会先 `stop` 清理再返回 `unverified`。
- 可用 `SLURM_SMOKE_TIMEOUT_MS`（默认 120000）、`SLURM_SMOKE_INTERVAL_MS`（默认 3000）、
  `SLURM_SMOKE_LEDGER` 调整。
- SSH 模式假定 `SLURM_SCRIPT_ROOT` 是本机与集群共享的挂载（脚本写在本地、集群要能读到）；
  否则需要提前把脚本放到共享目录。

### 6.7 已知限制

- **`sacct` 结算延迟**：刚提交的作业可能短时间内查不到任何行 → 该次观测为 `unknown`；`stop` 后的
  终态也可能晚于 `scancel` 返回。适配器用 `SLURM_STOP_POLL_ATTEMPTS × SLURM_STOP_POLL_DELAY_MS`
  轮询，超时仍不能证明时记 `stop_unconfirmed`，不释放租约、不重发 `scancel`。
- **`--parsable2` 版本差异**：`--parsable2` 需要 Slurm 20.02+；老版本 `sacct` 会因未知参数非 0 退出，
  表现为 `unknown`（不会误判为终态）。`sbatch --parsable` 同理。可用 `SLURM_DRY_RUN=1` 或
  `sbatch --version` 先核对版本。
- **ExitCode 不参与判定**：`ExitCode` 只解析不映射，`COMPLETED` 但 `ExitCode=1:0` 仍记为 `succeeded`；
  需要业务成功与否时请读作业输出 / checkpoint，或扩展映射。
- **`%j` 展开**：`--output` / `--error` 依赖 Slurm 的 `%j` 占位符；若集群配置禁止，日志会落到字面量
  文件名；checkpoint 目录不受影响（按目录而不是日志文件名推导）。
- **重放去重只是本地账本**：`sbatch` 本身不幂等，集群侧原子去重 / 保留期仍在 `unknownCapabilities`
  （`remote_idempotency`、`resource_lease_authority`、`sacct_settlement_delay`）。
- 未覆盖：数组 / 异构作业、`--dependency`、QOS / 账户校验、记账保留期与 `sacct` 权限、多集群、
  并发停止与网络分区。
- **未对接真实集群时视为未验证**：`npm run smoke:slurm` 返回 `unverified`（exit 2）就说明这一套只在
  假集群上验证过，不能当作真实集成证据。

## 7. 接入真实后端还缺什么

已实现且可测的只是**命令契约 + 本地状态机**；以下都未验证：

- Slurm 适配器与假集群已就位（见第 6 节），但 `sbatch`/`sacct`/`scancel` 没有在真实集群跑过；
  Kubernetes / Docker 仍没有包装程序，Job/Pod 状态映射未实现。
- 外部平台的请求键原子去重、参数冲突检测、请求键保留期与 tombstone 未验证；本地账本重启后
  不重提，但不能阻止外部系统自身的重复接受。
- 资源租约是单机操作者声明（`JOB_TRUST_LOCAL_LEASE_ATTESTATION=1` + `JOB_ALLOWED_LEASE_IDS`），
  不是平台权威租约；`lease_state=invalid` 来自状态命令，未与真实资源系统对照。
- 多进程/多租户并发、SSH 主机密钥与网络分区、平台限流与部分失败均未覆盖。
- checkpoint 只读枚举未与真实存储/资产校验链路联调。

在完成上述验证前，真实后端接入应视为**未验证**，只用于有权限的测试作业。