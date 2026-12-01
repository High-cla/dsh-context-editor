# 07. 交接说明（换会话起点）

> 目标读者：下一个会话的自己。读完本文 + `docs/06-runtime-recon.md` 即可继续，不必重读源码。
> 更新时间：2026-12-01（DSH `0.2.2-rc.5`，Node `v24.15.0`）

## 1. 当前进度

**单职责现状（P1，2026-12-01）**：本插件只剩「用户点击的 turn 尾部原地截断」。M1–M3、M6、M7、M8 的实现与脚本已在 P1 删除，相关行保留为历史记录。

| 项 | 状态 | 产物 |
|---|---|---|
| 主功能（尾部裁剪） | ✅ **2026-12-01 22:5x 机制改道：请求侧过滤** | `src/cut-filter.ts`、`src/cut-store.ts`、`src/client/index.js` |
| 语义修正（0.3.0-rc.2） | ✅ cut = 点击当时的 **id 集合**，不是前缀切片（rc.1 把之后新发的消息也切掉，模型只复读） | `src/cut-filter.ts` `applyCut`、回归在 `scripts/cut-filter-test.mts` §2/§7 |
| Host 命令 `/context-prune truncate-message` / `clear` | ✅ | `src/turn-cut-command.ts` |
| 原子 idle gate | ✅ | `src/turn-cut-gate.ts` |
| 最小 surface 抽象 | ✅ 只余 `measureContent` | `src/surface.ts` |
| cut point 持久化 + 重启重装 | ✅ | `src/cut-store.ts`、`src/index.ts`（`agent/pre-step`） |
| 日志写入路径 | 🗑 2026-12-01 删除（格式不允许，见 §6.8） | 原 `truncate-session.ts` / `write-guard.ts` |
| 损坏会话日志修复工具 | ✅ 扩为两类损坏（花括号外替换 + 合成 turn 撞号） | `scripts/session-log-repair.mts` |
| 插件入口 | ✅ 只 inject `commands` | `src/index.ts` |
| M1 Inspector / M2 Admission / M3 Pruner / M6 Outline / M7 Provider / M8 协同守卫 | 🗑 P1 已删除 | 见 §3 底部的删除清单 |
| M4 Live Compact | ⬜ 不做 | `docs/adr/0001-compaction-ownership.md` |
| P0 第 5 项（真实 Web profile 端到端） | ✅ 真机（日志写入版）；请求侧版待重启后复核 | 证据 §5.1 / §6.7 / §6.8 |
| P2 协作协议 | ✅ 探测只做回执告知 | `src/adapters/billion-context.ts`、`scripts/billion-probe-test.mts` |
| P3 缓存成本 | ✅ 只余成本模型 | `src/cache/cost-model.ts`、`scripts/cost-model-test.mts` |
| P4 发布验收 | ✅ 脚本 + 文档；矩阵/canary 人工项待复核 | `scripts/release-acceptance.mts`、`docs/11-release-acceptance.md` |

## 2. 一条命令验证现状

```bash
cd /d/git/dsh-context-editor && node scripts/check-all.mts
```

2026-12-01 实跑（exit 0）：

```text
PASS scripts/cut-filter-test.mts              CUT FILTER OK
PASS scripts/cut-store-test.mts               CUT STORE OK
PASS scripts/turn-cut-command-test.mts        CUT COMMAND OK
PASS scripts/format-invariant-test.mts        FORMAT INVARIANTS OK
PASS scripts/session-replace-probe.mts        REPLACE SEMANTICS OK
PASS scripts/wiring-test.mts                  WIRING OK
PASS scripts/billion-probe-test.mts           BILLION PROBE OK
PASS scripts/cost-model-test.mts              COST MODEL OK
PASS scripts/release-acceptance.mts           RELEASE ACCEPTANCE OK · 3 manual row(s)
ALL CHECKS PASS
```

九套脚本里与 DSH 直接相关的几套**直接驱动真实安装的 DSH 包**（`scripts/wiring-test.mts` 用绝对 file URL 指向
`C:/Users/11/AppData/Roaming/npm/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/*`），
不依赖本仓库 `node_modules`，因此 clone 后即可跑。

profile 侧接线（P1 起没有 shim，只需 junction）：

```bash
cd /d/git/dsh-context-editor && node scripts/wiring-test.mts   # 装载证据
```

## 3. 文件清单

| 文件 | 作用 |
|---|---|
| `src/index.ts` | 插件入口：`name/inject(['commands'])/apply`；注册命令 + `agent/pre-step` 重装 cut point |
| `src/turn-cut-command.ts` | `/context-prune truncate-message <id>` / `clear`：用法、gate、回执渲染 |
| `src/cut-filter.ts` | `applyCut` 纯函数 + `installCutFilter`/`removeCutFilter`/`cutFilterState`（包 `deriveMessages`） |
| `src/cut-store.ts` | cut point 存储（`$DSH_HOME/context-editor/cuts.json`，原子写，容错读） |
| `src/turn-cut-gate.ts` | `runIdleWriteGate`：status → inbox → `runMaintenance` 原子 claim |
| `src/surface.ts` | `measureContent`（码点计量，回执用） |
| `src/adapters/billion-context.ts` | bili 只读探测（回执告知用） |
| `src/cache/cost-model.ts` | 保留前缀/被丢弃后缀成本估算（需 `cache.prices`） |
| `src/client/index.js` | `conversation.chat.assistant-actions` 剪刀按钮（lazy-CJS，remote.commands） |
| `cordis.patch.yml` | bundle patch：只含注释掉的 `cache.prices` 示例 |
| `scripts/check-all.mts` | 一键跑 9 套检查 |
| `scripts/cut-filter-test.mts` | 过滤器契约：边界、`absent`/`already`、安装/移动/撤除、stale |
| `scripts/cut-store-test.mts` | 存储：往返、幂等替换、`clear`、坏文件容错、`DSH_HOME` 路径 |
| `scripts/turn-cut-command-test.mts` | 命令：回执字段、**零 `session.append`**、五类拒绝、持久化、`clear` |
| `scripts/format-invariant-test.mts` | 格式事实：花括号外替换被拒、合成 turn 撞号被拒、空 system 投影 null 而空 user 投影消息 |
| `scripts/session-replace-probe.mts` | 真实 `Session`/`llm` 的 replacement 语义（格式研究工具） |
| `scripts/wiring-test.mts` | 真实 loader 按裸包名装载、命令注册/注销、依赖延迟到达、unwrap 形状 |
| `scripts/billion-probe-test.mts` | bili 探测：proxy/native/absent/unknown、generation、不可读与坏 JSON |
| `scripts/cost-model-test.mts` | warm/cold/unknown、部分覆盖、缓存读/写价差、clamp、confidence |
| `scripts/session-log-repair.mts` | 修复两类损坏（花括号外替换、合成 turn 撞号）：默认 dry-run，`--apply` 才写，保留 `.before-repair` |
| `scripts/fixtures/bare-apply-plugin.ts` | 反面样本：裸 `apply` 默认导出 → unwrap 后丢 `inject` |
| `docs/06-runtime-recon.md` | M0 证据报告（历史，**仍必读**） |
| `docs/08-plugin-coordination.md` + `docs/adr/0004` | 多插件单写入者与能力归属 |
| `docs/adr/0001` | M4 归属裁决（不接管 `ctx.compaction`） |

**P1 删除清单**（依据逐文件引用图，不是文件名猜测）：`src/admission.ts`、`src/condense.ts`、`src/external.ts`、`src/admission-stats.ts`、`src/planner.ts`、`src/pruner.ts`、`src/prune-command.ts`、`src/registry.ts`、`src/delivery.ts`、`src/session-view.ts`、`src/truncate.ts`、`src/inspector.ts`、`src/outline.ts`、`src/provider-status.ts`、`packages/pruner-shim/`、`scripts/{joint-acceptance,link-shim,m1-smoke,m2-admission-test,m3-pruner-test,m5-prune-command-test,m6-outline-test,m7-provider-status-test,manual-prune-ui-test,recon-smoke,verify-profile}.mts`。
`scripts/m3-replace-probe.mts` → `scripts/session-replace-probe.mts`；`scripts/manual-truncate-test.mts` → `scripts/cut-writer-test.mts`。

## 4. 已锁定硬约束（写代码前必看）

> P1 之后仍生效的是：1–4（surface replacement 语义）、7（`default` 必须带 `inject`）、8（三值交付状态的口径沿用到 gate 的 fail-closed 精神）。5、6、12、13 描述的是已删除的 admission/pruner 模块，保留作为历史依据。

1. **`tool/result` 的 surface replacement 只能改 `content`** —— 必须
   `freezeMessage({ ...originalMessage, content })` 保留 `id`/`source`。
   改写其它字段会抛 `tool/result surface replacement may change only content`
   （`dsh-session/lib/index.js:411` `assertToolResultRewrite`）。
2. **`sourceEventSeqs` 必须覆盖全部被遮蔽节点**，否则抛
   `surface replace: sourceEventSeqs must include every shadowed surface node; missing <seq>`。
3. **替换节点取新 seq、占据原 surface 位置** → surface 内 seq 可能非单调；
   永远按 `session.surface.nodes` 顺序处理，不要按 seq 排序。
4. **`tool/call` 是 log-only**，不在 surface 中；配对工具名要扫 `session.log`。
5. **`tools/post-execute` 的 `accept` 有两个互斥变体**：`{content}` 与 `{value}`。
   本插件的限幅只接管 `{content}`；`{value}` 变体让它自己 render，不碰。
6. **`toolResultPruner` 是 per-agent 隔离实例**（agent preset 组内
   `isolate: { compaction: true, toolResultPruner: true }`），顶层那份是
   `disabled: true`。M3 不能做全局单例。
7. **插件模块的 `default` 必须是插件对象** `{ name, inject, apply }`：loader 取
   `exports.default ?? exports`（`cordis-plugin-loader/lib/index.js:812` `unwrapExports`）。裸 `apply`
   默认导出会让模块级 `inject` 失效 → 立即激活 → `cannot get property "X" without inject`
   （2026-12-01 薄壳踩过一次，见 `docs/06-runtime-recon.md` §3.6）。
12. **`toolResultPruner` 只能有一个 provider**：cordis 同一 isolate 内第二次 `provide` 直接抛
    `service "toolResultPruner" has been registered at <fiber>`（`cordis/lib/index.js:1400`）。
    M3 挂载走 `mountPruner()`：scope 里已有 owner → 干净 stand-down；探测本身失败 → fail-closed 不注册。
    另外**必须显式 opt-in**：`config.enabled !== true` 一律 stand-down（reason 含 `explicit opt-in`）。
    因为薄壳 junction 让内置包名解析到我们的代码，「能被解析」不等于「该接管」（2026-12-01 加）。
13. **外部 pointer 一律不改写**：`[save-token #…]`、`save_token_expand`、`[±N chars]`、`[live-compact …]`
    出现即跳过折叠/截断（`src/external.ts`，M2 与 M5 两层）。指向别人存储的指针一旦被切掉就无法恢复。
9. **surface replacement 必须落在打开的 turn/step 里**：`system/message` / `developer/message` / `assistant/attempt`
   三类只有「匹配 open turn 且 open step」才合法（`dsh-session-format-v3-to-v4/src/relationships.ts:87`）。运行期不看花括号、重载看——
   在空闲状态直接追加会写坏会话（2026-12-01 事故，见 §6.7）。要写就开 maintenance turn，或沿用日志尾部已打开的 turn/step。
8. **没有 delivered 标记**：交付边界只能由 log-only 的 `request/header` 快照推导，
   状态必须是 delivered / undelivered / **unknown** 三值，unknown 一律 fail closed。

## 5. 多插件协同审查补充（2026-12-01）

读取 [docs/08-plugin-coordination.md](08-plugin-coordination.md) 与 [ADR 0004](adr/0004-plugin-coordination.md)。当前 M0 profile 已安装 save-token、Billion Context、Live Compact；不要让 Context Editor M2 与 save-token 同时改写工具结果，也不要启用 Context Editor pruner shim 与 Live Compact 争用 `toolResultPruner`。
当前 profile 里 `node_modules/@deepseek-ai/dsh-compaction-tool-result-pruner` 是指向 `packages/pruner-shim` 的 junction，
但 patch 未写 `enabled: true`，所以它解析得到却保持 inert —— `node scripts/joint-acceptance.mts` 判定 `PASS toolResultPruner ownership`。M4/M6 改为 adapter-only / 暂缓自研。Billion Context active 时，provider-side context 与 DSH surface 不等价，M5 写操作须先有可验证的 range mapping。

### 5.1 live profile 现状（2026-12-01，P1 后）

`C:/Users/11/.dsh/profiles/web/cordis.patch.yml` 的 context-editor 行已清理：删除 `admission` 块（P1 已无该配置组），`manual.contextAuthority` 由 `unknown` 改为 `dsh-surface`（用户授权）。备份：`C:/Users/11/.dsh/backup-2026-12-01-p1/cordis.patch.yml.before-p1`（已 `cmp` 验证与原文件一致）。

验证：`yq -e '.' cordis.patch.yml` → `YAML_OK`；`dsh --profile web --dump-config` 第 2014-2018 行显示 `- id: context-editor / name: dsh-context-editor / config.manual.contextAuthority: dsh-surface`。

**2026-12-01 真机成功（session-69a88110-5001-4c97-aca6-ec65a88e46bf）**：

- 命令回执：`truncated current Session after turn 70 … removed 5 model-visible message(s) across 5 surface node(s) · approximately 1,713 characters … surface replacement seq 5306 … operation 04a45907597b22f2`。
- 存储侧（`C:/Users/11/.dsh/sessions/--D-git--/session-69a88110-.../session.v4.jsonl.zstd` 解压）：`seq 5306` = `system/message`，`surfaceOp {op:'replace', startSeq:5291, endSeq:5297}`，`sourceEventSeqs: [[5291,5294], 5297]`，`data.message.content` 长度 0，`role: system`。
- `sourceEventSeqs` 在 JSONL 里是**区间编码**：`[[start,end], …]` 由 `dsh-session/lib/index.js:1020` 的无损区间编码写入、`:1048-1072` 解码；等价于 5291–5294 + 5297 共 5 个节点。读日志时不要假设扁平数组。
- 边界核对：`turn/end`(turn 70) = seq 5282；被替换的 5 个节点全部在 5282 之后（5291–5294 为 user/message，5297 为 assistant/message）；append-only 日志保留 5285–5305 全部事件。
- 没有产生新会话目录（无 fork / 无 child）。
- 下一次请求（20:49:37）bili 侧实证：`[fold-reconcile] 19 covered id(s) no longer on the wire … host rewind/undo removed the newest turns (incl. a folded span); fold snapshot retained, nothing reaped (#3724)`，随后 `resent history drifted: 34 covered id(s) missing … or client-side deletion/truncation (benign, message no longer on the wire) (#1921)` —— 它把这次截断归入「良性客户端删除」，没有把删掉的内容注入回来。
- 传输量：`request: 51 msgs, inbound=315.2KiB, outbound=202.7KiB`（outbound 比 inbound 少 112.5 KiB）。
- 缓存：截断前 20:24 `input=52700 cached=0 (cache hit 0%)`，截断后 20:49 `input=52623 cached=52480 (cache hit 99.8%)` —— 保留前缀仍在缓存里，缓存没有整体塌掉。
- 截断后新增的 surface 事件只有 5307–5318（新一轮 turn）；被替换的 5291–5294、5297 再未以任何 append 形式回到 surface。

**2026-12-01 真机结果**：按钮与命令在重启后的 GUI 中正常工作；首次点击被 write-guard 拒绝（`BILLION_CONTEXT_NATIVE=dsh`）。据此重做写入门（`src/write-guard.ts` 头部注释 + `docs/05` §3.1）：proxy/attach/rewrite 永远拒绝，native 与 bili 工具证据在 `manual.contextAuthority: dsh-surface` 下放行，写入端新增「截断后不得留下 0 条模型可见消息」的残余守卫（避开 bili `recoverEvictedView` 复活路径）。

P0 第 5 项端到端仍需：重启 GUI（当前进程加载的是 P1 之前的宿主代码）→ 在一个已完成 Assistant 回合尾部点剪刀 → 确认不 fork/不导航、回执含 `operation <16位>`、下一轮请求不含 suffix、transcript 与 append-only log 仍在。

### 5.2 历史：M2 联合配置（已废弃）

当前 profile 应把 `cordis.patch.yml` 的 `admission.enabled` 设为 `false`（save-token owns admission）。仅在 save-token 缺席且显式选择 Context Editor 作为唯一 admission writer 时开启。

## 6. 未完成 / 未闭合

### 6.1 插件 wiring 真实装载 ✅ 已闭合（2026-12-01）

`node scripts/wiring-test.mts` 用真实 `@deepseek-ai/dsh-app-boot` 的 `boot()` 挂载临时
profile 根（`node_modules/dsh-context-editor` → 本仓库 junction）：

```text
ok   context-editor activated; registered commands = ["context-inspect"]
ok   the plugin bound the host commands service
disposed the plugin tree cleanly
WIRING OK
```

证据链（三条互不依赖）：

1. 真实装载：entry `name: dsh-context-editor` 由 loader 按裸名 import 到
   `file:///D:/git/dsh-context-editor/src/index.ts`，`apply` 执行后注册 `/context-inspect`，树可干净 dispose。
2. 隔离 home（不触碰 `web`）：`DSH_HOME=/c/Users/11/.dsh-probe dsh --profile probe --dump-config`
   → 层标签 `# == dsh-context-editor` + `- id: context-editor`（exit=0）。该 probe profile 的
   `dsh.profile.bundles` 只含 `dsh-context-editor`，即本包可当 bundle 用。
3. 只读叠加：`dsh --profile web --patch D:/git/dsh-context-editor/cordis.patch.yml --dump-config`
   → `:2014` `# == D:\git\dsh-context-editor\cordis.patch.yml`、`:2015` `- id: context-editor`。

本轮修掉的缺陷：`package.json` 的 `main` 原指向 `src/inspector.ts`（无插件导出），已改为 `src/index.ts`。

残留约束（M3 开工前知道即可）：

- **发布形态**：Node 24 只在 node_modules **之外** 剥离类型。`link:`/junction 安装可行；
  真实拷贝进 node_modules 会报 `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`（本机已复现）。
  要发 npm 需加 `lib/index.js` 构建（零依赖可用 `module.stripTypeScriptTypes()`）。
- **服务作用域**：宿主服务必须由**祖先**作用域提供。把它做成同级 entry 时插件激活报
  `cannot get property "commands" without inject`（`cordis/lib/index.js:1257`）。
  M3 的 per-agent 注册同样受此约束。

### 6.2 M2 状态与配置口径（历史快照 vs 当前 PR）

- M0 运行时勘察记录的是当时本机 live profile 曾将 `admission.enabled: true`；这是历史实测快照，不代表当前推荐配置。
- 本 PR 将仓库 bundle 默认值改为 `admission.enabled: false`，因为已安装的 `dsh-plugin-save-token` 是准入阶段的主责；GitHub 文档 PR 不会自动修改用户机器上的 live profile。
- 联合运行时规则：save-token active 时必须关闭 Context Editor M2；只有 save-token 不存在/停用且明确选择本插件为唯一准入写入者时才启用。
- `/context-prune admission` 只统计 Context Editor 自己观察到的 waterfall 决策，不能用它替代 save-token 自身 dashboard，也不能通过转写文本推断哪一个压缩器先执行。
- 单独的 admission 集成测试仍需在隔离 profile 中执行；不得为通过测试而在已有 save-token 的 live profile 中重新启用 M2。
- `agent.session` 属性名未在真实 Agent 上验证（`renderInspection` 有运行时兜底报错）。

### 6.3 M3 的两件事 ✅ 已定案（2026-12-01，选「替换」）

- **注册层级**：pruner 是 per-agent-preset 组内的服务实例。本实现是独立子路径插件
  `dsh-context-editor/pruner`，在被挂载的作用域里 `ctx.provide('toolResultPruner', ...)`，
  与组内其它条目同层即可（`scripts/wiring-test.mts` 第二场景已验证配置透传与方法暴露）。
- **与内置 pruner 的关系**：替换，不复用内置实现。消费者是鸭子类型调用
  （`ctx.get('toolResultPruner')?.pruneSession(...)`，`dsh-compaction-basic/src/index.ts:303`、`:326`），
  同名同方法即可无缝接管；不需要 `Service` 基类，因此本包保持零运行时依赖。

**profile 接线 ✅ 已落地并实测（2026-12-01，选「依赖层替换」）**

- **形态**：薄壳包 [`packages/pruner-shim`](../packages/pruner-shim/index.ts)（name `dsh-context-editor-pruner-shim`，
  `exports` → `./index.ts`），`index.ts` 只有一行 re-export 到 `src/pruner.ts`；
  服务实例带 `guarded: true` 标记，运行期可判定「现在跑的是本实现」。
- **接线**：`C:/Users/11/.dsh/profiles/web/node_modules/@deepseek-ai/dsh-compaction-tool-result-pruner`
  → junction 指向 `D:/git/dsh-context-editor/packages/pruner-shim`。裸名解析基址是 profile 目录
  （`dsh-app-boot/lib/index.js:5297`），profile 内 `node_modules` 先于全局安装命中。
- **为何不用 manifest 依赖**：本 profile 的 pnpm 供应链策略拒绝任何 install ——
  `ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION`（`pnpm install`、`dsh plugin --profile web install` 均 exit=1；
  `--offline` 另报 `ERR_PNPM_NO_OFFLINE_META: Failed to resolve mysql2`）。
  所以 `package.json`/`pnpm-lock.yaml` **未改**（已还原，sha256 与备份一致）；junction 就是 `link:`
  依赖在 pnpm 里产生的形态，运行期等价。
- **证据**：`node scripts/verify-profile.mts` → `resolved: ...\packages\pruner-shim\index.ts`、
  `guarded === true`、config 8192 透传、`PROFILE WIRING OK`；`dsh --profile web --dump-config` exit=0，
  5 处 `dsh-compaction-tool-result-pruner` 条目不变（1 disabled + 4 组）。
- **维护**：`pnpm install` 会清掉未登记的 node_modules 条目 → 重跑 `node scripts/link-shim.mts`（幂等；它现在建两条链）。
- **命令条目（2026-12-01 接入 live profile）**：第二条 junction
  `profiles/web/node_modules/dsh-context-editor` → `D:/git/dsh-context-editor`，配合
  `profiles/web/cordis.patch.yml` 末尾的 `- insert: [- id: context-editor ...]`
  （`config.admission.enabled: false`）。`dsh --profile web --dump-config` 现在在 `:2013` 出现该条目，
  `require.resolve('dsh-context-editor')` → `D:\git\dsh-context-editor\src\index.ts`。
  原始 patch 备份在 `C:/Users/11/.dsh/backup-2026-12-01/cordis.patch.yml`；回滚 = 删掉那段 insert + 该 junction。
- **生效时机**：换模块要**重启** GUI 进程；`patchReload: live` 只热更 patch 层，不换已装载模块。
- **回滚**：删掉该 junction 即恢复内置 pruner（`cmd //c rmdir` 或 `rm` 空目录）。
- **2026-12-01 修正**：薄壳原先 `export { default }` 透传裸 `apply`，被 loader unwrap 后 `inject` 失效，
  真实 profile 首次重启即报 `cannot get property "tokenMeter" without inject`（连带 preset/技能加载失败）。
  已改为 `export default { name, inject, apply }`；三处插件入口统一，回归断言在 `wiring-test` 第四/五场景。

两条被否的路（留档，别重试）：patch 不能改 `name`（§3.4），id-targeted `disabled` 只命中 4 组里的 1 组。

**2026-12-01 真实 GUI 首启缺陷：壳的 `inject` 被 loader 丢掉（已修）**

- 症状（GUI 启动日志，一行式 loader 诊断）：`tool-result-pruner (@deepseek-ai/dsh-compaction-tool-result-pruner): cannot get property "tokenMeter" without inject`，连带 preset / 技能加载失败。
- 根因：`@deepseek-ai/cordis-plugin-loader/lib/index.js:812 unwrapExports` 先 `exports = exports.default ?? exports`
  再读 `plugin.inject`（`cordis/lib/index.js:1707 Inject.resolve(plugin.inject)`）。薄壳原先
  `export { default, name, inject, ... }` ⇒ default（裸 `apply` 函数）胜出，模块级 `inject` 根本到不了
  `Inject.resolve`，于是无依赖直接 apply。而 `token-meter` 自身是
  `pending (waiting for service: sessionProjections)`，提交晚于 preset 子树挂载 ⇒ 早读 `ctx.tokenMeter` 必炸。
  内置实现是 `Service` 类（`static inject`），不经过 unwrap，同场景只 `pending` 不报错 —— 所以这是换壳引入的缺陷。
- 修复：`packages/pruner-shim/index.ts` 的 default 改成 `{ name, inject, apply }` 对象（loader 读的就是它），
  模块级导出保留供测试使用。
- 证据（probe 直接驱动真实 `boot()`）：壳在无 `tokenMeter` 时，修前 `Error: cannot get property "tokenMeter" without inject`
  → 修后 `pending (waiting for service: tokenMeter)`（与内置逐字一致）；`tokenMeter` 延迟 120 ms 提交时
  `guarded = true` 且 `pruneSession` 可用；`scripts/verify-profile.mts` PROFILE WIRING OK；`scripts/check-all.mts` ALL CHECKS PASS。
- **patch 路线不可行（实测，别重试）**：`cordis-plugin-include/lib/index.js:218-228 applyPatches` 的 `entryMap`
  只索引顶层 entry 和 `group: true` 的子项，agent preset 的 `config.plugins` 不是 group ⇒
  `- id: tool-result-pruner / inject: ["tokenMeter"]` 只命中顶层那份 `disabled: true`，4 个 preset 组里的活跃实例
  一个也改不到（`--patch` overlay dump 只多出 1 处 inject，落在顶层 disabled 项）。依赖声明只能由壳自身携带。

### 5.4 M4

见 ADR 0001。**不要**在 `dsh-live-compact@1.1.14` 仍 `takeoverPresets: true` 时接管
`ctx.compaction`。

### 5.5 M5 手动裁剪 ✅ 命令形态完成（2026-12-01，ADR 0003）

- `/context-prune` 预览：候选表（#序号 / seq / 工具 / 字符 / 估计 token / 状态 / 是否已交付）+ revision 令牌；
  `/context-prune apply <revision> <ids|all> [--force]` 提交。
- revision 折入**交付边界**：只发生 dispatch（新 `request/header`）也会让预览失效 —— 否则"可改写"会悄悄变成"已交付"。
- 命令在**选择校验之前**先比 revision（stale → conflict 文本，零写入）。
- 作用域：命令只注册一处（`context-editor` 插件）。pruner 实际在 `isolate` 的 `compaction` 组里
  （agent preset 的后代 realm），**任何向上查找都看不到**（§06 §3.7）→ 解析顺序为
  `agent.ctx.get('toolResultPruner')` → mounting scope → `firstPruner()`（`src/registry.ts` 进程级登记表）。
- 证据：`scripts/m5-prune-command-test.mts` 30 项断言（含 stale 冲突、force 改写已交付、unknown 边界拒绝、命令层错误分支、预览摘要/--all）。
- 预览默认只列 `eligible` 行 + 一行汇总额（`candidates: N · eligible E · within-budget W · delivered D`）；
  `--all`/`--verbose` 才逐条列出 —— 长会话 144 条 tool result 全量打印过一次，不可用（2026-12-01 实测）。
- 已知局限：预算固定为 pruner 配置（8192/4096/1024）。实测某会话 144 条结果**全部**小于阈值且全部已交付
  → `eligible 0`，此时命令只能给出诊断，无法降低会话体积。`--threshold N` 覆盖与整会话压缩属于 M4 范畴。
- 诊断子命令：`/context-prune admission` 打印 M2 守卫计数（decisions / rewritten / chars removed / 最后一次改写），
  不依赖 pruner 是否可达 —— 因为 harness 可能再次压缩结果，光看转写稿判断不了守卫是否生效。
- Branch 旁新增回合截断动作：`conversation.chat.assistant-actions` slot 提供 Assistant `messageId`；Host 定位所属 `turn/end`，以空 `system/message` surface replacement 截断**当前 Session** 后缀；不 fork、不建 child、不切换对话。日志和 UI transcript 仍保留，被截断尾部不进入后续模型请求。
- 截断动作是单击即提交边界，不弹 preview；与普通工具结果的 `/context-prune preview/apply` 流程分开。若现有 replacement 跨越边界、目标消息已不在当前 surface 或外部 owner gate 未通过，则零写入拒绝。已交付的后续上下文被移除后可能降低 provider prefix-cache 命中；不会回滚 request/header、inbox、工具副作用或外部插件状态。当前无 undo。
- 未做：完整 Web GUI 裁剪面板、undo。见 ADR 0003。
- live 接线：`profiles/web/node_modules/dsh-context-editor` junction + `cordis.patch.yml` 末尾
  `- insert: [{ id: context-editor, name: dsh-context-editor, config: { admission: { enabled: false } } }]`。
  **改模块代码后必须重启 GUI**，patch 热加载不会重载已 import 的模块。

### 6.4 多插件协同落地状态（2026-12-01）

四项已实现并回归（`node scripts/check-all.mts` → 当前 11 套全绿）：

1. **单 owner**：`mountPruner()` 在 scope 已有 `toolResultPruner` 时 stand-down；探测抛错 fail-closed。
2. **显式 opt-in**：`config.enabled !== true` 一律 stand-down（reason 含 `explicit opt-in`）。薄壳能被解析 ≠ 该接管。
3. **外部 pointer 保护**：`src/external.ts` 识别 save-token / Billion / Live Compact marker，命中即原样放行。
4. **provider 读数**：`/context-prune provider` 与 `preview` 头部第二行；本机 `unknown`（8787 连不上、8788 回 Anthropic 404，bili 是 DSH 内嵌 native 模式无独立端口）。

### 6.5 路线图 P0 落地（2026-12-01）

- `src/turn-cut-gate.ts`：`runIdleWriteGate(agent, task)` = status 必须 `idle` → `inbox.nextTurn/nextStep` 必须为空 → `Agent.runMaintenance()` 原子claim。依据 `dsh-agent/lib/types/runtime-types.d.ts:115`（`AgentStatus = 'idle' | 'running'`）、`:174`（`readonly status`）、`:66-70`（`Inbox.nextTurn/nextStep`）、`:193-202`（runMaintenance 契约）。
- `src/truncate-session.ts`：新增 `CutLimits`（`maxLineageDepth` / `maxSurfaceNodes` / `maxElapsedMs`，默认 32 / 20000 / 750）、`operationId` 回执、`alreadyCut` 幂等判定（后缀全为空 tombstone 时不再追加 replacement）。
- `/context-prune truncate-message <messageId>` 现在必须经 `deps.runIdleWrite`；缺 gate 直接拒绝，busy / 排队 inbox / abort 都零写入；成功输出 `operation <id>`，重复点击输出 `already cut ...`。
- 测试：`scripts/turn-cut-safety-test.mts`（6 组场景）已注册进 `scripts/check-all.mts` → 11 套全绿。
- 待办：P0 第 5 项真实 Web profile 端到端需重启 GUI 后人工确认；P1 清理（移除 admission / pruner shim / outline / inspector 等历史能力）尚未开始。

### 6.6 live profile 清理（2026-12-01）

`C:/Users/11/.dsh/profiles/web/node_modules/@deepseek-ai/dsh-compaction-tool-result-pruner` 原是指向
`D:/git/dsh-context-editor/packages/pruner-shim` 的 junction（drop-in shim 实验遗留），已删除；删除后解析回落到
`C:/Users/11/AppData/Roaming/npm/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-compaction-tool-result-pruner`
（包名 `@deepseek-ai/dsh-compaction-tool-result-pruner`）。`packages/pruner-shim` 本体未动，需要时用 `scripts/link-shim.mts` 重建。
清理后 `node scripts/joint-acceptance.mts` → `PASS toolResultPruner ownership — no extra pruner is wired; Live Compact keeps the service`。

profile 实测启用清单（`package.json` `dsh.profile.bundles`）：`billion-context` / `dsh-live-compact` / `dsh-plugin-save-token` / `dsh-plugin-iot-thinking` 四个协同对象都在 bundles 中，即全部处于启用状态；IoT 依赖为 `link:D:/git/IoT-items-of-thoughts/dsh-plugin-iot-thinking@0.2.0`。

### 6.7 会话存储损坏与修复（2026-12-01，已闭合）

**现象**：重启后 DSH 报

```text
历史加载失败：stored session "session-69a88110-5001-4c97-aca6-ec65a88e46bf" is corrupt:
stored log is corrupt: SessionFormatError: system/message does not match an open turn and step
(raw log: C:\Users\11\.dsh\sessions\--D-git--\session-69a88110-5001-4c97-aca6-ec65a88e46bf\session.v4.jsonl.zstd)（gateway/internal）
```

**根因**：tombstone（`seq 5306`）追加在 `turn/end`（`seq 5299`，turn 71）之后、下一轮 `turn/start`（`seq 5309`）之前——日志里没有 open turn/step。运行期 `dsh-session` 的 surface 校验不看花括号，所以 append 成功；重载走 `dsh-session-format-v3-to-v4`，在校验器里直接抛错，整个会话不可加载。

**证据**：`dsh-session-format-v3-to-v4/src/relationships.ts:87`（lib `index.js:574`）`if (this.turn === null || this.step === null || data["turn"] !== this.turn || data["step"] !== this.step) throw new SessionFormatError(...)`；README `:240` 要求 `system/message`/`developer/message`/`assistant/attempt` 匹配 open turn **和** step，`:239` 说明 `tool/result` 替换只需 open turn；`:225` 五种 surface 类型都要求 `surfaceOp`。对原始日志调用 `assertReleasedV4Relationships` 复现同一错误，对修复后日志返回 OK。

**会话修复**：`scripts/session-log-repair.mts`（默认 dry-run）——删掉花括号外的 replacement，其后事件 `seq` 全部 -1，`Seq` 结尾的引用字段同步平移，然后三方校验（结构 + 安装版 relationships + zstd round-trip）通过才 `--apply`。实跑记录：

```text
events: 5319 last seq 5318
out-of-bracket replacements: 5306
installed validator, before repair: system/message does not match an open turn and step
after repair: 5318 events, last seq 5317
written: ...session.v4.jsonl.zstd (5318 events)
backup: ...session.v4.jsonl.zstd.before-repair
installed relationships validator: OK
```

另有一份更早的应急备份 `C:/Users/11/.dsh/backup-2026-12-01-p1/session-69a88110.corrupt.jsonl.zstd`（损坏态，3398693 字节 / 5320 行）。**代价**：会话回到截断前状态，那次截断需要重新点击。

**代码修复**：`src/truncate-session.ts` 新增 `resolveBracket(session)` —— 日志尾部已有 open turn+step（崩溃/续跑留下）就直接写进去；都没有则开一个 maintenance turn（`turn/start` + `step/start`，序号 = 日志最大 turn + 1），写完 `step/end` + `turn/end`；有 turn 却无 step → 拒绝。tombstone 本身仍是空 `content` 的 `system/message`，DSH 投影直接丢弃（`dsh-session/lib/index.js:226`）。

**「GUI 文字没变化」的结论（2026-12-01，用户提问后定案）**：转录由 append-only 日志派生，`dsh-session-persistence-jsonl/README.md:167` 明写「没有任何删除会话文件的 API」；`rewind`/`undo` 在这套包里不存在；`compaction/prune` 只是记账，`dsh-client-ui-chat` 不据此隐藏既有行（它只在渲染 compact 卡片时用 `compactSource`）。因此同会话原地截断**永远**只是「模型看不到」，界面必然保留。真删除的唯一机制是 `dsh-session/lib/index.js:2097 SessionStore.fork(source, boundary, childSessionId)`（seed = 保留前缀；GUI 里是每条消息的 Branch 按钮）。用户选**保持现状**，所以验收改为「模型看不到」；回执文案已改成直说这一点，并给出验证技巧（问「我上一条消息是什么」）。

**回归**：`scripts/session-format-legality-test.mts` —— 构造合法 V4 日志 → 截断 → 安装版 `assertReleasedV4Relationships` 重放；并带反证：把同一 replacement 写在花括号外必须抛 `does not match an open turn and step`。已注册进 `scripts/check-all.mts`（5 套）。

**真实数据复核**：修复后的真实日志 + 固定 writer 的 5 个事件（maintenance turn 73，tombstone 覆盖 `5311`–`5315` 四个 surface 节点）交给安装版校验器 → `OK`。

### 6.8 第二次事故：合成 turn 号撞号（2026-12-01 22:4x，已闭合）

**现象**：§6.7 的修复版（先开 maintenance turn 再写 tombstone）在真机点了一次成功，但同一会话第二次重载失败：

```text
stored log is corrupt: SessionFormatError: turn/start does not open the expected turn
```

**根因**：运行时的 turn 计数器是**进程内状态**，不读日志。`dsh-agent-loop/lib/index.js:742` `const turn = phase.turn + 1`；插件自己开的 maintenance turn 用了 `lastTurn + 1`，用户下一次发消息时运行时也算出同一个号 → 日志里出现两个 `turn/start 3`，校验器 `relationships.ts:276` 要求 `data.turn === nextTurn`，重载即拒。

现场（`session-3fb56f3b-d2cb-44e0-803e-feae65de71d8`）：合成骨架 seq 32–36（`turn/start 3` / `step/start` / tombstone `system/message` seq 34 / `step/end` / `turn/end`），其后运行时又写 `turn/start 3`（seq 39）。

**结论（不可绕）**：空闲态无法合法写入静默删除——
1. `system/message` 等需要 open turn **且** open step（`relationships.ts:269`），点击时没有；
2. 自带花括号必然与运行时的计数器撞号（上面这条）；
3. 唯一不需 turn/step 的 `user/message` 投影时返回消息本身（`dsh-session/lib/index.js:222`），空 content 也会进请求；而唯一投影为 `null` 的空 `system/message` 又必须有 open step。

三条事实固化成可执行回归：`scripts/format-invariant-test.mts`。

**会话修复**：`scripts/session-log-repair.mts` 增加第二类识别（"只含一个 surface replacement 的 turn 区间"= 合成骨架），与第一类一起删除并整体平移 `seq`/`Seq`/`Seqs` 引用：

```text
events: 49 last seq 48
out-of-bracket replacements: none
synthetic turns: 5 event(s) seq 32-36
installed validator, before repair: turn/start does not open the expected turn
after repair: 44 events, last seq 43
installed relationships validator: OK
backup: ...session.v4.jsonl.zstd.before-repair
```

**机制改道（用户 2026-12-01 决策，A 方案）**：裁剪改为**请求侧过滤**——cut point 存 `$DSH_HOME/context-editor/cuts.json`，`src/cut-filter.ts` 包一层该 Session 的 `deriveMessages()`（DSH 里唯一调用点是 `dsh-agent-loop/lib/index.js:1091` 的请求构建），日志零写入。B 方案（`compaction/start|summary|end` + `compact-checkpoint` 卡片）作为日志合法备选写进 `docs/09` §B，未采用（会多出压缩卡片、与 Live Compact/bili 争 owner、需延迟一个 turn）。

**代价**：那次真机截断被回滚（会话回到截断前），需要在重启后重新点击；两次事故的两份损坏态备份都在（`.before-repair`）。
## 7. 环境陷阱（本机实测，踩过）

- 直连 GitHub 被重置：`git -c http.proxy=http://127.0.0.1:7890 clone ...`
- `rg`/`sg`/`fd` 不接受 `/c/...`，传 `C:/...`；`/tmp/...` 也不认。
- 新建 `.js`/`.mjs` 会被 TS 优先守卫拒绝 → 用 `.ts`/`.mts`。
- 原生 `edit`/`write` 被 fastctx 写优先围栏挡 → 用 `mcp__fastctx__replace`（先 `literal:true` + `dry_run`）。
- 用模板字符串包裹源码文件内容时，源码里不能出现反引号，否则外层解析失败。
- 本 profile **不能 install**：pnpm 供应链策略报 `ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION`（270 条 lockfile 条目违规），
  `--offline` 另报 `ERR_PNPM_NO_OFFLINE_META: Failed to resolve mysql2`。装/改依赖前先备份：
  `C:/Users/11/.dsh/backup-2026-12-01/`（`package.json` + `pnpm-lock.yaml`）。
- `ops_write_file` 在父目录不存在时报 `NOT_FOUND`（`packages/` 这类新目录先 `mkdir -p`）。
- **`boot()` 不因 entry 激活失败而抛**：只打 `warning: 1 entry did not activate` + stderr 栈，
  所以断言必须落在「服务拿到了 / 命令注册了」这类可观察结果上，而不是「boot 没报错」。
- `cmd //c mklink /J` 在 Git Bash 下会被 MSYS 改写成交互式 cmd（只打印 banner，不执行）；
  建 junction 用 Node：`fs.symlinkSync(target, link, 'junction')`。
- `cordis:group` 带 `isolate` 时是**后代 realm**：组内服务对 root ctx 与 `agent.ctx` 都不可见，
  跨组共享只能走进程级登记表（`src/registry.ts`）。别指望 `ctx.get` 能穿过去。
- 改了 `src/*.ts` 后必须重启 GUI 才生效（patch reload 只重读 YAML）。
- **运行期通过 ≠ 重载通过**：写 Session 日志的功能必须用安装版 `assertReleasedV4Relationships` 重放整份日志才算验证过；
  只断言「append 成功 / surface 变了」会漏掉格式合法性（2026-12-01 事故的直接教训）。
- 改 `C:/Users/11/.dsh/sessions/*/session.v4.jsonl.zstd` 前先 `cp` 备份，并用 `zstd -dc` 看内容；写回时先写临时文件再 `rename`（DSH 持有文件时 rename 会失败，正是安全信号）。

## 8. Git 状态

- 第二个提交 `0ddda2f`（36 files, +3567/−4）之后，上游由 PR #2 合入 32 个提交（多插件协同审计 + M5 写入门禁），`origin/main` = `2caeb67`。
- 本地把文档提交 rebase 到 `origin/main` 之上，无冲突。
- 2026-12-01 推送：`2caeb67..3cd1edc  main -> main`，本地 `HEAD` 与 `origin/main` 同为 `3cd1edc098e4fe49b16bbc8ecaa0a6adce4baccd`，工作树干净。
  这次推送带上 M7 provider 读数、单 owner 守卫、外部 pointer 保护、pruner 显式 opt-in 门与 joint-acceptance 报告。
- 本机**没有全局 git identity**：直接 `git commit` 报 `Author identity unknown`（exit 128）。沿仓库历史身份单次注入，不改任何 config：

```bash
cd /d/git/dsh-context-editor && git -c user.name='High-cla' \
  -c user.email='114676697+High-cla@users.noreply.github.com' commit -q -m "..."
```

- 推送凭据来自本仓库 `credential.helper=manager`。直连 `github.com:443` 会间歇 `curl 28` 超时，`git fetch` 挂死；改成 HTTP/1.1 + 后台任务即可：

```bash
GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never git -c http.version=HTTP/1.1 \
  -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=30 fetch --verbose origin main
```

## 9. M2 修订（2026-12-01）：去重复优先于截断

- 新增 `src/condense.ts`：连续同形行折叠（签名掩码数字与长 hex），`minRun 5` / `minRunChars 400`，保留首行 + 标记 + 末行；非文本块原样透传。
- `src/admission.ts` 改为三级判定：`block` 不碰 / `{value}` 不碰 / `content` 或**裸 accept 回退 `result.content`**。裸 accept 才是本 harness 的常态（`dsh-tools/lib/index.js:668`）。
- 默认预算 `thresholdChars` 8192 → **16384**（`src/truncate.ts` 与 live patch 同步，`dump-config:2016-2018`）。
- 新增 `/context-prune outline <path> [--lang ts] [--limit N]`（`src/outline.ts`）：`ast-grep` 出 `file:line signature`；`sg` 是废弃 shim（exit 8），代码按 `ast-grep` → `sg` 顺序回退。
- 检查 7 套全绿：`m1 / m2 / m3-replace / m3-pruner / m5 / m6-outline / wiring` → `ALL CHECKS PASS`。

硬约束补充：

8. 守卫只改 **model-facing content**，canonical `value` 永不改 —— 改 value 会让下游 reader 与 `present` 类工具看到残缺数据。
9. 折叠优先于截断：任何"直接切中间"的实现都必须排在折叠之后。
10. `outline` 只在命令层起子进程；`tools/post-execute` 钩子必须保持纯函数、无 IO、毫秒级返回。
11. 相对路径按 **session cwd**（`session.header.cwd` → `sessionCwd`，`src/session-view.ts`）解析，不用 `process.cwd()`（实测是 `C:\Users\11`）；`runOutline({ baseDir })` 缺省才退回 `process.cwd()`。

## 10. 协作约定与开发规范（2026-12-01 起）

**写入分工**

1. **本地提交**：agent 自行决定并直接 commit，不再逐次确认；提交前必须跑 `node scripts/check-all.mts` 得到 `ALL CHECKS PASS`，提交后回读 `git show --stat`。
2. **推送远端**：只有用户明确说 push 才执行；默认不动 `origin`。

**工具优先级（cli-first-decision 3.12，按 dsh-ops → FastCtx → CLI 递进）**

3. 本地文件与 shell 一律先走 dsh-ops：`ops_glob` / `ops_grep` / `ops_read_files` / `ops_inspect_local_file` / `ops_edit_file`（CAS 用 `ops_stat` 取 revision）/ `bash`。仅当当前会话**没有发布**该能力时才降级到 FastCtx，再才 CLI；**权限 / 审批 / 沙箱拒绝不是降级理由**。
4. 结构匹配用 `ast-grep`（不用正则冒充 AST）；符号 / 调用链 / 影响面用 codebase-memory；JSON/YAML 用 jq/yq。
5. PTC 编排：每段 `run_code` 第一行写 `// plan: <操作>; <操作>`；`ops_load_sdk` 与新 API 的使用必须分属两个 model step；返回值必须是无损 JSON，中间结果在程序内裁剪后再带出。
6. 无依赖调用同轮并行；有依赖按 DAG 分层；同一文件的写入必须串行。

**验证门禁**

7. 有可观察行为变更（新功能 / bugfix / 行为重构）先写测试看 RED，再最小实现 GREEN，最后跑回归（本仓库回归 = `scripts/check-all.mts` 7 套）。无法写自动化测试时必须在汇报里说明原因与替代验证。
8. 工具返回成功 ≠ 业务成功：结论必须带退出码 / 回读 / 测试输出。
9. 只改任务范围内的代码；不顺手清理既有死代码、格式或无关文档。
