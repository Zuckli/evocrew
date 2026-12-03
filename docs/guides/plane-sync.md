# Plane 外部变更对账与 Leader 唤醒（WBS-5.6）

实现：`apps/harness/src/pm-sync/`（`triggers.ts`、`reconcile.ts`、`store.ts`、`engine.ts`）。
测试：`apps/harness/src/plane-sync.test.ts`（fixture HTTP 假 Plane + 隔离 PG schema，不连真实 Plane）。

## 边界

- Harness 的 plan / work item / approval 仍是唯一权威；本模块只维护“远端观测摘要”(`mirror.json`)，从不写 `project_projections`、`work_items`、`commands`。
- 外部人工编辑不会被静默复制成 Harness 的写基线：字段级 diff 后按处置升级给 Leader。
- 所有触发都只产生 `inbox` 事实与（必要时）`mailbox` 消息；`source='plane'` 是保留值。

## 触发矩阵

| 触发 | 入口 | 读取范围 | 说明 |
| --- | --- | --- | --- |
| 启动全量对账 | `PlaneSyncTriggers.startupReconcile()` | `store.targets()` 中每个已登记 target 的 project/issue + 未读评论 | 逐个 target 读取；首次读取只建立 baseline，不写 inbox、不唤醒 |
| Webhook | `PlaneSyncTriggers.webhook(event)` | 由 payload 中的 `issue.id`/`issue_id` 或 `project.id`/`project_id` 映射到 target | payload 结构未在真实 Plane 验证；无法映射时返回 `capability_unavailable`，不猜 target、不写事实 |
| 周期轮询 | `PlaneSyncTriggers.periodicPoll()` | 同启动全量对账 | 由宿主按 `PLANE_POLL_INTERVAL_MS` 调度；与启动/webhook 共用去重键 |
| 写前对账 | `PlaneSyncTriggers.preWrite({target, fields, request_key})` | 仅目标 project/issue，不读评论 | 在 PATCH/POST 前同步读取；外部编辑、删除、权限撤销、不可读、旧 revision 均拒绝写入，并落 `plane_write_blocked` 事件 |

同一事实无论由几路触发读到，语义内容相同就落到同一个 `inbox` 行；`trigger` 与 `observed_at` 不参与去重。

## 去重键

`changeId` = `digest({` 
`tenant, project_id, workitem_id, plane_project_id, plane_issue_id,`
`object, object_id, kind, fields[], changes[{field,before_digest,after_digest}], remote_revision, http_status`
`})`

- `changes[]` 与 `fields[]` 排序后参与摘要；`observed_at`、`trigger`、触发相关 `reason` 不参与。
- `remote_revision` 取 Plane 对象的 `updated_at`；评论 observation 用评论自身 `id` 作为 `object_id`，避免同文评论互相覆盖。
- 去重落点：
  - `inbox`：`UNIQUE(tenant_id, source, message_id)`，其中 `source='plane'`、`message_id=changeId`，插入用 `ON CONFLICT DO NOTHING`。
  - `mailbox`：`UNIQUE(tenant_id, source, source_message_id)`，其中 `source='plane'`、`source_message_id=changeId`。
- `payload_digest` 做二次一致性校验，但摘要时把 `trigger`、`observed_at`、`reason` 归零；否则同一事实从 startup 改由 poll 观察到会被误判为 payload 冲突。

## 分类与处置

| 观测 | 判定 | 处置 | 唤醒 Leader |
| --- | --- | --- | --- |
| 首次读取（无 baseline） | 建立摘要基线 | `repair_mirror` | 否（不写 inbox） |
| 字段 diff，且字段属于计划相关集合 | 外部编辑 | `escalate_to_leader` | 是 |
| 字段 diff，但只涉及非计划字段 | 外部编辑（可接受） | `accept_external`，更新摘要 | 否 |
| 普通评论 | 评论 | `accept_external`，记录评论事实 | 否 |
| 删除（404） | 删除 | `mark_unavailable` | 是 |
| 权限撤销（401/403） | 权限撤销 | `mark_unavailable` | 是 |
| 读取失败（网络/5xx/未知回执） | 不可读 | `repair_mirror`（保留摘要） | 否；写前对账会 fail-closed |
| 旧 `updated_at`（乱序） | 回退 | `repair_mirror`，保留较新摘要 | 否 |
| 之前 unavailable，重新读到对象 | 恢复 | `repair_mirror` | 是 |

计划相关字段（`PLAN_FIELDS`）：

- project：`name`、`description`、`identifier`
- issue：`name`、`description_html`、`state`、`priority`、`parent`、`archived_at`、`start_date`、`target_date`、`assignees`、`labels`

`updated_at`、`sequence_id`、`cycle_id`、`module_ids` 等不参与字段 diff，因此不会单独唤醒。

外部编辑升级时摘要只更新 `remote_revision`/`observed_at`，**不采纳**远端字段值；这样下一次写前对账仍会看到同一冲突，而不是把人工改动当成 Harness 自己的写基线。

## Leader mailbox

只有 `wake_leader=true` 的变更写 `mailbox`，kind 复用既有 `PmWebhookObserved`（`leader/activation.ts` 的 `classifyMailbox` 会映射为 `external_pm_change`）。payload 结构：

```json
{
  "source": "plane",
  "change_id": "<changeId>",
  "trigger": "poll",
  "object": "issue",
  "kind": "external_edit",
  "workitem_id": "w1",
  "plane_project_id": "<plane project uuid>",
  "plane_issue_id": "<plane issue uuid>",
  "observed_at": "2026-11-07T10:00:00.000Z",
  "remote_revision": "2026-11-07T09:59:00.000Z",
  "http_status": 200,
  "fields": ["state"],
  "changes": [{ "field": "state", "before_digest": "…", "after_digest": "…", "before": "todo", "after": "done" }],
  "disposition": "escalate_to_leader",
  "reason": "plane_external_edit_requires_leader"
}
```

`fields[]` 是字段级 diff 的字段名；评论不写 mailbox，只写 `inbox`。删除/权限撤销也会投递（`kind` 分别为 `deleted`、`permission_revoked`）。

## 写前对账

`preWrite` 在读不到远端（网络/5xx/未知回执）、删除、权限撤销、旧 revision、或计划字段被外部修改时返回 `allowed=false`，并写 `project_events.kind='plane_write_blocked'`（含 `change_id`、`fields`、`write_fields`、`disposition`、`reason`）。调用方必须在真正 PATCH/POST 前检查 `allowed`；该函数本身不执行任何 Plane 写。

## 测试

`npx vitest run apps/harness/src/plane-sync.test.ts`：6 个用例。

1. 手工改字段 → startup/poll/webhook 三路只产生 1 条 `inbox`、1 条 `mailbox`、1 条 `external_change_detected`，摘要是旧值。
2. 删除 project → `mark_unavailable`，不抛异常，后续写前对账拒绝。
3. 权限 403 → `mark_unavailable`，mailbox `permission_revoked`。
4. 旧 `updated_at` → `repair_mirror`，摘要不回退、不唤醒。
5. 写前对账发现外部已改 → 拒绝写入、记 `plane_write_blocked`、不发 PATCH/POST。
6. 评论/仅 `updated_at` 变化 → 记评论事实但 0 mailbox；重复轮询不再新增 inbox。

## 未验证项

- **真实 webhook 未验证**：本地 Plane CE v1.4.3 无 webhook 端点（`docs/operations/plane-capability.md` §6）。当前 parser 只覆盖 fixture 的通用 payload；生产接入需按实际 payload 重新确认字段并补测。
- **权限撤销只覆盖 fixture 的 403**：真实实例的权限回收、token 失效与 401/403 的具体语义未复现；代码把 401/403 都当 `permission_revoked`。
- **删除只覆盖 fixture 的 404**：真实 Plane 的归档（archived）与删除（deleted）区分未验证；当前 404 统一视为删除，归档通过 `archived_at` 字段 diff 处理。
- **乱序只按 `updated_at` 比较**：Plane 无 CAS，且评论会推进 `updated_at`；真实并发下“旧 revision”是否稳定可比较未验证。比较仅用于拒绝回退，不用于写入互斥。
- **主进程接线未在本任务改动**：本模块提供四个触发入口；`main.ts` 现有 `pollExternal` 路径未切换到 pm-sync，接入时需登记 target 并把 `preWrite` 放到 Plane 写入前。