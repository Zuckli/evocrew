# 资产直传与验证（WBS-3.5 / 3.6）

外部产物（报告、数据集、归档）不再只能通过「已完成 attempt 的快照」登记。客户端先声明 intent，再由 Harness 分配服务端对象 key，分片或单次直传字节，最后重新读取字节做 V1 校验。本文只描述本地实现（`LocalObjectStore` + 009 迁移）；对象存储适配器替换时协议与状态机不变。

## 1. 009 迁移

- 新表 `asset_intents`：`(tenant_id,id)` 主键，保存 `project_id`、`workitem_id`、`attempted_by`、`declared_name/declared_bytes/declared_sha256`、`asset_id`、`content_type`、`state`、`reject_reason`、`expires_at`。声明字段与 `expires_at` 由 `asset_intents_immutable` 触发器锁定，终态（`verified`/`rejected`/`expired`）不可再迁移。
- `asset_transfers` 增列：`intent_id`、`expected_sha256`、`expected_bytes`、`content_type`、`created_by`、`verified_at`、`version`（默认 1）、`supersedes`、`reject_reason`（`project_id` 自 001 已存在，009 仅幂等声明）。
- 约束：
  - `asset_transfers_intent_unique (tenant_id,intent_id)`：一个 intent 只有一个传输槽，重复 begin 返回同一行。
  - `asset_transfers_object_version_unique (tenant_id,project_id,object_ref,version)`：同一项目版本不能被另一个对象顶替。
  - `asset_transfers_verified_timestamp`：任何验证后状态必须带 `verified_at`，验证时间不会被推断或伪造。
  - `asset_transfers_intent_fk`：transfer 必须指向已存在的 intent。
- `asset_transfers_immutable` 触发器：行进入 `verified` 之后，`intent_id/object_ref/digest/byte_length/expected_*/version/supersedes/verified_at` 一律不可改，只允许状态与登记簿记推进。改字节、改版本、改摘要都会得到 `23514 asset_transfer_immutable`。
- `009_down.sql` 只撤销 009 自己的列/约束/表，保留 001 的 `project_id` 与既有状态集合，使 008 形状完整复现。迁移发现依赖连续编号，因此 009 是当前唯一可用的新编号。

## 2. 上传协议

内部 API（Harness 端口，`@harness/api` 不直接暴露字节）：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/internal/assets/intents` | 创建/重放 intent：`project_id`、`name`、`declared_bytes`、`declared_sha256`、可选 `content_type`、`asset_id`、`intent_id`、`expires_in_ms` |
| POST | `/internal/assets/intents/:intentId/transfer` | 分配服务端 key，返回 `transfer_id`、`object_ref.key`、`version`；可选 `supersedes` |
| PUT | `/internal/assets/:intentId/chunks/:index` | 分片上传，`application/octet-stream`，index 为 `0..9999` 的十进制整数 |
| POST | `/internal/assets/:intentId/complete` | 按序拼装分片，记录 `uploaded_unverified` |
| PUT | `/internal/assets/:intentId` | 单次直传（仅当 `declared_bytes ≤ maxPartBytes`） |
| POST | `/internal/assets/transfers/:transferId/verify` | V1 校验，成功 200、拒绝 409（`reason` 给出原因） |

- 请求体以流（`request.body` 即原始 Readable）写入临时文件/对象存储；API 进程不整段缓冲字节。本地实现先写同目录临时文件并 `fsync`，再用 `link` 原子发布，符合既有「不可变对象」语义。
- **单请求上限 64 MiB**（`MAX_UPLOAD_PART_BYTES`），超限在写入时即报 `object_size_limit_exceeded`（HTTP 413），不会把超限数据留在对象目录。
- **总大小来自 intent 的 `declared_bytes`**：intent 创建时受 `maxAssetBytes`（默认 1 GiB）限制；分片累计与最终拼装都不得超过声明值。短传不在这里拦截，交给验证步骤给出 `length_mismatch`。
- 分片暂存在 `<object-root>.staging/<intentId>/<index:6>.part`；重传同 index 原子替换，`complete` 要求 index 从 0 连续、拼装成功后删除暂存目录。
- `object_ref` 由服务端生成：`assets/<tenant>/<project>/<intentId>/v<version>`。tenant/project 只做 `[a-z0-9-]` 归一并截断，intentId 必须是 `[A-Za-z0-9][A-Za-z0-9._-]{0,80}`。客户端从不提供路径；`..`、绝对路径、`\\`、`//`、空段、超长 key、非法 staging session 与非法分片 index 全部在到达文件系统前拒绝。

## 3. 状态机

```
intent:   pending ──► uploading ──► verified
              │            └──────► rejected (length_mismatch | digest_mismatch)
              └──► expired（超过 expires_at 后 begin 时落库并报错）

transfer: uploading ──► uploaded_unverified ──► verified
                                   └─────────► quarantined (reject_reason)
verified ──► registration_pending（RegisterAsset 被接受时，core 既有逻辑）──► registered
```

- `complete` 只写 `uploaded_unverified`，绝不代表已校验。
- 并发两路 complete 同一 intent：transfer 行锁 + `state='uploading'` 条件更新，只有一个成功，另一个得到 `asset_transfer_already_completed`。
- 过期 intent 先提交 `expired` 再抛 `asset_intent_expired`，失败不会把终态回滚掉。

## 4. V1 验证语义

1. 重新读取对象字节，流式计算长度与 SHA-256；**不使用 ETag、`Content-MD5`、对象存储元数据或 upload-complete 自报值作为校验依据**。
2. 先比长度：不等 → `length_mismatch`；再比摘要：不等 → `digest_mismatch`（长度一致但内容不同）。
3. 失败时 transfer → `quarantined`、intent → `rejected` 并写 `reject_reason`；字节保留以便取证，但永远不会进入 `verified`。
4. 成功时写 `verified_at`、`digest`、`byte_length`、`object_version`（本地实现等于摘要），intent → `verified`；重复 verify 是读操作，不再重哈希也不再改写字段。
5. 哈希在行锁之外执行，大对象不会长时间占用事务；复核阶段再次持锁确认状态，避免校验期间被并发改写。

未验证的 transfer 仍然不能被登记：`RegisterAsset` 的既有守卫只接受本项目已发布快照或 `state IN ('verified','registration_pending')` 的 transfer，并重新读取对象核对摘要/长度/版本；客户端 `verified:true` 不能单独授权登记。

## 5. 版本不可变与 supersede

- 同一 `(tenant_id, project_id, object_ref, version)` 唯一；已验证行的字节、摘要、版本不可 UPDATE（触发器 23514）。
- 写入新版本 = 新 intent + `beginTransfer({supersedes: previousTransferId})`：新行 `version = 旧 version + 1`、`supersedes = 旧 id`、key 为 `.../v<newVersion>`，旧行保持只读。
- 只有已验证（`verified`/`registration_pending`/`registered`）的行可以被 supersede；对 `uploading`/`uploaded_unverified` 行报 `asset_version_supersede_unverified`。

## 6. 运维要点

- 暂存目录可安全清理：`<object-root>.staging/` 只含未完成上传；过期 intent 的残留目录对验证无影响，按天清理即可。
- 监控建议：`asset_intents` 中 `state='rejected'` 的 `reject_reason` 计数、`expires_at < now()` 且非终态的行、`asset_transfers.state='quarantined'` 的行数。
- 常见错误码：`asset_intent_conflict`（同 id 不同声明）、`asset_intent_expired`、`asset_intent_state_invalid`、`asset_transfer_not_started`、`asset_transfer_not_uploading`、`asset_transfer_already_completed`、`object_parts_missing`、`object_size_limit_exceeded`、`object_key_invalid`、`object_staging_session_invalid`、`object_part_index_invalid`、`asset_name_invalid`、`asset_size_limit_exceeded`。
- 回滚：`009_down.sql` 删除新表/列/触发器；已上传对象与暂存目录不随迁移删除，需要按对象 key 清单单独清理。

## 7. 测试覆盖（真 PG + 本地对象存储）

- `packages/db/src/assets.test.ts`：intent 幂等与声明冲突、路径形状拒绝、服务端 key、重复 begin 收敛、长度/摘要拒绝、已验证不可变与 `version+1`/`supersedes`、并发 complete 单赢、过期 intent 终态。
- `apps/harness/src/assets/upload.test.ts`：intent → 3 分片 → complete → verify 全链路、重复 intent/verify 幂等、长度/摘要拒绝、路径穿越与非法 index、64 MiB 单请求上限与总大小上限、未验证登记被拒、验证后 `RegisterAsset` 成功、8 MiB 单请求吞吐测量。
- 迁移 up/down/up 由 `packages/db/src/db.test.ts` 覆盖（版本 1–9）。