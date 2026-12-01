# 05. 实施现状与测试

> 更新：2026-12-01（DSH `0.2.2-rc.5`）。本文只描述**当前分支实际存在**的能力；发布门槛见 [11-release-acceptance.md](11-release-acceptance.md)，语义与格式证据见 [09-manual-prune-button.md](09-manual-prune-button.md)。

## 1. 当前代码结构

```text
src/
  index.ts              插件入口：name / inject(['commands']) / apply / default
                        + agent/pre-step 钩子（重启后按 Session id 重装 cut point）
  turn-cut-command.ts   /context-prune truncate-message <assistantMessageId> | clear
  cut-filter.ts         请求侧过滤器：applyCut 纯函数 + install/remove/state
  cut-store.ts          cut point 存储：$DSH_HOME/context-editor/cuts.json
  turn-cut-gate.ts      原子 idle gate（status → inbox → runMaintenance）
  surface.ts            measureContent（码点计量）
  adapters/billion-context.ts  只读探测，仅用于回执告知
  cache/cost-model.ts          保留前缀/被丢弃后缀的成本估算（需 prices）
  client/index.js       conversation.chat.assistant-actions 回合尾部按钮
```

已删除（2026-12-01 机制改道）：`truncate-session.ts`（日志 writer）、`write-guard.ts`（写入门）、`adapters/spine-readonly.ts`、`adapters/provider-usage.ts`、`cache/scheduler.ts`、`cache/reconciliation.ts`、`cache/breaker.ts`，以及对应测试。它们全部服务于"把裁剪写进日志"，而 V4 格式在空闲态没有合法位置（证据见 docs/09 §为什么日志不参与）。

### 配置契约

`src/index.ts` 导出运行时 schema：`export const Config = Schema.object({ cutFile, cache: { prices, cacheTtlMs } })`（`@deepseek-ai/schemastery`），类型为 `export type Config = Schemastery.TypeT<typeof Config>`，`apply(ctx, config: Partial<Config> = {})`。DSH 加载器在 `cordis-plugin-loader/lib/index.js:748` 读 `fiber.runtime.Config` 并用 `schema.simplify` 回填 `entry.options.config`：只有 TS interface 时配置既不校验也不填默认值。

这是**运行时**裸包导入，插件经 profile junction 加载时 Node 解析到本仓库 realpath，因此本地开发要先 `npm run link:host`（`scripts/link-host-deps.mts` 把宿主的 `schemastery` 以 junction 链进 `./node_modules/@deepseek-ai/`，宿主根可用 `DSH_HOST_PACKAGES` 覆盖）；`node_modules/` 已进 `.gitignore`。

## 2. 请求契约（`src/cut-filter.ts` + `src/turn-cut-command.ts`）

1. 边界 = 用户点击的那条模型可见消息（`assistant/message`）的 id；该消息保留。**记录的是一份精确 id 集合**（点击时边界之后的那几条消息），不是"前缀切片"。
2. `applyCut(messages, droppedIds)` 纯函数，返回 `{ messages, applied, reason?, kept, dropped }`；`reason` 只会是 `nothing`（集合为空）或 `stale`（集合中没有任何 ID 仍出现在当前请求消息列表中）。
   **为什么是 id 集合而不是切片（0.3.0-rc.1 的真实事故）**：按边界 id 切片会把"点击之后用户新发的消息"一起切掉，模型于是只看到自己上一句、答出「收到」这类复读。集合只移除点击当时存在的那几条，之后的新消息永远通过；回归在 `scripts/cut-filter-test.mts` 第 2/7 节与 `scripts/turn-cut-command-test.mts` 第 3 节。
3. 过滤器只包一层 `Session.deriveMessages()`——DSH 里它唯一的调用点是请求构建（`dsh-agent-loop/lib/index.js:1091`），所以影响面精确等于"provider 请求内容"。
4. 安装后立刻回读一次 `deriveMessages()` 校验长度；不符即 `removeCutFilter` 并报错，**不写 cut point**。
4.1 **失败一律回滚**：truncate 与 `clear` 都在 gate 内先取旧状态，任何后续步骤失败就 `restoreFilter` 回旧过滤器（旧状态为空则 `removeCutFilter`），再报 `could not clear <file>; the live filter was restored…` / `could not persist the cut point at <file>; the live filter was rolled back…`。顺序固定「先内存、后磁盘」，避免出现 `cuts.json` 有 cut 而活过滤器没有的静默失效。
5. **不写日志**：命令路径没有任何 `session.append`；测试里 `append` 直接抛错来证明这一点，`scripts/release-acceptance.mts` 另外静态断言源码不含 `session.append(` / `surfaceOp`。
6. cut point 落 `$DSH_HOME/context-editor/cuts.json`（`{ version: 1, cuts: { [sessionId]: CutPoint } }`），原子写（`.tmp` + rename）；文件缺失/损坏按空处理。
7. 重启后由 `agent/pre-step` 钩子重装：Session id 命中且尚未安装时 `installCutFilter`；装不上（Session 没有 `deriveMessages`）就静默跳过，不阻断对话。
8. `/context-prune clear` 同时撤过滤器与 cut point，并且**同样经过 idle gate**（忙碌时拒绝，过滤器与状态文件都不动）。

## 3. 安全 gate（`src/turn-cut-gate.ts`）

`runIdleWriteGate(agent, task)`：

1. `agent.status !== 'idle'` → 拒绝（`not idle`）。
2. `inbox.nextTurn` / `inbox.nextStep` 非空 → 拒绝（`pending inbox`）。
3. 宿主无 `runMaintenance` → 拒绝（`no atomic idle gate`）。
4. 通过 `runMaintenance(signal => task(signal))` 在原子 claim 的空闲阶段执行；signal 已 abort → 拒绝。

回归：`scripts/turn-cut-gate-test.mts`（9 例：单次 claim 且透传返回值、`running`、缺 `status`、`nextTurn`/`nextStep` 排队、无 `runMaintenance`、并发 claim 不执行 task、signal 透传、`pendingInboxCount` 求和与缺 inbox）。

理由：过滤器改变的是"下一次请求看到什么"，turn 跑到一半改它会让模型丢掉自己正在使用的中段上下文。

## 4. 测试（`node scripts/check-all.mts`）

| 脚本 | 覆盖 |
|---|---|
| `scripts/cut-filter-test.mts` | 边界保留、`absent`/`already` 报告、安装/移动/撤除、stale 计数、无 `deriveMessages` 拒装、**折叠摘要新 id 不被误删**（第 10 节：只按 id 删，不按区间删） |
| `scripts/cut-store-test.mts` | 按 Session 往返、替换幂等、`clear`、损坏 JSON 容错、`DSH_HOME` 默认路径 |
| `scripts/turn-cut-command-test.mts` | 回执字段（turn/保留/丢弃/未写日志/GUI 说明/cut point 路径/cache/bili/operation）、**零 append**、五类拒绝、filter 生效与持久化、`clear`；第 9–11 节：`clear` 过 gate（忙碌时过滤器与状态文件都不动）、`saveCut` 失败回滚过滤器、`clearCut` 失败恢复过滤器 |
| `scripts/turn-cut-gate-test.mts` | 原子 idle gate 单测：claim 成功且透传返回值、`running`、缺 `status`、`nextTurn`/`nextStep` 排队、无 `runMaintenance`、并发 claim 不执行 task、AbortSignal 透传、`pendingInboxCount` 求和与缺 inbox |
| `scripts/format-invariant-test.mts` | **格式事实**：花括号外替换被拒、合成 turn 撞号被拒、空 `system/message` 投影 `null` 而空 `user/message` 投影消息（安装版校验器实跑） |
| `scripts/wiring-test.mts` | 真实 `dsh-app-boot` 按裸包名装载 profile、命令注册与注销、依赖延迟到达、`unwrapExports` 保留 `inject`、导出的 `Config` 是 Schemastery schema 且能给空配置填默认值 |
| `scripts/billion-probe-test.mts` | bili 探测：proxy/native/absent/unknown、generation、文件不可读与坏 JSON |
| `scripts/cost-model-test.mts` | warm/cold/unknown、部分覆盖、缓存读/写价差、clamp、confidence |
| `scripts/release-acceptance.mts` | 只读发布检查：Node/DSH 版本、profile entry、第三方 owner 版本、无 admission、无 fork、**日志保持关闭**、文档与脚本齐全 |

历史实跑记录（2026-12-01，清理前）：九套全部 `PASS` → `ALL CHECKS PASS`；`release-acceptance` → `RELEASE ACCEPTANCE OK · 3 manual row(s)`。本次清理移除了不再使用的 `session-replace-probe`；加入 `turn-cut-gate-test` 后当前检查清单为九套；本次远程仓库清理未在目标 DSH/Windows 运行环境执行测试。

## 5. 集成验收

历史真机验收记录（2026-12-01，原记录位于现已归档清理的 handoff scratchpad）：按钮位置、Session 身份不变、无 fork/无导航、裁剪后模型看不到被丢弃的消息、GUI 文字仍在、重载后会话可加载。该记录不是本次清理后的自动回归结果，升级 DSH 后仍须重做隔离 canary。

仍为人工项（`scripts/release-acceptance.mts` 标 MANUAL）：

1. 重启 GUI 后点一次剪刀，确认回执出现 `cut point set …`、`the stored log is untouched`、`cache:`、`billion-context:`、`operation`。
2. 再发一条消息，确认模型答不出被丢弃的消息，同时日志事件数不增长。
3. 重启 DSH 后在同一 Session 发消息，确认 cut 仍然生效（`agent/pre-step` 重装）。
4. 运行中点击 / inbox 有排队 input，均被 gate 拒绝且无状态变化。

## 6. 验收指标（当前分支）

| 指标 | 目标 | 状态 |
|---|---|---|
| 因裁剪写坏的会话 | 0 | 日志零写入（测试 + 静态断言） |
| 破坏 tool pairing | 0 | 只按消息边界切，过滤器不改消息内部 |
| 非 idle / 排队 input | 0 | gate 拒绝（测试覆盖） |
| 未知 messageId / 已是最后一条 | 0 副作用 | 拒绝（测试覆盖） |
| 跨重启失效 | 0 | `cuts.json` + `agent/pre-step` 重装 |
| provider 实测 cache 影响 | 报告实测分布 | `cache.prices` 配好后真机核对（MANUAL） |
