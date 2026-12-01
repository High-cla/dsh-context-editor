# 10. 后续开发路线图：单一职责的 Session 尾部裁剪

> 状态：规划稿，2026-12-01。本文定义 PR #3 之后的目标架构与验收顺序；本文中的阶段均不代表已经实现。
>
> **职责边界以本文为准。** 早期设计文档中关于 Admission fallback、普通 tool-result prune、第二套 compaction 或统计面板的内容，属于历史方案/当前代码现状，不再作为后续扩展方向。后续实现应逐步清理与本目标冲突的代码和文档。

## 1. 产品边界：只做用户明确选择的尾部截断

主功能只有一个：在已完成的 Assistant turn 操作区提供“从此处截断后续上下文”按钮。

- 用户点击的 Assistant turn 是边界；该 turn 及其之前的上下文保留，当前 Session 中该 turn 之后的模型可见 surface 尾部被截断。
- 原地修改当前 Session 的模型可见 surface；不 fork、不创建 child Session、不切换/打开其他 Session。
- 点击本身就是边界选择，不增加重复确认弹窗或普通 preview/apply 流程。
- Session append-only 日志和 UI 历史转录保留。此操作不回滚工具副作用、文件变更、inbox、请求 header/config 或第三方插件账本；UI 必须明确告知“后续模型请求不再携带该尾部”，不能暗示永久删除或回滚。
- 如果无法证明写入安全、边界可分割、provider 历史与 DSH surface 对齐，必须拒绝写入。不得提供 force 绕过。

## 2. 固定职责矩阵

| 层 / 插件 | 唯一职责 | Context Editor 的处理方式 |
| --- | --- | --- |
| 工具结果入口 | dsh-plugin-save-token | 入口压缩/去重/可逆存储由它负责；本插件不再注册第二个 tools/post-execute admission 改写器 |
| thinking block | IoT Items of Thoughts | thinking 改写由 IoT 负责；本插件只保留最终结果，不再次摘要、裁剪或改写 reasoning |
| 后台长历史增量折叠 | billion-context | Bili 负责 provider-side 分层折叠与恢复；本插件不复制摘要、decompress、代理或 ctx.compaction 引擎 |
| 旧 compact card | spine / dsh-live-compact 1.1.15 | 只读恢复旧卡片；本插件不新建、不更新、不删除 checkpoint、spine、shadow 或归档卡 |
| 用户显式尾部截断与缓存账本 | 本插件 | 负责 turn 边界、安全写入、截断回执、缓存成本调度及下一次请求后的对账 |

这是单写入者原则：每个可变 seam 只有一个 owner。本插件不因“已有代码”而继续保留另一套自动准入或历史折叠机制。

## 3. 分阶段计划

### P0 — 当前 PR 的安全收尾（阻断合并）

**目标：** 证明一次点击只能在正确 Session 的空闲状态下，以选中 turn 为边界，安全地替换其后的连续 surface 尾部。

1. **Host 端原子 idle gate。** 当前未解决的评审项要求 Host 重新确认 Session idle。不能只信任 Client 按钮是否 disabled，也不能采用“先读 running 状态、再 append”的 check-then-write。核对目标 DSH 版本是否可通过 Agent 的 idle maintenance/独占阶段原子取得写权限（例如评估 Agent.runMaintenance() 的契约）；若没有可靠原子门，unknown/busy 一律拒绝。
2. **拒绝不完整执行状态。** 拒绝 running turn、未完成 tool cycle、待处理 inbox/交互，以及 Session 状态未知或切换中的情况。直接调用 slash command 也必须经过同一 Host guard。
3. **边界与 lineage 防护。** 继续要求 messageId 在当前 Session 唯一、turn/end 已完成、选中 message 仍在当前 surface；replacement lineage 必须完整且可分割。增加递归深度、来源节点数和处理时间上限；任何缺失或异常 lineage 都 fail closed。
4. **幂等回执。** 为一次切割记录稳定操作标识，至少绑定 Session ID、messageId、turn/end seq、写入前 surface revision/hash 和 replacement seq。重复点击、网络重试或重复命令不得追加第二个语义相同的 replacement。
5. **端到端验证。** 在目标 DSH Web profile 中验证按钮位置、Session 身份、无 fork/无导航、截断后下一次实际 provider request 不含 suffix，同时确认历史 transcript 和 append-only log 仍在。

**P0 验收：** 未解决的 Host idle P2 已修复；所有单元与脚本测试实际执行通过；至少一轮真实 DSH Web/profile/provider 集成验证通过；busy、unknown、并发、重复点击、跨边界 compact node 均证明不会写入。未满足前不建议合并或发布。

**实现状态（2026-12-01，本地分支）：**

- 第 1 项已落地。`src/turn-cut-gate.ts` 的 `runIdleWriteGate(agent, task)`：先要求 `agent.status === 'idle'`，再要求 `agent.inbox.nextTurn/nextStep` 为空，最后用 `Agent.runMaintenance()` 原子claim 空闲阶段（`dsh-agent/lib/types/runtime-types.d.ts:193-202`；被占用时同步抛出）。`CommandInvocation.agent` 就是该 Agent，所以按钮路径与直接输入 slash command 共用同一 guard。
- 第 2 项已落地。非 idle、有排队 inbox、宿主没有 `runMaintenance`、或 maintenance signal 已 abort → 拒绝并说明原因，零写入。
- 第 3 项已落地。`truncateContextAfterMessage(session, messageId, limits?)` 增加 `maxLineageDepth 32` / `maxSurfaceNodes 20000` / `maxElapsedMs 750`（可注入；测试用 3 / 10 / 0 分别证明拒绝且零写入）。
- 第 4 项已落地。结果携带 `operationId`（sha256 前 16 位，绑定 messageId、`turn/end` seq、assistant seq、节点数、写入前 `surfaceRevision` 与 replacement seq）；重复点击由「后缀全是空 tombstone」判为 `alreadyCut`，不再追加第二个 replacement。
- 第 5 项已完成（2026-12-01 真机）。`session-69a88110-…`：按钮点击 → `truncated current Session after turn 70 … replacement seq 5306 … operation 04a45907597b22f2`；存储侧 `seq 5306 = system/message`，`surfaceOp {op:'replace', startSeq:5291, endSeq:5297}`，`sourceEventSeqs [[5291,5294],5297]`（区间编码，5 节点）；append-only 日志保留 5285–5305；无 fork/child。下一请求 bili 侧见 `19 covered id(s) no longer on the wire … client-side deletion/truncation (benign)`，`outbound` 从 315.2KiB 降到 202.7KiB，`cache hit 99.8%`（截断前 0%）。
- 证据：`scripts/turn-cut-safety-test.mts`（6 组场景，含 gate 自身）与 `scripts/cut-writer-test.mts`（原 `manual-truncate-test.mts`）；P1 后 `node scripts/check-all.mts` → 5 套全绿。
- **第 5 项的惨痛追记（2026-12-01，已修复）**：那次真机截断写坏了会话存储。`system/message` 被追加在两轮之间（无 open turn/step），运行期接受、重载被 `dsh-session-format-v3-to-v4` 拒绝，`session-69a88110-…` 一度无法加载。修复分两半：① `scripts/session-log-repair.mts` 删掉越界 replacement 并重编号（`installed relationships validator: OK`）；② writer 改为把 tombstone 写在 maintenance turn 的 `turn/start`+`step/start`…`step/end`+`turn/end` 里（`resolveBracket`）。新增回归 `scripts/session-format-legality-test.mts`：构造合法 V4 日志 → 截断 → 安装版校验器重放，并带「花括号外写入必须报错」反证。完整证据见 `docs/07-handoff.md` §6.7。
- 结论修正：P0 第 5 项的验收标准要加上「**重载后会话仍可加载**」——只看下一次 provider 请求不含 suffix 是不够的。

### P1 — 收敛代码职责，清理历史功能

**目标：** 让代码结构与单一职责矩阵一致，而不是继续叠加 M0–M7 历史功能。

- 移除本插件的自动 Admission 路径：不注册 tools/post-execute 自动改写，不保留 admission 阈值、自动截断统计或 admission fallback 配置。
- 评估并拆除/迁移普通 tool-result 的 preview/apply、pruner shim、文件 outline、与主功能无关的 inspector/统计命令。先核对引用、依赖和测试，再删除；不要仅凭文件名把仍在调用的代码误判为 dead code。
- 主入口只负责注册一个 turn-tail action 和最小 Host command/service；边界解析、surface 写入、安全 gate、回执、缓存策略、外部只读 adapter 分层。
- 清理不再需要的依赖、配置项、脚本和 README 声明；文档区分“当前分支已有能力”和“路线图目标”。
- UI 维持单击边界语义，不增加第二次确认；成功、拒绝、延迟都必须返回明确状态。

**实现状态（2026-12-01，本地提交）：**

- 已删除自动 Admission 路径：`src/index.ts` 不再注册 `tools/post-execute`，`admission`/`provider` 配置组与 `src/admission.ts`、`src/condense.ts`、`src/external.ts`、`src/admission-stats.ts` 一并移除；`inject` 收敛为 `['commands']`。
- 已拆除普通 tool-result 的 preview/apply、pruner shim、outline、inspector、provider 读数：按引用图删除 `src/{planner,pruner,prune-command,registry,delivery,session-view,truncate,inspector,outline,provider-status}.ts`、`packages/pruner-shim/`，并移除 `package.json` 的 `./pruner` 导出与 `@deepseek-ai/dsh-compaction`、`@deepseek-ai/dsh-token-meter` 两个 peer 依赖。
- 主入口只注册一个命令 `/context-prune truncate-message`；分层为 `turn-cut-command`（命令面）→ `turn-cut-gate`（安全门）→ `truncate-session`（边界/lineage/写入/回执）→ `surface`（最小视图）、`write-guard`（外部 owner）。
- 脚本收敛为 4 套：`cut-writer-test`、`turn-cut-safety-test`、`session-replace-probe`、`wiring-test`；`docs/03`、`docs/05`、`docs/07`、`README.md` 已区分「当前能力」与「历史方案」，ADR 0002/0003 标记为已废弃。
- live profile 同步（2026-12-01）：`profiles/web/cordis.patch.yml` 删除 `admission` 死配置，`manual.contextAuthority` 置为 `dsh-surface`（用户授权，备份 `C:/Users/11/.dsh/backup-2026-12-01-p1/`）；`dsh --profile web --dump-config` 已确认条目。
- 待办：P0 第 5 项（真实 Web profile 端到端）仍未执行，需重启 GUI 人工点击验证。

**P1 验收：** 插件不再监听工具结果入口、不再自动改写任何消息；不存在第二套 compaction/摘要器；主入口依赖图只覆盖按钮、Host 截断、安全与 cache accounting。

### P2 — 明确 Bili / spine 协作协议

**目标：** 处理 provider 历史与本地 DSH surface 不一致的情况，不把“本地 surface 可写”误当成“provider 历史可写”。

**Billion Context adapter：**

- 先只读探测当前 profile/session 的实际 owner、provider 模式、fold coverage、source-to-range 映射与状态 generation。
- 与 Bili 协商版本化契约：能回答某个 DSH turn 是否仍可映射到 provider history，以及该边界是否跨越 Bili fold；需要时提供 cut 前检查/状态失效通知。具体 API 名称以双方确认的公开接口为准，本路线图不假造现有 API。
- 若 Bili 已接管、映射缺失/过期，或 boundary 与 folded range 相交且无法证明无损，拒绝本次写入。不得只凭 /__bili/status 中的 token 数字判断可安全裁剪。
- 不读取、重建或篡改 Bili 自己的摘要、压缩记录、decompress 工具结果或 ledger。

**spine 1.1.15 adapter：**

- 仅只读识别/恢复旧卡片与其来源范围；不提交新 checkpoint，不编辑卡片，不删除 shadow 原文。
- 最新 spine checkpoint 是手动裁剪的保留侧下限：若用户选中的 turn 早于该 checkpoint，截断会把受保护 checkpoint 留在 cut 的右侧，必须拒绝；若 checkpoint 位于保留前缀，则只读保留它，不改写卡片。
- 若选定边界与不透明的旧卡片/来源范围交叠，不能无损确定卡片在保留侧还是被截断侧时拒绝截断。
- spine 自身的“保留最近三轮”属于后台 compact 策略，不覆盖用户明确选定的手动 cut 边界；手动操作仍截断所选 turn 之后的全部模型可见 suffix，但绝不修改 spine 卡片/归档。

**save-token / IoT 协作：**

- 对 save-token marker、spill locator、expand 工具与外部可逆载荷保持只读，不重复压缩或破坏恢复入口。
- IoT 已完成的 thinking block rewrite 作为上游产物；本插件不二次改写，不把 reasoning 字符数误计为本插件节省量。

**P2 验收：** 为无 Bili、Bili native/plugin、Bili proxy、save-token active、IoT active、spine read-only 等 profile 建立组合测试矩阵；所有 owner/mapping unknown 的写操作均 fail closed。

**实现状态（2026-12-01，本地）：**

- `src/adapters/billion-context.ts`：`probeBillionContext({env, sessionId, stateDir, readFile})` 只读 `~/.local/state/billion-context/plugin-conversations.json`（存在的只是 `sessionId` + `lastSeen`，没有 fold 区间），产出 `{mode: 'absent'|'native'|'proxy'|'unknown', sessionSeen, generation, mapping: 'unavailable', sources}`；**读不到状态 → `unknown`，不是 `absent`**。`assessBillionCut(probe, {attestation})`：proxy 一律拒绝；unknown 一律拒绝（attestation 也不能放行）；native 仅 `dsh-surface` 放行；absent 放行。
- `src/adapters/spine-readonly.ts`：`findSpineCheckpoints(log)` 读 `compaction/start|summary|end`（`dsh-live-compact/index.js:2566-2590`：start `{compactionId, turn}` → summary `{shadowedRange, shadowedSeqs, shadowedTokenCount}` → checkpoint `user/message` replacement → end）；`assessSpineBoundary` 拒绝三类：checkpoint 的 turn 晚于选中 turn、boundary 落在 `shadowedRange` 闭区间内、checkpoint 没有正常 `compaction/end`。检查位于 writer 内、首次 append 之前（`src/truncate-session.ts`），因此拒绝时零写入。
- 组合矩阵：`scripts/p2-adapters-test.mts` 覆盖 absent / native / proxy / unknown / session 未见过 / spine 三类拒绝；`scripts/p4-audit-test.mts` 覆盖「save-token marker 在历史里不阻塞」。IoT 只改 thinking 载荷，不进 writer 路径。
- 未实现（因无公开 API，不是遗漏）：cut 前的状态失效通知、DSH turn ↔ bili fold 的映射。因此 native 模式只能是「显式 attestation + 回执里记录 generation + 下次请求按 bili 的 client-side rewrite 路径重新锚定」。

### P3 — 缓存成本模型与调度

**目标：** 让“截断后的真实缓存代价”可测量、可解释、可对账，而不是套用普通内层节点裁剪的固定公式。

1. **按保留前缀建模。** 对 A → B → C → D 在 B 后截断，下一次请求是 A → B → new input。C/D 不再发送，不应把它们原有的 cache hit 直接算成损失。真正需要估计的是保留前缀在 provider 持久 cache 单元中的覆盖、保留前缀尾部未命中单元，以及模型/header/tool schema 等独立变化。
2. **按模型和时段计价。** 价格表和 cache hit/miss 比率从当前 provider 定价/usage adapter 获取；不把某一个模型的固定倍率写死在核心算法中。
3. **调度决策可解释。** 结合 retained-prefix cache coverage、距上次请求时间、cache 是否冷、请求是否可搭便车、上下文压力与预期后续请求量，产生 apply now / defer / refuse 决策及原因。用户点击仍是唯一写入意图；若策略决定 defer，必须向 UI 明确显示等待原因，并绑定原 surface revision；revision 变化即废弃旧计划，不能在新上下文上自动套用旧边界。
4. **下一请求实账对账。** 记录截断前估算与后续真实 usage 的 cacheReadTokens / provider cache-hit、cache-miss 等可用指标；更新预测偏差、实际节省与额外 miss 成本。provider 未返回可靠 usage 时标记 unknown，不伪造精确节省。
5. **失败熔断。** 连续出现可归因于本插件的 append、provider mapping 或 usage reconciliation 错误时暂停自动调度，仅允许只读诊断，避免重复写入或错误结算。

**P3 验收：** 有针对保留前缀、截断 suffix、非固定 cache block、模型/峰谷价格变化、usage 缺失/延迟、下一请求对账和熔断的独立测试；报告中分开呈现预计值与实测值。

**实现状态（2026-12-01，本地）：**

- `src/cache/cost-model.ts` `estimateCutCost`：保留前缀三态 —— warm（命中部分按 cacheRead 计价，未命中部分按 cacheWrite）、cold（整段按 input 重发）、unknown（按 warm 估并标 `assumed`）；suffix 按 input / cacheRead 分别计价；输出 `estimatedSavedUsd` / `estimatedExtraCostUsd` / `netSavedUsd` / `confidence: 'measured'|'assumed'` 与 assumptions。价格全部由调用方注入，核心算法没有写死任何模型的倍率。
- `src/cache/scheduler.ts` `decideCutSchedule`：压力 ≥ 0.8 → apply；usage 不可用（confidence=assumed）→ defer，不编数字；warm 且未过期且 netSaved ≤ 0 → defer 并给 `retryAfterMs`；其余 apply；revision 为空 → refuse。决策绑定 `bindRevision`，revision 变化即废弃。
- `src/cache/reconciliation.ts` `reconcileCut`：只有拿到 cut 后的真实 usage 才 `known`，给出 `actualSavedUsd` / `deviationPct` / `bias`；否则 `unknown` 并说明「下一次请求尚未记账」。
- `src/cache/breaker.ts`：连续 3 次可归因失败（append / mapping / reconcile）→ `breakerBlockReason` 暂停写入，只留只读诊断；成功即复位。命令层在写入前检查、成功后复位、失败后记责。
- `src/adapters/provider-usage.ts`：`latestUsageSample(log)` 从 `assistant/message.usage` 取真实 `inputTokens` / `cacheReadTokens`（`dsh-session/src/types.ts:349-357`；`TokenUsage` 定义在 `dsh-llm/src/types.ts:182`）；`normalizeUsage` 归一 anthropic / openai / compact / dsh 四种形状，无法识别返回 `undefined` 而不是 0。
- 注入方式：profile 配 `cache.prices`（USD / 百万 token）与可选 `cache.cacheTtlMs`；缺省时不排程，回执写 `cache: not priced`，点击行为与 P1 相同。

### P4 — 发布与运行验收

- 固定支持的 DSH / Node / provider 版本矩阵；rc 版本与正式版分别记录，不能把一个 rc 环境的通过结果外推到所有 profile。
- 在隔离测试 Session 做 canary；验证不 fork、不导航、无自动 admission、无外部 owner 写冲突。
- 对每次操作提供最小审计信息：boundary、被移出模型 surface 的节点/token 估算、replacement、cache 决策与后续 reconciliation 状态；不保存被移除消息正文的第二份副本。
- 未完成 Bili mapping、Host idle 原子门或真实 provider cache 对账前，保持实验性状态，不宣称“缓存无损”或“任意 profile 安全”。

**实现状态（2026-12-01，本地）：**

- `scripts/release-acceptance.mts`（只读，PASS/FAIL/MANUAL/INFO）：Node 版本、已装 DSH 与 peer 一致性、profile entry 与 `contextAuthority`、同 profile 的第三方 owner 版本、入口无 admission、源码无 `sessions.fork`/`forkSession`/`openSession`、必需文档、注册脚本齐全。本机实测 `RELEASE ACCEPTANCE OK · 3 manual row(s)`（spine 1.1.14 的 checkpoint 形状待复核、隔离 canary、provider 对账）。
- 审计回执：`boundary: turn/end seq`、保留/移除节点与消息数、按字符估算的 token、`surface replacement seq`、`cache:` 决策行、`reconciliation:` 状态、`spine:` checkpoint 数、`billion-context:` 探测结果、`operation <16 hex>`；**不含被移除消息正文的第二份副本**。
- 文档：`docs/11-release-acceptance.md`（版本矩阵、canary 清单、审计字段、明确不宣称的事）。
- 版本矩阵本机实测：Node `24.15.0`、DSH `0.2.2-rc.5`、billion-context `0.1.218`、dsh-live-compact `1.1.14`、save-token `2.4.1`、IoT `0.2.0`。

## 4. 目标模块边界

    src/
      index.ts                 # 最小插件注册
      client/
        turn-tail-action.ts    # 单个 UI action；无 fork / navigation
      turn-cut/
        boundary.ts            # messageId -> turn/end + surface lineage
        safety.ts              # Host idle、owner、pending work、fail-closed
        writer.ts              # 原子 append replacement
        receipt.ts             # 操作 ID、幂等与审计回执
      cache/
        cost-model.ts          # 保留前缀 cache coverage 与价格估算
        scheduler.ts           # apply / defer / refuse
        reconciliation.ts      # 下一次请求 usage 对账
      adapters/
        billion-context.ts     # 只读状态 + 已协商的 boundary contract
        spine-readonly.ts      # 旧卡只读识别/恢复
        provider-usage.ts      # 模型 usage/cache 指标归一化
    tests/
      turn-cut/
      cache/
      adapters/
      integration/

该目录是目标边界，不表示这些模块当前已经存在。

## 5. 非目标

- 不做工具输出的第二套入口压缩/去重。
- 不做 thinking rewrite。
- 不做后台摘要、分层折叠、自动 compact、decompress 或 checkpoint 写入。
- 不创建 branch/child Session，不改变当前会话选择。
- 不承诺回滚工具副作用、文件修改、请求配置或第三方插件状态。
- 不以本地 token 估算冒充 provider 实际输入，也不承诺截断后 cache 一定命中。

## 6. 验证参考

- DSH Session surface 与 replacement 语义：[persistence catalog](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/persistence-catalog.md)。
- DSH Agent idle maintenance 契约：[core subsystem](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/core.md)。
- Billion Context DSH 协作入口：[client guide](https://github.com/ranxianglei/billion-context/blob/master/docs/clients.md) 与 [technical notes](https://github.com/ranxianglei/billion-context/blob/master/docs/technical-notes.md)。
- save-token：[project README](https://github.com/vibe-any/dsh-plugin-save-token/blob/main/README.md)。
- IoT thinking：[project repository](https://github.com/High-cla/IoT-items-of-thoughts)。
- spine：[1.1.15 release](https://github.com/Tranquillitatis-Lab/dsh-live-compact/releases/tag/v1.1.15)。
- 当前实现与限制：[PR #3](https://github.com/High-cla/dsh-context-editor/pull/3)。

## 7. 机制改道（2026-12-01 定案，覆盖本文 P0/P1 的写入路径）

**触发**：P0 第 5 项与 P1 的日志写入路径在真机造成两次会话损坏（`system/message does not match an open turn and step`、`turn/start does not open the expected turn`）。取证结论是格式层面的：V4 在空闲态没有合法位置能表达"静默移除 surface 节点"——需要 open turn+step 的类型在点击时不存在，自带花括号必然与运行时计数器撞号，唯一不需 turn/step 的 `user/message` 又必然投影进请求。三条事实固化为 `scripts/format-invariant-test.mts`。

**改道**：裁剪改为**请求侧过滤**（用户 2026-12-01 选择 A 方案）。

| 项 | 改道前 | 现在 |
|---|---|---|
| 生效点 | 写 `system/message` + `surfaceOp: replace` 进日志 | 包一层该 Session 的 `deriveMessages()` |
| 状态 | 日志本身 | `$DSH_HOME/context-editor/cuts.json` + `agent/pre-step` 重装 |
| 日志影响 | append 5 个事件 | 零写入 |
| 重载/格式风险 | 高（两次真实损坏） | 无 |
| GUI 文字 | 保留 | 保留（语义未变） |
| P2 spine 守卫 | 需要（写日志会碰 checkpoint） | 删除（不写日志） |
| P3 调度/对账/熔断 | 需要（写入可失败） | 删除（无写入）；只留成本模型 |

**未采用但已文档化**：B 方案（`compaction/start|summary|end` + `compact-checkpoint` 卡片）是唯一"日志合法"的写法，代价见 `docs/09` §B。若将来 DSH 提供请求级 waterfall（或允许离线改写），应优先评估它而不是重开日志写入。
