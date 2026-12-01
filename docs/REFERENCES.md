# 参考项目与设计取舍

参考项目的实现细节不是 DSH 稳定 API；所有 hook、service、event type 和配置字段都必须回到目标 DSH 版本验证。

## CodeNomad — 原生存储安全与显式裁剪

仓库：[NeuralNomadsAI/CodeNomad](https://github.com/NeuralNomadsAI/CodeNomad)

重点参考 dev-docs/SESSION_PRUNING_SAFETY.md、dev-docs/SESSION_PRUNING_RPC.md、packages/server/src/opencode/session-pruning/ 和 packages/ui/src/components/context-meter.tsx。

借鉴 Preview + canonical SHA-256 revision、执行状态与原生 writer 协调、身份检查、竞态检测、fail-closed、提交后通知并重读权威历史、UI stale-read 防护。

不可照搬 OpenCode SQLite V2 split/inline 表结构、BEGIN IMMEDIATE、busy_timeout、SQL CAS、blob_ref 清理、OpenCode claim 和数据库路径。DSH 事件日志 append-only，裁剪应走 DSH surface API。

## DSH 官方 Compaction / Tool Result Pruner

- [compaction subsystem](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/compaction.md)
- [compaction-basic](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/compaction/compaction-basic)
- [compaction-tool-result-pruner](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/compaction/compaction-tool-result-pruner)
- [session subsystem](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/session.md)
- [plugin publish guide](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/develop/basic/publish.md)

关键契约：SurfaceOp replacement 形状为 { op: 'replace', startSeq, endSeq }；范围按当前 surface order 解释，seq 可能非单调；sourceEventSeqs 指向所有 shadowed nodes；compactRegion 需要平衡工具调用边界、非活动 session 和官方 checkpoint source/id；toolResultPruner 是 Cordis service。

## dsh-live-compact — 增量压缩与 cache spine

仓库：[Tranquillitatis-Lab/dsh-live-compact](https://github.com/Tranquillitatis-Lab/dsh-live-compact)

借鉴回合结束本地检查、只替换选定范围、切点前内容不动、checkpoint/card 作为切点地板、保留最近几轮原文、提交前重检用户边界和工具配对、备份失败不覆盖原文、分开报告裁剪量和缓存成本。

限制：阈值不可直接复制；任何 replacement 都可能使变化点之后的缓存前缀失效。私有 checkpoint 必须与官方 compaction checkpoint 隔离。

## billion-context — 长会话分层压缩

仓库：[ranxianglei/billion-context](https://github.com/ranxianglei/billion-context)

借鉴超长会话分层/多代压缩、按重要性/任务阶段/可恢复性管理历史、保留可检索摘要索引、按需恢复原文。作为可选 hierarchical memory backend，不得绕过 admission guard/cache-spine policy。集成前审查许可证、依赖与实际 DSH 兼容版本。

## dsh-plugin-save-token — 无损结构化压缩

仓库：[vibe-any/dsh-plugin-save-token](https://github.com/vibe-any/dsh-plugin-save-token)

借鉴 JSON/表格/重复结构的确定性压缩、token 统计和 round-trip 测试。只对明确识别结构做无损转换；保留 schema、字段语义、数组顺序和 key；解码器不可用时不得把压缩结果当原始内容。

## IoT Items of Thoughts — 结构化思考压缩

仓库：[Roninton/IoT-items-of-thoughts](https://github.com/Roninton/IoT-items-of-thoughts)

重点关注 dsh-plugin-compaction 的策略/边界/引擎分层，以及 dsh-plugin-iot-thinking 的思考过程组织、压缩策略和配置分离。借鉴 seam/contract、自测和回归 fixtures。Reasoning 不是普通 tool output；不能默认当作无价值内容。

## context-razor — 逐条可视化与用户选择

仓库：[weibaohui/context-razor](https://github.com/weibaohui/context-razor)

借鉴逐条 token/角色/预览、阈值标记、过滤排序、用户勾选和批量裁剪、UI 排序不改变模型顺序、操作后重新读取原生 projection。

特别说明：该项目最后一次推送为 2026-10-31；截至 2026-12-01 约两个月未更新。其 surfaceOp 兼容性说明针对 DSH 0.2.1-rc.2，不是当前版本保证。仅作为交互与历史 API 参考。

## 协同优先级（2026-12-01 审查补充）

这些项目不是同一个压缩器的不同实现：
- Billion Context 管 provider-side 长历史分层压缩与恢复；启用后不要再由本项目或 Live Compact 提交第二套历史折叠。
- Live Compact 管本地回合结束的增量切片/备份；Billion Context active 时按其版本支持路径 stand down，1.1.15 可选择只读恢复旧卡。
- save-token 管准入阶段结构化/可逆 tool-output 压缩与去重；Context Editor M2 必须关闭，除非 save-token 未启用。
- IoT 管 thinking block-end rewrite；它不是普通 transcript compaction，本项目不重复改写 reasoning。

组合细节、保护 marker 及验收门禁见 [08-plugin-coordination.md](08-plugin-coordination.md)。

## 综合取舍

| 能力 | 主要参考 | 本项目决策 |
|---|---|---|
| 安全/预览/revision | CodeNomad | 借鉴原则，改用 DSH event/surface |
| cache prefix 保护 | DSH 官方 + cache-safe-tool-result + live-compact | admission-first，已交付节点不可自动改写 |
| 长会话压缩 | billion-context 或 live-compact | 只选择一个 active owner；本项目只做状态适配 |
| 工具结果准入压缩 | save-token | 本项目 M2 仅作为 opt-in fallback，不做二次改写 |
| thinking block 改写 | IoT Items of Thoughts | 由 IoT 独占，本项目只读观察 |
| 逐条 UI | context-razor + CodeNomad UI | 只读先行，preview/confirm/reload |

**最高优先级：宁可少省 token，也不能错误改写已交付的历史前缀。**