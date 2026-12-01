# 03. DSH 插件集成与配置

## 版本证据边界

DSH customize-dsh 资料记录的上游快照为 0.2.2-rc.2（2026-11-13 核验），属于预发布版本；不能据此断言用户环境就是该版本。

实现前收集：

    dsh --version
    node --version
    dsh --profile <profile> --dump-config
    dsh --profile <profile> plugin list

并核对官方 config-catalog、publish plugin guide、compaction/session subsystem 文档及实际安装包源码。不能仅凭 semver 或版本号推断 hook/service 存在。

## 推荐包形态

    dsh-context-editor/
      package.json          exports: "." / "./client"; dsh.bundle.patch; dsh.client.inject
      cordis.patch.yml      insert: id context-editor → dsh-context-editor（仅 manual.contextAuthority）
      src/
        index.ts            name / inject(['commands']) / apply / default
        turn-cut-command.ts 唯一命令 /context-prune truncate-message <assistantMessageId>
        turn-cut-gate.ts    原子 idle gate
        truncate-session.ts 边界、lineage、限界、替换、回执
        surface.ts          最小 surface 抽象
        write-guard.ts      外部 owner fail-closed 闸门
        client/index.js     assistant-actions slot 按钮
      scripts/              check-all + 4 套检查

最小 package manifest 概念：

    {
      "name": "dsh-context-editor",
      "version": "0.1.0",
      "type": "module",
      "main": "index.js",
      "files": ["index.js", "src", "cordis.patch.yml"],
      "engines": { "dsh": "目标版本范围" },
      "dsh": { "bundle": { "patch": "./cordis.patch.yml" } }
    }

Function plugin 的 Loader exports 按官方规范导出 name、inject（需要依赖时）、Config（interface/schema）和 apply。不要自行增加未经确认的生命周期导出。

## Cordis seams

### Admission guard（P1 已删除）

> 本节保留为历史记录。P1 起本插件不再注册 `tools/post-execute`；工具结果入口压缩由 dsh-plugin-save-token 唯一负责。

使用 agent scope 的 tools/post-execute waterfall。先 await next()；尊重前序 block/accept；只修改 waterfall 明确允许修改的 value/content 字段；不直接修改 exec 对象，不 append session event；异常时返回原决策；子派发工具行为需核对 includeNested 与真实 event shape。

概念伪代码（字段与签名必须以当前 DSH 类型为准）：

    ctx.on("tools/post-execute", async (exec, result, next) => {
      const decision = await next()
      if (decision.kind !== "accept") return decision
      if (decision.value) return decision
      if (isErrorResult(result)) return decision
      const replacement = truncateByToolPolicy(exec, result)
      return replacement ? { ...decision, value: replacement } : decision
    })

### Guarded service（P1 已删除）

> 本节保留为历史记录。P1 起 `src/pruner.ts`、`src/registry.ts` 与 `./pruner` 子路径导出、`packages/pruner-shim` 全部删除；`toolResultPruner` 的 owner 唯一性由 [08-plugin-coordination.md](08-plugin-coordination.md) 记录，本插件不再争用该服务。

dsh-compaction-basic 从 toolResultPruner 读取服务。官方 cache-safe-tool-result 参考实现采用同 scope service replacement：

1. dump-config 找到内置 pruner row 的实际 id/name/scope。
2. 在用户拥有的 profile cordis.patch.yml 禁用原 row。
3. 插入自定义 plugin row，提供兼容 toolResultPruner service。
4. 确认服务与消费者在相同 Cordis scope 可见。
5. 验证重复 provide 会按预期 fail loud。

不要假设 isolate scope 能访问父级 service；不要通过改写 node_modules 替换官方实现。

### Compaction coordinator（仅观测/委托，不自研引擎）

本项目不注册第二个 `CompactionEngine`，不复制 Live Compact 的轮后切片器，也不复制 Billion Context 的层级摘要/decompress 管线。一个 profile 只能有一个自动历史压缩 owner：Billion Context active 时由它负责 provider-side 长历史折叠；否则可由 dsh-live-compact 负责回合结束的本地 compact。

若本项目未来需要发起 DSH 原生 `compactRegion`，必须先验证 session inactive、工具组平衡、checkpoint source/id、AbortSignal 和事务契约，并确认没有外部 owner 管理同一范围。纯 deterministic manual prune 不应为了复用 compactRegion 而生成无意义模型摘要。联合规则见 [08-plugin-coordination.md](08-plugin-coordination.md)。

### Manual surface editor

手动裁剪应调用当前 DSH session 支持的 append/replacement API。事件日志是 append-only；不要物理删除旧事件。surface event type、surfaceOp、sourceEventSeqs 必须通过目标版本类型和 API 校验。

## Profile wiring

Bundle 基础形态：package.json 声明 dsh.bundle.patch；cordis.patch.yml 用 bundle package name 引用入口；profile 的 dsh.profile.bundles 管理安装依赖；用户层 patch 在 bundle layers 后应用，可用于受控替换内置 pruner row。

安装示例：

    dsh plugin --profile web add dsh-context-editor
    dsh --profile web --dump-config

仅安装 bundle 不等于完成 service row 替换。必须验证 dump-config 中原内置 row 已禁用、自定义 row 已注册且 scope 正确。

## 配置建议

以下是当前 `src/index.ts` 入口实际接受的配置字段，不包含尚未实现的规划项：

```yaml
manual:
  contextAuthority: unknown # unknown | billion-context | dsh-surface
```

P1 之后 `admission`、`provider` 两个配置组已从 Config 与 patch 中删除。

`manual.contextAuthority` 只接受 `unknown`、`billion-context`、`dsh-surface`。默认 `unknown` 时一律拒绝写入；只有运维人员确认 Billion Context 对当前 profile/session 未接管 provider context 后，才可显式设置 `dsh-surface`。该声明只是门禁的一部分：运行时正证据（idle、lineage、边界可分割）仍优先，且没有 `--force` 绕过路径。

## UI 与命令

唯一入口是 `/context-prune truncate-message <assistantMessageId>`。Web Client half 在 `conversation.chat.assistant-actions` slot 注册剪刀按钮；在 DSH 0.2.2-rc.5 的已完成回合尾部，该 slot 位于原生 Branch 操作前，与 Branch 按钮同组。点击即选择一个边界，通过 Remote Commands 直接提交上述命令——没有 preview/apply 两段式，没有二次确认，也没有 `--force`。具体交互与验证边界见 [09-manual-prune-button.md](09-manual-prune-button.md)。

Client 使用 DSH 的 Client Module Loader 与公开 Slot/Remote API；不进行 DOM 注入，不直接写 Session event，也不复制 planner/pruner。若目标运行时没有该 slot 或 Remote Commands capability，Client action 无法正常工作，应在对应 DSH 版本重新验证，而不能退回私有 DOM hack。

## 配置生效和回滚

普通 Config 通过 profile patch；volatile Config 使用 DSH Settings API；bundle 列表使用 dsh plugin --profile <name> add/remove。安装/更新前备份 profile package.json、cordis.patch.yml。回滚恢复内置 pruner row 和原 bundle 列表，不只是删除 package。

## 与外部插件共装（必读）

- 工具结果入口压缩归 `dsh-plugin-save-token`；本插件不注册 `tools/post-execute`，没有 admission 配置项。
- `toolResultPruner` 归 `dsh-live-compact`（或宿主内置实现）；本项目已删除 pruner 实现、`./pruner` 子路径导出与 `packages/pruner-shim`，不再争用该服务。
- Billion Context active 时，禁止用本地 surface token 估算冒充 provider 输入量；provider 指标从其 ACP/status 读取。缺少 provider↔surface 映射时禁用 M5 写操作及 `--force`。
- IoT owns thinking rewrite；本项目不重新处理 reasoning block。
- 不以 package 安装、bundle row 或 marker 字符串作为运行中 owner 的充分证据。
