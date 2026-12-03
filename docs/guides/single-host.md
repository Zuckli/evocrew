# 单机多进程编排（PI-SINGLEHOST）

部署形态：**一台主机 + 一个 Postgres + 多个普通 OS 进程**——1 个 API、N 个 harness 控制进程、M 个 worker 进程。不需要 K8s，不需要多 Pod，也不需要跨节点网络。

```
browser ──> API (4100) ──> harness-1 (4200) ─┐
                        └> harness-2 (4201) ─┤
worker-1 (4300) ──> harness-1                ├──> Postgres（唯一仲裁者）
worker-2 (4301) ──> harness-1                ┘
```

harness 进程之间**没有主从关系**，谁都可以抢同一条 outbox、同一个 Leader 车道、同一个 ready 工作项。安全性不来自进程数量，而来自数据库：`docs/operations/multipod.md` 里的 5 条不变量（outbox 单次消费、Leader 车道唯一、部署级并发预算、同一工作项不重复派发、租约回收/对账幂等）在“多进程”下与“多 Pod”下完全一样成立。

## 1. 为什么单机多进程就够了

瓶颈不在 harness 进程数：

- 一次任务的时间花在**模型调用**（`ModelQueue` 里有并发上限）和**外部作业**（Slurm/PM/工具后端）上，不花在 harness 的 SQL 上；
- harness 的单次控制循环是几十毫秒级的数据库读写，一个进程就能在 `MAX_ACTIVE_ATTEMPTS` 配置内喂满；
- 真正需要横向扩的是 **worker**（每个 worker 一次只跑一个租约）和**外部作业后端**，不是控制平面。

所以推荐做法是：**1 个 API + 2 个 harness（滚动/容错，不用于扩吞吐）+ 按需的 worker**。4 核 16G 起步足够 1 API + 2 harness + 2 worker；再往上加先加 worker，测到 Postgres 或模型配额成为瓶颈再说。

## 2. 启动

```bash
npm run stack                                  # 1 API + 1 harness + 1 worker
npm run stack -- --harness 2 --workers 2       # 1 API + 2 harness + 2 worker（推荐起点）
npm run stack -- --harness 2 --workers 2 --db postgres://postgres@127.0.0.1:55491/harness_dev
npm run stack -- --no-api --harness 2          # 只跑控制面（API 已在别处）
```

参数：

| 参数 | 默认 | 含义 |
| --- | --- | --- |
| `--harness <n>` | 1 | harness 进程数（1..16） |
| `--workers <m>` | 1 | worker 进程数（1..16） |
| `--api` / `--no-api` | `--api` | 是否启动 API |
| `--db <url>` | `$DATABASE_URL`，否则 `…55491/harness_dev` | 共用的 Postgres |
| `--data-dir <dir>` | `$DATA_DIR`，否则 `.data/stack` | 夹具/对象/工作区/日志根目录 |
| `--api-port` | 4100 | API 端口 |
| `--harness-port` | 4200 | harness 基数，第 i 个用 `基数+i-1` |
| `--worker-port` | 4300 | worker 基数，第 i 个用 `基数+i-1` |

`DB_SCHEMA`、`MAX_ACTIVE_ATTEMPTS`、`ADAPTER_MODE`、`PI_ENGINE`、`PI_MODEL_*` 等环境变量原样传给每个子进程。进程内的默认值：

- `DEMO_MODE=true`：本地夹具模式。harness 用 `ADAPTER_MODE=fixture` + `PM_ADAPTER=fixture`，worker 用 `PI_ENGINE=fixture`，API 用 `demo-user-token`；首个 harness 负责建库/迁移（`AUTO_MIGRATE=true`），其余 `AUTO_MIGRATE=false` 只等迁移完成。连真实后端时自行设置这些变量，并确保 schema 已迁移（`npm run db:migrate`）。
- 栈自己生成 `INTERNAL_TOKENS`（租户 `demo`）：API 令牌、scheduler 令牌、每个 worker 一个 `stack-worker-token-<i>`。**worker 的服务身份 id 必须等于 `WORKER_ID`**，否则租约归属校验会失败——栈保证 `worker-<i>` 两侧一致。
- `PI_WORKSPACE_ROOT=<data-dir>/pi-workspaces/<worker-id>`：每个 worker 独立工作区，互不踩踏。

启动顺序是固定的：**DB 探测 → API → harness（逐个等 `/ready`）→ worker（逐个等 `/ready`）→ 打印进程表**。API 的 `/ready` 依赖 harness，所以 API 先起、harness 就绪后再等 API 就绪。

输出示例（`npm run check:stack` 里的真实一张表）：

```
role     name       port   pid    status
api      api        4100   30207  ready
harness  harness-1  4200   30208  ready
harness  harness-2  4201   30229  ready
worker   worker-1   4300   30233  ready
worker   worker-2   4301   30236  ready
```

UI：`apps/web/dist` 存在时 API 直接托管前端（`SERVE_WEB=true`），浏览器打开 `http://127.0.0.1:4100/` 即可；前端热更新开发时另跑 `npm run dev:web`（Vite 默认 5173，`/v1` 代理到 4100，可用 `--port 3000` 固定端口）。

## 3. 端口 / 目录分配

| 角色 | 进程名 | 端口 | 关键环境变量 | 落盘 |
| --- | --- | --- | --- | --- |
| API | `api` | `--api-port` | `HARNESS_CONNECTIONS`、`AUTH_TOKENS`、`SERVE_WEB` | 无（状态在 Postgres） |
| harness | `harness-1..n` | `--harness-port + i-1` | `POD_NAME=harness-i`、`DATABASE_URL`、`DB_SCHEMA`、`DATA_DIR`、`INTERNAL_TOKENS` | `<data-dir>/fixture-*.json`、`<data-dir>/objects/` |
| worker | `worker-1..m` | `--worker-port + i-1` | `WORKER_ID=worker-i`、`WORKER_TOKEN`、`HARNESS_URL`、`PI_WORKSPACE_ROOT` | `<data-dir>/pi-workspaces/<worker-id>/` |

另有 `<data-dir>/logs/<name>.log`（每个进程一份）和 `<data-dir>/stack.json`（监督进程写的实时状态：pid/端口/role/ready/退出码）。`stack.json` 是给脚本和运维看的，不是业务状态。

**唯一的事实来源是 Postgres（加 `DB_SCHEMA`）**。数据目录里只有夹具、对象存储、Pi 工作区、日志；删掉它不会丢业务状态，但夹具模式下的 PM/工具“外部系统”会重置。

## 4. 与多 Pod 的区别

| | 单机多进程 | 多 Pod |
| --- | --- | --- |
| 编排 | `scripts/stack.mjs` | K8s Deployment / StatefulSet |
| 网络 | 环回地址，无跨节点 | Service / DNS / 网络策略 |
| 身份 | `POD_NAME` 环境变量 | Pod 名/`HOSTNAME` |
| 迁移 | harness-1 建库，其余等待 | initContainer / Job |
| 安全语义 | **相同**：数据库仲裁，进程不承担任何唯一性职责 | 相同 |

也就是说：本文件验证的东西（fencing、租约、幂等、并发预算）在多 Pod 下不需要重写；需要补的只是编排与探活（`/ready`）本身。

## 5. 自检

```bash
npm run check:stack        # 约 40 秒，2 harness × 2 worker
```

它只接受 `/harness_test` 库（数据库名保护），每次新建 `stack_<uuid>` 临时 schema 并在结束时 drop，不碰任何真实部署。流程：

1. 用 `check:multipod` 的 `MULTIPOD_ROLE=seed` 播种同一套负载（2 个项目、各 3 个带 action 的 ready 工作项、策略、排队命令），播种进栈要用的夹具目录和 **`demo` 租户**（worker 绑定的租户）；
2. 起真实栈（`--harness 2 --workers 2`），等 5 个进程全部 `/ready`；
3. 每 50ms 采样 `attempts WHERE writable` 的峰值；
4. 停栈（SIGTERM，反向），只查数据库；
5. 断言并打印：

```
harness_processes=2 worker_processes=2 supervisor_exit=0
max_concurrent_attempts=2 max_active_attempts=2 samples=385
double_activation=0 epoch_reuse=0
assign_commands=6 unique_workitems=6 attempts=7
outbox_done=46 outbox_dead=0
worker_lease_owners=worker-1:6,worker-2:1
api_ready=true ui_http_status=200 graceful_child_exits=true
OK single-host invariants hold
```

失败条件（exit 1）：进程数不是 2/2、峰值超过 `MAX_ACTIVE_ATTEMPTS`、峰值从未达到 1（说明栈根本没干活，不能用“全 0”冒充通过）、双激活或 epoch 复用、同一工作项出现重复派发命令、outbox 死信、监督进程非 0 退出。

`max_concurrent_attempts` 是**部署级**预算，不随 harness 进程数放大：`MAX_ACTIVE_ATTEMPTS=2` 表示这台机器上最多 2 个活跃 attempt，与“1 个 harness 还是 2 个 harness”无关。

## 6. 故障处理

**设计选择：不自动重启。** 任一子进程自行退出（崩溃、被外部 kill），监督进程会打印它最后 20 行输出、记录退出码、停止其余进程并以非 0 退出。理由是静默重启会把“一直崩、一直重启”伪装成健康。

处理方式：

1. **看 `stack.json` + `logs/<name>.log`** 确认是哪个角色、哪一行；`stack.json` 的文件名固定，重启后覆盖。
2. **重启整个栈**是最省事的做法：harness/worker 都是无状态副本，状态在 Postgres；重启只会让新进程重新抢 outbox/租约，已有不变量保证不重复消费、不重复派发。
3. 需要**只重启一个角色**时，用手工命令（端口、身份、数据目录与原来一致）：

```bash
# harness-2
DB_SCHEMA=harness DEMO_MODE=true ADAPTER_MODE=fixture AUTO_MIGRATE=false \
DATA_DIR=.data/stack POD_NAME=harness-2 PORT=4201 \
DATABASE_URL=postgres://postgres@127.0.0.1:55491/harness_dev \
INTERNAL_TOKENS='{"fixture-api-token":{"kind":"api","tenant":"demo","id":"api"},"stack-worker-token-1":{"kind":"worker","tenant":"demo","id":"worker-1"}}' \
node --import tsx apps/harness/src/main.ts

# worker-2
DEMO_MODE=true PI_ENGINE=fixture WORKER_ID=worker-2 WORKER_TOKEN=stack-worker-token-2 \
HARNESS_URL=http://127.0.0.1:4200 PORT=4301 \
PI_WORKSPACE_ROOT=.data/stack/pi-workspaces/worker-2 \
node --import tsx apps/worker/src/main.ts
```

注意事项：

- 崩溃在进程内留下的租约**不会**阻塞系统：租约到期后由任意存活 harness 的 `tickExpiredLeases` 回收，工作项重新可派发（`docs/operations/multipod.md` 不变量 5）。
- 外部作业（Slurm 等）在崩溃后处于 `unknown` 时**禁止重提**，由 `JobReconciler` 先查后判；这是作业后端语义，与进程编排无关。
- 夹具后端（`FilePmFixture`/`FileToolFixture`）是**单写者锁**：多 harness 共用一个 `DATA_DIR` 时，偶发 `fixture_state_locked` 会被控制循环吞掉并在下个 tick 重试；这是本地夹具的已知边界，真实 PM 不受影响。堆栈日志里出现少量该提示属预期。

## 7. 常用组合

```bash
# 最小：单进程三件套（等价于 npm run demo 的形态，但走通用监督器）
npm run stack

# 推荐：2 harness × 2 worker，验证并发预算不放大
npm run stack -- --harness 2 --workers 2

# 只扩 worker（4 个执行进程，控制面保持 2 个）
npm run stack -- --harness 2 --workers 4

# 端口/数据目录都错开，与已有开发栈并存
npm run stack -- --harness 2 --workers 2 --api-port 4120 --harness-port 4220 --worker-port 4320 --data-dir .data/stack-b

# 只跑控制面，UI/API 已在别处
npm run stack -- --no-api --harness 2
```

## 8. 已验证 / 未验证

已验证（`npm run check:stack`）：2 harness + 2 worker + 1 API 的真实进程栈，数据库采样的峰值并发 = 2（等于 `MAX_ACTIVE_ATTEMPTS`），`double_activation=0`、`epoch_reuse=0`，6 个 ready 工作项各产生 1 条派发命令，两个 worker 都真实拿到并结算过租约，整个栈 SIGTERM 后全部退出码 0。

未验证：跨主机多进程（无共享内存，但已超出本轮范围）、K8s 编排、真实模型/真实 Slurm 下的进程数调优。Slurm 保持“契约就绪、由用户在自有机器联调”的状态（`npm run smoke:slurm` 无 `SLURM_SSH_HOST` 时 exit 2 unverified）。