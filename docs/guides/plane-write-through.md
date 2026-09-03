# Plane 写通验证管线（WBS-5.9）

实现：`packages/adapters/src/plane-write-verify.ts`（`PlaneWriteVerifier.applyProtectedWrite`），
复用 `plane-protected.ts` 的字段白名单、写派发与回读，不改 `packages/db`、`apps/api`、`apps/worker`。
真实链路脚本：`scripts/plane-write-e2e.ts`（`npm run plane:write-e2e`）。
测试：`packages/adapters/src/plane-write-verify.test.ts`（本地 fixture HTTP 假 Plane，不连真实实例）。

> **本轮未对真实 Plane 执行任何写请求。** 代码与夹具测试全部离线；`plane:write-e2e` 在缺少
> `PLANE_WRITE_OPT_IN=1` 时直接 `exit 2` 拒绝，默认 dry-run，只有 `--apply` 才会写入。真实执行需要
> 用户显式授权（opt-in + 明确 workspace），当前尚未授权。

## 这不是 CAS

Plane CE 1.4.3 **没有**原子条件写：`If-Match` 伪值仍返回 2xx、无 `ETag`/`Last-Modified`、两次陈旧 PATCH
后写覆盖前写、未知字段 2xx 但不生效（`docs/operations/plane-capability.md` §3/§5）。

本管线的结论都来自「写后立即回读」：

- 只能**检测**写入是否真的落地，不能**原子阻止**并发覆盖；
- 基线里的 `revision` 是 Plane 的 `updated_at`，仅作记录与差异说明，不是 CAS 令牌；
- `confirmed` 只代表「本次请求发出后、回读那一刻，字段与期望一致，且没有观察到并发改动」；
- 两次成功写之间仍可能被第三方覆盖，上游必须按单一写入 lane 串行化（`pm-sync` 写前对账同理）。

## 顺序与三态

`applyProtectedWrite(plan)` 固定按以下顺序执行，任何一步失败都不会「当作成功」继续：

1. **字段白名单**：`RejectUnknownFields`（未知字段 `plane_unknown_field`；Plane 接受但不生效的字段
   `plane_field_unavailable`）。失败时**零请求发出**（不读也不写）。
2. **读取当前版本**：仅更新类写入（`issue_update`）需要，记录基线摘要（`fields`、`digest`、
   `revision`、`observed_at`）。读不到基线 → 拒绝，不盲写；缺 `project_id`/`issue_id`/
   `expected_revision` 同样本地拒绝（`plane_target_required` / `expected_revision_required`）。
3. **写入**：`planeWriteDispatch`，请求仍走 `PlaneNativeClient` 的持久 journal（同 key 不重复派发）。
4. **回读逐字段比对**：`planeWriteReadBack` 读同一对象；写入字段逐个比对（`comment_html` 按前缀，
   因为 Plane 会回显 request marker 后缀）。
5. **三态结论**。

| 结论 | 语义 | `dispatched` | 本地镜像 | 调用方 |
| --- | --- | --- | --- | --- |
| `confirmed` | 每个写入字段都回读到期望值，且回读时没有其它字段相对基线被改动 | `true` | 更新（`mirror_updated=true`） | 可继续 |
| `unconfirmed` | 写请求已发出，但结果无法确认：回读不符 / 回读不可用 / 写入窗口被外部改动 / 写冲突 | `true` | **不更新** | 必须当失败处理，保留 `diff` 与 `external_fields` |
| `rejected` | 本地或用写前检查拒绝，Plane 侧没有被本次请求改动过 | `false`（正常） | 不更新 | 修正输入或能力后重试 |

`unconfirmed` 的原因值：

- `plane_read_back_mismatch`（可被 `plan.mismatch_reason` 覆盖）：写入字段没回读到期望值；
- `plane_external_edit_during_write`：写入字段都对，但基线中未被本次写入的字段在回读时已变化；
- `plane_read_back_unavailable`（可被 `plan.read_back_reason` 覆盖）：回读失败（网络/5xx/未知回执）；
- 写派发本身失败时沿用 `PlaneNativeClient` 的原因（如 `plane_revision_conflict`），
  `conflict`/`outcome_unknown` 映射为 `unconfirmed`，`rejected`/`capability_unavailable` 映射为 `rejected`。

`diff[]` 每项为 `{ field, source: 'write' | 'external', expected_digest, observed_digest }`：
`source='write'` 是「写了但没回读到」，`source='external'` 是「写窗口内被别人改了」。

## 幂等 request_key

- 同一 `request_key` 只执行一次；重放返回首次结果（`replay: true`），**不再发任何请求**（含读）。
- 并发调用按 key 串行化，第二次进入时命中首次结果，Plane 侧只看到一次派发。
- 同一 key 携带**不同 payload** → `rejected` / `plane_request_key_payload_conflict`，`dispatched=false`；
  首次结果仍是权威，不会被覆盖。
- 幂等表在进程内存（`PlaneWriteVerifier` 实例级）；跨进程的「不重复派发」由
  `PlaneNativeClient` 的持久 journal 保证。两者叠加后，进程重启不会重复写，但重启后的回读会重新执行。

## 本地镜像契约

```ts
interface PlaneWriteMirror { save(record: PlaneMirrorRecord): Promise<void> }
```

- 只有 `confirmed` 才调用 `save`；`unconfirmed`/`rejected` 一律不写镜像（测试断言 `mirror.records` 为空）。
- 记录内容是远端观测摘要：`fields`（字段摘要）、`values`（原始值）、`remote_revision`、`observed_at`，
  不包含 harness 计划，也不写 `project_projections`/`work_items`/`commands`。
- 远端写成功但镜像写失败：结论仍是 `confirmed`（远端事实），`mirror_updated=false` 且
  `reason='plane_mirror_write_failed'`，调用方需自行修复镜像；不得把这种情况当作「写失败」重试，
  否则会重复写。
- 目前**未**把 `pm-sync` 的 `PlaneSyncStore.registerTarget` 直接接到该端口：适配层需要由调用方按
  target/`seen_comments` 语义包装，避免把 probe 写入混进对账摘要。

## 真实链路脚本

`npm run plane:write-e2e` 有三重闸门，默认拒绝：

```bash
$ npm run plane:write-e2e
{"status":"refused","reason":"real-plane write requires PLANE_WRITE_OPT_IN=1 and an explicit target workspace"}
$ echo $?
2
```

| 条件 | 行为 |
| --- | --- |
| 无 `PLANE_WRITE_OPT_IN=1` | 打印上面这行 JSON，`exit 2`；不读取 Plane 配置、不建客户端 |
| 有 opt-in，无 `PLANE_WRITE_WORKSPACE` | `{"status":"refused","reason":"real-plane write requires PLANE_WRITE_WORKSPACE naming the target workspace (must equal PLANE_WORKSPACE_SLUG)"}`，`exit 2` |
| `PLANE_WRITE_WORKSPACE` 与 `PLANE_WORKSPACE_SLUG` 不一致 | `{"status":"refused","reason":"PLANE_WRITE_WORKSPACE does not match PLANE_WORKSPACE_SLUG"}`，`exit 2` |
| 闸门通过但未给 `--apply`（默认 dry-run） | 打印 `status=dry_run` 的操作序列（5 步：建 project、建 issue、受保护更新、删 issue、删 project）并从 `exit 0` 返回；不发请求 |
| 闸门通过且给 `--apply` | 真正执行（本任务未运行） |

`--apply` 之后的真实执行要点：

- 只创建 `harness_probe_` 前缀的 project/issue（`harness_probe_project_<nonce>` /
  `harness_probe_issue_<nonce>`），PATCH 后回读校验 `harness_probe_issue_<nonce>_updated`；
- 结束时清理：先删 issue（删前重读名字必须以 `harness_probe_` 开头），再用
  `deleteOwnedProject` 删 project（要求 journal 里就是本次创建、且 `external_source=harness`）；
- 报告（stdout + `PLANE_WRITE_DATA_DIR`（默认 `.data/plane-write-e2e/<nonce>`）下的 `report.json`）列出
  `created[]`、`deletions[]`（被删除的 id 与 HTTP 码）、`residual[]`（删完仍能读到的 id，正常为空）、
  `write.diff`、`mirror`；
- 退出码：`0` 通过、`1` 失败（`{"status":"failed","stage":...}`，不打印响应体/凭据）、
  `2` 拒绝、`3` 清理未确认。

## 夹具测试

`npx vitest run packages/adapters/src/plane-write-verify.test.ts`（11 个用例，本地 HTTP 服务模拟 Plane）：

1. 写成功且回读一致 → `confirmed`，镜像更新一次，基线记录 `revision`。
2. 服务器 200 但回读旧值 → `unconfirmed`，`diff=[{field:'name',source:'write'}]`，镜像**不变**。
3. 未知字段 → 本地 `rejected`，`requests` 为空（零请求）。
4. Plane 接受但不生效的字段（`cycle_id`）→ 写前 `rejected`，零请求。
5. 同 `request_key` 重放 → `replay=true`、请求数不变、PATCH 只有 1 次。
6. 同 `request_key` 并发 → 只派发 1 次，两个结果都是 `confirmed`，其中一个是重放。
7. 同 key 不同 payload → `rejected` / `plane_request_key_payload_conflict`，首次结果不被覆盖。
8. 读基线后、写入前被外部改（PATCH 期间另一写者改 `state`）→ `unconfirmed`，
   `external_edit=true`，`external_fields=['state']`，镜像不更新。
9. 回读失败（PATCH 后 GET 500）→ `unconfirmed` / `plane_read_back_unavailable`，镜像不更新。
10. 创建类写入没有基线 → 仍可 `confirmed`，`baseline=null`。
11. 远端 `confirmed` 但镜像写失败 → `confirmed` + `mirror_updated=false` + `plane_mirror_write_failed`。

## 未验证项

- **真实 Plane 未执行**：本轮只有 fixture 与 dry-run 输出，没有任何真实 POST/PATCH/DELETE。
  `harness_probe_` 命名、identifier 约束、DELETE issue/project 的状态码都只在代码层推断。
- **无 CAS 的边界**：回读能发现「写后不一致」，但无法阻止两个写者互相覆盖；两次写都很短且都回读
  一致时，本管线不会报冲突。
- **外部改动的判定依赖 `OBSERVED` 字段集**：`updated_at`、`sequence_id`、评论等易变字段被排除，
  因此「写窗口内只新增了评论」不会被标记为 `external_edit`（评论由 `pm-sync` 单独对账）。
- **幂等表是进程内内存**：跨进程只靠 `PlaneNativeClient` journal；若 journal 丢失，同 key 重放会重新派发。
- **镜像端口未接到 pm-sync**：见上文「本地镜像契约」。