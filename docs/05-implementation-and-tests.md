# 05. 实施计划、测试与验收

## 里程碑

### M0 — Runtime reconnaissance ✅ 已完成（见 `docs/06-runtime-recon.md`）
交付目标 DSH/Node 版本、profile dump、session event/surface API、compaction service、toolResultPruner row/scope、tools/post-execute 类型与真实调用顺序、UI 扩展点和 provider telemetry 字段。退出条件：所有实现点都有当前安装版本的源码/文档/集成测试证据。

### M1 — Read-only Context Inspector ✅ 内核已完成（`src/inspector.ts`）
实现 surface 列表、role/tool/time/seq/preview、token estimate + provenance、delivery classifier、候选原因、preview revision。退出条件：只读模式不写 session；展示顺序与 DSH 原生 deriveMessages 一致。

### M2 — Admission Guard ✅ 逻辑与测试完成（`src/truncate.ts`、`src/admission.ts`；仅作为独占准入 seam 的 fallback）
实现 tools/post-execute listener、tool-specific truncation、code-point safe slicing、rich block preservation、error handling 和统计。退出条件：大工具结果首次进入 surface 时已限幅；无后续 replacement；前序 waterfall 决策不被破坏。

### M3 — Guarded toolResultPruner ✅ 逻辑 + 独占 profile 接线完成（见 handoff / ADR 0002）
该 shim 只能在没有 Live Compact 或其他 `toolResultPruner` owner 的 profile 中启用。共装 profile 不安装 shim；不能为“缓存安全”而覆盖另一个插件的服务。

### M4 — Live Compact（不自研，改为集成验收）
不实现第二套 CompactionEngine。由 Billion Context 或 dsh-live-compact 单一负责自动历史压缩；本项目实现 owner/status diagnostics、provider-vs-surface 计量区分及冲突 fail-closed。

### M5 — Manual Prune UI/Command ✅ 工具结果裁剪 + 回合尾部原地截断 + 外部所有权闸门
实现逐条/多选/完整组/整会话候选预览、确认、revision CAS、native surface replacement、Force 风险提示和 post-commit reload。退出条件：stale preview 返回 conflict；UI 不乐观删除；模型可见 projection 与原生读取一致。

已落地：
- `/context-prune`（预览 + `apply <revision> <ids|all> [--force]`）
- `src/planner.ts`（纯规划）、`src/session-view.ts`（surface revision，折入交付边界）
- `scripts/m5-prune-command-test.mts`（24 项断言）及 `src/write-guard.ts`（fail-closed ownership gate）
- `src/client/index.js`（`conversation.chat.assistant-actions` 回合尾部按钮）
- `src/truncate-session.ts`（按回合边界截断当前 Session 的模型可见 surface 尾部）
- `scripts/manual-truncate-test.mts`（回合定位、替换 lineage、跨边界 fail-closed 与重复点击幂等）

Branch 旁按钮将 slot 提供的 Assistant `messageId` 发给 Host；Host 解析所属 `turn/end`，并在当前 Session 中以空 `system/message` surface replacement 替换该回合之后的连续尾部。**不调用 fork、不创建 child、不切换对话**。Session 日志仍 append-only，聊天转录仍可见；只改变后续模型请求的可见上下文。若现有压缩节点同时包含边界两侧的来源，操作拒绝执行以免误删选中回合。点击本身即确认边界，不再弹预览/二次确认；写入仍受 `manual.contextAuthority` 外部所有权闸门保护。

### M6 — Memory distillation（暂缓）
不再默认实现第二套长历史摘要/记忆后端。先复用 Billion Context 的层级 compress/decompress；仅当有明确的结构化项目状态缺口时，再以独立 adapter RFC 评估，不复制其 transcript compression。

## 单元测试

Truncator：UTF-16 surrogate pair 不拆分；CJK、emoji、组合字符、CRLF；marker 恰好一次；head+marker+tail 不超阈值；rich blocks 顺序不变；empty/error/unknown 安全处理。

Delivery classifier：assistant/message 和 assistant/attempt → delivered；无 settlement → undelivered（仅 API 完整时）；snapshotEvents 缺失/throw → unknown；覆盖 fork/base seq 与 replacement 后 surface 顺序；重复调用状态单调不回退。

Planner：活动回合/pending tool call reject；tool group 不平衡 reject；cache spine 前方 reject；checkpoint floor stop；stale revision conflict；新 user message 插入后旧 plan 失效。

Replacement：surfaceOp 精确三键；start/end 必须在 surface；按 surface order 处理非单调 seq；sourceEventSeqs 覆盖所有被替换节点；不生成不合法 assistant/message replacement；重复 operationId 不产生二次裁剪。M5 还必须验证 Billion Context owner gate，且排除 save_token_expand 与 spill marker。

Client action wiring：验证 lazy-CJS bundle 注册 ID、slot 名称、排序、当前 Session + Assistant messageId 的 Remote Command 参数，以及 no-fork/no-navigation。回合截断测试验证已完成回合定位、保留前缀、屏蔽连续尾部、复用 replacement lineage 与跨边界压缩 fail-closed。此脚本只测 wiring contract，不声称真实浏览器布局或完整 React 点击流程已通过。

## 集成测试

使用真实 DSH 依赖版本和隔离 DSH_HOME/profile：
1. 通过 bundle 安装插件。
2. dump-config 确认组合、scope 和 service provider。
3. 运行一个返回大文本的工具。
4. 读取 session log，确认入场内容已限幅。
5. 确认没有对已交付节点追加 tool/result replacement。
6. 验证 profile 中只有一个 `toolResultPruner` provider；若 Live Compact 已拥有该服务，确认 Context Editor shim 未安装。
7. Agent idle 时预览并提交一次 manual prune。
8. 重新打开 session，确认 surface projection 一致。
9. 运行 fork/resume/retry/cancel 并发场景。
10. 在 Web UI 中检查回合尾部按钮与 Branch 同行、单击后当前 Session 的模型可见上下文截断、聊天日志保留、写入 gate 和跨边界压缩拒绝。
11. 禁用插件，确认原生 DSH 正常运行。

## Cache regression tests

结构级（无 provider）：记录每轮序列化请求稳定前缀 hash；Admission-time truncation 不应造成旧 surface replacement；已交付节点重复 compact pass 后内容 hash 恒定；只改变 tail 时稳定前缀 hash 保持一致；system/toolset/route 变化时标记 fingerprint change。

真实 Provider：固定模型、路由、system prompt、toolset 和任务集；基线与插件版本多轮运行；采集 cached input、uncached input、input/output tokens、墙钟时间和答案质量；同时报告缓存命中率与绝对 uncached token 数；对照 cache TTL、模型窗口和计费口径。无 provider 测试不得声称验证真实 cache hit。

## 基准数据集

准备脱敏 fixtures：代码仓库扫描、多次 read、长 bash/build/test 输出、重复 grep/search、失败工具/错误栈、多轮工具配对、CJK 与代码混合、大文件/附件、fork/resume、已有 checkpoint、system/toolset 中途变化。

Fixture 只保留 seq、event type、tool name、字符/token 数、hash、surfaceOp 和 usage，不保留真实用户代码或敏感消息。

## 验收指标

| 指标 | 初始验收目标 |
|---|---|
| admission guard 引起的旧前缀 replacement | 0 |
| delivered 节点自动改写 | 0 |
| unknown delivery 自动改写 | 0 |
| tool pairing 破坏 | 0 |
| stale preview 提交成功 | 0 |
| 普通短输出误裁剪 | <1%（固定 fixture） |
| 错误根因保留 | 100%（验收 fixture） |
| 只读 inspector 写入事件 | 0 |
| 重复 operationId 二次删除 | 0 |
| token savings | 按任务集报告 |
| provider cache hit | 报告实测分布，不做无证据承诺 |

## 发布清单

- [ ] engines.dsh 与 peer dependencies 已验证。
- [ ] 安装、profile wiring、卸载和回滚步骤齐全。
- [ ] cordis.patch.yml 经目标版本 loader 验证。
- [ ] 未修改 node_modules 中 DSH 文件。
- [ ] destructive action 有 preview + confirm。
- [ ] unknown 状态 fail closed。
- [ ] 无敏感原文审计日志。
- [ ] 插件禁用后原生 compaction 正常。
- [ ] 测试报告区分结构级缓存保证与 provider 实测。
- [ ] 兼容矩阵记录真实测试过的 DSH 版本。

多插件联合验收与默认 owner 见 [08-plugin-coordination.md](08-plugin-coordination.md)。
