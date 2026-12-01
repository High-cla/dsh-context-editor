# 09. 手动裁剪按钮

## 位置与触发时机

Client half 注册 DSH 的 `conversation.chat.assistant-actions` slot，动作 ID 为 `context-editor-manual-prune`，排序值为 `Number.MAX_SAFE_INTEGER`，排在插件动作列表末位。DSH 0.2.2-rc.5 的 `TurnTailNodeView` 将该 slot 作为 `MessageIconActions.extraActions` 渲染，而原生 Branch 按钮紧随其后，因此插件按钮与 Branch 位于同一组操作图标中，并尽可能紧贴原生 Branch。

该 slot 属于已完成 Assistant 回合的消息操作区，不是空白新会话输入框，也不是会话标题栏。只有存在持久 `messageId` 的回合尾部才会渲染此动作。

参考实现：`bowenliang123/dsh-context` 使用同一 slot 注册 Context 跳转按钮；本插件复用其 `ctx.slots.inject/register` 模式，不使用 DOM 查询、MutationObserver 或宿主私有 React 组件。

## 交互流程

1. 点击“手动裁剪”，Client 调用 DSH 原生 `ctx.uiWorkspace.forkSession(sessionId)` 创建当前会话的分支副本。该方法内部复用 `ctx.sessions.fork`、处理继承标题，但**不会调用 `openSession`，也不会改变当前选择**。
2. Host 返回 child Session ID 后，Client 对这个副本调用 `/context-prune`，生成只读预览。弹窗显示 revision、候选数量、delivery boundary、写入 gate 和候选摘要。
3. 仅当 revision 有效、至少存在一个 **eligible + undelivered** 候选、delivery boundary 已知且 ownership gate 未阻止写入时，确认按钮才可用。仅有 eligible 数量还不够，因为预览可能包含已经交付给模型的候选。
4. 用户确认后，Client 只对 child Session 调用 `/context-prune apply <revision> all`，**不附加 `--force`**。Host 再次检查当前 revision 和写入权限，再由原有 pruner 执行 surface replacement。
5. 操作结束后 Client 重新读取 child Session 预览；当前对话仍停留在 source Session，裁剪后的副本留在 Session 列表中，用户可稍后主动打开。

这是“原生分支副本 + 预览 + 二次确认”的快捷入口，不是逐条复选框编辑器；候选选择仍由 M5 planner 决定。**它会创建一个未打开的子 Session，但不会切换当前对话**；原 Session 不做修改。当前不提供 undo。

## 安全约束

- **分支副本隔离**：通过 `ctx.uiWorkspace.forkSession()` 创建 child；不调用 `ctx.uiWorkspace.openSession()`。所有裁剪只作用于 child，原 Session 保持不变。
- **单一写入路径**：Client 不构造 session event、不写日志、不操作 surface；所有改变都经过 Host `/context-prune`。
- **revision/CAS**：预览后 surface 变化会触发 conflict，必须重新预览和确认。
- **默认 fail closed**：`manual.contextAuthority: unknown` 或外部 provider 所有权 gate 阻止时，按钮仍可打开查看，但提交按钮禁用。
- **delivery boundary 未知**：按钮禁用提交，不以 `--force` 绕开不确定性。
- **缓存前缀**：UI 永不添加 `--force`；已交付节点不进入普通 eligible 集合，避免主动重写已交付前缀。
- **外部插件内容**：save-token expansion / spill marker 继续由 planner 与 pruner 的双重保护规则排除。
- **并发运行**：Session 的 `running` 为 true 时，按钮不可触发。

## 构建与兼容性

包 manifest 声明 `dsh.client.platform: web`，并导出 `./client`。Client 文件按 DSH Client Module Loader 要求注册为 lazy-CJS factory；运行时只请求 DSH 提供的 React module，通过 `ctx.uiWorkspace.forkSession` 建立不导航的分支副本，再通过 Remote Commands 调用 Host 插件。

Slot 与 Branch 相邻关系已在上游 `dsh-v0.2.2-rc.5` 源码核对：
- `packages/client/ui-chat/src/client/chat/TurnTailNodeView.tsx`
- `packages/client/ui-chat/src/client/chat/MessageIconActions.tsx`

本次源码接线回归脚本验证 package loader registration、slot ID、排序、non-navigating fork、child-session Remote call、RemoteResult 解包、undelivered-candidate gate 和 no-`--force` apply path。它不代替在真实 DSH Web UI 中验证布局、点击交互、profile 权限及 provider 共装行为；这些仍需在目标 profile 进行集成验收。
