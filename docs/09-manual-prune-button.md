# 09. 手动裁剪按钮

> 2026-12-01 定案：裁剪只发生在**请求侧**。点击记录一个 cut point，并用一层per-Session 的请求过滤器让之后每个 provider 请求只携带保留前缀；**Session 日志一个字节都不写**。原因见 §为什么日志不参与——V4 格式在空闲态没有任何合法位置能放下静默删除。

## 位置与边界

Client half 注册 DSH 的 `conversation.chat.assistant-actions` slot，动作 ID 为 `context-editor-manual-prune`，排序值为 `Number.MAX_SAFE_INTEGER`。DSH 0.2.2-rc.5 的 `TurnTailNodeView` 将该 slot 作为 `MessageIconActions.extraActions` 渲染，与原生 Branch 位于同一组操作图标中。

该 slot 的 owner 提供最终 Assistant 消息的 `messageId`。按钮把它传给 Host；Host 用它作为**边界消息**——消息本身保留，其后的所有模型可见消息被丢弃。

## 单击行为

1. 仅当当前 Session 空闲、且该回合有持久 Assistant messageId 时显示可用按钮。
2. 单击直接调用当前 Session 的 `/context-prune truncate-message <messageId>`。点击即表示用户选定边界，不再额外弹预览或确认。
3. Host 在 idle gate 内取当前 `Session.deriveMessages()`，定位边界消息的下标；下标之后的消息就是"将被丢弃"的集合。
4. Host 在该 Session 对象上安装请求过滤器（`src/cut-filter.ts`：包一层 `deriveMessages`），并立刻回读验证过滤生效（长度必须等于保留数）；验证失败即撤掉过滤器并报错，不落盘。
5. 把 cut point 写入 `$DSH_HOME/context-editor/cuts.json`（`src/cut-store.ts`），回执打印保留/丢弃的消息数与字符数。
6. 重复点击同一消息是幂等的（过滤器只换边界，不叠层）；`/context-prune clear` 同时撤过滤器与 cut point。

## 语义与限制

- **当前 Session 原地生效**：不调用 `ctx.sessions.fork`、`ctx.uiWorkspace.forkSession` 或 `openSession`；不创建 child，不切换对话。
- **选中消息包含在保留区间**：边界是那条消息本身，不是它的下一轮。
- **移除的是点击当时的消息，不是"之后所有内容"**：cut point 记的是那一刻边界之后的 **id 集合**。点击之后你发的任何消息都不在集合里，永远进请求。早期版本按边界 id 切片，把新消息一起切掉，模型只会复读自己上一句（0.3.0-rc.1 事故，0.3.0-rc.2 修正，回归见 `scripts/cut-filter-test.mts`）。
- **只裁剪请求**：DSH 的 append-only 日志、GUI 转录、工具副作用、请求配置、inbox 与外部插件状态都不受影响；重载、fork、compaction 不受威胁。
- **GUI 文字不会消失（设计如此）**：转录由 append-only 日志派生，`dsh-session-persistence-jsonl/README.md:167` 明写没有任何删除会话文件的 API；也没有 rewind/undo。唯一能让文字真正消失的机制是 DSH 原生 fork（`SessionStore.fork`，即每条消息上的 Branch 按钮）。验收方式是「模型看不到」而不是「界面上消失」；验证技巧：点完后问「我上一条消息是什么」，模型会答出保留前缀里的最后一条。
- **缓存代价**：被丢弃的消息不再进入请求，但它们可能已经在 provider 侧缓存过；截断点之后的前缀缓存命中会失效。回执按 `cache.prices` 估算，没配价格表就写 `not priced`。
- **不持久到日志，持久到状态文件**：cut point 落在 `cuts.json`，DSH 重启后由 `agent/pre-step` 钩子按 Session id 重新安装；恢复失败只记一条日志与诊断（`/context-prune status` 可见），不阻断对话。状态文件**不会被「损坏当空」处理**：`missing` / `valid` / `invalid` / `unsupported-version` / `unreadable` 五种状态分开报出，后三种一律拒绝写入并保持文件字节不变（`src/cut-store.ts`）。
- **卸载不遗留过滤器**：插件 `apply()` 拥有唯一的 Filter Registry，`ctx.effect` 在 unload/HMR 时 `disposeAll()`；同一 Session 只会有一层 wrapper，且不会覆盖其它插件后来替换掉的方法。
- **可诊断**：`/context-prune status` 是只读的——它报告过滤器与状态文件是否一致、最近的请求统计与恢复失败原因，不安装、不修复、不写文件。
- **折叠摘要不归本插件管**：过滤发生在 `Session.deriveMessages()`，Billion Context 的折叠发生在 provider wire 之后。若 bili 在裁剪点之后插入一条**新 id** 的摘要消息，它不在 `droppedIds` 里，会照常进入请求（`scripts/cut-filter-test.mts` 第 10 节固化这条语义：只按 id 删，不按区间或位置删）。反之，被丢弃的 id 消失可能让 bili 丢掉折叠覆盖，它按 client-side rewrite 自行重锚，本插件不写它的 ledger。
- **外部 owner 只做告知**：Billion Context 在 native 模式下自己投影 provider 请求，本插件不再写任何 provider/日志状态，因此探测结果只进回执（`billion-context: native · generation …`），不再阻断点击。

## 为什么日志不参与（V4 格式证据）

三个事实，全部有可执行证据（`scripts/format-invariant-test.mts`）：

1. **空闲态没有打开的花括号。** `system/message` / `developer/message` / `assistant/attempt` 只有在「匹配 open turn **且** open step」时合法（`dsh-session-format-v3-to-v4/src/relationships.ts:269` 的 `STEP_EVENT_TYPES` + `requireStep`）。点击发生在两轮之间，日志尾部是 `turn/end` → 直接被拒：`system/message does not match an open turn and step`。
2. **自带花括号必然撞号。** 运行时用**自己的计数器**开轮：`dsh-agent-loop/lib/index.js:742` `const turn = phase.turn + 1`，而校验器要求 `data.turn === nextTurn`（`relationships.ts:276`）。插件若自己开一个 turn 3，运行期确实接受，但用户下一次发消息时运行时也开 turn 3 → 重载报 `turn/start does not open the expected turn`。真机已经踩过：会话 `session-3fb56f3b-…` 的合成骨架是 seq 32–36，修复前 49 事件全部无法加载。
3. **唯一不需要 turn/step 的 surface 类型无法静默。** `user/message` 的 placement 检查什么都不要求（`relationships.ts:322-326`），但它投影时返回消息本身（`dsh-session/lib/index.js:222`：`case "user/message": return event.data`），空 content 也照样进请求；而唯一投影为 `null` 的类型（空 `system/message`，`:223-227`）恰好又必须有 open step。两者不可兼得。

`compaction/*` 也不行：`compaction/start` 要求 `owner === this.turn`（`relationships.ts:230-232`），即必须有 open turn；`compaction/prune` 虽然不要求 turn，但它只是记账（`foldSurface` 不消费它），不改变模型可见 surface。

## B 方案：日志合法的备选（当前未采用）

如果将来必须让裁剪"落在日志里"（例如要求跨机器、跨进程无需状态文件也生效），唯一合法的写法是**借用原生压缩三元组**，在自己真正持有 open turn 的时刻（`agent/pre-step`，此时 turn 已开、step 未开）追加：

```text
compaction/start   { compactionId, turn: <open turn> }          // 需要 open turn，pre-step 满足
compaction/summary { compactionId, summary, shadowedRange, shadowedSeqs, shadowedTokenCount, … }
user/message       { source: { kind: 'compact-checkpoint' } }   // 带 surfaceOp replace，覆盖被裁剪区间
compaction/end     { compactionId, turn: <open turn> }
```

形状取自 `dsh-compaction-basic/lib/index.js:634-661`（summary 先 append，随后是带 `surfaceOp` 的 checkpoint `user/message`）。代价与约束：

- GUI 会多出一张"已压缩"卡片（客户端按 `compactSource` 渲染 `compact-checkpoint` 的 replacement），与「界面留档、只改模型输入」的定案相冲突；
- 与 `dsh-live-compact`、`billion-context` 争夺 `ctx.compaction` 语义与 checkpoint 账本，需要重新做单 owner 协商（ADR 0001）；
- 需要在 `agent/pre-step` 里延迟一个 turn 才生效，而不是点击即生效；
- 还要额外守 `summary` 必须比被压缩内容更小（`dsh-compaction-basic/lib/index.js:601`），小后缀场景会直接抛错。

因此当前实现选 A（请求侧过滤）；B 只作为文档化的备选保留。

## 构建与验证

包 manifest 声明 `dsh.client.platform: web`，并导出 `./client`。Client 文件通过 DSH Client Module Loader、公开 Slot 和 Remote Commands 接线；不依赖 `uiWorkspace`，不使用 DOM 查询、MutationObserver 或宿主私有 React 组件。

回归脚本（`node scripts/check-all.mts`，八套）：

- `scripts/cut-filter-test.mts`：边界语义、状态报告、安装/移动/撤除、无 `deriveMessages` 拒装。
- `scripts/cut-store-test.mts`：按 Session 往返、幂等替换、损坏文件容错、`DSH_HOME` 默认路径。
- `scripts/turn-cut-command-test.mts`：回执字段、**零日志写入**（`session.append` 一旦被调用即失败）、未知 id / 已是最后一条 / 非 idle / usage 的拒绝、`clear`。
- `scripts/format-invariant-test.mts`：本文 §为什么日志不参与 的三条事实（安装版校验器实跑）。
- `scripts/wiring-test.mts`：真实 loader、命令注册和生命周期回归。
- `scripts/billion-probe-test.mts`、`scripts/cost-model-test.mts`：探测与成本模型。
- `scripts/release-acceptance.mts`：发布矩阵，且断言插件源码里没有 `session.append(` / `surfaceOp`（日志保持关闭）。

仍需真机验证：按钮布局、真实 provider 请求确实少了尾部、GUI 文字仍在、跨重启 cut point 自动重装。
