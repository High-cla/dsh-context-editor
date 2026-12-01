# DSH Context Editor

面向 DeepSeek Harness（DSH）的**用户显式 Session 尾部裁剪**插件：在同一条会话里，把模型可见的上下文收回到用户点击的那条消息为止——不 fork、不导航、不写日志。

当前版本 `0.3.0-rc.1`（package 仍 private）。职责边界与阶段计划见 [docs/10-follow-up-roadmap.md](docs/10-follow-up-roadmap.md)，语义与格式证据见 [docs/09-manual-prune-button.md](docs/09-manual-prune-button.md)。

## 当前能力

| 能力 | 位置 |
|---|---|
| 回合尾部按钮（`conversation.chat.assistant-actions`） | `src/client/index.js` |
| Host 命令 `/context-prune truncate-message <assistantMessageId>` / `clear` | `src/turn-cut-command.ts` |
| 原子 idle gate（status → inbox → `runMaintenance`） | `src/turn-cut-gate.ts` |
| 请求侧过滤器（`applyCut` + 包一层 `deriveMessages`） | `src/cut-filter.ts` |
| cut point 持久化 + 重启自动重装 | `src/cut-store.ts`、`src/index.ts` |
| 码点计量（回执） | `src/surface.ts` |
| Billion Context 只读探测（仅回执告知） | `src/adapters/billion-context.ts` |
| 保留前缀/被丢弃后缀成本估算 | `src/cache/cost-model.ts` |

插件只注册一个命令和一个 `agent/pre-step` 钩子，不挂 `tools/post-execute`，不 `provide` 任何服务。自动准入压缩归 save-token、thinking 改写归 IoT、provider 侧长历史折叠归 billion-context、旧卡片归 spine/live-compact。

## 语义

点击某个已完成回合的剪刀按钮 = 选定边界：**那条消息保留，其后所有模型可见消息不再发送**。

实现方式是请求侧过滤：DSH 每个 provider 请求都由 `Session.deriveMessages()` 派生（唯一调用点是 agent loop 的请求构建），插件在该 Session 对象上包一层，把边界之后的消息剪掉。因此：

- **Session 日志一个字节都不写**：没有 append、没有 surface replacement、没有合成 turn；重载、fork、compaction、第三方插件都不受影响。
- **GUI 转录原样保留**：DSH 没有删除转录文字的 API，唯一能让文字消失的是 fork。验收口径是「模型看不到」，不是「界面上消失」。
- **跨重启仍生效**：cut point 存在 `$DSH_HOME/context-editor/cuts.json`，`agent/pre-step` 按 Session id 重装；文件损坏按空处理。
- **不安全的时机一律拒绝**：running、有排队 input、无原子 gate、未知 messageId、已是最后一条 —— 都没有副作用。
- **缓存代价照实说**：被丢弃的后缀不再发送，但它此前可能已被 provider 缓存；配了 `cache.prices` 才给金额估算，否则回执写 `cache: not priced`。

为什么不能写进日志（三条格式事实，含可执行回归）：见 [docs/09 §为什么日志不参与](docs/09-manual-prune-button.md)。日志合法的备选方案（借用 `compaction/*` 三元组 + checkpoint 卡片）记录在同文 §B，当前未采用。

## 验证

```bash
cd /d/git/dsh-context-editor && node scripts/check-all.mts
```

九套检查：`cut-filter-test`、`cut-store-test`、`turn-cut-command-test`、`format-invariant-test`、`session-replace-probe`、`wiring-test`、`billion-probe-test`、`cost-model-test`、`release-acceptance`。

发布验收单独跑（只读，输出 PASS/FAIL/MANUAL/INFO）：

```bash
cd /d/git/dsh-context-editor && node scripts/release-acceptance.mts
```

历史遗留的损坏会话日志（两类：花括号外替换、合成 turn 撞号）可用 `node scripts/session-log-repair.mts <session.v4.jsonl.zstd> [--apply]` 修 —— 默认只报告，原文件保留 `.before-repair`。

## 文档导航

- [产品与架构设计](docs/01-architecture.md)（含历史设计说明）
- [缓存前缀保护](docs/02-cache-prefix-and-pruning.md)
- [DSH 插件集成与配置](docs/03-dsh-integration.md)
- [安全边界与数据一致性](docs/04-safety-and-consistency.md)
- [实施现状与测试](docs/05-implementation-and-tests.md)
- [M0 运行时勘察](docs/06-runtime-recon.md)（DSH 0.2.2-rc.5 实测证据）
- [手动裁剪按钮（含格式证据与 B 方案）](docs/09-manual-prune-button.md)
- [交接说明](docs/07-handoff.md)
- [多插件协同](docs/08-plugin-coordination.md)
- [发布与运行验收](docs/11-release-acceptance.md)
- 历史 ADR：[0001](docs/adr/0001-compaction-ownership.md) · [0002（已废弃）](docs/adr/0002-m3-pruner-replacement.md) · [0003](docs/adr/0003-m5-command-form.md) · [0004](docs/adr/0004-plugin-coordination.md)
  