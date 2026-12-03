# 成员、经验与资产查询面（WBS-6.4）

本文件描述 6.4 对外暴露的三组查询面：团队成员、成员经验（memory 版本链）与项目资产。所有路径都分两层：`/v1` 是面向用户的公共层（`apps/api`），`/internal` 是 Harness 端口（`apps/harness`）。公共层只做参数校验、项目范围注入和少量字段重写；**一切可见性判定都在 Harness 内完成**，因为只有它知道团队、生命周期账本和 memory 链。

## 1. 端点

| 方法 | 公共路径 | Harness 路径 | 说明 |
| --- | --- | --- | --- |
| GET | `/v1/teams/:teamId/members` | `/internal/teams/:teamId/members` | 成员列表：`id`、`role`、`lifecycle`、`parent_member_id`、`memory_head`、当前占用（`occupancy`）、`last_activity_at` |
| POST | `/v1/teams/:teamId/members` | `/internal/teams/:teamId/members` | 幂等招聘：`Idempotency-Key` 头 + 可选 `member_id`/`parent_member_id`；同一 team+key 只会产生一个成员，重放返回 200 且 `idempotent_replay: true` |
| POST | `/v1/members/:memberId/lifecycle` | `/internal/members/:memberId/lifecycle` | `{action:'suspend'|'retire', reason?}`；占用未释放或固定 Leader 时 409 |
| GET | `/v1/members/:memberId/memory` | `/internal/members/:memberId/memory` | 经验版本链：`?scope=member|team&state=observed,candidate,validated&sources=…&as_member_id=…&limit=&cursor=` |
| GET | `/v1/memory/:memoryId` | `/internal/memory/:memoryId` | 单版本：版本链位置、`validated_by`、来源 attempt 与证据 attempt 列表 |
| GET | `/v1/projects/:id/assets` | `/internal/projects/:projectId/assets` | 项目资产列表：`name`、`bytes`、`sha256`、`state`、`version`、`verified_at`、来源 `workitem_id` |
| GET | `/v1/projects/:id/assets/:assetId` | `/internal/projects/:projectId/assets/:assetId` | 资产详情 + `versions[]` 版本历史 |
| GET | `/v1/projects/:id/assets/:assetId/download` | `/internal/projects/:projectId/assets/:assetId/download` | 签发一次性下载凭据；`?version=` 指定版本，默认取最新已验证版本 |
| GET | `/v1/downloads/:token` | `/internal/downloads/:token` | 消费凭据并回传字节（`x-asset-sha256`、`x-asset-version`） |

### 1.1 成员视图

```json
{
  "id": "member-1", "team_id": "team-1", "role": "member", "lifecycle": "active",
  "parent_member_id": null, "memory_head": "memory-9", "hired_at": "…", "lifecycle_reason": null,
  "occupied": true,
  "occupancy": { "binding_id": "b-1", "project_id": "p-1", "workitem_id": "w-1", "state": "active", "generation": 2 },
  "last_activity_at": "…"
}
```

`occupancy` 只取该成员最新一条未释放 binding，因此团队页不需要再查第二张表。`last_activity_at` 取「最近生命周期事件 / 最近 attempt / 入职时间」三者最大值，没有活动时回落到入职时间，永不返回 `null`。

生命周期变更返回 `{member, action, changed, idempotent_replay}`；拒绝时 `details` 带上 `{open_bindings, fixed_leader}`，UI 可以直接显示「还有 N 个未释放占用」而不是猜错误文案。

### 1.2 经验视图

```json
{
  "memory_id": "memory-2", "member_id": "member-1", "scope": "team", "state": "validated",
  "supersedes": "memory-1", "superseded": false, "is_head": true,
  "validated_by": "reviewer-2", "validated_at": "…", "source_attempt_id": "attempt-7",
  "task": "deploy rollback", "tags": ["deploy"], "project_id": "p-1",
  "conclusion": "…", "limitations": [], "confidence": 0.8, "evidence": ["attempt-8"], "method": "replay",
  "entries": [{ "source": "runbook", "text": "restart the worker" }],
  "created_at": "…", "actor_id": "user"
}
```

- `state` 就是版本链状态（`observed` → `candidate` → `validated`），`supersedes` 指向前一版本，`is_head` 标出 `members.memory_head` 当前指向的那一版。
- 单版本额外返回 `root_id`（沿 `supersedes` 递归到链首）、`team_id`、`owner_lifecycle`、`evidence_attempts[]`（`attempt_id`/`member_id`/`phase`）。观察态版本的 `evidence` 为空是正常的：独立证据在升为 candidate/validated 时才并入。

### 1.3 资产视图

```json
{
  "asset_id": "asset-1", "project_id": "p-1", "name": "report.pdf", "bytes": 2048,
  "sha256": "sha256:…", "state": "verified", "verified": true, "version": 2,
  "verified_at": "…", "workitem_id": "w-1", "transfer_id": "t-2", "intent_id": "i-2", "created_at": "…",
  "versions": [
    { "version": 1, "transfer_id": "t-1", "supersedes": null, "state": "verified", "verified": true, "verified_at": "…", "reject_reason": null, "…": "…" },
    { "version": 2, "transfer_id": "t-2", "supersedes": "t-1", "state": "verified", "verified": true, "verified_at": "…", "reject_reason": null, "…": "…" }
  ]
}
```

逻辑资产 id 是 `COALESCE(asset_intents.asset_id, asset_intents.id)`：首次上传时 id 即 intent id，后续版本通过 `asset_id` 归并，并通过 `asset_transfers.supersedes`/`version` 串成版本链。列表只给每个资产的**最新版本**一行；`bytes`/`sha256` 优先取验证器写入的 `byte_length`/`digest`，未验证时才回落到声明值，且此时 `verified: false`。

下载签发的响应：

```json
{ "asset_id": "asset-1", "version": 2, "sha256": "sha256:…", "bytes": 2048,
  "download_url": "/v1/downloads/<uuid>", "expires_at": "…", "one_time": true }
```

`download_url` 只能兑换一次，默认 60 秒过期，凭据保存在签发进程内（不落库、不写日志）。第一次读取即删除凭据，所以重放得到 404；过期得到 410。内部 `path` 字段不会出现在公共响应里。

## 2. 错误码

统一信封：`{"error": "<code>", "message": "…", "details": {…}}`。`message` 仅用于展示，调用方**必须**按 `error` 分支。

| HTTP | error | 出现场景 |
| --- | --- | --- |
| 400 | `invalid_request` | 参数/请求体校验失败，`details.issues[]` 给出字段路径 |
| 400 | `invalid_cursor` | `cursor` 不是本服务签发的键集游标 |
| 400 | `hire_request_required` | Harness 端口收到招聘请求但没有幂等键（公共层缺少 `Idempotency-Key` 头时更早给出 `invalid_request`） |
| 403 | `tenant_forbidden` | 请求体里的 actor 租户与服务身份不一致 |
| 404 | `team_not_found` / `member_not_found` | 团队/成员不存在、跨租户、或在调用方项目范围之外 |
| 404 | `memory_not_found` | 版本不存在、不可读（scope 不允许）、归属成员已退休或超范围 |
| 404 | `project_not_found` | 项目不存在、未投影给本租户、或在调用方项目范围之外 |
| 404 | `asset_not_found` / `asset_version_not_found` | 资产不存在或无该版本（同样覆盖跨项目探测） |
| 404 | `download_not_found` | 凭据未知或已被兑换 |
| 409 | `member_occupied` | 退役时仍有未释放 binding，`details.open_bindings` 给出条数 |
| 409 | `leader_cannot_retire` | 固定 Leader 不可退役，`details.fixed_leader=true` |
| 409 | `hire_request_conflict` | 同一团队内同 key 已用于另一个 `member_id` |
| 409 | `member_lifecycle_transition` / `member_already_retired` / `team_not_active` | 生命周期非法迁移或团队已归档 |
| 409 | `asset_not_verified` | 下载目标（默认最新或指定版本）不是 `verified` |
| 410 | `download_expired` | 凭据超过 TTL |
| 503 | `download_unavailable` | 该租户的 harness 客户端不支持字节透传，或对象读取不可用 |

设计约束：**跨租户与无权限一律 404**。列表接口不会返回「被过滤掉多少条」，详情接口不会用 403 确认记录存在；`sources` 未声明的 entry 在装配响应前被丢弃，也不做计数或摘要。

## 3. ACL 规则

1. **项目范围**：公共层把调用方的 `actor.projects` 作为 `projects=` 传给 Harness（`*` 表示整租户）。没有项目权限的 actor 会被替换成一个不存在的哨兵项目，因此得到 404 而不是「无限制」。项目类端点还要求该项目在 `project_projections` 中已投影给本租户，否则即使 `projects=*` 也是 404。
2. **成员**：列表以团队为单位，团队必须落在 `projects` 解析出的团队集合内。`teamScope` 返回空集合时任何团队都不可见。
3. **经验（检索前判定）**：
   - 归属成员必须是 `active`/`suspended` 且未退休；退休成员的整条链直接 404；
   - `team` 作用域版本：调用者需要是同一团队的活跃成员（`as_member_id`），或仅以人类视角查看（只看 `team` 作用域）；
   - `member` 作用域版本：只有 `as_member_id` 等于归属成员本人才可见；队友看不到，也不会以「被过滤条数」形式泄露；
   - `sources` 是允许清单，缺省为空表示条目级内容全部不可读（元数据仍可读，便于审计版本链本身）。
4. **资产**：逻辑资产必须属于路径中的项目，项目必须属于调用方范围；下载只对 `verified` 版本签发凭据，未验证/被隔离版本返回 409 且不暴露对象 key。

## 4. 分页

- 统一 `?limit=&cursor=`，`limit` 默认 50、上限 100，超出即 400。
- 键集游标编码 `(created_at, id)`，时间字段保留 PostgreSQL 的微秒文本而不是 ISO 毫秒——否则同一毫秒内创建的多行会让第二页重复第一页。
- 响应固定 `{items, next_cursor}`，`next_cursor` 为 `null` 表示结束；成员列表额外带 `team_id` 与相对链接 `next`（指向 Harness 前缀，公共层由 UI 自行改写）。
- 游标只保证在签发它的过滤条件下有效：换 `scope`/`state`/`projects` 后应从头开始。

## 5. UI 字段备注

- **团队页成员卡片**：直接用 `occupancy` 显示「当前在 p-1 / w-1」；`occupied=false` 时显示空闲。`last_activity_at` 用于排序「最近活跃」，不要用 `hired_at`。
- **退役按钮**：先看 `member.role === 'leader'` 或后端 409 `leader_cannot_retire` 置灰；`member_occupied` 时展示 `details.open_bindings` 并链接到对应项目，而不是弹「操作失败」。
- **经验时间线**：按 `created_at` 升序渲染，用 `supersedes` 连线、`is_head` 高亮当前结论，`state` 三态配色（observed 灰 / candidate 蓝 / validated 绿）。`evidence_attempts` 只用于「为什么可信」抽屉；`entries` 为空时显示「无可读来源」，不要显示「0 条」以免暗示存在被过滤内容。
- **资产列表**：`state==='uploaded_unverified'` 时禁用下载按钮并提示「等待校验」；`version > 1` 时展示版本徽标。下载按钮应即时请求 `download_url`（一次性），不要缓存该 URL，失败后重新签发。
- **sha256**：始终原样显示（`sha256:` 前缀是内容的一部分），不要截断成前缀省略号而丢失可核对性。

## 6. 测试

| 文件 | 覆盖 |
| --- | --- |
| `apps/harness/src/members/surface.test.ts` (M-01…M-03) | 幂等招聘与跨团队冲突、占用/固定 Leader 退役拒绝码与释放后可退役、键集分页、非法游标 400、越权与跨租户 404 |
| `apps/harness/src/memory/surface.test.ts` (E-10…E-12) | 版本链顺序与 `supersedes`/`validated_by`/来源 attempt、`sources` 允许清单（不泄露、不计数）、单版本证据、scope/state/分页、404-only ACL |
| `apps/harness/src/assets/surface.test.ts` (A-20…A-23) | 项目资产列表与分页、版本历史、未验证下载 409、一次性凭据（重放 404、过期 410）、跨租户/跨项目 404 |
| `apps/api/src/surfaces.test.ts` (TA-20…TA-22) | 公共 `/v1` 前缀与参数透传、招聘幂等与拒绝码、经验 ACL、资产下载凭据重写为 `/v1/downloads/<token>` |