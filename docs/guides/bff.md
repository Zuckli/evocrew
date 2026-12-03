# BFF 身份映射与权限边界（WBS-6.1）

浏览器不再持有 Harness 共享 token。Plane 登录态（`session-id` cookie）由 BFF 校验，换取短期 HMAC 凭证；所有 Harness 调用经 `/bff/harness/*` 代理，由服务端注入内部服务 token。

## 1. 端点

| 方法 | 路径 | 作用 |
|---|---|---|
| `POST` | `/bff/session` | 用 Plane `session-id` cookie 换取短期凭证，返回 `{token, expires_at, actor}` |
| `GET` | `/bff/capabilities` | 返回当前 actor 实际可用的能力（按 live 会话重新计算） |
| `ALL` | `/bff/harness/*` | 校验凭证 + live Plane 会话后转发到 Harness `/internal/*` |

`POST /bff/session` 与所有变更型代理请求必须带 `x-bff-session: <非空>` 自定义头（值不敏感，仅用于证明请求来自可设置自定义头的同源 JS，而非跨站表单）。代理请求用 `Authorization: Bearer <短期凭证>` 携带凭证。

## 2. 令牌生命周期

- 格式：`bff1.<base64url(payload)>.<base64url(HMAC-SHA256)>`，签名输入为 `bff1.<payload>`。
- payload 绑定 `v, tenant, actor_id, projects, can_approve, role, iat, exp`；`projects` 是签发时的快照。
- TTL 默认 **900 秒（15 分钟）**，由 `BFF_SESSION_TTL_SECONDS` 覆盖；`expires_at` 为 UTC ISO 时间。
- `BFF_SIGNING_KEY` 从环境读取，**缺失或短于 16 字符时启动失败**；代码中没有默认密钥。
- 凭证不落盘、不写 cookie；响应统一 `cache-control: no-store`，浏览器应只放内存。
- 过期、签名错误、版本错误、payload 结构不合法一律 401，不降级为匿名访问。

## 3. 身份映射与 fail-closed

Plane 校验结果需提供 `user_id`、workspace slug 与项目成员集合（`/auth/me` 未返回项目时，BFF 再读 workspace 项目列表）。

- `actor.id` = Plane user id。
- `tenant` = `BFF_TENANT_MAP[workspace_slug]`；默认映射 `probe-lab:demo`，也支持 JSON 对象 `{"probe-lab":"demo"}`。
- workspace slug 没有映射 → **403 `bff_tenant_unmapped`**，绝不回退到 `*`。
- Plane 返回通配项目范围 → **403 `bff_scope_wildcard_forbidden`**；映射表里出现 `*` 直接启动失败。
- 每次代理请求都重新校验 Plane 会话，并把授权范围收敛为「凭证中的 projects ∩ 当前 Plane 项目成员」。成员被移除后，即使凭证未过期也会立即失去该项目权限。
- 直接访问 `/bff/harness/projects/<id>` 或 `/bff/harness/policies/<id>` 时，`<id>` 不在收敛后的范围内 → 403 `project_forbidden`；`/internal/projects` 列表响应也按该范围过滤。

## 4. 撤销传播

1. 管理员在 Plane 撤销会话/登出 → 下一次 `POST /bff/session` 或任意 `/bff/*` 调用收到 Plane 401/403/404。
2. BFF 将该结果视为 `null`，立即返回 **401 `bff_session_revoked`**。
3. 项目成员被移除 → 下一次调用按 live 成员重算范围，敏感路径直接 403。
4. 没有任何身份校验缓存；撤销不需要等待 TTL，也不会返回旧的成功响应。

## 5. CSRF 与来源

- 变更型请求（非 GET/HEAD/OPTIONS）必须同源：`Origin` 的 host/protocol 与请求一致，或命中 `BFF_ALLOWED_ORIGINS`；否则 **403 `bff_origin_forbidden`**。
- 变更型请求缺少 `x-bff-session` → **403 `bff_csrf_header_required`**。
- GET 若带 `Origin` 且跨源同样 403；不带 `Origin` 的同源读取允许。
- Plane 的 `session-id` cookie 保持 `SameSite=Lax`（由 Plane 设置），BFF 不复制、不重设该 cookie。

## 6. 故障降级

| 故障 | 返回 |
|---|---|
| Plane 不可达 / 5xx / 超时 | **503 `bff_identity_unavailable`**（fail-closed，不放行） |
| Harness 不可达 / 超时 | **503 `harness_unavailable`** |
| 未配置该 tenant 的 Harness 连接 | **503 `harness_unavailable`** |
| 凭证无效/过期/会话撤销 | **401** |
| 未映射 tenant / 跨源 / 越权项目 | **403** |

任何错误都不会被转换成 200；BFF 响应均带 `no-store`，避免撤销后仍读到缓存。

## 7. 代理细节与密钥隔离

- `/bff/harness/projects` → Harness `/internal/projects`；已带 `/internal` 前缀的路径原样转发。
- 注入：`authorization: Bearer <内部服务 token>`、`x-harness-tenant`、`x-harness-actor-id`、`x-harness-actor-projects`、`x-harness-actor-can-approve`。
- 丢弃：浏览器 `cookie` 与浏览器 `authorization`，内部 token 永不回传。
- Harness 响应中的内部 token / 签名密钥会被替换为 `[redacted]` 后再返回浏览器。
- 代理当前为缓冲式（非流式）JSON 转发；SSE 需走已有 `/v1/*` 通道或后续单独实现。
- **资产下载两处特殊处理**（`docs/operations/api-members-assets.md` 的公共契约在这里同样成立）：
  - 下载票据：Harness 内部只认 `path: /internal/downloads/<ticket>`，代理改写为 `download_url: /v1/downloads/<ticket>` 并去掉 `path`；浏览器侧 `download_url` 缺失会让 fetch 落到 `/bff/harnessundefined` 并得到一个无错误码的 404（UI 只能显示「内容不存在或不在你的可见范围内」）。
  - 票据兑换（`GET /internal/downloads/<ticket>`）：走 `forwardRaw` 原样回传字节，不用 `forward`（它按 UTF-8 解码，会毁掉二进制产物）；响应带 `content-type`、`content-length`、`x-asset-sha256`、`x-asset-version`，票据过期/重放仍返回 Harness 的 JSON 错误码（410 / 404）。

## 8. 环境变量

| 变量 | 必填 | 说明 |
|---|---|---|
| `BFF_ENABLED` | 否 | `true` 时启用 BFF；设置 `BFF_SIGNING_KEY` 也会自动启用 |
| `BFF_SIGNING_KEY` | 是（启用时） | HMAC 密钥，≥16 字符，不得提交到仓库 |
| `BFF_PLANE_URL` / `PLANE_API_URL` | 是（启用时） | Plane 基地址，用于 `/auth/me` 与项目成员读取 |
| `BFF_TENANT_MAP` | 否 | `slug:tenant[,slug:tenant]` 或 JSON；默认 `probe-lab:demo`，禁止 `*` |
| `BFF_SESSION_TTL_SECONDS` | 否 | 默认 `900` |
| `BFF_HARNESS_TIMEOUT_MS` | 否 | BFF→Harness 缓冲转发超时；默认 `120000`（plan/confirm + Plane reconcile 常需 30–60s） |
| `BFF_ALLOWED_ORIGINS` | 否 | 逗号分隔的额外允许来源（本地前后端分离时使用） |
| `HARNESS_CONNECTIONS` | 是（启用时） | `{tenant:{url,token}}`；token 用于代理注入并自动加入脱敏表 |

## 9. 测试

`npx vitest run apps/api/src/bff.test.ts` 覆盖 17 个用例：

1. 无 cookie → 401；缺自定义头 → 403；跨源 → 403。
2. 合法会话签发绑定 tenant/actor/projects 的凭证，TTL=900s。
3. 伪造签名与过期凭证 → 401。
4. Plane 会话撤销 → 立即 401，响应 `no-store`。
5. `/bff/capabilities` 按 live actor 输出，不照抄全局配置。
6. 代理注入内部 token、丢弃浏览器 cookie、响应不含 token。
7. 变更型代理请求缺 CSRF 头 → 403；越权项目 → 403；合法请求正常转发。
8. 未映射 tenant → 403；通配范围 → 403。
9. Harness 不可用 → 503；跨源读取 → 403。
10. 缺失/过短 `BFF_SIGNING_KEY` 启动失败。

## 10. 给 WF7 前端接入

1. 删除浏览器中的 `demo-user-token` / `VITE_*_TOKEN`，停止直连 `/harness-ui`。
2. Plane 登录成功后调用 `POST /bff/session`，`credentials: 'include'`，带 `x-bff-session: 1`；把 `{token, expires_at, actor}` 只保存在内存。
3. 所有 Harness 请求改为 `/bff/harness/<path>`，带 `Authorization: Bearer <token>`；POST/PUT/PATCH/DELETE 继续带 `x-bff-session: 1`，并保持同源。
4. 在 `expires_at - 60s` 主动重新 `POST /bff/session`；收到 401 时清空内存 token 并跳转 Plane 登录，不要自动重试旧 token。
5. 403 `bff_tenant_unmapped` 属于部署配置错误（补 `BFF_TENANT_MAP`/`HARNESS_CONNECTIONS`），不要在前端用默认 `*` 兜底。
6. 403 `project_forbidden` 表示 Plane 项目成员已变化，刷新 `/bff/capabilities` 与项目列表，不要缓存旧的授权范围。