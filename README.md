# DSH Context Editor

面向 DeepSeek Harness（DSH）的**用户显式 Session 尾部截断**插件：在已完成的 Assistant 回合之后原地截断当前 Session 的模型可见 surface，不 fork、不导航、不删日志。

当前版本 `0.1.0-p1`（package 仍 private）。职责边界与阶段计划以 [docs/10-follow-up-roadmap.md](docs/10-follow-up-roadmap.md) 为准。

## 当前能力（P1 之后）

| 能力 | 位置 |
|---|---|
| 回合尾部按钮（`conversation.chat.assistant-actions`） | `src/client/index.js` |
| Host 命令 `/context-prune truncate-message <assistantMessageId>` | `src/turn-cut-command.ts` |
| 原子 idle gate（status → inbox → `runMaintenance`） | `src/turn-cut-gate.ts` |
| 原地后缀替换 + lineage 追溯 + 幂等回执 | `src/truncate-session.ts` |
| 外部 owner fail-closed 闸门（`manual.contextAuthority`） | `src/write-guard.ts` |
| 最小 surface 抽象（计量 / 指纹 / revision） | `src/surface.ts` |

插件只注册一个命令，不再挂 `tools/post-execute`。自动准入压缩归 save-token、thinking 改写归 IoT、provider 侧长历史折叠归 billion-context、旧卡片归 spine/live-compact。

## 语义

点击某个已完成 Assistant 回合的剪刀按钮 = 选定边界：该回合及之前保留，其后当前 Session 的模型可见 surface 尾部被替换为一个空 `system/message`（`surfaceOp: {op:'replace', startSeq, endSeq}`），`sourceEventSeqs` 完整覆盖被替换节点。

写入位置必须落在一个**打开的 turn + step** 里（DSH 重载时的格式要求）：空闲时先开一个 maintenance turn，写完立刻关掉；日志尾部本来就有打开的 turn/step 时直接写进去。空 `content` 的 tombstone 不投影给 provider。

DSH append-only 日志与 UI 转录仍然保留；本操作不回滚工具副作用、文件变更、inbox、请求 header/config 或第三方插件账本。无法证明安全（running、排队 input、无原子 gate、lineage 跨边界、超限）时一律拒绝写入，没有 force 绕过。

缓存代价以**保留前缀**与下一次真实 provider usage 为依据：被截断的 suffix 不再发送，不能把它此前的 cache hit 全部记作损失。

## 验证

```bash
cd /d/git/dsh-context-editor && node scripts/check-all.mts
```

五套检查：`cut-writer-test`（写入契约/幂等/跨边界拒绝）、`turn-cut-safety-test`（限界 + gate + 命令拒绝）、`session-format-legality-test`（写入后的日志能被安装版格式校验器重放）、`session-replace-probe`（真实 Session 替换语义）、`wiring-test`（真实 loader 按裸包名装载）。

写坏过的会话日志可以用 `node scripts/session-log-repair.mts <session.v4.jsonl.zstd> [--apply]` 修（默认只报告，原文件保留 `.before-repair`）。

## 文档导航

- [产品与架构设计](docs/01-architecture.md)（含历史设计说明）
- [缓存前缀保护](docs/02-cache-prefix-and-pruning.md)
- [DSH 插件集成与配置](docs/03-dsh-integration.md)
- [安全边界与数据一致性](docs/04-safety-and-consistency.md)
- [实施现状与测试](docs/05-implementation-and-tests.md)
- [M0 运行时勘察](docs/06-runtime-recon.md)（DSH 0.2.2-rc.5 实测证据）
- [交接说明](docs/07-handoff.md)
- [多插件协同](docs/08-plugin-coordination.md)
- [手动裁剪按钮](docs/09-manual-prune-button.md)
- [后续开发路线图](docs/10-follow-up-roadmap.md)（职责边界权威入口）
- 历史 ADR：[0001](docs/adr/0001-compaction-ownership.md) · [0002（已废弃）](docs/adr/0002-m3-pruner-replacement.md) · [0003](docs/adr/0003-m5-command-form.md) · [0004](docs/adr/0004-plugin-coordination.md)
