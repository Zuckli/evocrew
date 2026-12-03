# 迁移、回滚与恢复

数据库与 Plane 分开迁移。下列命令只用于本项目的专用数据库，不触碰已有 Plane 数据库。

```sh
DATABASE_URL=postgres://postgres@127.0.0.1:55491/harness_dev npm run db:migrate -- up
```

迁移在事务中持有 schema 级 advisory lock；重复 up 不重建表。`schema_migrations` 保存当前版本。运行时相邻版本必须先扩展再切换消费者；删除字段前等待旧 Worker/Pod 全部退出。Pi JSONL/snapshot 的版本与数据库迁移单独管理，保留原字节。

## 目录发现与部分回滚（008 起）

迁移文件只放在 `packages/db/migrations/`，命名 `NNN_up.sql` / `NNN_down.sql`（三位数字，从 001 连续）。运行时扫描目录而非硬编码序列：

- 版本必须从 1 连续，否则报 `migration_version_gap`；`_up.sql` 缺配对 `_down.sql` 报 `migration_pair_missing`；空目录报 `no_migrations_discovered`。
- 库内版本高于代码支持的最新版本时拒绝启动（`database_schema_newer_than_runtime`），防止旧二进制误用新 schema。
- `npm run db:migrate -- up [target]` / `down [target]` 支持部分前滚或部分回滚；target 必须在 `0..latest`，只对测试/开发库使用部分回滚。
- 每次结构变更只追加下一个编号，不修改已合并的 001–00N。这样任一提交的 `down` 目标都稳定可预测，也不会让不同 WBS 争抢同一编号。

008 是所有分支共享的**最后一个手写编号**：后续并行分支若都要改 schema，先在合并评审时分配 009 及以后，或改成追加式迁移脚本，禁止复用 008。

### 008 写入面（WBS-1.2）

- `decisions` 新增 `attempts`、`applied_at`、`unknown_state`，并保留 004 已有的 `application_error`；`decisions_application_state` 与 `decisions_unknown_state` 约束三态互斥：已应用（`applied_at` 非空、无错误）、未执行（`applied_at` 空、`application_error` 非空、`unknown_state=false`）、结果未知（`applied_at` 空、`unknown_state=true`，可带原因）。`decisions_application_pending` 部分索引服务回填扫描。
- `approval_requests` 状态机 `requested → presented → approved|rejected|expired|revoked`：`presentation` 保存展示快照，`decided_by`/`decision_reason` 记录决策；未 present 的 decide 报 `approval_request_not_presented`，过期行先落 `expired` 再报 `approval_request_expired`（过期状态已提交，不被回滚吞掉），重复 present/decide 幂等。对外 v2 的 `pending` 语义对应库内 `requested`/`presented`。
- `public_stream_events` 以 `(tenant_id,project_id,seq)` 为键，`seq` 由 advisory xact lock + `MAX(seq)+1` 生成，保证同流无空洞；`readPublicEvents(tenant,project,afterSeq,limit)` 为 exclusive 游标（limit 1–500，负游标报 `public_stream_cursor_invalid`）。**本轮只写不读**，SSE 切换留给 WF6，现有流式行为不变。
- 组合根在 override 后写入决策三态并追加 `decision.applied`/`decision.overridden` 事件；`main.ts` 每 10s 有界回填 outbox 已应用决策。重放和回填都幂等：同一决策不会追加第二条事件。

回滚到 007 会删除这两张表和 008 新增的三列，但保留 004 的 `application_error`，因此 007/004 契约在 down 后仍成立；已写入的审批和公开事件不可恢复，先备份再操作。

演示入口自动 up；正式服务应设置 `AUTO_MIGRATE=false`，由单独 migration owner 先运行迁移，再以受限 Harness 账号运行。API 与 Worker 仅配置 Harness HTTP 凭据，不配置 DATABASE_URL。迁移 owner 不能发给运行 Pod。当前 SQL 未自动创建角色和生产 RLS，目标部署必须完成账号授权评审。

`down` 会删除本 schema 的业务表，**只对可丢弃测试/开发库使用**，不能当成生产无损回滚：

```sh
DATABASE_URL=postgres://postgres@127.0.0.1:55491/harness_test DB_SCHEMA=disposable_harness npm run db:migrate -- down
```

生产回滚先冻结出站，完成快照/账本备份和引用清单，再评估旧镜像的可读写契约。优先回滚代码并保留兼容新增列；破坏性数据库迁移应通过向前修复或经演练的备份恢复完成，不承诺换回镜像即可还原数据。

灾备顺序：隔离旧集群和旧凭据，排除双活 → 恢复 Harness/PM 数据库和对象版本 → 冻结 global/project 准入 → 在当前部署信任域生成新的 authority UUID → 对账所有 unknown 命令、job/lease、资产和快照 → 核实 PM 当前政策 → 有权用户显式重新授权，逐步开放。仅把备份内整数加一不能阻止旧集群复活。不得重放 submit、停止或旧批准来猜结果。

备份至少覆盖 authority、身份/祖先、不可变经验、binding/attempt、LogicalEffect/Invocation/Operation、Command、inbox/outbox/timer、审批投影/屏障、快照指针及对象版本，并单独备份 PM 权威记录。数据库和对象引用的水位需交叉核对。RPO/RTO 与容量均未实测，不能宣称零丢失。

FilePmFixture/FileToolFixture 属于本地演示适配器，写入使用排他锁和原子 rename。崩溃留下 `.lock` 时自动执行保持阻塞；先证明旧进程确已退出并备份文件，人工检查未确认操作后再处理锁，禁止按 TTL 自动删除。正式多 Pod 需换成经过契约验证的 PM/对象存储适配器；不要把每个 Pod 的本地目录当共享权威。
