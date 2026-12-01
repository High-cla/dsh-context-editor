# DSH Context Editor

面向 DeepSeek Harness（DSH）的单一 Session 请求侧上下文截断插件。

当前版本：`0.3.0-rc.2`（package 仍为 private）。当前能力与运行边界以本文、[实施现状与测试](docs/05-implementation-and-tests.md)、[手动截断语义](docs/09-manual-prune-button.md) 和 [发布验收](docs/11-release-acceptance.md) 为准；未来分阶段工作见[后续开发路线图](docs/12-follow-up-development-roadmap.md)。

## 当前能力

在已完成的 Assistant 消息操作区提供一个“从此处截断后续上下文”按钮。用户点击时，插件记录该消息之后**当时已存在**的模型可见消息 ID 集合；之后每次请求都过滤掉这些 ID。点击之后用户新发的消息不会被过滤。

Cut point 按 Session ID 持久化在 `$DSH_HOME/context-editor/cuts.json`，并在 `agent/pre-step` 时恢复。清除可使用 `/context-prune clear`。

## 配置

插件导出运行时 schema（`@deepseek-ai/schemastery`），DSH 加载器据此校验并填默认值：

| 字段 | 默认 | 含义 |
| --- | --- | --- |
| `cutFile` | `''` → `$DSH_HOME/context-editor/cuts.json` | cut point 状态文件 |
| `cache.prices.inputPerMTok` / `cacheReadPerMTok` / `cacheWritePerMTok` | 未设 | 回执里的成本估算（USD / 百万 token）；不配就是 `not priced` |
| `cache.cacheTtlMs` | 未设 | 前缀缓存有效期，用于估算冷/热 |

开发用本地装载需要一次 `npm run link:host`：插件经 profile junction 加载时 Node 解析到本仓库 realpath，宿主提供的 `@deepseek-ai/schemastery` 必须能在本仓库 `node_modules` 解析到（`node_modules/` 不入库）。

## 语义边界

- 当前 Session 原地生效；不 fork、不创建 child Session、不导航。
- 不改写 Session append-only 日志，不删除 GUI 历史转录。
- 不回滚工具副作用、文件变更、request header/config、inbox 或第三方插件状态。
- 消息过滤依赖目标 DSH 版本的 `Session.deriveMessages()` 请求构建路径；升级 DSH 后必须重新运行兼容性测试与隔离 canary。
- 缓存成本目前是基于字符/4 的 token 估算与用户提供价格表的估价，不是 provider 实测 usage，也没有独立 cache scheduler / reconciliation 服务。

## 外部插件职责

| 组件 | 职责边界 |
| --- | --- |
| save-token | 工具结果入口压缩、去重与可逆存储；本插件不注册 admission hook |
| IoT | thinking block 改写；本插件不二次处理 reasoning |
| Billion Context | provider-side 历史折叠；本插件只读探测状态并在回执中说明，不写它的 ledger |
| spine / Live Compact | 历史 compact card/checkpoint 属于外部组件；本插件不写或修改它们 |

## 验证

`node scripts/check-all.mts` 执行 9 套自动检查：cut filter、cut store、command、idle gate、V4 format invariants、wiring、Bili probe、cache cost model、release acceptance。

旧版本日志写入实现可能留下两类历史损坏。仅对确认受影响的日志，才使用以下工具；默认 dry-run，`--apply` 会修改日志并保留备份：

```bash
node scripts/session-audit.mts [sessions-root]
node scripts/session-log-repair.mts <session.v4.jsonl.zstd> [--apply]
```

## 文档

- [实施现状与测试](docs/05-implementation-and-tests.md)
- [手动截断语义与 V4 格式限制](docs/09-manual-prune-button.md)
- [发布与运行验收](docs/11-release-acceptance.md)
- [后续开发路线图（计划，尚未实施）](docs/12-follow-up-development-roadmap.md)
