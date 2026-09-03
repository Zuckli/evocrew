# Plane + Agent Team Harness 全栈本地运行与运维指南

## 1. 拓扑概览

本地全栈由四个逻辑部分组成：

1. **PostgreSQL（`:55491`）**：承载 Harness 命令、租约、事件流与画像库（迁移 `001`–`011`）；
2. **Plane 后端（`:8000`）**：
   - 使用可选的扩展版 Plane API（`$PLANE_FORK_DIR/apps/api`，通过本地 compose 热挂载 `./apps/api:/code` 启动，暴露原生 `/api/v1/.../work-items/:id/relations/` `GET/POST/DELETE` 与 `/api/v1/.../projects/:id/pages/` `GET/POST/PATCH`）；
3. **Harness 服务栈（`:4110` API/BFF + `:4210` Harness + `:4310..` Workers）**：
   - 共用同一个 `VFS_ROOT`（`<DATA_DIR>`）挂载单机项目 VFS 与每次尝试的 APFS CoW 写层；
4. **Plane Fork Web 前端（`:3100`）**：
   - 位于 `$PLANE_FORK_DIR/apps/web`，通过 Vite 代理 `/api`、`/auth` → `:8000`、`/bff` → `:4110`，以及 `/uploads` → `:8090`（MinIO via CE proxy）。

### 关键：Plane `WEB_URL` / CORS 必须包含 `:3100`

否则在 `http://127.0.0.1:3100` 登录会触发 **CSRF Verification Failed**，页面上的 Home 会跳回 `http://localhost:8090`。

本地自托管环境文件：`$HOME/plane-selfhost/plane-app/plane.env`

```env
WEB_URL=http://127.0.0.1:3100
APP_BASE_URL=http://127.0.0.1:3100
CORS_ALLOWED_ORIGINS=http://127.0.0.1:3100,http://localhost:3100,http://localhost:8090,http://127.0.0.1:8090,http://localhost:3000,http://127.0.0.1:3000
```

修改后需重建 API 容器使环境变量生效：

```bash
cd "$HOME/plane-selfhost/plane-app"
docker compose -p plane-ce --env-file plane.env -f docker-compose.yaml -f docker-compose.local.yaml up -d api
```

浏览器请统一用 **`http://127.0.0.1:3100/...`**（不要混用 `localhost:8090` 的 cookie），必要时先清掉 `localhost` / `127.0.0.1` 下的 Plane cookie 再重新登录。

Vite 必须把浏览器 `Host: 127.0.0.1:3100` 原样转给 Plane API：MinIO 预签名上传 URL 由 `request.get_host()` 生成；若被改成 `:8000`，创建项目时封面上传会 `POST /uploads` → 404 并阻断建项。

---

## 2. 一键启动全栈

### 2.1 启动 Plane Fork API（首次或切换至全栈改造后端时）

```bash
cd "$HOME/plane-selfhost/plane-app"
docker compose -p plane-ce --env-file plane.env -f docker-compose.yaml -f docker-compose.local.yaml up -d
```

确保个人访问令牌保存在 `$HOME/plane-selfhost/.pat`（或通过环境变量 `PLANE_API_KEY` 传入）。

### 2.2 一键拉起 Harness + BFF + Workers + Plane Web

在 `agent-team-harness` 根目录执行：

```bash
export DATABASE_URL='postgres://postgres@127.0.0.1:55491/harness_dev'
export PLANE_BASE_URL='http://127.0.0.1:8000'
export PLANE_WORKSPACE_SLUG='probe-lab'
export PI_ENGINE='pi'
export PI_MODEL_PROVIDER='litellm'
export PI_MODEL_ID='deepseek-v4.1-flash'

npm run stack:plane
```

启动完成后访问 `http://127.0.0.1:3100/probe-lab/projects/`：

1. 点击右上角 **新建项目**：填写项目名称、项目描述，勾选「自动绑定 Agent Team」，拖拽上传初始附件（如 CSV/Markdown/代码文件）并提交；
2. 进入项目页面后，右下角自动弹出 **Leader & Worker 实时会话流（`LiveAgentDock`）**，可实时看到 Leader 读取 `inputs/` 附件与团队成员画像并输出工作项规划；
3. 顶部出现 **规划确认门禁横幅（`PlanConfirmationBanner`）**，此时可在下方工作项列表中任意微调任务或依赖边，确认无误后点击 **「同步当前工作项与依赖并启动执行」**；
4. 在项目浮窗/右侧分栏或点进任意 **工作项详情 / 侧滑抽屉**，实时观看各 Worker 的流式输出、`bash` 终端日志与交付后自动沉淀的 Hermes `SKILL.md`；
5. 全部工作项验收后，打开项目 **Pages** 查看《项目交付报告》，打开 **资产中心** 一键下载 SHA-256 校验通过的产物文件，打开 **Teams** 查看并管理各 Worker 沉淀的技能包。

---

## 3. 独立真模型自进化冒烟验收

无需手工点浏览器即可一键用真模型跑完「项目 1 白板执行与 Skill 提炼 → Plane Pages/资产交付 → 项目 2 专长匹配与 Pi 技能装载」全链路：

```bash
TEST_DATABASE_URL=postgres://postgres@127.0.0.1:55491/harness_test \
DATABASE_URL=postgres://postgres@127.0.0.1:55491/harness_test \
PI_ENGINE=pi PI_MODEL_PROVIDER=litellm PI_MODEL_ID=deepseek-v4.1-flash \
npm run smoke:self-evolution
```

期望输出 `status: "passed"`、`plane_delivery_pages_written: 1`、`graduated_workers` 非空且 `project2_loaded_skills` 命中项目 1 提炼出的技能 slug。
