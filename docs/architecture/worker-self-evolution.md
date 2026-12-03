# Worker 画像库与 Hermes 式自进化闭环设计

状态：已实现并经真实模型跨项目验证（2026-11-14）

## 1. 核心理念

参照 Hermes Agent 的技能系统（`SKILL.md` 渐进式披露、`skill_manage` 靶向演进、`MEMORY.md` 冻结快照与防篡改审计账本），为团队内每个长期存续的 Worker 成员建立独立的**画像库（Persona & Skill Store）**，打通「白板承担 → 交付验收 → 反思提炼 Skill → 下次项目精准匹配并加载进 Pi」的完整自进化闭环。

```mermaid
flowchart LR
  blank["白板 Worker (is_blank_slate=true)"] -->|"承担首个项目子任务"| exec["Pi CoW 沙箱执行"]
  exec -->|"submit_deliverable"| review["Leader 验收通过 (accept)"]
  review -->|"自动触发受限反思会话"| reflect["worker_reflection"]
  reflect -->|"skill_manage(create/patch) + memory_manage"| store["画像库 (member_profiles + member_skills)"]
  store -->|"is_blank_slate=false + 聚合专长标签"| nextPlan["下一项目 Leader 纵览规划"]
  nextPlan -->|"按专长/Skill 优先指派"| loadPi["注入 ContextManifest 装载进 Worker Pi"]
```

---

## 2. 数据库模型（迁移 `011`）

定义于 [`packages/db/migrations/011_up.sql`](../../packages/db/migrations/011_up.sql) 与 [`packages/db/src/persona.ts`](../../packages/db/src/persona.ts)：

1. **`member_profiles`**：
   - 主键 `(tenant_id, member_id)`；
   - `display_name`、`bio`（擅长领域摘要）、`specialty_tags text[]`（从活跃技能自动聚合）；
   - `bounded_memory text`：严格限制 `<= 2200` 字符（对齐 Hermes `MEMORY.md` 容量上限，超出时返回 `overflow_chars` 要求模型先合并精简，不静默丢弃）；
   - `runner_config jsonb`：`thinking_level`、启用扩展列表、`enable_self_evolution` 开关；
   - `is_blank_slate boolean`：新成员默认为 `true`；首次创建有效 `active` 技能后自动毕业转为 `false`。
2. **`member_skills`**：
   - 存储兼容 `agentskills.io` / Hermes 标准的结构化技能包：
     - `slug`（kebab-case 唯一标识）、`name`、`description`（`<= 80` 字符，专供 Level-0 目录低 token 注入）、`category`、`tags`；
     - `skill_md`（带标准 YAML frontmatter 的完整 Markdown 正文）；
     - `supporting_files jsonb`（支持 `scripts/`、`templates/`、`references/`、`assets/` 附属文件按需加载）；
     - 治理状态：`status`（`active | stale | archived`）、`pinned`（禁止删除与自动归档）、`locked`（禁止 Agent 会话改写，仅人工可改）、`use_count`、`last_used_at` 及来源追溯（`source_project_id`、`source_workitem_id`、`source_attempt_id`、`content_sha256`）。
3. **`member_skill_ledger`**：
   - 挂有 `immutable_record()` 数据库触发器的不可变演进账本，记录每次 `create`、`patch`、`rewrite`、`write_file`、`fork_inherit`、`pin`、`lock` 的前后 SHA-256 与来源尝试。

---

## 3. Pi 会话装载与渐进式披露（Role Extension）

由 [`packages/role-extensions/src/hermes-persona.ts`](../../packages/role-extensions/src/hermes-persona.ts) 与 [`apps/worker/src/role-host.ts`](../../apps/worker/src/role-host.ts) 协同完成：

1. **会话启动冻结快照注入（System Prompt）**：
   - 注入格式化的 `MEMORY (your personal notes) [XX% — N/2,200 chars]` 快照（会话中途修改落库但不改当前系统提示词，保护 LLM 前缀缓存）；
   - 注入 **Level-0 技能目录**（仅含 `slug`、`category`、`<=80` 字描述与附属文件列表）。
2. **运行时按需披露与演进工具**：
   - `skills_list()`：列出 Level-0 技能目录；
   - `skill_view(name, file_path?)`：Level-1 加载完整 `SKILL.md`，Level-2 加载指定附属脚本/模板，并在服务端原子递增 `use_count`；
   - `skill_manage(action, ...)`：支持 `create`、局部 `patch(old_string, new_string)`、整篇重写、`write_file`、`remove_file`、`delete`；
   - `memory_manage(operations)`：支持 `add`、`patch`、`remove` 批量原子更新；
   - `update_persona_summary(bio, specialty_tags)`：刷新个人画像摘要供后续项目 Leader 检索匹配。
3. **安全护栏**：
   - **租约围栏（Lease Fence）**：Worker 进程不直连数据库，所有技能/记忆读写均经 `/internal/leases/:id/persona/*` 校验 `ownedLease`（权威 epoch、binding generation、租约未过期）；
   - **内容安全扫描（`scanHermesContent`）**：拦截零宽不可见 Unicode 注入、硬编码密钥字面量（`sk-...`、`ghp_...`、`AKIA...`、`Bearer ...`）、SSH 后门写入与提示词越狱指令；
   - **并行分支继承**：当专长 Worker 因并行任务触发 `Repository.fork` 时，`inheritMemberPersonaOnForkTx` 自动将画像、`bounded_memory` 与全部 `active` 技能快照继承至新分支成员并写入 `fork_inherit` 审计记录。
