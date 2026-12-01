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
  client/index.js       conversation.chat.assistant-actions 回合尾部按钮
```

P1 删除的历史模块：`admission.ts`、`condense.ts`、`external.ts`、`admission-stats.ts`、`planner.ts`、`pruner.ts`、`prune-command.ts`、`registry.ts`、`delivery.ts`、`session-view.ts`、`truncate.ts`、`inspector.ts`、`outline.ts`、`provider-status.ts`、`packages/pruner-shim`。删除依据是逐文件的引用图，不是文件名猜测。

## 2. 写入契约（`src/truncate-session.ts`）

1. `assistantMessageId` 必须唯一且仍位于当前 `surface.nodes`；否则 `/not present/`。
2. 解析所属 `turn/end`；其后必须还有可分割的尾部，否则 `truncated: false`。
3. 通过 `sourceEventSeqs` 递归追溯 lineage（深度上限 32，surface 节点上限 20000，时间预算 750ms，可注入覆盖）。
4. 任一替换节点的来源同时跨边界两侧 → 拒绝（`crosses the selected turn boundary`），零写入。
5. 写入一个空 `system/message`：`surfaceOp: {op:'replace', startSeq, endSeq}`，`sourceEventSeqs` 覆盖全部被替换节点。JSONL 里它按 DSH 的无损区间编码存成 `[[start,end], …]`（`dsh-session/lib/index.js:1020` 写、`:1048-1072` 读），真机实例：`[[5291,5294],5297]` = 5 个节点。
6. 回执 `operationId` = sha256 前 16 位，绑定 messageId、`turn/end` seq、assistant seq、节点数、写入前 `surfaceRevision`、replacement seq。
7. 后缀已全是空 tombstone → `alreadyCut: true`，不再追加第二个 replacement。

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
| `scripts/session-replace-probe.mts` | 真实 `Session` + `llm` 的 surface replacement 语义（`replaceGeneration` / `contentGeneration`） |
| `scripts/wiring-test.mts` | 真实 `dsh-app-boot` 按裸包名装载 profile、命令注册与注销、依赖延迟到达、`unwrapExports` 保留 `inject` |

最新一次实跑：`PASS cut-writer-test`、`PASS turn-cut-safety-test`、`PASS session-replace-probe`、`PASS wiring-test` → `ALL CHECKS PASS`。

## 5. 集成验收（未完成项）

1. 在真实 Web profile 重启 GUI，确认剪刀按钮位于 Branch 同组、点击不 fork/不导航。
2. 截断后发下一条消息，确认真实 provider 请求不含 suffix，同时 transcript 与 append-only log 仍在。
3. 并发场景：turn 运行中点击、inbox 有排队 input、重复点击、跨边界 compact 节点，均证明零写入。

## 6. 验收指标（当前分支）

| 指标 | 目标 | 状态 |
|---|---|---|
| 破坏 tool pairing 的替换 | 0 | 由 writer 契约保证 |
| 跨边界压缩节点被切 | 0 | fail closed（测试覆盖） |
| 重复 operationId 二次追加 | 0 | `alreadyCut`（测试覆盖） |
| 非 idle / 排队 input 写入 | 0 | gate 拒绝（测试覆盖） |
| 只读路径写入事件 | 0 | P1 后无只读路径 |
| provider 实测 cache 影响 | 报告实测分布 | 待真实 profile 验证 |
