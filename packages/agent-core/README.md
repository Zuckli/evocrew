# @harness/agent-core（第 0 环）

一个 agent 运行时。员工、Leader、Superagent 用的是**同一份实现**，区别只在传入的
`AgentProfile` 数据；核心代码里没有 `if (role === ...)`。

## 文件地图

| 文件 | 职责 | 改它会影响谁 |
|---|---|---|
| `profile.ts` | 画像 schema + 摘要 + 预算收紧规则 | 三层运行时行为的唯一入口 |
| `context.ts` | 分节装配、token 裁剪、裁剪报告 | 提示词里看到什么 |
| `tools.ts` | 工具白名单、参数校验、动作槽、回执 → 证据 | 模型能做什么、副作用从哪来 |
| `events.ts` | 事件联合类型 + 序号 | 上层看到的全部事实 |
| `run.ts` | 一次运行：校验 → 装配 → 预算 → 引擎 → 结算 | 生命周期 |
| `session.ts` | 会话快照格式与追加 | 恢复 |
| `engine.ts` | 引擎端口（模型循环） | 换引擎 |
| `engines/fixture.ts` | 确定性引擎，不碰模型 | 契约测试 |
| `engines/pi.ts` | 真引擎：Pi 的 agent loop | 真推理 |
| `profiles/three-layers.ts` | 三份示例画像 | 只是示例数据 |

## 五条边界（改代码前先看这个）

1. **核心不认识产品名词。** `src/` 里出现 `project/workitem/lane/lease/approval/team/member`
   等词，`test/redline.test.ts` 会失败。`src/profiles/` 例外，那是数据。
2. **核心不产生副作用。** 所有动作都经过宿主给的 `ToolBinding`；没有绑定就没有工具，
   调用了就是 `tool.denied` 事件，不是异常。
3. **证据只来自回执。** 模型说「已完成」不进 `evidence`；只有 `confirmed`/`existing`
   的回执才进。
4. **`run.settled` 是唯一完成信号。** 拒绝的 run 只发 `run.rejected` 然后抛错，
   不发 settled。
5. **裁剪必须可见。** 上下文超预算时 `ContextReport.truncated` 一定非空。

## 跑起来

```bash
npx vitest run packages/agent-core                      # A1–A8, A10 (fixture, seconds)
npx tsx packages/agent-core/scripts/real-inference.ts   # A9 (live model via ~/.pi/agent)
```

## 和 Pi 的关系

真引擎直接对 `@earendil-works/pi-agent-core`（v1.4.0）的 `Agent` 编程，用它的
`finishTurn`/`prepareRequest`/`beforeToolCall` 等公开钩子，只借 `ModelRuntime`
从用户自己的 `models.json` 解析 provider 与凭据（密钥不硬编码进运行时进程）。
Pi 的 CLI 资源层（TUI、技能、扩展发现、codemode）一律不加载。