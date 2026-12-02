# DSH Context Editor

面向 DeepSeek Harness（DSH）的单一 Session 请求侧上下文截断插件。

当前版本：`0.3.0-rc.3`（package 仍为 private）。当前能力与运行边界以本文、[实施现状与测试](docs/05-implementation-and-tests.md)、[手动截断语义](docs/09-manual-prune-button.md) 和 [发布验收](docs/11-release-acceptance.md) 为准。

## 当前能力

在已完成的 Assistant 消息操作区提供一个「从此处截断后续上下文」按钮。用户点击时，插件记录该消息之后**当时已存在**的模型可见消息 ID 集合；之后每次请求都过滤掉这些 ID。点击之后用户新发的消息不会被过滤。

Cut point 按 Session ID 持久化在 `$DSH_HOME/context-editor/cuts.json`，并在 `agent/pre-step` 时恢复；插件卸载或 HMR 重载时 `disposeAll()` 撤掉自己装过的全部请求过滤器。

## 命令

| 命令 | 用途 |
| --- | --- |
| `/context-prune truncate-message <assistantMessageId>` | 记 cut point 并安装请求过滤器（过 idle gate） |
| `/context-prune clear` | 撤过滤器并删除本 Session 的 cut point |
| `/context-prune status` | 只读诊断：过滤器状态、文件状态、内存与磁盘是否一致、最近一次恢复失败 |

## 配置

插件导出运行时 schema（`@deepseek-ai/schemastery`），DSH 加载器据此校验并填默认值：

| 字段 | 默认 | 含义 |
| --- | --- | --- |
| `cutFile` | `''` → `$DSH_HOME/context-editor/cuts.json` | cut point 状态文件 |
| `cache.prices.inputPerMTok` / `cacheReadPerMTok` / `cacheWritePerMTok` | 未设 | 回执里的成本估算（USD / 百万 token）；不配就是 `not priced` |

`cache.cacheTtlMs` 已在 0.3.0-rc.3 删除：没有代码消费它，保留等于宣称未实现的能力。

开发用本地装载需要一次 `npm run link:host`：插件经 profile junction 加载时 Node 解析到本仓库 realpath，宿主提供的 `@deepseek-ai/schemastery` 必须能在本仓库 `node_modules` 解析到（`node_modules/` 不入库）。

## 装进 profile（Web 插件页可开关）

要让本插件出现在 Web 侧边栏「插件」页的已安装列表里，它必须是 profile bundle，而不只是 `cordis.patch.yml` 里的一条裸 insert：该列表来自 `pluginManager.listBundles`，只枚举 profile 依赖、`dsh.profile.bundles` 选中项与安装目录自带的 bundle（`dsh-plugin-manager/lib/index.js:2206-2264`）。

```bash
node scripts/install-profile-bundle.mts            # dry run：只打印计划
node scripts/install-profile-bundle.mts --apply    # 写 profile 文件
```

脚本幂等、默认不写盘，改三处：`package.json` 加 `"dsh-context-editor": "link:<本仓库>"` 并追加进 `dsh.profile.bundles`；`cordis.patch.yml` 删掉同名裸 insert（bundle 自带 patch 已经 insert 同一个 `id: context-editor`）；`pnpm-lock.yaml` 补 `link:` 条目。写入前把三个文件备份到 `$DSH_HOME/backup-<日期>-install-bundle/`。选项：`--profile <名字>`（默认 `web`）、`--home <DSH 目录>`、`--target <包目录>`。

装好后是两层开关：bundle 开关改 `dsh.profile.bundles`（关 = 从列表移除但保留依赖，开 = 追加回末尾，可能改变配置优先级）；条目开关改 profile `cordis.patch.yml` 里的 `disabled`。改完刷新 GUI；行不出现就重启 `dsh web --profile web`（bundle 选择在组合时生效）。
## 语义边界

- 当前 Session 原地生效；不 fork、不创建 child Session、不导航。
- 不改写 Session append-only 日志，不删除 GUI 历史转录。
- 不回滚工具副作用、文件变更、request header/config、inbox 或第三方插件状态。
- 状态文件损坏、版本未知或不可读时**拒绝写入**并明确报出状态，不会把损坏文件当成空状态覆盖。
- 消息过滤依赖目标 DSH 版本的 `Session.deriveMessages()` 请求构建路径；升级 DSH 后必须重新运行兼容性测试与隔离 canary（`release-acceptance` 的 `request seam` 行会在该缝消失时 FAIL）。
- token 与成本都是**估算**：profile 提供宿主 `tokenMeter` 时逐条调用 `estimateMessage()`，否则退回 `characters/4`，回执标注来源；不使用 `TokenMeter.measure(session)`（它量的是 Session 的 durable surface，不是被过滤后的请求）。没有 provider 实测 usage，也没有独立 cache scheduler / reconciliation 服务。

## 外部插件职责

| 组件 | 职责边界 |
| --- | --- |
| save-token | 工具结果入口压缩、去重与可逆存储；本插件不注册 admission hook |
| IoT | thinking block 改写；本插件不二次处理 reasoning |
| Billion Context | provider-side 历史折叠；本插件只读探测状态并在回执中说明，不写它的 ledger |
| spine / Live Compact | 历史 compact card/checkpoint 属于外部组件；本插件不写或修改它们 |

## 验证

`node scripts/check-all.mts` 执行 16 套自动检查：cut filter、filter registry、cut point、receipt、cut store、command、status、真实 Session 请求路径、idle gate、V4 format invariants、wiring、Bili probe、token estimate、cache cost model、release acceptance、profile bundle 安装。测试清单和覆盖范围见 [实施现状与测试](docs/05-implementation-and-tests.md)。`node scripts/release-acceptance.mts` 单独给出只读的发布矩阵（PASS/FAIL/MANUAL/INFO）。

旧版本日志写入实现可能留下两类历史损坏。仅对确认受影响的日志，才使用以下工具；默认 dry-run，`--apply` 会修改日志并保留备份：

```bash
node scripts/session-audit.mts [sessions-root]
node scripts/session-log-repair.mts <session.v4.jsonl.zstd> [--apply]
```

## 文档

- [实施现状与测试](docs/05-implementation-and-tests.md)
- [手动截断语义与 V4 格式限制](docs/09-manual-prune-button.md)
- [发布与运行验收](docs/11-release-acceptance.md)
