# 12. 后续开发路线图

> 状态：计划文档，更新基线：2026-12-02。
>
> **本文记录未来可能逐项执行的工作，不代表这些功能已经实现，也不构成一次性实施承诺。** 后续按优先级与依赖关系逐个 PR 推进；每个 PR 独立审查、测试和合并。执行过程中若 DSH API、第三方插件或产品范围变化，应先更新本路线图，再开始对应实现。

## 1. 路线图目的与当前基线

当前插件采用 **Session 请求侧精确 ID 过滤**：用户选择一条模型可见消息作为边界，插件记录点击时边界之后已存在的消息 ID；后续请求过滤这些 ID，Session append-only 日志和 GUI 转录保持不变。

截至本路线图更新时：

- PR #3 已合并：提供当前 Session 的 turn-tail 手动截断入口。
- PR #4 已合并：清理旧日志 writer、旧架构文档和过时探测脚本。
- `main` 最新已核对提交为 `3315461252c3706b5a0659eaeef9853cd806ba02`。
- 当前实现已包含运行时 Schemastery Config、truncate/clear idle gate、写入失败时内存过滤器回滚，以及独立 idle-gate 测试。
- `node scripts/check-all.mts` 当前注册 9 个自动检查脚本。脚本存在或过去曾通过，不等同于本次路线图更新时已在目标 DSH/Windows profile 上重新执行。
- 当前目标兼容基线记录在 `docs/11-release-acceptance.md`：DSH `0.2.2-rc.5`、Node `24.15.0`、Cordis `~4.1.0`。升级版本时必须重新确认。

### 1.1 当前产品语义（实现必须保持）

1. 用户选中的边界消息本身保留。
2. 裁剪集合是点击时边界之后的**精确消息 ID 集合**，不是按位置永久切片。
3. 点击之后新产生的消息不属于该集合，应正常进入下一次模型请求。
4. 过滤只影响该 Session 后续模型请求的派生消息；不改 Session 日志，不删除 GUI transcript，不 fork、不导航。
5. `/context-prune clear` 恢复完整请求历史；truncate 和 clear 都必须经过相同的原子 idle gate。
6. 裁剪不回滚工具副作用、文件修改、request header/config、inbox 或第三方插件状态。
7. Bili 若在裁剪边界之后生成一条新 ID 的折叠摘要，该 ID 不在已保存的 dropped-ID 集合中，当前语义允许它进入请求。这是已测试并记录的行为，不是隐含的全语义删除保证。

### 1.2 不属于本路线图默认目标的旧设计

以下功能已随请求侧改道从当前实现移除，不应因为本路线图而自动恢复：

- Session 日志 writer、在空闲态追加合成事件或修改 `surfaceOp`。
- 自动 admission / `tools/post-execute` 工具结果重写或第二套工具结果压缩。
- 后台 compaction、自动 context pruning、独立 cache scheduler。
- 对 Billion Context、save-token、IoT、spine / Live Compact 的写入、账本修改或重复实现。
- 重新引入 provider-usage adapter、cache reconciliation、circuit breaker，除非未来出现新的明确产品需求和权威数据合同。

本文只规划当前「用户明确选择边界 → 请求侧精确过滤 → cut point 持久化」路径的可靠性、可诊断性、测试和维护工作。

## 2. 优先级和执行原则

| 优先级 | 含义 | 执行要求 |
|---|---|---|
| P0 | 正确性 / 生命周期 / 状态完整性 | 进入下一次正式发布前必须完成 |
| P1 | 可诊断性 / 真实运行链路验证 | 在大范围使用前完成 |
| P2 | 类型、结构、性能和估算改进 | 按维护收益逐项安排，不阻塞当前功能 |
| P3 | 依赖外部 owner 或新增产品协议的能力 | 先取得可验证合同，再评估实现；没有合同就保持不支持 |

执行原则：

- 一个 PR 处理一个主要故障域；生命周期与磁盘格式不要混在同一个大 PR。
- 每个 PR 包含实现、独立测试、文档更新和回滚说明。
- 不以文件行数、抽象层数量或微基准百分比作为单独重构理由。
- 不用猜测代替 API / 状态证据；未知、损坏、版本不兼容时优先 fail closed。
- 日志、用户消息正文和被裁剪内容不得进入诊断日志或 operation receipt。
- 测试结论分为自动化 PASS、目标运行时 MANUAL、尚未验证；不能互相替代。
- 计划中 PR 标题是建议标题。实际 GitHub PR 编号在执行时再分配，本文不预占编号。

## 3. P0：生命周期与状态正确性

### P0-A — Filter Registry 与插件卸载清理

**建议 PR 标题：** `fix: dispose request filters on plugin unload`

**现状与问题**

`src/cut-filter.ts` 当前使用模块级 `WeakMap<object, Installed>` 保存每个 Session 的安装状态。单个 Session 可以通过 `removeCutFilter()` 撤销，但 WeakMap 不可枚举，也没有面向插件实例的整体 dispose 入口。

`src/index.ts` 已通过 `ctx.effect()` 管理命令注册和 `agent/pre-step` 监听器；但当前 effect 没有清理已经装到 Session 对象上的 `deriveMessages()` 包装。插件卸载或 HMR 后，过滤器可能继续留在仍存活的 Session 对象上。

**计划工作**

- [ ] 引入明确的 Filter Registry / owner 实例；由一次插件 `apply()` 创建，并将同一个实例提供给命令路径和恢复路径。
- [ ] Registry 负责登记、查询、移动、单 Session 移除和整体 dispose。
- [ ] 在插件 `ctx.effect()` 中注册 Registry 的 dispose；插件 fiber unload / HMR 时清理本插件创建的全部过滤器。
- [ ] 解决 WeakMap 不可枚举问题。可评估 `WeakMap + Set<WeakRef>` 或其他有明确清理行为的结构；避免为了枚举而对所有 Session 建立永久强引用。
- [ ] dispose 必须幂等；重复 remove / unload 不应抛出或重复恢复。
- [ ] 只有当目标对象上的当前方法仍是本插件安装的 wrapper 时才恢复，不能覆盖后续其他插件对该方法做的修改。
- [ ] 同一 Session 重复安装只移动已有 cut selection，不得叠加 wrapper。
- [ ] Registry 对调用方提供只读状态快照，避免调用方直接修改内部 dropped IDs 或 stats。
- [ ] 对 Session 被外部销毁、方法被其他插件替换、插件 unload 与请求调用交错等情况定义安全行为。
- [ ] 为 filter 安装、清理和异常路径增加 logger 诊断；不得记录消息正文。

**测试与验收**

- [ ] 单 Session install → dispose 后，原始 `deriveMessages()` 被恢复。
- [ ] 多 Session install → dispose 后，每个仍可访问的 Session 都恢复。
- [ ] 单 Session clear 不影响其他 Session。
- [ ] 插件 unload / restart / HMR 不遗留 wrapper；重复 unload 不报错。
- [ ] 重复 retarget 不会安装多层 wrapper。
- [ ] 外部插件替换 wrapper 后，本插件 dispose 不覆盖外部方法。
- [ ] WeakRef 目标失效时整体清理无异常；清理登记本身不形成 Session 强引用泄漏。
- [ ] `agent/pre-step` 的持久化 cut 恢复路径使用同一 Registry。
- [ ] 运行 `node scripts/check-all.mts`，并在目标 DSH profile 验证一次插件 reload。

**完成定义**

插件 fiber 的生命周期结束后，本插件安装的过滤器不再留在 Session 上；其他插件的修改不被误还原；正常请求的过滤语义不变。

### P0-B — cut-store 版本验证、损坏保护与并发写入

**建议 PR 标题：** `fix: reject damaged or unsupported cut state`

**现状与问题**

`src/cut-store.ts` 当前将 JSON 解析失败、文件读取异常、缺少 cuts 对象等情况统一当成空 v1 状态；解析时也没有严格验证磁盘上的 `version`。之后 `saveCut()` / `clearCut()` 可能基于空状态写回并覆盖损坏文件或未知未来版本。

写入路径使用固定的 `.tmp` 文件名；不同 Session 同时执行 read-modify-write 时，可能互相覆盖更新。当前命令层的内存回滚已改善单次失败的一致性，但不能替代存储层版本校验和并发保护。

**计划工作**

- [ ] 将读结果改为显式判别状态，例如 `missing`、`valid`、`invalid`、`unsupported-version`、`unreadable`。
- [ ] 严格验证顶层结构、version、cuts 对象和每个 CutPoint 必需字段。
- [ ] 明确 v1 兼容策略。未来版本不得被静默降级成 v1。
- [ ] 仅当文件明确不存在时，允许按空状态初始化；权限错误、I/O 错误和 JSON 损坏不得等同于 missing。
- [ ] 对未知版本和损坏文件拒绝 save / clear，保留原文件；错误中给出可操作原因，但不打印内容正文。
- [ ] 评估旧 v1 条目的宽容迁移边界。只有有测试和明确迁移规则的字段才能容错；不要把结构损坏的条目静默丢弃后覆盖原文件。
- [ ] 使用唯一临时文件名，确保同进程写入不会共享同一个 staging path。
- [ ] 为同一状态文件的 read-modify-write 加串行化，确保两个 Session 的更新不会丢失；必要时设计进程间锁或明确单进程约束。
- [ ] 保持临时文件写入、flush / rename 的原子性和失败清理策略；平台差异（尤其 Windows rename 行为）需要目标环境验证。
- [ ] 将持久化接口设计为尽可能一次读取、一次变更、一次写入，避免命令层和 store 层重复读取状态。
- [ ] 明确 backup / recovery 的人工操作方式；自动修复不得覆盖唯一原件。

**测试与验收**

- [ ] 文件不存在：首次写入能创建合法 v1 文件。
- [ ] 合法 v1：read / save / clear 往返一致。
- [ ] 非法 JSON：状态标为损坏，save / clear 不覆盖文件。
- [ ] 无 version、错误类型 version、未来 version：拒绝写入并保持原文件字节不变。
- [ ] cuts 非对象、数组、条目缺少必要字段：按定义的结构错误处理。
- [ ] 文件不可读 / 权限错误：不能伪装成 missing。
- [ ] staging write / rename 失败：旧文件保持完整，临时文件按策略清理。
- [ ] 两个 Session 并发更新：最终文件同时保留两份 cut。
- [ ] 同 Session 并发更新：按明确的顺序或 revision 规则处理，不产生半写入。
- [ ] Windows 目标文件系统上验证 rename / staging 行为。

**完成定义**

任何未知版本、损坏文件和读取错误都不会被静默当成空状态并覆盖；并发保存不会丢失其他 Session 的 cut point。

## 4. P1：可诊断性与端到端验证

### P1-A — `/context-prune status` 与状态一致性诊断

**建议 PR 标题：** `feat: add context-prune status diagnostics`

**现状与问题**

当前命令支持 `truncate-message` 和 `clear`，其他输入显示 usage。过滤器内部有应用次数、最近 kept/dropped 数和 stale 计数，但没有正式状态查询。恢复存储 cut 时，`reapplyStoredCut()` 安装失败会静默跳过。

当前 `staleReads` 是「本次 deriveMessages 中 dropped ID 一个也没有命中」的次数，不代表 stale ID 的数量；如果只有部分 ID 命中，现有统计也不能体现部分漂移。

**计划工作**

- [ ] 增加 `/context-prune status`，不改变现有 truncate / clear 语义。
- [ ] 报告当前 Session 是否安装过滤器、边界 ID、记录的 dropped ID 数、创建时间和内存状态。
- [ ] 报告持久化状态：missing / valid / invalid / unsupported / unreadable，以及该 Session 是否存在 cut。
- [ ] 对比内存和磁盘 cut 的 selection / revision，明确显示一致、不一致或无法比较。
- [ ] 明确统计语义：应用次数、当前请求命中数、当前请求未命中数、全 stale 次数、部分 stale 次数；避免把请求次数与 ID 数量混用。
- [ ] 显示最近一次安装 / 恢复 / 移除失败的简明原因（若能安全保留）。
- [ ] 在恢复安装失败时通过 Host logger 报警，并让状态命令能看到失败，而不是静默忽略。
- [ ] 对 status 保持只读：不自动重装、不清理、不修复、不写状态文件。
- [ ] 日志与回执只保留结构化元数据，不保留被裁剪的消息正文、工具参数或敏感内容。
- [ ] 对状态输出做字段长度限制，避免完整 dropped ID 列表造成过长输出；优先展示数量和必要边界 ID。

**测试与验收**

- [ ] 没有 cut 时输出明确。
- [ ] 内存与磁盘均存在且一致时输出 active / consistent。
- [ ] 只有磁盘 cut、过滤器尚未安装时输出 stored / not installed。
- [ ] 过滤器安装失败时输出具体但安全的错误分类。
- [ ] 文件损坏 / 未知版本 / 不可读分别显示。
- [ ] 内存与磁盘不一致时不擅自选择一方覆盖另一方。
- [ ] status 执行前后 Session log 与 cut file 字节不变。
- [ ] 测试 stale / partially stale / no dropped IDs 的统计语义。

### P1-B — DSH 目标版本真实请求链路集成测试

**建议 PR 标题：** `test: verify request-side cut against target DSH runtime`

**背景**

当前设计依赖 `Session.deriveMessages()`。它是 DSH 文档化的公开派生历史方法，但公开方法并不等于官方承诺的第三方插件扩展点。当前包装方式应视为带兼容性风险的 seam，必须依赖目标版本集成测试与 canary。

**计划工作**

- [ ] 锁定目标 DSH / Cordis / Node 版本，并记录其 Session 与 agent-loop 实现来源。
- [ ] 增加真实 Agent request builder 的集成测试，证明模型请求构建实际调用被包装的 `deriveMessages()`。
- [ ] 测试原方法的 `this` 绑定、异常传播、返回数组形状、冻结消息对象与 wrapper 的兼容性。
- [ ] 为非数组 / 不支持的返回值采用明确的 fail-closed 行为；不能静默放行未过滤的结果。
- [ ] 测试 Session reopen、restore、fork 后新对象的恢复路径；不宣称当前对象上的 wrapper 自动跨对象继承。
- [ ] 测试 DSH 升级后目标方法不存在、签名变化或请求 builder 改为其他入口的情况。
- [ ] 把目标版本兼容性检查接入 `scripts/release-acceptance.mts`。
- [ ] 每次升级 DSH peer version，必须重新跑自动化集成测试和一次隔离 profile canary。

**隔离 canary 步骤**

1. 使用一次性 Session，不使用含有重要历史或外部副作用的会话。
2. 制造多轮对话，确认边界后存在可裁剪消息。
3. 点击截断后确认 Session ID 不变、无 fork、无导航。
4. 发出一个实质性新问题，验证该新消息仍进入请求并得到正常回答。
5. 验证模型看不到被裁剪消息，但 GUI transcript 仍保留旧文字。
6. 验证 Session 事件日志没有因点击而新增或被改写。
7. restart / reload 插件，验证 filter cleanup 与重装行为。
8. 重启 DSH 并恢复相同 Session，验证持久化 cut 恢复。
9. 在 Bili 未安装、native、proxy / fold 已存在等可用 profile 下重复适用的场景。
10. 保存版本、profile、测试结果和任何人工观察；不要只记录“通过”。

**完成定义**

在受支持的目标 DSH 版本中，用实际 request builder 证明后续模型请求遵守精确 ID 过滤；版本不兼容会明确失败，而不是静默退化。

### P1-C — 发布与故障恢复文档更新

**建议 PR 标题：** `docs: clarify runtime rollout and recovery checks`

可与 P1-B 合并，也可独立完成：

- [ ] 更新 `docs/11-release-acceptance.md` 的版本矩阵和 canary 步骤。
- [ ] 增加 plugin unload / HMR、损坏 cuts.json、未知版本、并发 Session 更新等测试项。
- [ ] 为 `cuts.json` 备份、诊断和人工恢复编写不会误覆盖原文件的步骤。
- [ ] 将历史运行记录、当前自动测试结果和待执行 MANUAL 项分开。
- [ ] 清楚标记「当前代码已有」「测试自动覆盖」「目标运行时待验证」三种状态。

## 5. P2：成本估算、代码质量和性能

### P2-A — Token Meter 评估与成本估算边界

**建议 PR 标题：** `refactor: use host token estimates where they match cut semantics`

**现状与注意事项**

当前回执通过字符数除以 4 估算 token，并通过 `cache.cost-model.ts` 按用户价格表估算成本。它不是 provider 实际用量，也不是 cache scheduler。

Context7 查询到 DSH 文档中的 `ctx.tokenMeter` API：

- `estimateMessage(message)`：对单条模型可见消息做 heuristic token estimate。
- `measure(session)`：对 Session durable log / surface 做测量，返回不可变快照；`baseline.kind` 区分 provider usage anchor 与 estimated。
- `measure()` 的节点来自其 Session replay surface。当前插件只包装 `deriveMessages()`，不改 durable log，因此不能假设 `measure(session)` 自动反映 wrapper 删除后的请求消息集合。

**计划工作**

- [x] 首先为当前过滤前后的具体 Message 集合做对照实验，确定 Token Meter API 在目标版本能否准确代表被包装后的请求消息。结论：逐条 `estimateMessage()` 可用；`measure(session)` 量的是 durable surface，与 `deriveMessages()` 过滤后的请求集合不同，**不使用**（`scripts/token-estimate-test.mts` 第 4 节）。
- [x] 如使用 `estimateMessage()`，明确它是 heuristic，不是实际 provider usage（回执标 `estimated by the host token meter` / `estimated · host token meter + characters/4 for the rest` / `estimated · characters/4`）。
- [x] 如尝试 `measure(session)`，证明测量结果与实际 request builder 输入一致；否则不要用于 cut 后总量或节省量展示。**判定不一致，故不使用**（`docs/05` §4 token 估算小节记录理由）。
- [x] 若注入 `tokenMeter` service，确认目标 DSH service 名称、peer dependency、profile 可用性和 wiring test，并更新 `inject`。实现选择**可选读取**（`optionalService(ctx, 'tokenMeter')`，缺失即退 `characters/4`），因此 `inject` 仍只有 `commands`，profile 不提供该服务也能工作；wiring test 覆盖 `Config` 与命令注册。
- [x] 区分 kept prefix 的重新计价、removed suffix 不再发送的量、缓存命中状态未知的影响。
- [x] 没有 cache coverage / provider usage 证据时，显示 unknown / estimated，不宣称实际节省。
- [x] 重新评估 `cache.cacheTtlMs`：当前代码没有消费它。要么删除尚未实现的配置；要么先定义并测试 TTL、价格版本、provider cache tier 的语义，再实现。不得只为了保留配置而声称支持 TTL。
- [x] 检查 `cacheLine()` 当前固定使用 `cacheState: 'unknown'` 的限制，并在产品输出上如实标注。

**验收**

- [x] 单元测试验证 kept / dropped 两组消息分别估算。
- [x] 测量结果与真实请求消息不一致时明确拒绝把它用作请求总量。
- [x] `baseline.kind = usage` 与 `estimated` 的含义正确呈现。（`measure()` 不使用，因此不输出 `baseline`；`estimateMessage()` 的结果一律标 estimated。）
- [x] 无价格表、无 cache coverage、无 usage anchor 时均输出不夸大的结果。
- [x] 配置 schema、README、示例 profile 与实际读取逻辑一致。

### P2-B — 命令职责拆分与类型收窄

**建议 PR 标题：** `refactor: narrow cut command boundaries and types`

**计划工作**

- [x] 只在职责可独立测试时，把 `turn-cut-command.ts` 中的纯逻辑抽到 `cut-point.ts`、`receipt.ts` 等模块（提交 88f42ef）。
- [x] 让命令 handler 保留 orchestration：gate、取消息、验证、应用 filter、持久化、返回结果。
- [x] 修复 `turnOfMessage(session, argument)` 在同一表达式中重复调用的问题：计算一次并复用（现在只在 `selectCut` 内调用一次）。
- [x] 审查 `CutSurface` 的 `data?: any`、`eventAt(): any`、`deriveEventMessage(): any`，在宿主边界使用 `unknown`、最小接口和 runtime guard（`asCutSurface`、`asMessage`、`messageIdOf`、`deriveHistory`）。
- [x] 审查 `as` / `as unknown as`，不为降低计数而牺牲可读性；只在可信宿主边界保留必要断言（`src/` 现无 `as any` / `as unknown as`；剩余断言集中在类型收窄的边界函数里）。
- [x] 将 catch 分为预期的可容错路径和真正故障；恢复阶段的静默 catch 应转为结构化诊断（`deriveHistory` 把派生失败转成可见原因，`turnOfMessage` 的投影容错只牺牲 turn 号并注明原因，命令层错误一律带 `reasonOf`）。
- [x] 为 `version: 1`、默认 ID 长度、最小长度等重复值使用命名常量（`CUT_FILE_VERSION`、`MIN_MESSAGE_ID_LENGTH`、`DEFAULT_OPERATION_LENGTH`、`MIN_OPERATION_LENGTH`）。
- [x] 为 slash command 参数解析添加明确语法、参数数量校验和错误文本；避免简单 split 造成歧义（`parseCommandInput` + `COMMAND_USAGE`）。
- [x] 数字格式化保持确定性，考虑输出区域设置；测试不依赖机器 locale（`formatCount` 自实现千分位，不用 `toLocaleString`）。
- [x] 继续保持 receipt 不包含消息正文、完整 dropped ID 列表或敏感数据（`scripts/receipt-test.mts` 第 4 节断言正文与被丢 id 都不出现）。

**验收**

- [x] 行为回归测试在重构前后保持一致（重构前后 `check-all` 均全绿，旧断言未改语义）。
- [x] 纯模块有独立单元测试，handler 不承载重复的纯逻辑（`scripts/cut-point-test.mts`、`scripts/receipt-test.mts`）。
- [x] 类型检查不依赖无边界的 `any` 数据传播。
- [x] 错误路径可诊断但不泄漏消息内容。

### P2-C — 状态文件读写与性能测量

**背景**

当前 cuts.json 是单文件状态存储。历史合成基准显示几百个 Session 的文件读写成本尚低，但不应直接据此决定分片阈值。需要测量完整的目标路径，而不只是 JSON parse。

**计划工作**

- [x] 避免 command 预读后，store 的 `saveCut()` 又重复读取整份文件；通过显式 snapshot / transaction 或 store API 一次性完成（`saveCut(file, id, cut, base)`）。
- [x] 评估 `clearCut()` 和 `saveCut()` 的原子写入、锁和并发行为（`scripts/cut-store-test.mts` 13 节，含两进程并发与锁拒绝）。
- [ ] 明确哪些 Session cut 可以清理。结论（2026-12-02）：**尚无可用的 Session 存续性证据，因此不实现孤儿清理**；不活跃不等于删除授权。
- [x] 建立 100、500、2,000、5,000 个 Session 的代表性状态文件基准（`npm run bench:store`）。
- [x] 测量完整 read → parse → validate → mutate → stringify → write → rename 的耗时、峰值内存和失败恢复（失败恢复由 store 测试固定；基准报告 heap Δ 作数量级参考）。
- [x] 只有真实目标环境测量表明单文件已成为问题时，才设计按 Session 分片或其他存储方案。2026-12-02 实测（Node v24.15.0 / win32 10.0.22631 / 16 cpu）：5,000 Session 的 snapshot 写入 p95 10.430 ms、load p95 7.904 ms；**未成为问题，不分片**。
- [ ] 若提出分片，必须提供迁移、回滚、版本兼容、并发和备份策略。（未提出分片。）

**验收**

- [x] 基准可重复，记录 Node、OS、磁盘和数据规模（脚本打印 Node/平台/版本/架构/CPU 数/tmpdir；磁盘类型不由 Node 报告，记录为 tmpdir）。
- [x] 不以 parse-only 数据代表整个写入路径。
- [x] 无数据丢失、无无法恢复的临时文件、无不安全的孤儿清理（基准每次运行都断言 Session 数不变、目录里没有 staging/lock 残留）。
- [x] 分片与否有数据依据，不预设 2,000 条等任意门槛。

### P2-D — 微优化清单（可延后）

以下事项都不是当前正确性阻塞项：

- [x] 评估每次 `applyCut()` 创建 `Set(droppedIds)` 的成本；如值得优化，可在 selection 更新时构造一次 Set。（安装时构建一次并复用，`cut-filter.ts:142`。）
- [x] 保留两个 `deriveMessages()` 调用的意图：第一个取过滤前 baseline，第二个验证过滤后结果。除非新的测试证明更安全的等价方式，否则不要为了减少调用数而删除验证。（保持两次。）
- [x] 不要把极小绝对耗时的微基准百分比当作优先级。
- [x] 不要仅凭 dropped 字符数估算真实 cache 节省；被移除后缀不再发送，但历史 provider cache 影响不能由字符数推出。
- [ ] 只有 profiler 证明某路径值得优化时才增加缓存、memoization 或复杂数据结构。（尚无 profiler 证据，故不加。）

## 6. P3：跨插件协议与未来能力（有前置条件）

### P3-A — Billion Context / 折叠摘要语义

当前规则必须继续明确：

- Bili 拥有 provider-side folding、coverage 和 ledger。
- Context Editor 只作用于 DSH `deriveMessages()` 返回的请求侧消息，不写 Bili ledger。
- 新 ID 的摘要消息不会自动属于旧 cut 的 dropped-ID 集合；当前测试应继续固定此行为。
- 不根据摘要文本、相似内容或时间位置猜测它是否覆盖已裁剪区间。

如果未来确实要求「边界之后由 Bili 派生的所有摘要也不能进入请求」，必须先获得 Bili owner 提供的版本化、只读协议，至少明确：

- [ ] 活跃 owner 和运行模式（native / proxy / absent / unknown）。
- [ ] DSH turn 与 provider fold range 的映射方式。
- [ ] fold coverage、ledger generation 和 snapshot revision。
- [ ] 新摘要 ID 与被覆盖原 ID 集合的可验证关系。
- [ ] stale / partial / unknown / incompatible 时的拒绝策略。
- [ ] 读取失败或 generation 不一致时 fail-closed 的行为。
- [ ] 联合测试和版本兼容矩阵。

没有该协议时，维持现在的精确 ID 语义；不得自行推断或写入 Bili 状态。

### P3-B — save-token、IoT、spine / Live Compact 边界

- [ ] save-token 继续拥有工具结果入口压缩、去重、可逆存储；Context Editor 不注册重复 admission rewriter。
- [ ] IoT 继续拥有 thinking-block refinement；Context Editor 不二次重写 reasoning。
- [ ] spine / Live Compact 拥有各自 card / checkpoint 生命周期；Context Editor 不创建、更新、压缩或删除 spine card。
- [ ] 若未来需要读取 retention floor 或 opaque checkpoint，必须先确认目标版本公开只读 API、数据 owner 和边界映射；不恢复已删除且依赖旧架构的 adapter。
- [ ] 对无法定位到选中边界之前或之后的 opaque range，拒绝做任何推断性改写。

## 7. 分阶段执行顺序与依赖

| 顺序 | 工作包 | 优先级 | 依赖 | 主要产物 |
|---|---|---:|---|---|
| 1 | P0-A Filter Registry / unload cleanup | P0 | 无 | 生命周期安全、HMR 测试 |
| 2 | P0-B Store schema / damage / concurrency | P0 | 无；可与 P0-A 独立开发，但建议分 PR | 版本安全、并发写入测试 |
| 3 | P1-A status / diagnostics | P1 | 建议依赖 P0-B 的显式存储状态 | 只读状态命令、诊断测试 |
| 4 | P1-B DSH real request integration | P1 | P0-A 有助于 reload / unload 场景 | 请求链路集成与 canary |
| 5 | P1-C release docs / recovery runbook | P1 | 与 P1-A / P1-B 同步更新 | 发布验收与恢复说明 |
| 6 | P2-A Token Meter feasibility | P2 | 真实请求输入可被可靠观察 | 准确标记估算边界 |
| 7 | P2-B command refactor / type cleanup | P2 | 现有行为测试稳定 | 更清晰模块边界和类型 |
| 8 | P2-C store performance | P2 | P0-B 并发和事务语义定型 | 完整性能基准与容量依据 |
| 9 | P2-D micro-optimizations | P2 | profiler 有证据 | 小范围优化 |
| 10 | P3 external contracts | P3 | 外部 owner 提供版本化协议 | 兼容性协议与联合测试 |

建议不要一次性创建所有实现 PR。每次只推进一个可审查工作包，合并后更新本路线图的状态和下一步依赖。

## 8. 全局测试矩阵

每个实现 PR 应根据改动选择测试层级；P0 / P1 相关 PR 必须覆盖其适用的全部层级。

| 层级 | 测试范围 | 需要证明的内容 |
|---|---|---|
| 单元 | `applyCut`、Registry、CutPoint parser、状态机、receipt | 纯逻辑准确、边界条件明确 |
| 存储 | 缺失 / 损坏 / 未知版本 / 并发 / rename 失败 | 不丢失、不静默覆盖、不把错误当空 |
| 生命周期 | install / retarget / remove / unload / HMR | 资源只由 owner 清理，不遗留 wrapper |
| 命令 | truncate / clear / status / 参数错误 | 统一 idle gate、失败回滚、只读诊断 |
| DSH 集成 | Agent request builder、Session restore | 实际模型请求经过过滤器 |
| 第三方集成 | Bili / save-token / IoT / spine 适用组合 | 无重复 owner，无跨插件状态写入 |
| 发布 | target profile、canary、版本矩阵 | 人工场景真实通过，不能以 mock 替代 |

### 8.1 必须持续守住的回归不变量

- [ ] 点击边界消息和之前消息保留。
- [ ] 点击当时已存在的 dropped IDs 不进入后续请求。
- [ ] 点击后新发送的消息正常进入下一次请求。
- [ ] 同一 Session 的身份不变；不 fork、不导航。
- [ ] Session append-only 日志不被插件写入；不使用 `session.append()` / `surfaceOp` 做截断。
- [ ] GUI transcript 仍保留历史消息。
- [ ] truncate / clear 在 busy、pending inbox、unknown idle state 和并发 claim 下 fail-closed。
- [ ] cut 文件损坏或版本不支持时不自动覆盖。
- [ ] 插件 unload / HMR 不留 wrapper。
- [ ] 任何异常都不能造成「内存认为已截断、磁盘却未保存」或相反的静默不一致。
- [ ] 诊断不包含被裁剪消息的正文或敏感工具数据。

## 9. 发布门槛

进入正式发布前：

**P0 必须完成**

- Filter Registry 有插件级 dispose；unload / HMR 不遗留方法包装。
- cuts.json 有严格版本与损坏状态处理；未知版本和 I/O 错误不会被当成空文件。
- 并发写入测试通过，不丢失不同 Session 的状态。
- truncate / clear 保持 gate 与失败回滚。

**P1 必须完成**

- 有可用的 status / diagnostics，至少能识别 active、missing、damaged、unsupported、restore-failed 和 inconsistent。
- 目标 DSH 版本的真实请求链路验证通过。
- 隔离 canary 证明新消息仍正常进入请求、历史日志保持不变、插件重载和 Session 重启后行为正确。
- 发布矩阵明确区分自动 PASS 与人工 MANUAL。

**P2 / P3 的处理**

- P2 可按收益分批实施，不作为当前 P0 发布阻塞；但成本估算不能超出其证据范围。
- P3 未取得外部 owner 的版本化协议前，明确保持不支持；不能以猜测代替协议。
- `mergeable=true`、单元测试通过或脚本存在，都不能单独代表生产就绪。

## 10. 逐项执行记录

未来每合并一个相关 PR，在此记录状态、链接和验证结果。不要预先把计划项标成完成。

| 工作包 | 状态 | PR / commit | 验证记录 |
|---|---|---|---|
| P0-A Filter Registry / lifecycle cleanup | 完成 | 861f988 | `scripts/filter-registry-test.mts`（10 节）+ `ctx.effect` teardown；`check-all` 全绿 |
| P0-B Store version / damage / concurrency | 完成 | f1d849e | `scripts/cut-store-test.mts` 13 节（五种状态、锁、staging、两进程并发） |
| P1-A status / diagnostics | 完成 | 51ae0cc | `scripts/turn-cut-status-test.mts` 7 节；status 只读 |
| P1-B real DSH request integration | 完成（隔离 canary 仍为人工项） | 1110cf9 | `scripts/request-path-test.mts` 6 节 + release-acceptance `request seam` PASS |
| P1-C release / recovery docs | 完成 | 571e291 | docs/05、docs/09、docs/11、README 同步；14 套测试清单 |
| P2-A Token Meter feasibility | 完成 | 776e10a | `scripts/token-estimate-test.mts` 5 节；`measure(session)` 明确不用 |
| P2-B command refactor / type cleanup | 完成 | 88f42ef | `scripts/cut-point-test.mts` + `scripts/receipt-test.mts`；`src/` 无 `as any` / `as unknown as` |
| P2-C store performance | 完成（分片：无证据，不实现） | 61eb701 | `npm run bench:store`：5,000 Session 写入 p95 10.430 ms，无残留文件 |
| P2-D micro-optimizations | 部分（Set 复用完成，其余按证据不做） | 88f42ef | 安装时构建一次 Set；两次 `deriveMessages()` 保留；无 profiler 证据不加缓存 |
| P3-A Billion Context protocol | 等待外部协议 | — | — |
| P3-B other plugin contracts | 等待外部协议 / 需求 | — | — |

## 11. 参考资料

以目标版本实际代码和版本化文档为最终依据；在线主分支文档可能领先当前 peer version。

- [PR #3 — turn-tail truncation](https://github.com/High-cla/dsh-context-editor/pull/3)
- [PR #4 — remove superseded architecture docs and probes](https://github.com/High-cla/dsh-context-editor/pull/4)
- [当前实施现状与测试](05-implementation-and-tests.md)
- [当前手动截断语义与限制](09-manual-prune-button.md)
- [发布与运行验收](11-release-acceptance.md)
- [DSH v0.2.2-rc.5 Fiber API](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/docs/cordis-api/fiber.md)
- [DSH v0.2.2-rc.5 Session API](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/docs/subsystems/session.md)
- [DSH v0.2.2-rc.5 Token Meter](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/docs/subsystems/token-meter.md)
- [Cordis Fiber lifecycle and effects](https://github.com/cordiverse/cordis/blob/main/_autodocs/api-reference/core-fiber.md)
