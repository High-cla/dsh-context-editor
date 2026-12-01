# 09. 手动裁剪按钮

## 位置与边界

Client half 注册 DSH 的 `conversation.chat.assistant-actions` slot，动作 ID 为 `context-editor-manual-prune`，排序值为 `Number.MAX_SAFE_INTEGER`。DSH 0.2.2-rc.5 的 `TurnTailNodeView` 将该 slot 作为 `MessageIconActions.extraActions` 渲染，与原生 Branch 位于同一组操作图标中。

该 slot 的 owner 提供最终 Assistant 消息的 `messageId`。按钮把它传给 Host；Host 在当前 Session 中定位对应的 `assistant/message`，读取其 turn 编号，再找到该轮的 `turn/end` 作为截断边界。这样不从渲染顺序猜测 seq，也不依赖 DOM。

## 单击行为

1. 仅当当前 Session 空闲、且该回合有持久 Assistant messageId 时显示可用按钮。
2. 单击直接调用当前 Session 的 `/context-prune truncate-message <messageId>`。点击即表示用户选定边界，不再额外弹预览或确认。
3. Host 解析 turn/end，并按当前 surface 顺序区分边界之前/之后的节点。替换 lineage 会递归追溯到原始 surface seq；不会错误地把“稍后写入、但仍位于历史前缀”的 replacement seq 当成后续轮次。
4. Host 用一个空 `system/message`，通过原生 `surfaceOp: { op: 'replace', startSeq, endSeq }` 和完整 `sourceEventSeqs` 替换边界之后的连续 surface 尾部。空 system 节点投影为 `null`，所以后续模型请求保留该回合及以前的消息，不再携带尾部消息。
5. 若当前 surface 已没有可见后续内容，操作是 no-op。重复点击也不会不断添加空 replacement。

## 语义与限制

- **当前 Session 原地操作**：不调用 `ctx.sessions.fork`、`ctx.uiWorkspace.forkSession` 或 `openSession`；不创建 child，不切换对话。
- **选中回合包含在保留区间**：边界是该回合的 `turn/end`，不是 Assistant message 开始位置。
- **只截断模型可见 surface**：DSH Session 日志保持 append-only，聊天 UI 的历史转录仍保留原轮次；被替换的尾部只是不再进入后续模型请求。它不是从磁盘永久删除日志，也不会回滚工具副作用、请求配置、inbox 或外部插件状态。
- **缓存代价**：点击操作会有意移除可能已经交付过的后续上下文；下一次模型请求可能失去截断点之后的 provider prefix-cache 命中。它与普通 tool-result prune 的“只改未交付节点”规则不同。
- **跨边界 replacement**：如果已有 compacted surface node 的来源同时落在保留区和截断区，单一 replacement 无法无损拆分；Host 拒绝操作，且不写入任何事件。
- **外部 owner gate**：`manual.contextAuthority` 必须明确为 `dsh-surface`，且检测到 Billion Context 代理、provider rewrite 或外部工具时拒绝写入。该闸门不能通过 force 绕开。
- **无 undo**：append-only 日志保留原始记录，但当前 surface 的后续内容不提供按钮级恢复流程。
- **GUI 文字不会消失（设计如此，2026-12-01 定案）**：DSH 的转录由 append-only 日志派生，`dsh-session-persistence-jsonl/README.md:167` 明写「没有任何删除会话文件的 API」；也没有 rewind/undo，`compaction/prune` 只是记账（客户端不据此隐藏既有行）。所以点完剪刀后聊天区仍显示被移除的消息——唯一能让文字真正消失的机制是 DSH 原生 fork（`SessionStore.fork(source, boundary, childId)`，seed = 保留前缀，即每条消息上的 Branch 按钮）。用户 2026-12-01 选择**保持同会话原地截断**，因此验收方式是「模型看不到」而不是「界面上消失」；验证技巧：点完后问「我上一条消息是什么」，模型会答出保留前缀里的最后一条。

## Host 写入不变量

- 只接受当前 Session 中唯一匹配的 `assistant/message` ID，并要求其 turn 存在后续 `turn/end`。
- 每个当前 surface 节点沿 `sourceEventSeqs` 递归追踪来源；必须形成“边界前缀 + 边界后缀”的连续分割。
- 空 replacement 的 `sourceEventSeqs` 精确覆盖所有被替换的当前 surface node；不直接编辑 log、surface 数组或浏览器消息。
- 使用 DSH 的 Session append API，让原生 surface fold 校验范围、来源引用和 system-prompt head 保护。

## 构建与验证

包 manifest 声明 `dsh.client.platform: web`，并导出 `./client`。Client 文件通过 DSH Client Module Loader、公开 Slot 和 Remote Commands 接线；不依赖 `uiWorkspace`，不使用 DOM 查询、MutationObserver 或宿主私有 React 组件。

回归脚本验证 loader/slot 注册、与当前 Session 的 Remote 调用、RemoteResult 成功/失败处理、no-fork/no-navigation；Host 合约脚本验证 turn-end 边界、替换 lineage、完整 suffix 来源、跨边界拒绝及重复点击 no-op。仍需在真实 DSH Web profile 中验证按钮布局、配置权限和 provider cache 行为。
