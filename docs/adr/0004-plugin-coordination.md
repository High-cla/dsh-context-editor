# ADR 0004 — 多插件协同：每个上下文 seam 只有一个写入者

- 状态：**已接受（2026-12-01）**
- 依据：`docs/06-runtime-recon.md`、`docs/08-plugin-coordination.md` 及四个参考项目当前文档。

## 背景

本项目已有 M2 admission listener、M3 guarded `toolResultPruner` shim、M5 manual surface replacement 代码。目标 profile 还安装了 `dsh-plugin-save-token`、`dsh-live-compact` 和 `billion-context`。若本项目把每个层次都实现成独立 writer，会在同一工具结果、同一 compaction service 或同一历史范围上产生重复改写。

## 决策

### 1. 单写入者原则

| seam | owner | Context Editor 决策 |
|---|---|---|
| 工具结果准入 | save-token（已安装） | M2 默认关闭；仅 standalone fallback 可启用 |
| 旧 tool/result 自动 pruner | 当前 profile 的唯一 toolResultPruner provider | 不与 Live Compact / 其他 provider 并列注册 |
| 长历史分层压缩 | billion-context（若 active） | 不实现第二套摘要/decompress |
| 回合结束 local compact | dsh-live-compact（仅当其为唯一 owner） | 不实现 M4 CompactionEngine |
| thinking block 改写 | IoT | 不碰 reasoning |
| 显式历史选择 | Context Editor | preview + revision + apply；provider 映射不明确时只读 |

### 2. 对现有里程碑的调整

- **M2**：保留代码作为缺少 save-token 时的准入限幅 fallback；与 save-token 同时启用时必须关闭。
- **M3**：保留 guarded pruner 逻辑用于受控/独占 profile；不得在 Live Compact 或其他插件已提供 `toolResultPruner` 的 agent scope 中安装本项目 shim。
- **M4**：不自研 Live Compact。由 Billion Context 或 Live Compact 其中一个管理压缩；本项目只提供状态观测和冲突诊断。
- **M5**：保留显式命令，但 Billion Context active 且缺乏 provider-range ↔ DSH-surface 映射时，关闭所有写入，尤其 `--force`。
- **M6**：暂缓自研长期记忆蒸馏；先使用 Billion Context 的分层压缩/恢复机制。若将来证明仍有结构化项目状态缺口，再以独立 adapter 提案，不复制其 transcript summary。
- **IoT**：不新增思考压缩器；reasoning block 由 IoT 单独管理。

### 3. 不自动探测未知插件

不同版本没有已验证、稳定的“某插件实际正在处理当前请求”通用服务契约。不能通过 package 存在、marker 字符串或 patch 行存在来断言 owner。用户配置显式指定 M2 owner；runtime inspector 展示已验证的状态。缺少证据时 fail closed。

### 4. 缓存与数据边界

- admission 阶段可改写一次，之后不得为了再次“变短”而自动重写已交付节点。
- 不修改 save-token spill locator / expansion marker、Billion folded range、Live Compact checkpoint/shadow、IoT thinking block。
- Billion Context active 时 DSH 本地 surface 并非 provider 实际 prompt；未经映射的 manual replacement 不允许提交。
- `--force` 是 prefix-cache 风险确认，不是绕过外部插件所有权、数据完整性或映射检查的超级开关。

## 后果

- 本项目不再追求“所有压缩算法集中到一个插件”。它是跨插件观察、策略提示、可控手动编辑和兼容性验证层。
- M2/M3 作为独占 profile 的 fallback 保留，但常见共装 profile 按外部 owner 关闭/不安装。
- M4/M6 从自研实现转为 adapter-only，避免第二套压缩引擎。
- 联合测试成为发布门禁：一个 seam 只能有一个自动写入者；无法确认 owner 时禁止自动写入。


## 5. 已落地的 M5 防护补充

- `manual.contextAuthority` 默认 `unknown`，preview 只读可用，apply 拒绝；只有显式声明 `dsh-surface` 且运行时无 Billion Context 正信号时才允许写。
- `BILLION_CONTEXT_PROXY`、`BILLION_CONTEXT_ATTACH`、`BILI_PROVIDER_REWRITES`、`BILLION_CONTEXT_NATIVE=dsh` 与 session 内 compress/decompress/search_context/acp_status 工具调用均为阻断证据；`--force` 不可覆盖。
- `save_token_expand` 工具结果与 `[save-token #…]` spill marker 在 planner 和 pruner 两层保护，避免用户刚展开的完整原文再次被截短。
- 联合测试覆盖 external-owner + `--force` 零写入、unknown authority fail-closed、Billion 正信号覆盖显式 DSH 断言，以及 save-token expansion 不会产生 replacement event。
