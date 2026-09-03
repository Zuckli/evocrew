# 统一验收 runner（WBS-1.6）

`npm run acceptance` 是 ACT-01…ACT-06 的唯一验收入口。它把已有的 verify / smoke / e2e 脚本
收敛成**带场景 ID、分级门禁、证据包和明确退出码**的一次运行，避免再把三个独立 smoke 拼成
“闭环成功”。

```sh
npm run acceptance -- --scenario ACT-01 --gate P0
npm run acceptance                          # 全部场景
npm run acceptance -- --gate P1 --json      # 门禁 P0+P1，stdout 只有 summary JSON
```

## 场景表

| ID | Gate | 验收要求 | 执行命令 | 缺前置时 |
| --- | --- | --- | --- | --- |
| ACT-01 | P0 | strict typecheck、生产构建、全量测试通过 | `npm run verify` | — |
| ACT-02 | P1 | 真模型经 Pi 调 `propose_decision`，中文理由不照抄规则模板 | `npm run smoke:superagent` | 缺 `SUPERAGENT_MODEL_*` → `unverified` |
| ACT-03 | P1 | `leader_decision` 只调 `propose_plan`，宿主重校验落库，绝不调 `propose_operation` | `npm run smoke:leader-plan` | 缺 `PI_MODEL_*` → `unverified` |
| ACT-04 | P0 | 真实 PG+HTTP：规划→派发→执行→复核→accepted，记录 `member_engine` | `npm run e2e:closure` | 无 PG / `MEMBER_ENGINE` 非法 → `unverified` |
| ACT-05 | P0 | Plane 必需能力可用，写探测只落在专用 probe 项目并清理 | `npm run plane:probe` | 缺 `PLANE_*` → `unverified` |
| ACT-06 | P2 | plane-fork 的 UI 夹具与关键交互 | `npm --prefix <dir> run e2e:harness` | 目录不存在 → `unverified` |

ACT-06 的路径用 `ACCEPTANCE_PLANE_FORK_DIR` 指定，默认 `<cwd>/../plane-fork`；npm 可执行文件用
`ACCEPTANCE_NPM_BIN` 覆盖。

场景 ID 与要求来自 `PLAN/ACCEPTANCE.md`（`loadScenarios` 解析标题/段落，只覆盖文案）。
该文件不存在时使用 `registry.ts` 内置定义，并在 `manifest.selection.plan_source` 记录
`builtin`，不会假装已经读到计划。

## 退出码（三种语义严格区分）

| exit | 含义 | 汇总字段 |
| --- | --- | --- |
| 0 | 所选场景全部 `passed` | `overall_status: "passed"` |
| 1 | 至少一个 `failed`（含执行器抛错、用法错误、掩码自检失败） | `overall_status: "failed"` |
| 2 | 至少一个 `unverified`：缺模型/Plane/PG/夹具等前置，**不算通过** | `overall_status: "unverified"` |

`failed` 优先于 `unverified`（混合时 exit 1）。使用 `--gate` 时，所选门禁内任何非 `passed`
场景都会使 `release_blocked: true` 并进入 `blocking_scenarios`；其中 `unverified` 仍报 exit 2，
不会伪装成 `failed`。

`--gate` 是阈值：`P0` 只跑 P0，`P1` 跑 P0+P1，`P2` 跑全部。

## 证据包

每次运行写入 `<evidence-dir>/<run_id>/`（默认 `.data/acceptance`，已被 `.gitignore` 忽略）：

```
manifest.json         环境/版本、git commit+branch+dirty、命令、退出码、actor 与权限前提、
                      时间、掩码自检结果
summary.json          总体状态、exit_code、release_blocked、blocking_scenarios、计数
scenario-ACT-xx.json  步骤、断言、耗时、exit_code、reason、data（如 member_engine）
scenario-ACT-xx.log   仅非 passed 场景：stdout/stderr 尾部（默认 200 行）
```

`manifest.actor.permissions_prerequisites` 明确列出需要写权限/外部账号的前提（ACT-04 可写测试库、
ACT-05 仅限 probe 项目的 Plane token、ACT-06 plane-fork 检出）。

## 凭据掩码

证据包绝不写入凭据值：

- 收集 `*API_KEY*`、`*TOKEN*`、`*SECRET*`、`*PASSWORD*`、`Authorization`、`X-Api-Key`、`Cookie`
  等环境变量的**值**（只收集值，不落名字/值对照）。
- 序列化后统一经过 `maskSecrets`：已知值替换为 `[REDACTED]`，并遮蔽 `X-Api-Key:`、
  `Authorization: Bearer …`、`api_key/token/secret/password` 字段、`?token=…` 查询参数、
  `sk-…` 前缀。
- 随后 `selfCheckMasking` 重新扫描，`manifest.masking = { checked, rules, secrets_scanned, leaks }`。
  任一泄漏都会把整次运行强制降级为 `failed`（exit 1），并加入 `blocking_scenarios`。

## 测试

```sh
npx vitest run tests/acceptance-runner.test.ts
```

覆盖：全过 exit 0、失败 exit 1、缺前置 exit 2、失败日志尾部、`--gate` 阈值过滤、`--scenario`
选择、证据文件落盘、环境值/头部/JSON 字段/查询参数/sk- 前缀掩码、manifest 自检字段。