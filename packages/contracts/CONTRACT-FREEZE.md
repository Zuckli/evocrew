# CONTRACT-FREEZE（WBS-1.1）

- 冻结范围：`packages/contracts`（类型 / zod schema / 错误码 / 兼容导出）。**不含**业务实现、Harness 行为、数据库语义。
- 契约版本：`CONTRACT_VERSION = 2`（新模块 v2）；`SCHEMA_VERSION = 1` 语义不变，仍只服务 v1 wire 兼容入口。
- 契约基线：按模块冻结核心类型、错误码、状态机迁移与事件白名单。
- 冻结方式：每个模块 strict 对象 + 显式判别联合；`z.unknown` 只作为 payload 容器，由 registry `superRefine` 立即收敛到具体 schema；JSON 自由值仅出现在 `provider_payload` 类扩展边界。

## 1. 模块清单与 owner/consumer

| 模块 | 内容 | Owner | Consumer（含 ACT） |
| --- | --- | --- | --- |
| `common.ts` | id/revision/digest/streamSeq/pageCursor/timestamp、`Page<T>`、`EvidenceRef`、`AllowedAction`、`JsonValue` | WF1 | 全模块；WF6/7（ACT-CONTRACTS、ACT-UI） |
| `errors.ts` | 错误码枚举、`STATUS_BY_CODE`、`httpStatusForErrorCode`、`ErrorEnvelope`+details 联合 | WF1 | WF2/3/5/6；ACT-CONTRACTS |
| `lifecycle.ts` | 16 个状态机枚举 + 迁移表 + `canTransition` | WF1 | WF2/4/6；ACT-ROUTING、ACT-RECOVERY、ACT-JOBS |
| `commands.ts` | 28 个 command kind、payload registry、`CommandEnvelopeV2`、team/leader proposal | WF1（形状）→ WF2 | WF2/3/5/6/7；ACT-CONTRACTS、ACT-ROUTING |
| `activation.ts` | `ActivationLease`、三分支 context、`ExecutionFence`、claim/renew/events/checkpoint/restore/settle | WF1（形状）→ WF4 | WF4/6/7；ACT-RECOVERY、ACT-LEADER |
| `context-manifest.ts` | `ContextManifestV2`、`ActionSlot`、`SnapshotPublication` | WF1 → WF4 | WF4；ACT-RECOVERY、ACT-SECURITY |
| `worker-events.ts` | 8 个严格 Worker 事件 + batch/ownership | WF1 → WF4 | WF4/6；ACT-LEADER、ACT-SECURITY |
| `modules.ts` | store/port 接口、`TypedAdapterResult`、`CapabilityProfileV2`、`ModuleContext` | WF1 | WF2/3/4/5；ACT-CONTRACTS、ACT-JOBS |
| `pm.ts` | PM 记录 envelope、protected command/receipt、幂等与条件写能力声明 | WF1 → WF5 | WF5/7；ACT-PLANE、ACT-APPROVAL |
| `source-mapping.ts` | project/issue 映射判别联合、`issue-links`、webhook、跨项目移动 | WF1 → WF5 | WF5/6/7；ACT-PLANE |
| `capabilities.ts` | capability 三元状态、job 配置、独立 inference、升级规则 | WF1 → WF6 | WF6/7；ACT-PLANE、ACT-JOBS |
| `conversations.ts` | 会话消息/分页/SSE 扁平 wire、decision.recorded、v2 幂等 body | WF1 | WF6/7；ACT-UI、ACT-ROUTING |
| `decisions.ts` | 决策意图/路由/team choice、`DecisionView`、presentation、override | WF1 → WF2 | WF2/6/7；ACT-ROUTING、ACT-UI |
| `run-view.ts` | `RunPhase`/progress/`RunSummary`(v2)/`RunView`/timeline + legacy summary | WF1 | WF6/7；ACT-UI |
| `public-events.ts` | 26 个公共事件 payload 白名单、v2 header/envelope、v1 legacy 包裹、游标提示、workspace 摘要流 | WF1 → WF6 | WF6/7；ACT-UI、ACT-SECURITY |
| `approval-requests.ts` | 审批视图/决策 body/200-202 结果、policy 请求与变更事件 | WF1 | WF5/6/7；ACT-APPROVAL |
| `side-chat.ts` | 只读上下文、幂等查询、草稿 | WF1 | WF6/7；ACT-UI |
| `members.ts` | binding/member/fork/team/routing 视图 | WF1 | WF3/6；ACT-CONTRACTS |
| `memory.ts` | 经验版本视图、可见性/适用性/内容引用 | WF1 | WF3/6；ACT-CONTRACTS |
| `assets.ts` | V1–V4 校验、availability、上传 intent/complete、transfer 视图、列表查询 | WF1 | WF3/6/7；ACT-ASSETS |
| `jobs.ts` | 资源形状、lease observation/terminal proof、job 提交/观测/视图 | WF1 → WF4 | WF4/6/7；ACT-JOBS |
| `recovery.ts` | recovery plan/view/directive、reclaim 请求与工作流 | WF1 → WF4 | WF4/6/7；ACT-RECOVERY |
| `fixtures/` | 6 组脱敏正/负例 | WF1 | 全体；回归基线 |
| `index.ts` | 保留全部 v1 导出 + `export *` 新模块 | WF1 | 全体 |

## 2. 与 CONTRACTS.md 的差异（均已确认，不是实现偷懒）

1. **command 迁移表**：`packages/domain/src/common.ts` 的 `awaiting_pm` 不允许 → `awaiting_approval`；本包 `commandTransitions` **允许**该边（§8 Command 行把两态并列为 `accepted→awaiting_pm/awaiting_approval`）。契约取更宽的显式边，domain 需在 WF2 对齐；不改 domain 行为，仅记录差异。
2. **`RunSummary` 重名**：本包 v2 `RunSummary` 与 `apps/harness/src/runs.ts` 的 legacy 形状同名不同构。`legacyRunSummarySchema` 保留旧字段名以支持迁移；apps 仍用本地类型，未改任何 `apps/**` 行为。
3. **错误码集合**：CONTRACTS.md §4.4 未定义独立的 `activation_lease_unknown`；未知/失租统一落到既有 `execution_lease_fenced`。`*_not_found` 由 `errorEnvelopeSchema` 的 `^[a-z0-9_]+_not_found$` 正则承接，未进枚举（避免无限集合）。
4. **Asset 状态拆分**：CONTRACTS.md §7.2/§8 用单一链 `uploading→uploaded_unverified→verified→registered`；本包按 wire 拆为 `assetTransferStateSchema`（含 `uploaded_unverified`）+ `assetAvailabilitySchema`（`available/missing/quarantined/tombstoned`）+ `assetRegistrationSchema`。上传 complete 只返回 `uploaded_unverified`，`AssetVersionView.validation` 只有 V1–V4，因此"未校验"由 `registration.state:"pending"` 表达。
5. **DecisionIntent 枚举**：CONTRACTS.md §3.1 的 `new_project/attach_to_existing/ask_user` 是 routing decision，不是 intent；`decisionIntentSchema` 固定为 `ask_status/clarify/deliver_project/change_requirement/accept_delivery`，`routingDecisionSchema` 单独承载前者。
6. **`idSchema` 只约束长度 1..300**：CONTRACTS.md 未给 id 字符集，冻结为最小共同约束；前缀语义（`prj_`/`wi_` 等）作为约定留给实现，不做 schema 强校验。
7. **审批过期时间**：`expires_at`/`max_expires_at` 为 Unix 毫秒整数（`epochMillisSchema`），其余时间戳为 ISO-8601 字符串；与 §3.1 审批示例一致。

## 3. 未验证 / 不可冻结项

- **外部能力（保持 unverified）**：Plane 条件写是否真原子 CAS、Plane 幂等保留期与参数冲突语义、K8s lease 终局证明、PM receipt 掉响应可查回——均无真实 smoke 证据。契约只声明形状与 `mode/verified` 字段，不得据此视为闭环（`capabilities.ts`、`pm.ts`）。
- **`CapabilityProfile` 升级为 verified**：需要 `probe_run`/`real_smoke`/`provider_receipt` 证据；当前仓库内无此类证据，全部按 unverified 处理。
- **公共事件时间为权威时钟**：`occurred_at`/`observed_at` 的先后不作为 commit 水位；`snapshot.published` 才可推进投影。若未来需要时钟单调性证明，需新增契约。
- **`contextManifestV2Schema` 的 `missing_context` 语义**：可表达"缺失但可继续"，但"何时必须阻断"属宿主策略，未在此冻结。
- **`workspaceRunSummaryListSchema` 的 `stream_id` 形态**：`workspace:<id>:summary:v1` 为本次冻结约定，CONTRACTS.md 只写了 workspace 摘要流存在，未固定字符串。
- **v1 兼容解码边界**：`legacyWorkerEventSchema`（自由 kind/payload）与 `legacyProjectSseWireSchema` 仅可走显式兼容入口，禁止新代码直接把 v1 对象当 v2 使用。