# ADR 0002 — M3 接管 `toolResultPruner` 的方式

- 状态：**已废弃**（2026-12-01，P1）。`src/pruner.ts`、`src/registry.ts`、`./pruner` 子路径导出与 `packages/pruner-shim/` 已删除；`toolResultPruner` 不再由本插件提供或争用。本文仅作历史决策记录。
- 原状态：已接受（2026-12-01，DSH `0.2.2-rc.5`）
- 关联：`docs/06-runtime-recon.md` §3.3/§3.4、`docs/07-handoff.md` §5.3、`docs/adr/0001-compaction-ownership.md`

## 背景

内置 `@deepseek-ai/dsh-compaction-tool-result-pruner` 在 4 个 agent-preset 组内以
`ctx.toolResultPruner` 服务被挂载（顶层同 id 的那条是 `disabled: true`），配置均为
`8192/4096/1024`。它按 surface replacement 改写**已交付**节点，会从第一个变化 token 起
让 provider 前缀缓存失效；而 M2 的 admission guard 已经在入场时限幅。

## 决策

**替换内置实现**，提供 `dsh-context-editor/pruner` 子路径插件，服务名与方法面保持同构：

- 服务名 `toolResultPruner`；config `{ thresholdChars, headChars, tailChars }`（同名校验、同默认值）
- 方法 `measureContent` / `pruneContent` / `pruneSession`；返回值形状与内置一致
- marker 与内置逐字相同；每次替换仍写 `compaction/prune` 影子计价事件，
  `shadowedTokenCount` 取 `ctx.tokenMeter.estimateMessage`

**守卫（本 ADR 的核心差异）**：候选节点先过 `deliveredBoundary`（`src/delivery.ts`）——
边界取 `assistant/message` 与 `request/header` 的最高 seq：

- seq ≤ 边界：已交付，**永不改写**（保前缀缓存）
- seq > 边界：未交付，可改写
- 日志以 `assistant/attempt` 收尾（飞行中）：边界不可信，**整轮 fail closed，零写入**

## 为什么不选择「包一层」

包一层需要在内置服务实例之外再挂一个同名服务，而 cordis 服务按作用域唯一；patch 又不能
改 `name`（`patch: name mismatch ... skipping`），重复 id 只命中一条（见 recon §3.4）。
两条路都会留下两个 pruner 实例，或需要重述整份 preset 配置，收益不足以抵消复杂度。

## 为什么不复用内置实现

内置包在 profile 的 `node_modules` 里，本包以 `link:` 安装时 realpath 落在仓库，运行时
`import '@deepseek-ai/dsh-compaction-tool-result-pruner'` 解析不到；消费者是
`ctx.get('toolResultPruner')?.pruneSession(...)` 的鸭子类型调用，自实现即足够。
副作用：本包保持**零运行时依赖**（`freezeMessage` 用本地 `deepFreeze(structuredClone(...))` 等价实现）。

## 后果

- 交付语义从「尽力压到预算内」收紧为「只压模型还没看过的内容」；某轮结果可能不被压缩，
  这是刻意取舍：缓存前缀比体积更重要。
- 已有 profile 需要一次显式接线（依赖替换或组合替换，见 `docs/07-handoff.md` §5.3）；
  在那之前线上仍是内置 pruner。
- 证据：`node scripts/m3-pruner-test.mts`（14 项断言）+ `node scripts/wiring-test.mts` 第二场景。
