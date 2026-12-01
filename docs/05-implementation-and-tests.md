# 05. 实施现状与测试

> 更新：2026-12-01（DSH `0.2.2-rc.5`）。本文只描述**当前分支实际存在**的能力；阶段目标见 [10-follow-up-roadmap.md](10-follow-up-roadmap.md)。

## 1. 当前代码结构

```text
src/
  index.ts              插件入口：name / inject(['commands']) / apply / default
  turn-cut-command.ts   /context-prune truncate-message <assistantMessageId>
  turn-cut-gate.ts      原子 idle gate（status → inbox → runMaintenance）
  truncate-session.ts   边界定位、lineage 追溯、限界、原地替换、回执
  surface.ts            最小 surface 抽象：measureContent / contentFingerprint / surfaceRevision / sessionCwd
  write-guard.ts        外部 owner fail-closed 闸门（manual.contextAuthority）
  adapters/billion-context.ts  bili 只读探测 + boundary verdict（P2）
  adapters/spine-readonly.ts   Live Compact checkpoint 只读识别 + 边界拒绝（P2）
  adapters/provider-usage.ts   真实 usage 采样与形状归一（P3）
  cache/cost-model.ts          保留前缀三态成本估算（P3）
  cache/scheduler.ts           apply / defer / refuse 与 revision 绑定（P3）
  cache/reconciliation.ts      下一次请求的对账（P3）
  cache/breaker.ts             连续可归因失败即熔断（P3）
  client/index.js       conversation.chat.assistant-actions 回合尾部按钮
```

P1 删除的历史模块：`admission.ts`、`condense.ts`、`external.ts`、`admission-stats.ts`、`planner.ts`、`pruner.ts`、`prune-command.ts`、`registry.ts`、`delivery.ts`、`session-view.ts`、`truncate.ts`、`inspector.ts`、`outline.ts`、`provider-status.ts`、`packages/pruner-shim`。删除依据是逐文件的引用图，不是文件名猜测。

## 2. 写入契约（`src/truncate-session.ts`）

1. `assistantMessageId` 必须唯一且仍位于当前 `surface.nodes`；否则 `/not present/`。
2. 解析所属 `turn/end`；其后必须还有可分割的尾部，否则 `truncated: false`。
3. 通过 `sourceEventSeqs` 递归追溯 lineage（深度上限 32，surface 节点上限 20000，时间预算 750ms，可注入覆盖）。
4. 任一替换节点的来源同时跨边界两侧 → 拒绝（`crosses the selected turn boundary`），零写入。
5. **写入位置必须落在一个打开的 turn + step 里。** `system/message` / `developer/message` / `assistant/attempt` 三类 surface 事件只有在「匹配 open turn 且 open step」时合法（`dsh-session-format-v3-to-v4/src/relationships.ts:87`，README `:240`）。空闲状态日志里没有打开的花括号，所以 writer 先用 `turn/start` + `step/start` 开一个 maintenance turn，写入 tombstone 后再 `step/end` + `turn/end` 关掉；若日志尾部本来就留着打开的 turn/step（崩溃/续跑），直接写进去不新开；有 turn 无 step → 拒绝（`a turn is open without an open step`）。判定在 `resolveBracket(session)`（`src/truncate-session.ts`）。
6. 替换形状：`surfaceOp: {op:'replace', startSeq, endSeq}`，`sourceEventSeqs` 覆盖全部被替换节点。JSONL 里它按 DSH 的无损区间编码存成 `[[start,end], …]`（`dsh-session/lib/index.js:1020` 写、`:1048-1072` 读），真机实例：`[[5291,5294],5297]` = 5 个节点。
7. tombstone 是空 `content` 的 `system/message`，DSH 投影时直接丢弃（`dsh-session/lib/index.js:226`：`if (event.data.message.content.length === 0) return null`），所以 provider 请求里没有任何残留节点。
8. 回执 `operationId` = sha256 前 16 位，绑定 messageId、`turn/end` seq、assistant seq、节点数、写入前 `surfaceRevision`、replacement seq。
9. 后缀已全是空 tombstone → `alreadyCut: true`，不再追加第二个 replacement。
10. **Live Compact checkpoint 是只读下限**（P2）：`assessSpineBoundary` 拒绝「checkpoint 的 turn 晚于选中 turn」「boundary 落在 `shadowedRange` 内」「checkpoint 没有正常 `compaction/end`」三类，判定在首次 append 之前，拒绝即零写入。
11. **写入前可插一个 planner**（P3）：`overrides.plan(facts)` 拿到 `turn` / `boundarySeq` / 保留与移除的节点、字符数 / `surfaceRevision`，返回 `apply` / `defer` / `refuse`；非 `apply` 时不写任何事件，结果带 `deferred: true` 与原因。
12. **熔断**（P3）：命令层在写入前查 `breakerBlockReason`，成功复位、失败记责（`append` / `mapping` / `reconcile`），连续 3 次即暂停写入，只留只读诊断。

> **验证陷阱**：JSONL 里的 `sourceEventSeqs` 是区间编码（`[[28,30],33]`），校验器要的是展开后的数组（`[28,29,30,33]`）。直接拿裸 JSONL 喂 `assertReleasedV4Relationships` 会误报 `replacement sourceEventSeqs omit a shadowed surface node`；先按 `dsh-session/lib/index.js:1047` 的 `decodeSeqRanges` 展开再校验。真实重放：会话 `session-c7c26a3b-…` 的 cut 事件 `seq 39`（span `28-33`，sources `[28,29,30,33]`）→ `RELATIONSHIPS: OK`、`FULL RESTORE: OK`。

> **2026-12-01 回归（已修复）**：修复前 writer 在**两轮之间**直接 append `system/message`，运行期接受、重载时被拒（`SessionFormatError: system/message does not match an open turn and step`），会话 `session-69a88110-…` 一度无法加载。证据、修复与修复工具见 `docs/07-handoff.md` §6.7，回归检查见 `scripts/session-format-legality-test.mts`（用安装版 `assertReleasedV4Relationships` 重放整份日志）。

## 3. 安全 gate（`src/turn-cut-gate.ts`）

`runIdleWriteGate(agent, task)`：

1. `agent.status !== 'idle'` → 拒绝（`not idle`）。
2. `inbox.nextTurn` / `inbox.nextStep` 非空 → 拒绝（`pending inbox`）。
3. 宿主无 `runMaintenance` → 拒绝（`no atomic idle gate`）。
4. 通过 `runMaintenance(signal => task(signal))` 在原子 claim 的空闲阶段写入；signal 已 abort → 拒绝。

按钮路径与直接输入 slash command 共用同一 gate（`CommandInvocation.agent` 就是该 Agent）。

## 3.1 写入门的两类证据（`src/write-guard.ts`）

证据按能否与 DSH surface 对齐分成两类，顺序固定：

1. **外部改写（永远拒绝）**：`BILLION_CONTEXT_PROXY`、`BILLION_CONTEXT_ATTACH`、`BILI_PROVIDER_REWRITES`。这三种模式下 provider 请求不是从本 Session 推导出来的，surface 截断无法与它对齐，任何 `manual.contextAuthority` 都不能放行。
2. **可对齐证据（需要显式声明）**：`BILLION_CONTEXT_NATIVE=dsh`（bili 在 DSH 进程内拦 wire）以及历史里出现 `compress` / `decompress` / `search_context` / `acp_status`。仅在 `manual.contextAuthority: dsh-surface` 时放行；未声明时逐条给出拒绝原因。

放行依据是 bili 自己有一条正式的「客户端改写历史」接受路径（`dist/agent/dsh-native.js`：`detectUnannouncedHistoryRewrite` → `markCompactionBoundary` → `reconcileNativeCompactionBoundary` → `resetSessionCompression` / `reserveRefsThrough` / `pruneRefsToLiveIds`，并把 `client-side deletion/truncation` 标为 benign；pf 尾部 id 失配走 `400 pf_delta_reanchor` 全量重发自愈）。

写入端另有一道残余守卫：若截断后 prefix 里没有任何模型可见消息，则拒绝（`would leave no model-visible message`），避免命中 bili 的 `recoverEvictedView` 从 unified store 取回尾部的那条复活路径。

残余代价（不报错，但会降级）：被截断区间若仍在 active block 内，bili 侧 block coverage 出现 gap，旧 `mNNNNN` 引用解析失败会表现为 compress refused/superseded；下一次请求可能多一次全量重发。

## 4. 测试（`node scripts/check-all.mts`）

| 脚本 | 覆盖 |
|---|---|
| `scripts/cut-writer-test.mts` | 前缀保留/后缀替换、replacement 形状与 `sourceEventSeqs`、重复点击幂等、跨边界压缩节点拒绝、未知 messageId 拒绝 |
| `scripts/turn-cut-safety-test.mts` | lineage 深度、surface 节点、时间预算；回执与 `alreadyCut`；命令缺 gate / busy / abort / 成功；gate 自身四步 |
| `scripts/session-format-legality-test.mts` | **持久化格式合法性**：构造一份合法 V4 日志 → 截断 → 用安装版 `assertReleasedV4Relationships` 重放；并带一条反证（同一替换写在花括号外必须报 `does not match an open turn and step`） |
| `scripts/session-replace-probe.mts` | 真实 `Session` + `llm` 的 surface replacement 语义（`replaceGeneration` / `contentGeneration`） |
| `scripts/wiring-test.mts` | 真实 `dsh-app-boot` 按裸包名装载 profile、命令注册与注销、依赖延迟到达、`unwrapExports` 保留 `inject` |
| `scripts/p2-adapters-test.mts` | bili 探测（absent / native / proxy / unknown / session 未见过）与 verdict；spine checkpoint 三类拒绝 |
| `scripts/p3-cache-test.mts` | warm / cold / unknown 三态、缓存/未缓存后缀、价格注入、调度三决策、对账 known/unknown、熔断、usage 四种形状归一 |
| `scripts/p4-audit-test.mts` | 回执审计字段、不含被移除正文、defer 零写入、spine 拒绝、bili 拒绝、熔断触发、save-token 历史不阻塞 |
| `scripts/release-acceptance.mts` | 只读发布检查：Node/DSH 版本、profile entry 与 attestation、第三方 owner 版本、无 admission、无 fork 调用、文档与脚本齐全 |

最新一次实跑（2026-12-01）：上述九套全部 `PASS` → `ALL CHECKS PASS`；`node scripts/release-acceptance.mts` → `RELEASE ACCEPTANCE OK · 3 manual row(s)`（spine 1.1.14 checkpoint 形状复核、隔离 canary、provider 对账仍为 MANUAL）。

## 5. 集成验收

已完成（2026-12-01 真机，证据 `docs/07-handoff.md` §5.1/§6.7）：按钮位置、Session 身份不变、无 fork/无导航、截断后下一次 provider 请求不含 suffix、transcript 与 append-only log 仍在、重载后会话可加载。

仍为人工项（`scripts/release-acceptance.mts` 标 MANUAL）：

1. 在真实 Web profile 重启 GUI，确认剪刀按钮位于 Branch 同组、点击不 fork/不导航。
2. 截断后发下一条消息，确认真实 provider 请求不含 suffix，同时 transcript 与 append-only log 仍在。
3. 并发场景：turn 运行中点击、inbox 有排队 input、重复点击、跨边界 compact 节点，均证明零写入。
4. **重载验证**：截断后重启 DSH，确认会话历史能加载（修复前正是在这一步失败）。等价自动化证据：`scripts/session-format-legality-test.mts`。

## 6. 验收指标（当前分支）

| 指标 | 目标 | 状态 |
|---|---|---|
| 破坏 tool pairing 的替换 | 0 | 由 writer 契约保证 |
| 跨边界压缩节点被切 | 0 | fail closed（测试覆盖） |
| 重复 operationId 二次追加 | 0 | `alreadyCut`（测试覆盖） |
| 非 idle / 排队 input 写入 | 0 | gate 拒绝（测试覆盖） |
| 只读路径写入事件 | 0 | P1 后无只读路径 |
| provider 实测 cache 影响 | 报告实测分布 | 待真实 profile 验证 |
