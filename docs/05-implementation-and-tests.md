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
5. 写入一个空 `system/message`：`surfaceOp: {op:'replace', startSeq, endSeq}`，`sourceEventSeqs` 覆盖全部被替换节点。
6. 回执 `operationId` = sha256 前 16 位，绑定 messageId、`turn/end` seq、assistant seq、节点数、写入前 `surfaceRevision`、replacement seq。
7. 后缀已全是空 tombstone → `alreadyCut: true`，不再追加第二个 replacement。

## 3. 安全 gate（`src/turn-cut-gate.ts`）

`runIdleWriteGate(agent, task)`：

1. `agent.status !== 'idle'` → 拒绝（`not idle`）。
2. `inbox.nextTurn` / `inbox.nextStep` 非空 → 拒绝（`pending inbox`）。
3. 宿主无 `runMaintenance` → 拒绝（`no atomic idle gate`）。
4. 通过 `runMaintenance(signal => task(signal))` 在原子 claim 的空闲阶段写入；signal 已 abort → 拒绝。

按钮路径与直接输入 slash command 共用同一 gate（`CommandInvocation.agent` 就是该 Agent）。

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
