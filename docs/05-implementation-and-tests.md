# 05. 实施现状与测试

> 更新：2026-12-02（DSH `0.2.2-rc.5`）。本文只描述**当前分支实际存在**的能力；发布门槛见 [11-release-acceptance.md](11-release-acceptance.md)，语义与格式证据见 [09-manual-prune-button.md](09-manual-prune-button.md)。

## 1. 当前代码结构

```text
src/
  index.ts              插件入口：name / inject(['commands']) / Config / apply / default
                         + agent/pre-step 钩子（重启后按 Session id 重装 cut point）
                         + ctx.effect teardown（插件卸载/HMR 时 dispose 全部请求过滤器）
  turn-cut-command.ts   /context-prune truncate-message <id> | clear | status
                         编排 + 解析（parseCommandInput）；不做选择、不拼文案
  cut-point.ts          纯选择：asCutSurface / deriveHistory / selectCut / turnOfMessage
  receipt.ts            回执与 status 的全部文案：formatCount / operationId / cutReceipt / statusReport
  cut-filter.ts         applyCut 纯函数 + Filter Registry（install/get/remove/disposeAll/liveCount）
  cut-store.ts          cut point 存储：状态化读取（missing/valid/invalid/unsupported-version/unreadable）
                         + 每文件锁 + 唯一 staging 名 + 显式 snapshot 的 save/clear
  restore-log.ts        最近一次恢复失败的按 Session 记录（有界），供 status 读取
  turn-cut-gate.ts      原子 idle gate（status → inbox → runMaintenance）
  surface.ts            measureContent（码点计量）
  adapters/billion-context.ts  只读探测，仅用于回执告知
  adapters/token-estimate.ts   token 来源（宿主 meter 或 characters/4）+ 来源标签
  cache/cost-model.ts          保留前缀/被丢弃后缀的成本估算（需 prices）
  client/index.js       conversation.chat.assistant-actions 回合尾部按钮
```

已删除（2026-12-01 机制改道）：`truncate-session.ts`（日志 writer）、`write-guard.ts`（写入门）、`adapters/spine-readonly.ts`、`adapters/provider-usage.ts`、`cache/scheduler.ts`、`cache/reconciliation.ts`、`cache/breaker.ts`，以及对应测试。它们全部服务于「把裁剪写进日志」，而 V4 格式在空闲态没有合法位置（证据见 docs/09 §为什么日志不参与）。

### 配置契约

`src/index.ts` 导出运行时 schema：`export const Config = Schema.object({ cutFile, cache: { prices } })`（`@deepseek-ai/schemastery`），类型为 `export type Config = Schemastery.TypeT<typeof Config>`，`apply(ctx, config: Partial<Config> = {})`。DSH 加载器在 `cordis-plugin-loader/lib/index.js:748` 读 `fiber.runtime.Config` 并用 `schema.simplify` 回填 `entry.options.config`：只有 TS interface 时配置既不校验也不填默认值。

`cache.cacheTtlMs` 已删除（0.3.0-rc.3）：没有任何代码消费它，保留一个不生效的配置等于宣称未实现的能力。

这是**运行时**裸包导入，插件经 profile junction 加载时 Node 解析到本仓库 realpath，因此本地开发要先 `npm run link:host`（`scripts/link-host-deps.mts` 把宿主的 `schemastery` 以 junction 链进 `./node_modules/@deepseek-ai/`，宿主根可用 `DSH_HOST_PACKAGES` 覆盖）；`node_modules/` 已进 `.gitignore`。

### 装载为 profile bundle

Web 侧边栏「插件」页的已安装列表由 `pluginManager.listBundles` 提供，它只枚举 profile 依赖、`dsh.profile.bundles` 选中项与安装目录自带的 bundle（`dsh-plugin-manager/lib/index.js:2206-2264`）。所以本插件要能被手动开关，必须**同时**是 profile 依赖并被 `dsh.profile.bundles` 选中；profile `cordis.patch.yml` 里再留一份裸 insert，会让两个来源插入同一个 `id: context-editor`。

`node scripts/install-profile-bundle.mts --apply` 收敛这三件事（外加 `pnpm-lock.yaml` 的 `link:` 条目）：默认 dry run、幂等、写入前把三个文件备份到 `$DSH_HOME/backup-<日期>-install-bundle/`。bundle 开关改的是 `dsh.profile.bundles`，条目开关改的是 patch 里的 `disabled`——前者管整包装载，后者管单个 entry。回归：`scripts/install-profile-bundle-test.mts`。
## 2. 请求契约（`src/cut-filter.ts`）

1. 边界 = 用户点击的那条模型可见消息（`assistant/message`）的 id；该消息保留。**记录的是一份精确 id 集合**（点击时边界之后的那几条消息），不是「前缀切片」。
2. `applyCut(messages, droppedIds)` 纯函数，返回 `{ messages, applied, reason?, kept, dropped, missing }`；`reason` 只会是 `nothing`（集合为空）或 `stale`（集合中没有任何 ID 仍出现在当前请求消息列表中）；`missing` 是本次派生中缺席的记录 id 数。
   **为什么是 id 集合而不是切片（0.3.0-rc.1 的真实事故）**：按边界 id 切片会把「点击之后用户新发的消息」一起切掉，模型于是只看到自己上一句、答出「收到」这类复读。集合只移除点击当时存在的那几条，之后的新消息永远通过；回归在 `scripts/cut-filter-test.mts` 第 2/7 节与 `scripts/request-path-test.mts` 第 4 节（真实 Session 上追加 `turn/start` + 新 `user/message`）。
3. **单一 owner**：`createFilterRegistry()` 返回 `{ install, get, remove, disposeAll, liveCount }`。插件 `apply()` 创建一个实例，命令路径与恢复路径共用同一个（`CutCommandDeps.registry`、`reapplyStoredCut`），并注册 `ctx.effect(() => () => registry.disposeAll())`，所以 unload/HMR 不会把 wrapper 留在还活着的 Session 上。
4. 安装语义：同一 Session 再次 install 只移动 selection，绝不叠第二层 wrapper；selection 安装时做冻结快照（`Object.freeze([...ids])` + 派生的 `Set`），调用方之后改自己的数组不影响过滤器。
5. 撤销语义：只有目标对象上仍是本插件的 wrapper 时才恢复；若其它插件后来替换了该方法，dispose 不动它。恢复时保留原形状——实例本来没有 own 方法就 `delete`（回到 prototype），本来有就写回原函数。
6. **fail-closed**：底层 `deriveMessages()` 返回非数组时抛错（`… refused to pass an unfiltered history …`），绝不把未过滤的历史静默送给 provider。
7. 过滤器只包一层 `Session.deriveMessages()`——DSH 里它唯一的调用点是请求构建（`dsh-agent-loop/lib/index.js:1091`，`markAgentLoopRequest` 标记请求），所以影响面精确等于「provider 请求内容」。`scripts/release-acceptance.mts` 的 `request seam` 行静态守住这条缝。
8. 安装后立刻回读一次 `deriveMessages()` 校验长度；不符即回滚并报错，**不写 cut point**。
9. **失败一律回滚**：truncate 与 `clear` 都在 gate 内先取旧状态，任何后续步骤失败就 `restoreFilter` 回旧过滤器（旧状态为空则 `registry.remove`），再报 `could not clear <file>; the live filter was restored…` / `could not persist the cut point at <file>; the live filter was rolled back…`。顺序固定「先内存、后磁盘」，避免出现 `cuts.json` 有 cut 而活过滤器没有的静默失效。
10. **不写日志**：命令路径没有任何 `session.append`；测试里 `append` 直接抛错来证明这一点，`scripts/release-acceptance.mts` 另外静态断言源码不含 `session.append(` / `surfaceOp`。

## 3. cut point 存储（`src/cut-store.ts`）

`loadCuts(file)` 返回判别式状态，而不是「解析不出来就当空」：

| 状态 | 含义 | 写操作 |
|---|---|---|
| `missing` | 文件不存在（`ENOENT`） | 允许按空状态初始化 |
| `valid` | 顶层对象 + `version === 1` + 每条 cut 合法 | 允许 |
| `invalid` | 非 JSON、无 `version`、`cuts` 非对象、条目字段类型错误 | **拒绝**，文件保持字节不变 |
| `unsupported-version` | `version !== 1` | **拒绝**（不降级） |
| `unreadable` | 权限/I-O 错误、路径是目录等 | **拒绝**（不伪装成 missing） |

- 条目宽容边界只覆盖**缺失的可选字段**（`droppedIds` → `[]`、计数 → 0、`createdAt` → `''`）；必需字段类型错误即整份 `invalid`，不会「丢掉坏条目再覆盖原文件」。
- `readCut(file, sessionId)` 在损坏/未知版本/不可读时抛 `CutStoreError`（`code` = `invalid`/`unsupported-version`/`unreadable`/`locked`），命令与 `agent/pre-step` 都把它转成可见报告，而不是当成「没有 cut」。
- 写入：`saveCut(file, sessionId, cut, base?)` / `clearCut(file, sessionId, base?)`。命令层先 `loadCuts` 取得快照，再把同一快照作为 `base` 传入，做到**一次读、一次改、一次写**；`base` 省略时 store 自己读并同样拒绝损坏状态。
- 并发：每文件一把 `mkdir` 锁（`<file>.lock`，30s 视为废弃，超时 2s 可由 `DSH_CUT_LOCK_TIMEOUT_MS` 调整），staging 文件名含 `pid` + 随机串，`rename` 原子落地；失败时清理 staging 并保留原文件。
- 状态文件仍是**单个 JSON**：`npm run bench:store`（`scripts/cut-store-bench.mts`）测量完整 read→parse→validate→mutate→stringify→write→rename 路径，记录 Node/OS/CPU/tmpdir 与迭代数，并断言不丢 Session、不留 staging/lock 文件。
- 2026-12-02 基线（Node v24.15.0 · win32 10.0.22631 x64 · 16 cpu · 25 次/规模，p50 / p95，毫秒）：

  | Session 数 | 文件 | load | save（snapshot 路径） | save（store 自读） | clear |
  |---|---|---|---|---|---|
  | 100 | 17.3 KiB | 0.172 / 0.479 | 0.565 / 3.384 | 0.787 / 1.191 | 0.720 |
  | 500 | 88.7 KiB | 0.800 / 1.379 | 0.951 / 1.319 | 1.704 / 2.700 | 1.144 |
  | 2,000 | 362.7 KiB | 3.098 / 4.494 | 4.396 / 6.255 | 7.058 / 9.671 | 4.098 |
  | 5,000 | 916.4 KiB | 7.186 / 7.904 | 8.103 / 10.430 | 15.724 / 17.516 | 6.782 |

  结论：显式 snapshot 让 5,000 个 Session 的写入 p95 约 10 ms（自读路径约 17.5 ms）。**没有分片证据，不提议分片**；只有目标环境实测越过人类可感知阈值（脚本用 100 ms 判定）时才重新讨论迁移、回滚与版本兼容。heap Δ 只作数量级参考。

## 4. 命令（`src/turn-cut-command.ts`，选择在 `cut-point.ts`，文案在 `receipt.ts`）

解析规则（`parseCommandInput`）：空输入 / 未知子命令 / `clear` 或 `status` 带多余参数 / `truncate-message` 少参数或多于一个参数，全部返回 usage 并附具体原因；不做模糊匹配、不猜 id。

| 命令 | 行为 |
|---|---|
| `/context-prune truncate-message <assistantMessageId>` | 记 cut point + 装请求过滤器（均过 idle gate），回执列出边界、保留/丢弃数量、字符与估算 token、状态文件路径、cache/bili 行、operation id |
| `/context-prune clear` | 撤过滤器 + 删 cut point（同样过 gate），失败恢复过滤器 |
| `/context-prune status` | **只读**诊断：过滤器是否安装、边界、记录 id 数、请求统计、文件状态（五种）、本 Session 的 cut、内存与磁盘一致性、最近一次恢复失败 |

### token 估算（`src/adapters/token-estimate.ts`）

- 来源只有两种，且回执必须写明：宿主 `tokenMeter.estimateMessage()`（profile 提供时，逐条调用，仍属 heuristic）与本地 `characters/4`。逐条回退时标 `mixed`。
- **不使用 `TokenMeter.measure(session)`**：它测量 Session 的 durable replay surface，而本插件只改 `deriveMessages()` 的结果；用它会报出一个 provider 从未收到的总量，因此明确拒绝（`scripts/token-estimate-test.mts` 第 4 节固化了「坏 meter 不炸点击」）。
- 估算表的计量器若抛错、返回负数或 `NaN`，该条退回 `characters/4`，不中断点击。
- 成本行只在 profile 配了 `cache.prices` 时给出，且固定 `cacheState: 'unknown'`（缓存是否命中不可知），不宣称实测节省。

`status` 的统计语义分开计数：`applications`（真的删过消息的派生次数）、`lastKept`/`lastDropped`/`lastMissing`（最近一次派生）、`staleReads`（记录 id 全部不在线）、`partialStaleReads`（部分不在线）。输出只含数量与边界 id，不含被裁剪消息正文，也不含完整 dropped id 列表。

## 5. 安全 gate（`src/turn-cut-gate.ts`）

`runIdleWriteGate(agent, task)`：

1. `agent.status !== 'idle'` → 拒绝（`not idle`）。
2. `inbox.nextTurn` / `inbox.nextStep` 非空 → 拒绝（`pending inbox`）。
3. 宿主无 `runMaintenance` → 拒绝（`no atomic idle gate`）。
4. 通过 `runMaintenance(signal => task(signal))` 在原子 claim 的空闲阶段执行；signal 已 abort → 拒绝。

回归：`scripts/turn-cut-gate-test.mts`（9 例）。理由：过滤器改变的是「下一次请求看到什么」，turn 跑到一半改它会让模型丢掉自己正在使用的中段上下文。

## 6. 测试（`node scripts/check-all.mts`，16 套）

| 脚本 | 覆盖 |
|---|---|
| `scripts/cut-filter-test.mts` | 精确 id 集合、点击后新消息不被吞、`nothing`/`stale`、安装/移动/撤除、无 `deriveMessages` 拒装、折叠摘要新 id 不被误删 |
| `scripts/filter-registry-test.mts` | 生命周期：disposeAll 恢复原方法、多 Session、单 Session 移除、retarget 不叠层、外部替换不被覆盖、幂等 dispose、非数组 fail-closed、selection 冻结、partial/全 stale 统计分离 |
| `scripts/cut-point-test.mts` | 纯选择表：精确 id 集合、边界即末条、未知边界、后缀无 id、历史派生异常/非数组、Session 形状守卫、turn 解析容错（投影抛错只丢 turn） |
| `scripts/receipt-test.mts` | 回执：确定性千分位（不依赖 locale）、operation id 稳定/长度下界/对 cut 敏感、不打印消息正文与被丢 id 列表、cache 与 bili 行、status 六种一致性文案 |
| `scripts/cut-store-test.mts` | 五种读取状态、损坏/未知版本拒绝写且文件字节不变、legacy 可选字段宽容、I-O 错误不冒充 missing、唯一 staging 与失败清理、**两个进程并发保存都保留**、锁占用拒绝、`DSH_HOME` 默认路径 |
| `scripts/turn-cut-command-test.mts` | 回执字段、零 append、五类拒绝、filter 生效与持久化、`clear`、clear 过 gate、save/clear 失败回滚（注入失败 store） |
| `scripts/turn-cut-status-test.mts` | status 只读（不改文件/不装过滤器/不 append）、五种文件状态、内存-vs-磁盘一致/仅磁盘/不一致、恢复失败可见、partial-stale 统计 |
| `scripts/request-path-test.mts` | **真实宿主 Session**：基线派生、装过滤器后的派生、消息对象复用与 deep-freeze、日志长度不变、新消息通过、dispose 后 own 属性被删除、非数组 fail-closed、cut point 往返后重装 |
| `scripts/turn-cut-gate-test.mts` | 原子 idle gate 单测 9 例 |
| `scripts/format-invariant-test.mts` | V4 格式事实：花括号外替换被拒、合成 turn 撞号被拒、空 `system/message` 投影 `null` 而空 `user/message` 投影消息 |
| `scripts/wiring-test.mts` | 真实 `dsh-app-boot` 按裸包名装载、命令注册与注销、依赖延迟到达、`unwrapExports` 保留 `inject`、`Config` 是 Schemastery schema 且填默认值 |
| `scripts/billion-probe-test.mts` | bili 探测：proxy/native/absent/unknown、generation、坏 JSON |
| `scripts/token-estimate-test.mts` | 宿主 meter / heuristic / mixed 来源标记；异常、负数与 NaN 的安全回退 |
| `scripts/cost-model-test.mts` | warm/cold/unknown、部分覆盖、缓存读/写价差、clamp、confidence |
| `scripts/release-acceptance.mts` | 只读发布检查：Node/DSH 版本、profile entry、第三方 owner、无 admission、无 fork、日志保持关闭、**request seam 仍在**、文档与脚本齐全、profile 是否把本包装成**已选中的 bundle**（Web 插件页能列出并开关） |
| `scripts/install-profile-bundle-test.mts` | profile bundle 安装：dry run 不落盘、依赖/选择/lock 三处写入、裸 insert 被删且旁路 insert 保留、lock 条目按序插入、二次运行字节不变、缺文件时明确拒绝（22 断言） |

不进 `check-all` 的运维脚本：`scripts/session-audit.mts` / `scripts/session-log-repair.mts`（旧日志写入实现的历史损坏审计与修复，默认 dry-run）；状态文件基准 `scripts/cut-store-bench.mts`（`npm run bench:store`，不进 `check-all`）。

## 7. 集成验收

历史人工验收记录（2026-12-01）：按钮位置、Session 身份不变、无 fork/无导航、裁剪后模型看不到被丢弃的消息、GUI 文字仍在、重载后会话可加载。该历史记录不是当前版本的自动回归结果，升级 DSH 后仍须按 docs/11 的步骤重做隔离 canary。

仍为人工项（`scripts/release-acceptance.mts` 标 MANUAL）：

1. 重启 GUI 后点一次剪刀，确认回执出现 `cut point set …`、`the stored log is untouched`、`cache:`、`billion-context:`、`operation`。
2. 再发一条实质消息，确认模型答的是新问题（不是复读），同时日志事件数不增长。
3. `/context-prune status` 应报 `consistency: consistent`。
4. 重启 DSH 后在同一 Session 发消息，确认 cut 仍然生效（`agent/pre-step` 重装）。
5. 运行中点击 / inbox 有排队 input，均被 gate 拒绝且无状态变化。
6. 手动破坏 `cuts.json`（例如写入 `not json`）后打开会话：会话必须仍能加载，`status` 报 `invalid`，写入被拒绝且文件字节不变。

## 8. 验收指标（当前分支）

| 指标 | 目标 | 状态 |
|---|---|---|
| 因裁剪写坏的会话 | 0 | 日志零写入（测试 + 静态断言） |
| 破坏 tool pairing | 0 | 只按消息边界切，过滤器不改消息内部 |
| 非 idle / 排队 input | 0 | gate 拒绝（测试覆盖） |
| 未知 messageId / 已是最后一条 | 0 副作用 | 拒绝（测试覆盖） |
| 跨重启失效 | 0 | `cuts.json` + `agent/pre-step` 重装 |
| 卸载/HMR 遗留 wrapper | 0 | registry.disposeAll + 生命周期测试 |
| 损坏/未知版本状态被覆盖 | 0 | 状态化读取 + 拒绝写（测试覆盖） |
| provider 实测 cache 影响 | 报告实测分布 | `cache.prices` 配好后真机核对（MANUAL） |
