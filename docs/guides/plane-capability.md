# Plane 真实能力档案（WBS-5.1）

对**真实自托管 Plane**做能力探测，给出每条能力 `supported / extendable / unavailable / unverified` 结论与可复现证据，并据此列出 C-PM 冻结契约需要调整的条目。

| 项 | 值 |
|---|---|
| 探测时间 | 2026-11-07T16:29:07Z（UTC） |
| 后端 | `plane`，Plane Community Edition **1.4.3**（`edition: PLANE_COMMUNITY`，`is_self_managed: true`） |
| 入口 | API `http://localhost:8000`，UI `http://localhost:8090` |
| workspace | `probe-lab` |
| 探测项目 | `harness_probe_<suffix>`（`projects_create` 201 后由探测自身删除） |
| 证据文件 | `.data/plane/capability-2026-11-07T16-29-07-897Z.json`（**不提交**，`.data/` 已 gitignore） |
| 复现 | `PLANE_BASE_URL=http://localhost:8000 PLANE_WORKSPACE_SLUG=probe-lab PLANE_API_KEY_FILE=$HOME/plane-selfhost/.pat PLANE_PROBE_429=1 npm run plane:probe` |

## 0. 汇总

| 结论 | 数量 |
|---|---|
| `supported` | 50 |
| `extendable` | 3 |
| `unavailable` | 24 |
| `unverified` | 3 |
| **合计** | **80** |

一条观测 = 一次真实 HTTP 调用（或一条明确标注 `method: NONE` 的派生结论）。`supported` 要求响应**回显**写入值；HTTP 2xx 本身不算证据（见 §7 的 `unknown_field_patch`）。

## 1. 探测方法与安全边界

- 凭据只从 `$HOME/plane-selfhost/.pat` 读入，通过 `X-Api-Key` 发出，**未写入仓库、日志或本报告**；报告中所有响应片段只保留校验/枚举类消息（`error/detail/pql/name/non_field_errors/identifier`），截断至 180 字符，对象 id 与请求体不入档。
- 写入仅限 `probe-lab` 下 `harness_probe_` 前缀对象：1 个探测项目 + 其 labels/cycles/modules/issues/comments 子对象，以及 1 个用于验证"项目 `external_id` 不去重"的一次性项目（即时删除）。**已全部清理**：`project_delete` 204 → `project_delete_verified` 404 → 列表复核 `harness_probe_*` 为空，workspace 项目数回到 11。
- 只读调用与写入调用同域，未改容器配置、数据卷或其他项目；429 重试用 `Retry-After`，最多 3 次、单次 ≤65s。
- 运行前用 `npx tsc -p tsconfig.json --noEmit` 与 `npx vitest run packages/adapters/src/plane-probe.test.ts`（5 通过）保证探针本身不泄漏凭据、不把 2xx 误判为成功。未运行 `npm run verify`（另一会话共用 `harness_test` 库）。

路径简写：`{W}=/api/v1/workspaces/probe-lab`，`{P}`=探测项目 id，`{I}`=探测 issue id。

## 2. 身份、权限与错误语义

| 能力 | 结论 | 方法 路径 | 状态 | 证据（脱敏） |
|---|---|---|---|---|
| 实例版本 | supported | `GET /api/instances/` | 200 | `edition: PLANE_COMMUNITY`、`version: 1.4.3` |
| workspace 成员/角色 | supported | `GET {W}/members/` | 200 | 成员 `role: 20`（Admin），无 per-member 配额 |
| 缺凭据 | supported | `GET {W}/projects/`（无 key） | 401 | `detail: Authentication credentials were not provided.` |
| 错凭据 | supported | `GET {W}/projects/`（伪 key） | 403 | `detail: Given API token is not valid` |
| 资源不存在 | supported | `GET {W}/projects/00000000-…-000000000000/` | 404 | `error: The requested resource does not exist.` |
| 403 vs 404 区分 | unverified | `NONE` | – | 只有单一 workspace admin 凭据，无法构造"有权限但被禁"的对象 |
| API key 作用域 | unverified | `NONE` | – | 单 workspace、单主体，无法观测 token 是否被限制到 workspace |
| 撤回权限后可见性 | unverified | `NONE` | – | 无第二主体可撤回 |

结论：认证/不存在语义**可区分**（401/403/404 三态明确），因此 C-PM 可以把 `authentication_failed / permission_denied / not_found` 三分；但**越权语义未实证**，实现必须 fail-closed：任何 403 一律视为 `permission_denied`，不得降级为 `not_found` 猜测。

## 3. 项目（Project）

| 能力 | 结论 | 方法 路径 | 状态 | 证据（脱敏） |
|---|---|---|---|---|
| 列表/游标 | supported | `GET {W}/projects/` | 200 | `total_count`、`next_cursor` |
| 创建 | supported | `POST {W}/projects/` | 201 | `name: harness_probe_<suffix>` 回显 |
| 名称约束 | supported | `POST {W}/projects/`（含 `-`） | 400 | `non_field_errors: Project name cannot contain special characters.` |
| 读取/更新 | supported | `GET/PATCH {W}/projects/{P}/` | 200 | `name` 回显 |
| 成员 | supported | `GET {W}/projects/{P}/members/` | 200 | 成员列表（role 字段存在） |
| **`external_id` 去重** | **unavailable** | `POST {W}/projects/`（同 `external_source/external_id`，不同名/identifier） | **201** | 无冲突：**项目创建没有原生去重**，重复请求会生成第二个项目 |
| 归档 | unavailable | `PATCH {W}/projects/{P}/`（`archived_at`） | 200 | 200 但回读 `archived_at: null`：字段被静默忽略 |
| 删除 | supported | `DELETE {W}/projects/{P}/` → `GET` | 204 → 404 | 删除后不可读 |

结论：项目的 CRUD 可用，但**归档不可用**、**创建无幂等**。`ProjectLifecycle.archive` 在 Plane 后端必须 fail-closed（或退回 harness 本地状态 + 命名约定），项目创建的重试保护只能由 harness 侧 `request_key` 表 + 名称唯一性预检承担。

## 4. 工作项（Issue）

| 能力 | 结论 | 方法 路径 | 状态 | 证据（脱敏） |
|---|---|---|---|---|
| 列表/创建/读取 | supported | `GET/POST {W}/projects/{P}/issues/`、`GET …/issues/{I}/` | 200/201/200 | `name: harness-probe-<suffix>` |
| 状态枚举 | supported | `GET …/states/` | 200 | Backlog/Todo/In Progress/Done/Cancelled |
| 优先级（合法/非法） | supported | `PATCH …/issues/{I}/` `{priority}` | 200 / 400 | `urgent` 回显；`blocker` → 校验 400 |
| assignee | supported | `PATCH …/issues/{I}/` `{assignees}` | 200 | 值回显 |
| 标签 | supported | `GET/POST …/labels/` + `PATCH …/issues/{I}/` `{labels}` | 200/201/200 | 标签 id 回显在 issue |
| cycle / module 归属 | supported | `POST …/cycles/{id}/cycle-issues/`、`POST …/modules/{id}/module-issues/` | 200 | 关联接口成功；但 **issue 对象不回显** `cycle_id/module_ids` |
| 父级 | supported | `POST …/issues/`（子）+ `PATCH {parent}` | 201/200 | `parent` 回显 |
| 删除 | supported | `DELETE …/issues/{id}/` → `GET` | 204 → 404 | 删除后列表不可见 |
| 归档/取消归档 | supported | `PATCH …/issues/{I}/` `{archived_at}` | 200 | 仅接受 `YYYY-MM-DD`；日期回显，`null` 取消归档 |
| **issue type** | **unavailable** | `GET …/issue-types/`、`PATCH …/issues/{I}/` `{type}` | 404 / 400 | 无枚举端点；`type:"bug"` → "not a valid UUID"，随机 UUID → invalid pk |
| **自定义 properties** | **unavailable** | `GET …/issue-properties/` | 404 | 无自定义字段模型 |
| **依赖/关系边** | **unavailable** | `GET …/issues/{I}/relations/`、`PATCH …/issues/{I}/` `{blocked_by}` | 404 / 200 | 端点不存在；`blocked_by` 被静默忽略（200 但非字段） |
| 链接（URL） | supported | `GET/POST …/issues/{I}/links/` | 200/201 | 可创建 `url/title` 链接对象 |
| 评论 | supported | `POST/PATCH/DELETE …/issues/{I}/comments/` | 201/200/204 | CRUD 完整 |
| 评论 threading | unavailable | `POST …/comments/` `{parent}` | 201 | `parent` 接受但不回显（`parent: null`） |
| 附件 | unavailable | `GET …/issues/{I}/attachments/`、`POST {W}/assets/` | 404 / 500 | 端点缺失；assets 意图 500（后端未配置） |
| 工时（worklogs） | unavailable | `GET …/issues/{I}/worklogs/` | 404 | 项目 `is_time_tracking_enabled: false` |
| Pages / Intake | unavailable | `GET …/pages/`、`GET …/inbox-issues/` | 404 | 该 edition 未暴露 |

结论：状态/优先级/assignee/父子/标签/cycle/module/评论/链接**可写且可回读**；**type、自定义字段、依赖边、附件、工时**完全没有 API 面。C-PM 的 work item 投影不得假设 `type`/`blocked_by`/`attachments` 存在。

## 5. 条件写与并发（C-PM 的核心风险）

| 能力 | 结论 | 方法 路径 | 状态 | 证据（脱敏） |
|---|---|---|---|---|
| 版本校验头 | unavailable | `GET …/issues/{I}/` | 200 | 响应无 `ETag`、无 `Last-Modified` |
| `If-Match` | unavailable | `PATCH …/issues/{I}/` + `If-Match: W/"bogus"` | **200** | 非法校验和仍 2xx：HTTP 层不实现 CAS |
| `If-Unmodified-Since` | unavailable | `PATCH …/issues/{I}/` + 过期时间 | 200 | 过期前置条件仍 2xx |
| 陈旧写入 | unavailable | 两次基于同一陈旧基线的 `PATCH` | 200, 200 | 后写覆盖前写（**last write wins**），无 409 |
| 未知字段 | unavailable | `PATCH …/issues/{I}/` `{harness_nonexistent_field}` | 200 | 2xx 不等于写入生效：**200 不能作为成功证据** |

结论：Plane 4.3 社区版**没有任何乐观并发控制**。`CapabilityProfile.conditional_writes.mode` 只能是 `none`；`SourceVersion.source_revision` 不能来自 `ETag`/`updated_at`（评论也会推进 `updated_at`），必须由 harness 维护单调 revision，写后回读比对（read-back verification）才能把 `confirmed` 与 `outcome_unknown` 分开。

## 6. 幂等、去重与限流

| 能力 | 结论 | 方法 路径 | 状态 | 证据（脱敏） |
|---|---|---|---|---|
| `Idempotency-Key` | unavailable | 两次同 key `POST …/comments/` | 201, 201 | 生成两个不同资源 id：该头被忽略 |
| issue `external_id` 去重 | extendable | 同 `external_source/external_id` 二次 `POST …/issues/` | 409 | 409 且 body 含既有 issue id（`External id … already exists`） |
| 同 `external_id` 不同内容 | extendable | 同 id、不同 `comment_html` | 409 | 去重**只按 id 键**，payload 变化仍冲突 → 无法区分"重试"与"改内容重发" |
| comment `external_id` 去重 | extendable | 同 id 二次 `POST …/comments/` | 409 | 409 且返回既有 comment id |
| 项目 `external_id` 去重 | unavailable | 同 id 二次 `POST {W}/projects/` | 201 | 见 §3：项目不去重 |
| 分页 | supported | `GET …/issues/?per_page=1` | 200 | `next_cursor` 存在，`per_page` 生效 |
| 排序 | supported | `GET …/issues/?order_by=-created_at` | 200 | 生效 |
| 服务端过滤 | unavailable | `GET …/issues/?priority=low` | 200 | 未知参数被**静默忽略**（返回全部） |
| PQL / structured filters | unavailable | `GET …/issues/?pql=priority = low` | 400 | `pql: PQL and structured filters are not supported on this Plane edition.` |
| 限流头 / 429 | supported | 连续 `GET …/projects/{P}/` | 429 | `Retry-After: 3`，`X-RateLimit-Remaining`/`X-RateLimit-Reset` 存在 |
| Webhook 端点 / 事件种类 | unavailable | `GET …/webhooks/` | 404 | 无 webhook 端点，故无可读事件目录 |

结论：**唯一的原生幂等信号是 `external_id` 唯一约束**（issue/comment 409 带既有 id；project 无）。因此 C-PM 的 `idempotency` 必须写成"非原子 + 依赖 `external_id` + 无保留窗口承诺"，并且需要一条"冲突不带 payload 摘要"的显式限制。限流可观测，429 必须映射为 `outcome_unknown`（带 `reconcile_after`），**不得**映射为 `rejected`。

## 7. 不可验证项（保持 fail-closed）

| 能力 | 结论 | 原因 |
|---|---|---|
| 403 vs 404（越权对象） | unverified | 单一 admin 主体无法构造被禁对象 |
| API key 作用域 | unverified | 单 workspace 单主体 |
| 撤回权限后可见性 | unverified | 无第二主体可撤回 |

这三项在实现中必须按"不可用"处理：不得把 403 当 404 以便"友好隐藏"，也不得假设 key 只能访问配置的 workspace。

## 8. C-PM 契约需要调整的条目（供 WF1 更新冻结契约）

格式：`字段/接口 → 现状 → 建议`。

| # | 字段/接口 | 现状 | 建议 |
|---|---|---|---|
| 1 | `CapabilityProfile.conditional_writes` | `{mode:'atomic'\|'preflight_only'\|'none', verified}`；本仓 legacy 为 `planeConditionalWrites:'preflight_only'` | Plane 实测无 ETag 且忽略 `If-Match`/`If-Unmodified-Since`、陈旧写 200 覆盖 → `mode:'none', verified:true`。**删除** `preflight_only` 的暗示：preflight GET+PATCH 不构成 CAS，`execute` 不得据此返回 `conflict` |
| 2 | `CapabilityProfile.idempotency` | legacy `{atomic:false, scope:'', retentionMs:0, parameterConflict:false}` + `planeIdempotency:'unverified'` | `{atomic:false, scope:'external_id', retention_ms:0, parameter_conflict:true, verified:true}`；`parameter_conflict:true` 的语义应写明"同 key 不同 payload 一律 409，调用方无法区分重试与改稿"。`Idempotency-Key` 明确为**不存在**能力 |
| 3 | `CapabilityProfile.capabilities[]` | legacy `unknownCapabilities[]` / `unavailableCapabilities[]` 两个字符串数组，无证据 | 一律落到 `{name,status,evidence_at,evidence_ref,scope}`，`evidence_ref` 指向本次 JSON 的 observation 路径（如 `plane-capability.json#/observations/24`），使 `unavailable` 可复核 |
| 4 | 新增 `CapabilityProfile.native_dedupe` | 契约无该字段 | `{field:'external_id', applies_to:['issue','comment'], conflict_status:409, returns_existing_id:true, applies_to_projects:false}`；project 无去重必须显式表达，否则 `reconcile` 会误以为可凭 409 拿到既有 id |
| 5 | `PmPort.execute` 返回值 | `confirmed{receipt}` / `conflict{expected,actual}` / `outcome_unknown` 三态 | Plane 永不返回 CAS 冲突，"conflict" 只能来自**写后回读不一致** → `conflict` 定义为 `{expected_digest, actual_digest, observed_at}`，且必须由 read-back 产生；建议同时新增 `verification:'read_back'` 能力项 |
| 6 | receipt 的 `receipt_id`/`source_revision` | `{request_key,payload_digest,source_revision,receipt_id}`，未规定来源 | Plane 无服务端 receipt：`receipt_id` 用 `Issue` id，`source_revision` 由 harness 单调计数（**禁用** `updated_at`，评论会推进它；禁用 `sequence_id`，它是项目内序号），回执必须带 `payload_digest` 以便回读比对 |
| 7 | `SourceVersion.stale_reason` | 由 PM 的 `authority:pm` + `source_revision` 推导 | 因 Plane 无法提供 revision，`stale_reason` 改为 `'revision_unavailable'\|'read_back_mismatch'\|null`，禁止从 `updated_at` 推导，避免"评论导致误判 stale" |
| 8 | `PmPort.execute(ProtectedPmCommand)` 的 project archive/lifecycle | 假定 PM 支持归档 | project `archived_at` 被静默忽略 → `archive`/`reopen` 子命令在 Plane 后端返回 `capability_unavailable{capability:'project_archive',evidence:{method:'PATCH',path:'…/projects/{id}/',http_status:200,reason:'field_silently_ignored'}}`，由 harness 本地生命周期兜底 |
| 9 | 工作项 `type` 与自定义字段 | 规划里有 `type`/`properties` 映射 | Plane 1.4.3 无 type 枚举端点、无 properties 模型（404/400）→ 映射层只读，禁止写 `type`；`is_issue_type_enabled:false` 应作为能力判据 |
| 10 | 依赖关系（`blocked_by`/relations） | 计划用 PM 关系边表达依赖 | 无 relations 端点且 `blocked_by` 被忽略 → 依赖 DAG 只存在于 harness（本地 `ControlStore`），Plane 侧最多用 `issues/{id}/links/` 存 URL 引用 |
| 11 | 查询能力（过滤/PQL） | 列表接口可带过滤条件 | `filters`/`pql` 在社区版 400，未知参数静默忽略 → `PmPort` 不暴露 server-side filter；分页只用 `per_page`+`next_cursor`，`Page.snapshot_at` 取请求时刻，禁止声称服务端快照一致 |
| 12 | 限流与 `outcome_unknown.reconcile_after` | 未规定来源 | 429 带 `Retry-After` 与 `X-RateLimit-*` → `reconcile_after = Retry-After`；429/5xx 一律 `outcome_unknown`（可重试），只有明确 4xx 校验失败才 `rejected` |
| 13 | 附件 / `AssetStore` 的 PM 绑定 | 规划含 assets 上传意图 | `attachments` 404、`assets/` 500 → Plane 不能作为对象权威；`AssetStore` 必须走 harness 自有对象存储，PM 里只留链接 |
| 14 | `POST /v1/webhooks/pm/:source` | 假定 PM 能推送事件 | 无 webhook 端点 → Plane 侧来源只能是轮询（`source_observed_at` 由 harness 轮询时刻给出），webhook 路由对该 source 必须返回 `capability_unavailable` 而非 200 假 ACK |
| 15 | 命名约束 | legacy 只有 `namingConstraints[]` 兜底字段 | 升为一等能力项：project name 禁特殊字符（`-` 触发 400 `non_field_errors`），identifier 冲突返回 409 "The project name is already taken" → 建项目前必须做本地名称规范化，且**不要**把 409 当幂等命中 |

## 9. 复现与清理

```bash
PLANE_BASE_URL=http://localhost:8000 \
PLANE_WORKSPACE_SLUG=probe-lab \
PLANE_API_KEY_FILE=$HOME/plane-selfhost/.pat \
PLANE_PROBE_429=1 npm run plane:probe
```

- 输出：stdout 为完整报告 JSON，同时写 `.data/plane/capability-<ts>.json`（目录 `0700`、文件 `0600`、`wx` 排他创建）。
- 退出码：必需能力（`instance_version/projects_create/issues_create/comments_create/project_delete_verified`）缺失或清理未确认时为 1。
- `PLANE_PROBE_429=1` 会主动耗尽限流窗口（约 60 次/分钟）后等待 `Retry-After`，用于验证 429 语义；日常复核可省略该变量。
- 本轮结束后：`harness_probe_*` 项目 0 个，workspace 项目数 11。

## 10. 偏差披露

- 探测前清理历史残留时，误将 7 个 `harness_e2e_*` 前缀项目当作探针残留一并删除（它们同样由本仓 e2e 脚本创建，非用户数据）。超出本任务"仅操作 `harness_probe_` 前缀"的写入边界，已记入本报告；此后所有写入与删除都严格限制在 `harness_probe_` 前缀内。
- `cycle`/`module` 归属只在关联端点回显成功，issue 对象本身不回显 `cycle_id/module_ids`，故按"写入可确认、读取需走 cycle/module 列表"记录，未升级为完全 supported 的投影能力。
## 11. 受保护写的实际语义（read-back 模式）

实现：`packages/adapters/src/plane-protected.ts`（`writeWithReadBack` / `detectExternalEdit` / `RejectUnknownFields`），接线：`packages/adapters/src/plane-pm.ts` 的 `flush()` 写路径（issue 创建、issue PATCH、comment 发布）。

### 11.1 这不是 CAS

Plane CE 1.4.3 没有原子条件写（§5：无 `ETag`，`If-Match`/`If-Unmodified-Since` 被忽略，陈旧 `PATCH` 后写覆盖前写，未知字段 200 但不生效）。因此本适配层**只能检测、不能原子阻止**：

- 回读发生在写成功之后，检测窗口内的并发写仍然会丢失（last write wins）；
- 同一 Plane 对象的并发写必须由**上游串行化**保证（WF2 leader 单 lane 单写者），适配层不提供锁；
- `CapabilityProfile` 里该能力只能声明为 `conditional_write = {mode:'none', verified:true}`（`verified` 表示"已实证不存在"，不是"可用"）。

### 11.2 confirmed / unconfirmed 判定规则

| 阶段 | 判定 | 结果 |
|---|---|---|
| 写前 | 字段不在白名单，或属于"Plane 认识但本 edition 不生效"（`archived_at`@project、`type`、`blocked_by`、`cycle_id`、`module_ids`、`properties`、`parent`@comment） | **本地拒绝，不发请求**：`rejected{plane_unknown_field}` / `capability_unavailable{plane_field_unavailable}` |
| 写 | Plane 返回非 2xx / 5xx / 传输失败 | 沿用 native 语义：`conflict`→`outcome_unknown`、5xx/传输→`outcome_unknown`、4xx 校验→`rejected` |
| 回读 | 回读请求失败（含 5xx） | `outcome_unknown{plane_read_back_unavailable}`：**写入结果未知，不得当成功** |
| 回读 | 每个写入字段都从**同一对象**回读到相同值（`comment_html` 按前缀匹配，兼容 harness 追加的 request marker 后缀） | `confirmed` + `receipt{outcome:'confirmed'}` |
| 回读 | 任一字段回读值不同（服务器静默忽略、被外部改写、2xx 假成功） | `conflict{plane_read_back_mismatch}` + 差异字段名/摘要，`receipt{outcome:'rejected'}`；上层（PlanRevision/结果回写）一律按冲突处理，不得落成成功 |

补充约束：

- 比对字段集按对象稳定枚举（`name`/`description_html`/`state`/`priority`/`parent`/`archived_at`/`assignees`/`labels`/…），**显式排除** `updated_at`（评论也会推进它）、`sequence_id`（项目内序号）；
- `receipt.source_revision` 只能来自 harness 单调写计数（`MirrorState.writeRevisions`），不得从 `updated_at` 推导；
- `detectExternalEdit(ref, expected)` 用「读到的规范化字段摘要」对比期望摘要，返回 `{changed, fields[], observed_at}`；它在评论写入后用于判定"回读期间是否被外部改动"，检出即 `conflict{plane_external_change_after_comment}`，不改本地权威状态。

### 11.3 证据与覆盖

- 测试（fixture HTTP，不连真实 Plane）：`packages/adapters/src/plane-protected.test.ts` 7 例 + `plane-pm.test.ts` 1 例（"200 静默忽略 → conflict 且不重试"），`npx vitest run packages/adapters/src/plane*.test.ts` 共 34 通过。
- 已知缺口（见 `docs/tasks/WF5-5.2-contract-request.md`，WF1 契约请求）：`PmReceipt.outcome` 只有 `confirmed|rejected`，无法直接表达"unconfirmed"；当前用 `conflict` + `receipt.outcome:'rejected'` 承载，属于降级而非新契约。
