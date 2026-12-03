# Plane × Leader + Worker 全栈闭环架构设计

状态：已实现并真机验证（2026-11-14）

## 1. 设计目标

在不引入 Superagent（PM 层）自动指派的前提下，支持人类直接在 Plane 中手动创建项目（填写项目描述、拖拽上传任意初始附件），由 Agent Team Harness 自动完成：

1. **自动接管与团队绑定**：项目创建后自动绑定一个空闲或低负载团队（若租户尚无团队，自动初始化含 1 名 Leader + 3 名零经验白板 Worker 的默认团队），并初始化单机项目 VFS 与 CoW 沙箱；
2. **Leader 纵览与原生依赖规划**：Leader 在只读挂载的沙箱中检视 `PROJECT_BRIEF.md`、`inputs/` 初始附件以及团队成员画像库（专长成员 vs 白板成员），输出带串并行依赖边的结构化工作项，并同步为 Plane 原生 Issues 与 `blocked_by` 关系（过滤掉 `__leader_plan__` 等内部系统保留项）；
3. **规划确认门禁（Plan Confirmation Gate）**：规划完成后停在 `awaiting_plan_confirmation`，人类可在 Plane 看板/列表中微调工作项或 `blocked_by` 依赖边，点击「同步当前工作项与依赖并启动执行」后，Harness 双向对账最新关系并校验无环后启动 Ready-Set 派发；
4. **沙箱执行与专长/白板调度**：优先匹配已沉淀相关 Hermes Skill 的专长 Worker（繁忙则连同画像与技能快照 `fork`），无匹配经验时直接指派空闲白板 Worker（并行超出白板人数时自动扩容新白板 Worker）；
5. **三位一体交付回写**：每个子任务经 Leader 验收后提交至项目 VFS `deliverables/<workitem_id>/` 并登记为 SHA-256 `verified` 项目资产；全部子任务验收并完成自进化反思后，Leader 执行 `__leader_deliver__` 汇总写回 **Plane 项目原生 Pages（《项目交付报告》）**、**Plane 项目描述（保留原需求并追加交付区块）** 与 **Plane 项目资产中心（Asset Center）**；
6. **全页面实时流式会话**：在 Plane 项目全局布局（浮窗 / 右侧停靠分栏 `LiveAgentDock` + `/agent` 协作页）及工作项详情页/侧滑抽屉（`IssueAgentRun`）中毫秒级直通 SSE 输出 Leader 与各 Worker 的思考流、正文增量、`bash` 命令输出与 Hermes 技能加载/沉淀卡片。

---

## 2. 单机项目 VFS 与 Per-Attempt CoW 写层

采用单机项目级 CoW VFS 沙箱方案，在 [`packages/adapters/src/workspace-vfs.ts`](../../packages/adapters/src/workspace-vfs.ts) 实现：

- **项目持久基线目录**：`<VFS_ROOT>/vfs/<tenant>/<project_id>/rev-<n>/`
  - `PROJECT_BRIEF.md`：项目名称、ID、需求描述与当前 VFS 版本；
  - `inputs/`：建项目时上传并通过 SHA-256 校验的所有初始附件；
  - `deliverables/<workitem_id>/`：经 Leader 验收提交的各子任务产物（下游依赖任务挂载新写层时立即可读）；
  - `team-assets/`：团队级共享参考文件。
- **每次尝试独占写层**：`<VFS_ROOT>/layers/<attempt_id>/`
  - 在 macOS APFS 上优先使用 `/bin/cp -cR` 零拷贝克隆（非 APFS 自动回退复制）；
  - 元数据保存在同级 `<attempt_id>.meta.json`（不污染工作树），记录基线版本与文件哈希表；
  - **提交权只在 Leader**：Worker 只能调用 `submit_deliverable` 生成加密摘要证据，只有 `reviewSettledResult` 判定 `accept` 时才调用 `commitAttemptDeliverables` 发布 `rev-<n+1>` 并登记 `verified` 资产；被回收或返工的旧尝试调用 `fenceAttemptLayer`，任何迟到提交直接拒绝。

---

## 3. Plane 前后端改造契约

### 3.1 Plane Django API（可选外部扩展，`$PLANE_FORK_DIR/apps/api`）

| 端点 | 方法 | 作用 | 代码位置 |
|---|---|---|---|
| `/api/v1/workspaces/<slug>/projects/<project_id>/work-items/<issue_id>/relations/` | `GET / POST / DELETE` | 读取、创建与按 `related_issue` 幂等删除 `blocked_by` 等原生工作项依赖关系 | `plane/api/views/issue.py`、`plane/api/urls/work_item.py` |
| `/api/v1/workspaces/<slug>/projects/<project_id>/pages/` | `GET / POST` | 创建项目交付文档 Page（自动开启 `project.page_view = True`） | `plane/api/views/page.py`、`plane/api/urls/page.py` |
| `/api/v1/workspaces/<slug>/projects/<project_id>/pages/<page_id>/` | `GET / PATCH / DELETE` | 更新交付文档 HTML（重置 `description_binary = None` 确保前端富文本编辑器重新水合） | `plane/api/views/page.py` |

### 3.2 Harness 对接与流式端点

| 端点 | 方法 | 作用 | 代码位置 |
|---|---|---|---|
| `/v1/pm/plane-projects/intake` | `POST` | 接管手动新建的 Plane 项目、自动绑团、免重入映射 `plane_project_id` 并开启规划门禁 | `apps/harness/src/plane-intake.ts` |
| `/v1/projects/:id/context-ready` | `POST` | 将已校验附件物化至 VFS `inputs/` 并投递规划唤醒消息 | `apps/harness/src/plane-intake.ts` |
| `/v1/projects/:id/plan/confirm` | `POST` | 拉取最新 Plane Issues 与 `blocked_by` 关系双向对账、校验 DAG 无环并放行派发 | `apps/harness/src/plane-intake.ts` |
| `/v1/projects/:id/plan/replan` | `POST` | 重新加锁规划门禁并向 Leader 发送人工调整要求 | `apps/harness/src/plane-intake.ts` |
| `/v1/projects/:id/pm/issue-links` | `GET` | 查询 `plane_issue_id ↔ harness_workitem_id` 双向映射 | `apps/harness/src/plane-intake.ts` |
| `/v1/projects/:id/agent-sessions` | `GET` | 列出项目下 Leader 与各 Worker 会话及注入的成员画像/技能目录 | `apps/harness/src/stream-hub.ts` |
| `/v1/projects/:id/agent-sessions/stream` | `GET (SSE)` | 基于内存发布订阅 + PostgreSQL `LISTEN/NOTIFY` 的项目全会话毫秒级多路复用实时流 | `apps/harness/src/stream-hub.ts` |
| `/v1/projects/:id/agent-sessions/:attemptId/stream` | `GET (SSE)` | 单工作项/单尝试实时 SSE 流（BFF 零缓冲直通） | `apps/harness/src/stream-hub.ts`、`apps/api/src/bff/routes.ts` |

### 3.3 Plane Web UI（可选外部扩展，`$PLANE_FORK_DIR/apps/web`）

- **新建项目弹窗**：`core/components/projects/create/agent-intake-section.tsx` + `root.tsx`（团队自动分配/指定选择 + 多附件浏览器端 SHA-256 计算、分片上传与服务端校验进度条）；
- **项目全局确认台与实时会话舱**：`projects/(detail)/[projectId]/layout.tsx` 挂载 `PlanConfirmationBanner` 与 `LiveAgentDock`（支持底部胶囊、悬浮窗、右侧停靠分栏三种形态，随时切换查看 Leader 与各 Worker 实时流）；
- **工作项内嵌实时流**：`core/components/issues/issue-detail/agent-run.tsx` 同时挂载在完整详情页（`main-content.tsx`）与看板/列表侧滑抽屉（`peek-overview/view.tsx`）。
