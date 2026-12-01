# ADR 0001 — Live Compact / Billion Context 的压缩归属

- 状态：**已被 ADR 0004 修订**
- 日期：2026-12-01
- 决策范围：M4（自动历史 compact）与当前 profile 的 `dsh-live-compact` / `billion-context` 关系

## 背景（实测与文档事实）

M0 profile 勘察记录了 `dsh-live-compact@1.1.14`、`billion-context@0.1.218` 两个包均已安装，并看到 Live Compact 的 `takeoverPresets: true` patch。但包存在、patch 存在和 provider 代理 active 是三种不同事实；需通过运行日志、`dsh-live-compact status` 与 Billion Context `/acp` / status 确认当前 owner。

职责不同：
- Live Compact：DSH 本地回合结束的增量 compact、spine/checkpoint、shadow 备份。
- Billion Context：provider-side 长会话分层折叠与按需恢复；native plugin 模式保持 DSH 本地 transcript 无损，实际 provider context 由其状态面板/ACP 报告。

## 决策

**本项目不实现第二套 `CompactionEngine`（M4 adapter-only）。**

1. Billion Context active：由 Billion Context 负责新历史折叠；Live Compact 必须 stand down。需要恢复既有 Live Compact 卡片时，评估其 1.1.15 `SPINE_STAND_DOWN=1` 只读恢复模式。
2. Billion Context inactive：可以由 Live Compact 单独负责本地回合结束 compact。
3. 两个引擎不得同时提交同一历史区间的 replacement/checkpoint。
4. Context Editor 只提供 owner 诊断、provider-vs-surface 计量区分和只读审计，不复制切点选择、摘要、checkpoint、shadow 或恢复引擎。

## M0 profile 的具体限制

当前报告记录的是 Live Compact 1.1.14，而不是 1.1.15。1.1.14 README/CHANGELOG 有 Billion 兼容让位逻辑；1.1.15 另提供 stand-down 后只读恢复旧卡片的能力。不能把 1.1.15 行为假定为 1.1.14 已有。

## 未决的运行时验证

- 当前 profile 中 Billion Context 是否实际 active、是否每次请求都经过 proxy。
- Live Compact 当前状态是 owner、stand-down，还是其他状态。
- 两者当前版本和具体 preset composition 下是否只存在一个 active compaction writer。

验证步骤见 `docs/08-plugin-coordination.md`。本 ADR 不以安装清单代替运行态证据。
