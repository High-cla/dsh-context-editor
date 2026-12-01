# ADR 0003 — M5 手动裁剪：先做命令，不做 Web 面板

- 状态：**部分废弃**（2026-12-01，P1）。`/context-prune` 只剩 `truncate-message <assistantMessageId>`；preview / `apply <revision>` / `--force` / `provider` / `outline` 子命令已随模块删除。「先命令后 UI」「单击即确认边界」两条结论仍有效。
- 原状态：已采纳（2026-12-01）
- 关联：`docs/05-implementation-and-tests.md` M5、`docs/06-runtime-recon.md` §3.3–§3.6、ADR 0002

## 背景

M5 的退出条件（docs/05:21）要求：候选预览、确认、revision CAS、native surface replacement、
Force 风险提示、post-commit reload，且「stale preview 返回 conflict」「UI 不乐观删除」
「模型可见 projection 与原生读取一致」。

Web GUI 面板需要额外的 client 插件构建与 `dsh web` 重打包，收益与风险都远大于命令；
而 DSH 的命令通道已经能承载全部语义（`CommandInvocation.agent` → `agent.session`，
`CommandResult` 支持纯文本报告）。

## 决策

1. **形态**：`/context-prune` 命令（`src/prune-command.ts`），两种子命令：
   - 无参数 / `preview`：打印候选表（序号、seq、工具名、字符、估计 token、状态、是否已交付）；
   - `apply <revision> <ids|all> [--force]`：提交。
2. **revision CAS**：`surfaceRevision()`（`src/session-view.ts`）对 **surface 顺序** 的全部节点做
   sha256（replacement 的 seq 非单调，不能按 seq 排序），并**折入交付边界**
   （`deliveredBoundary` 的 seq + unknown 标记）——只发生 dispatch（新 `request/header`）
   也会让「可改写」变成「已交付」，预览必须因此失效。前缀 12 位十六进制作为用户输入令牌。
   命令在**选择校验之前**先比对 revision：stale 直接返回 conflict 文本，不写任何东西。
3. **写入路径**：复用 M3 的 `pruneSession(session, options)`，即原生
   `compaction/prune` + `tool/result` replacement（`surfaceOp.replace` + `sourceEventSeqs`）。
   没有乐观删除、没有本地 shadow 副本：模型下一轮看到的就是 session surface 本身。
4. **Force 语义**：默认拒绝改写已交付节点（前缀缓存代价）；`--force` 同时解除
   「已交付」与「边界 unknown」两道闸，并在预览里显式标注 `prefix-cache risk`。
5. **失败关闭**：`assistant/attempt` 收尾（未知交付状态）时，不带 `--force` 一律 `refused`。
6. **作用域**：命令注册在 `context-editor` 插件（每 profile 一次），运行时按
   `invocation.agent.ctx.get('toolResultPruner')` 取该 agent 的 pruner 实例，
   mounting scope 只作回退——pruner 是 per-agent-preset 服务（§3.4b）。

## 后果

- 命令签名与 UI 解耦：将来加 Web 面板时，面板只需复用 `plan()` / `pruneSession()` 与同一 revision 令牌。
- 4 个 preset 组不会重复注册命令（注册点只有一处）。
- 代价：无图形化多选；选择语法是 `1,3,5` / `seq:12` / `all`。

## 未做（有意推迟）

- Web GUI 面板与「点选候选」交互（需要 client 插件构建）。
- `/context-prune` 的 undo（受限于 replacement 的不可逆语义，见 §4 硬约束）。

## 修订 2026-12-01：实例解析改用进程级登记表

live profile 实测暴露了原方案的作用域假设错误：pruner 挂在带
`isolate: { compaction: true, toolResultPruner: true }` 的 `compaction` 组里，是 agent preset 的
**后代 realm**，`agent.ctx.get` 与 mounting scope 都取不到（报 `no toolResultPruner in this agent scope.`）。
因此解析顺序改为 agent scope → mounting scope → `firstPruner()`
（`src/registry.ts`：`registerPruner` / `firstPruner` / `registeredPrunerCount`，模块级 Set）。
成立前提不变：实例除预算与 token meter 外无状态，session 由调用方显式传入，任一实例等价。
备选方案（在 pruner 插件内注册命令，仿 `command-compact`）被否决 —— 4 个 preset 组会各注册一次，
且命令的可见性与组生命周期耦合；登记表只有一份、生命周期由 `ctx.effect` 精确回收。
