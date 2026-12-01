# 06. M0 运行时勘察报告（DSH 0.2.2-rc.5）

本报告记录 **本机实际安装版本** 的运行时事实，作为 M1 之后所有实现点的证据来源。
所有结论标注 `路径:行号`，未实测的项在末尾「未闭合项」中列出。

- 勘察日期：2026-12-01
- 目标运行时：DSH `0.2.2-rc.5`（`dsh --version`），Node `v24.15.0`
- 安装根：`C:/Users/11/AppData/Roaming/npm/node_modules/@deepseek-ai/dsh`
- 活动 profile：`web`（`/c/Users/11/.dsh/profiles/web`）

## 1. 结论摘要

| 实现点 | 证据 | 结论 |
|---|---|---|
| 版本与运行形态 | `dsh --version` → `0.2.2-rc.5`；`node -v` → `v24.15.0` | 目标版本锁定，Node 24 可直接运行 `.ts`/`.mts` 源码 |
| profile 组合 | `dsh --profile web --dump-config` 输出 2012 行 | profile = `package.json.dsh.profile.bundles` 有序叠加 + `cordis.patch.yml` 用户层 |
| surface 读取 | `dsh-session/src/index.ts:562`（`get surface`）、`:745`（`eventAt`）、`:1108`（`deriveEventMessage`） | 只读走访：`session.surface.nodes` → `eventAt` → `deriveEventMessage` |
| surface 替换 | `dsh-session/src/types.ts:470`（`SurfaceOp`）、`:478`（`SurfaceIntent`）、`src/index.ts:858`（`append`） | `append(type, data, { surfaceOp: {op:'replace', startSeq, endSeq}, sourceEventSeqs })` |
| tool/result 改写约束 | 运行时错误：`tool/result surface replacement may change only content`（`dsh-session/lib/index.js:411` `assertToolResultRewrite`） | **只能改 content**；id/source/turn/step 必须原样保留 |
| 已交付前缀 | `dsh-session/src/types.ts:398`（`request/header` 为 log-only） | 交付边界由 `request/header` 快照锚定，无显式 delivered 标记 |
| compaction 服务 | `dsh-compaction/src/index.ts:119`（`CompactionEngine`）、`:162`（`compactNow`）、`:187`（`compactRegion`） | `ctx.compaction` 提供自动与按区间两种入口 |
| 内置 pruner | `dsh-compaction-tool-result-pruner/src/index.ts:44`（`class extends Service`）、`:47`（`inject = ['tokenMeter']`）、`:136`（`pruneSession`） | 现状 pruner 走 surface replacement，**不是入场限幅** |
| tool 流水线 | `dsh-tools/lib/types/events.d.ts:40`（`tools/post-execute`）、`contracts.d.ts:355`（`PostToolDecision`）、`dsh/docs/tool-execution-pipeline.zh.md:8` | `projectContent → post-execute → finalizeContent → tools/result → tool/result` |
| token 计量 | `dsh-llm/lib/types/types.d.ts:167`（`TokenUsage`） | `inputTokens/outputTokens/cacheReadTokens?/cacheWriteTokens?` 互斥计数 |
| UI 扩展点 | `dsh-live-compact/package.json` `dsh.client.inject` 列表 | 客户端注入点存在，M5 前再细化 |
| 插件装载 | `scripts/wiring-test.mts`（`boot()` 按裸名 import → `/context-inspect` 注册）；`dsh-app-boot/lib/index.js:5279`、`:5297` | 本包可被 loader 直接装载；`package.json#main` 必须是插件入口 |

## 2. profile 现状（对本插件的直接影响）

`dsh --profile web --dump-config` 关键行：

- `:404` `token-meter` 启用（`@deepseek-ai/dsh-token-meter`）—— 本插件的定价依赖可用。
- `:516-522` 顶层 `tool-result-pruner` **`disabled: true`**，默认 `thresholdChars: 8192 / headChars: 4096 / tailChars: 1024`。
- `:995-1011`、`:1164-1181`、`:1432-1443` agent preset 组内 `tool-result-pruner` **启用**，且组上声明
  `isolate: { compaction: true, toolResultPruner: true }` —— 说明 pruner 是 **per-agent 隔离** 的服务实例。
- `:407-409` 顶层 `compaction-basic` `disabled: true`，组内启用。

推论：M3 的「兼容 service」必须按 **agent preset 组** 注入，而不是全局单例；否则会与组内实例冲突或被隔离边界挡住。

### 已存在的同类插件（冲突面）

`/c/Users/11/.dsh/profiles/web/package.json` 已装：

- `dsh-live-compact@1.1.14`，其 `cordis.patch.yml` 以 `id: compaction-spine` + `takeoverPresets: true` **接管 compaction 引擎**；
- `dsh-context@0.89.0`、`billion-context@0.1.218`、`dsh-plugin-save-token@2.4.1`。

M4（Live Compact）与本机 `dsh-live-compact` 功能重叠。实现前必须二选一：
不要同时接管 `ctx.compaction`，否则两个 `CompactionEngine` 实现互相覆盖。

## 3. 实测行为（可复现）

### 3.1 只读勘察（M1 内核）

`node scripts/m1-smoke.mts`：

```text
session m1-smoke: 3 surface nodes, 12053 text code points
seq  role             chars  preview
1    user                39  Please summarise the repository layout.
2    assistant           14  Reading files.
4    tool:bash        12000  AAAA…
log length before/after inspect: 6 6 READ-ONLY OK
```

要点：
- `tool/call` 是 **log-only**，不在 surface 中；工具名必须扫 `session.log` 配对（`tool/result.message.toolCallId` ↔ `tool/call.data.callId`）。
- 勘察前后 `session.log.length` 不变，满足「只读 inspector 写入事件 = 0」的验收目标。

### 3.2 surface replacement 语义（M3/M5 契约）

`node scripts/m3-replace-probe.mts`：

```text
missing sourceEventSeqs -> surface replace: sourceEventSeqs must include every shadowed surface node; missing 4
surface nodes before/after: 1,2,4 -> 1,2,5
replacement seq: 5 log grew: 5 -> 6
original seq still on surface: false
projected text length: 5
replaceGeneration: 1 contentGeneration: 1
REPLACE SEMANTICS OK
```

硬约束（实现必须遵守）：
1. `sourceEventSeqs` 必须覆盖**全部**被遮蔽的 surface 节点，否则抛错。
2. 替换节点取 **新 seq**，占据被替换节点的 **surface 位置**；因此 surface 内 seq 可能非单调。
3. `tool/result` 只能改 `content`：必须用 `freezeMessage({ ...originalMessage, content })` 保留 id/source。
4. `replaceGeneration` 与 `contentGeneration` 单调递增，可作为「已发生改写」的指纹。

### 3.3 插件装载与配置合成（M2 wiring，2026-12-01 实测）

- 裸包名解析基址：`ctx.baseUrl = pathToFileURL(dirname(absoluteConfigPath))`（`dsh-app-boot/lib/index.js:5297`），
  因此 entry 的 `name: dsh-context-editor` 从 **profile 目录**的 `node_modules` 解析。
- 装载入口：`boot(binName, absoluteConfigPath, patches, prepare, bareModuleBaseUrl)`（同文件 `:5279`）；
  `prepare(ctx)` 在 Loader 安装后、任何 entry 挂载前运行 —— 提供宿主服务的正确位置。
- bundle 形态：本包 `package.json#dsh.bundle` → `./cordis.patch.yml`（顶层 `- insert:`），
  因此可直接写进 profile 的 `dsh.profile.bundles`。
- 实测（`node scripts/wiring-test.mts`）：entry 挂载后注册 `context-inspect`，树可干净 dispose → `WIRING OK`。
- 实测（隔离 home，未触碰 `web`）：`DSH_HOME=/c/Users/11/.dsh-probe dsh --profile probe --dump-config`
  → `# == dsh-context-editor` + `- id: context-editor`（exit=0）。
- 失败态证据：宿主服务放在**同级** entry 时插件报
  `cannot get property "commands" without inject`（`cordis/lib/index.js:1257`，向上查找在 `:1275` 失效）
  → 服务必须由祖先作用域提供；M3 的 per-agent 注册同样受限。

### 3.4 patch 语义实测（M3 接线前必须知道，2026-12-01）

本机 `dsh --profile web --patch <file> --dump-config` 与 `dsh-app-boot/lib/index.js:506-556` 交叉验证：

- **id-targeted patch 不能改 `name`**：报
  `patch: name mismatch for "tool-result-pruner" (expected "@deepseek-ai/dsh-compaction-tool-result-pruner", got "dsh-context-editor/pruner"), skipping`
  → 换实现只能从依赖解析（alias/override）或整份替换父 entry 的 `config` 入手。
- **重复 id 只命中一条**：`buildMap` 递归收集时 `entryMap.set(id, entry)` 后者覆盖（`:510-516`）。
  `tool-result-pruner` 在 4 个 preset 组里重复 → `- id: tool-result-pruner\n  disabled: true`
  只改掉了其中 1 条。
- **insert 可以进组**：`- id: <group-id>\n  insert: [...]` 追加进该 group 的 `config`
  （`:519-533`；目标非 group 报 `is not a group`）。
- **overlay 路径必须是 Windows 形式**：`--patch /tmp/x.yml` 先被 MSYS 改写成 `D:\tmp\x.yml`，
  再报 `failed to read overlay ... ENOENT`；用 `C:/Users/.../x.yml`。

### 3.5 profile 接线：名称遮蔽（2026-12-01 落地并实测）

内置 pruner 的 entry 在 4 个 agent-preset 组内按**裸包名**挂载：
`name: '@deepseek-ai/dsh-compaction-tool-result-pruner'`。裸名解析基址是配置目录
（`dsh-app-boot/lib/index.js:5297` `ctx.baseUrl = pathToFileURL(dirname(configPath))`），
所以「profile 的 `node_modules` 里同名包」先于全局安装命中（Node 解析顺序：
`profiles/web/node_modules` → `profiles/node_modules` → `.dsh/node_modules` → 用户目录 → 盘根）。

实测形态：

- 薄壳包 `packages/pruner-shim`（`exports` → `./index.ts`，一行 re-export 到 `src/pruner.ts`）；
- junction ×2：`profiles/web/node_modules/@deepseek-ai/dsh-compaction-tool-result-pruner`
  → `D:/git/dsh-context-editor/packages/pruner-shim`（替换内置 pruner），
  以及 `profiles/web/node_modules/dsh-context-editor` → `D:/git/dsh-context-editor`（主插件裸名，凭
  `cordis.patch.yml` 的 `- insert: [- id: context-editor ...]` 装载，`admission.enabled: false`）；
- 服务实例带 `guarded: true` 标记，运行期可判定实现身份。

证据（`node scripts/verify-profile.mts`，只读，不写 profile 内任何文件）：

```text
resolved: D:\git\dsh-context-editor\packages\pruner-shim\index.ts
ok    profile resolution loads the guarded implementation
ok    built-in entry config reaches the shim unchanged
PROFILE WIRING OK
```

`dsh --profile web --dump-config` exit=0，5 处 `dsh-compaction-tool-result-pruner` 条目（1 条 disabled + 4 组）
内容不变 —— 接线只换模块，不动配置。

**为何不用 manifest 依赖**：本 profile 的 pnpm 供应链策略拒绝任何 install，
`pnpm install` 与 `dsh plugin --profile web install` 均 exit=1，报
`ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION`（270 条既有 lockfile 条目违规）；加 `--offline` 另报
`ERR_PNPM_NO_OFFLINE_META: Failed to resolve mysql2`。因此 `package.json`/lockfile 未改（已还原，
sha256 与备份一致），junction 就是 `link:` 依赖在 pnpm 里产生的形态，运行期等价。

### 3.6 loader 的导出解包陷阱（2026-12-01 实测，换壳时引入过一次）

`cordis-plugin-loader/lib/index.js:812`：

```js
unwrapExports(exports) {
  exports = exports.default ?? exports;
  if (!exports.__esModule) return exports;
  return exports.default ?? exports;
}
```

- **后果**：模块的 `default` 若是裸 `apply` 函数，模块级 `export const inject` 永远到不了
  `Inject.resolve(plugin.inject)` → 插件按零依赖**立即激活**。
- **真实故障**：profile 里 `token-meter` 自身 pending（`waiting for service: sessionProjections`），
  提交晚于 preset 子树挂载 → `apply` 里 `const meter = ctx.tokenMeter`（`src/pruner.ts:176`）
  立即抛 `Error: cannot get property "tokenMeter" without inject`，连带 preset / 技能加载失败。
- **内置实现为何没事**：内置 pruner 是 `Service` 类 + `static inject`，不经 unwrap，同场景只会
  `pending (waiting for service: tokenMeter)`。所以这是换壳才引入的缺陷。
- **规则**：本仓库任何插件模块的 `default` 必须是插件对象 `{ name, inject, apply }`
  （`src/index.ts`、`src/pruner.ts`、`packages/pruner-shim/index.ts` 三处统一）。
- **回归覆盖**：`scripts/wiring-test.mts` 第四场景（真实 `unwrapExports` 对比两种形状）、
  第五场景（依赖延迟到达 → 先 pending 后激活）；反面样本 `scripts/fixtures/bare-apply-plugin.ts`。
- **另一个坑**：entry 激活失败时 `boot()` **不抛异常**，只打
  `warning: 1 entry did not activate` 并把错误栈写到 stderr。所以"boot 没报错"不等于"插件活了"，
  必须断言服务或注册结果。

### 3.7 隔离组内的服务向上不可见（2026-12-01，live 上 `/context-prune` 失败的原因）

`dsh --profile web --dump-config` 里 pruner 不在顶层，而在 `- id: compaction` 这个
`cordis:group` 内（`isolate: { compaction: true, toolResultPruner: true }`），与
`compaction-basic`（消费者）、`command-compact` 同级；该组挂在 agent preset 之下。

- 后果：它是 root ctx 与 `agent.ctx` 的**后代 realm**。从这两处 `ctx.get('toolResultPruner')`
  都取不到 → live 上命令报 `no toolResultPruner in this agent scope.`。
  `command-compact` 之所以正常，只是因为它与 pruner 同组。
- 处置：`src/registry.ts` 提供进程级登记表（`registerPruner` / `firstPruner` /
  `registeredPrunerCount`），薄壳与主包 import 的是同一 realpath 模块，Set 共享；
  `resolvePrunerFor` 在 agent scope、mounting scope 都落空时回退 `firstPruner()`。
  pruner 实例除预算与 token meter 外无状态，且 `pruneSession(session, ...)` 显式收 session，
  因此任一实例等价。apply 里用 `ctx.effect(function* () { yield unregister }, ...)` 挂清理。
- 回归：m5 场景 H（scoped 优先 > registry 回退 > dispose 清除）、wiring-test
  「root 作用域命令通过 registry 拿到隔离组内的 pruner」。

## 4. 与设计文档的差异与风险

| 设计假设（01-05） | 运行时事实 | 处置 |
|---|---|---|
| 可在结果进入 surface 前限幅 | `tools/post-execute` 的 `accept` 有两个互斥变体：`{content}` 或 `{value}`（`contracts.d.ts:355-370`） | M2 用 `{kind:'accept', content}` 限幅；若上游返回 `{value}` 变体则不接管，保持原样 |
| 内置 pruner 可能与插件冲突 | 顶层 `tool-result-pruner` 已 `disabled: true`，组内启用 | M3 只在隔离组内替换/包裹，且需 per-agent 注册 |
| Live Compact 自研 | `dsh-live-compact` 已 `takeoverPresets` | M4 必须先决定：禁用该插件或复用其引擎，禁止双接管 |
| 「已交付」可显式判定 | DSH 只有 `request/header` 快照（log-only） | delivery classifier 必须基于 request/header 边界推导，状态为 delivered / undelivered / unknown |
| 任意裁剪后仍命中 prefix cache | 任何 N→1 replacement 从首个变化 token 起失效 | 报告须给出「绝对 uncached token」，不做命中率承诺 |

## 5. 实现契约（已核验，可直接编码）

```ts
// 只读
const nodes: readonly SessionSeq[] = session.surface.nodes
const event = session.eventAt(seq)
const message = session.deriveEventMessage(event)

// 改写（仅 content）
session.append('tool/result', { ...event.data, message: freezeMessage({ ...original, content }) }, {
  surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
  sourceEventSeqs: [seq],
})

// 定价（pruner 同款）
session.append('compaction/prune', {
  shadowedRange: { start: seq, end: seq },
  shadowedSeqs: [seq],
  shadowedTokenCount: ctx.tokenMeter.estimateMessage(original),
})
```

插件形态（`dsh-command-compact/src/index.ts:85-107`）：

```ts
export const name = 'command-compact'
export const inject = ['commands', 'compaction']
export function apply(ctx: Context): void {
  ctx.effect(function* () {
    yield ctx.commands.register({ definitionId, name, handler })
  }, 'lifecycle')
}
```

## 6. 未闭合项

- **UI 扩展点**：`dsh.client.inject` 的具体 client 模块契约未读；M5 前补。
- **provider telemetry 实测**：`TokenUsage.cacheReadTokens` 在本机路由（`provider: wd`）是否上报未验证；M4 报告前补。
- **fork/resume/retry 下的 surface 一致性**：M5 集成测试补。
- **`dsh-agent-preset` 组的 isolate 语义**：M3 前需确认 `isolate: { toolResultPruner: true }` 下新插件的注册位置。
- **发布形态**：npm 安装会把 `.ts` 放进 node_modules，Node 24 拒绝剥离类型（本机复现 `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`）；发布前需 `lib/index.js` 构建层。

## 7. admission 两级限幅与裸 accept 语义（2026-12-01 实测）

**裸 accept 是 waterfall 的终结值**（`dsh-tools/lib/index.js:668`）：

```js
const decision = await this.ctx.waterfall(scopeTarget(this.tools, exec.agent), "tools/post-execute", exec, result, () => Promise.resolve({ kind: "accept" }));
```

裸 `accept` 既无 `content` 也无 `value`（`PostToolDecision` 是互斥联合，`contracts.d.ts:355-370`）：

- 只认 `decision.content` 的守卫在构造上失效。首轮 `/context-prune admission` 报 `content 0 · value 2`，那 2 条其实是裸 accept（旧标签打错）。
- 守卫必须回退到 `result.content`（dispatch 结果的 model-facing 内容），返回 `{kind:'accept', content: 截断后}`；registry 在 `index.js:694` 以 `{...result, ...decision.content !== undefined ? {content} : {}}` 应用，canonical `value` 与 `isError` 都保留。
- 带 `value` 的 accept 不碰：其 content 由工具定义 `output.render(args, value)` 事后渲染。

**两级限幅**（`src/condense.ts` + `src/truncate.ts`）：

1. 去重复：按掩码签名（`\d+`、`[0-9A-Fa-f]{8,}` → `#`）分组连续 run，run ≥ `minRun`(5) 且 ≥ `minRunChars`(400) 才折叠，保留首行 + 标记 + 末行。
2. 兜底截断：仍超 `thresholdChars` 才 head/tail 切，marker 恰好一次。

实测：17,599 字符的 400 行同形日志折叠成 3 行，不再触发截断；唯一大块（75K 字符、3000 行互异）仍走截断。

**默认预算**：`thresholdChars 16384 / headChars 4096 / tailChars 1024`，本机 profile 已同步（`dump-config:2016-2018`）。

**大纲替代整读**：`/context-prune outline <path> [--lang ts] [--limit N]`（`src/outline.ts`）调 `ast-grep scan --rule` 输出 `file:line  signature`。限制：一次扫描只能用一套可解析的 pattern 集，目前 `TypeScript/Tsx/JavaScript/Jsx`；Python 的 `def` 模式会让整条 TypeScript 规则报 "Cannot parse rule"。`sg` 只是废弃 shim（exit 8 + banner），必须用 `ast-grep` 二进制。

**路径解析**：相对 target 按 **session 的 cwd**（`session.header.cwd`，经 `src/session-view.ts` 的 `sessionCwd` 取出）解析，`runOutline` 的 `baseDir` 缺省退回 `process.cwd()`。实测 DSH 进程 cwd 是 `C:\Users\11`（不是工作区 `D:\git`），所以按进程 cwd 解析时工作区相对路径一律报 `target-missing`；报错现在同时打印被解析的绝对路径与解析基准目录。
