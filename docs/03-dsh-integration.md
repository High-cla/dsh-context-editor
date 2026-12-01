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
      package.json
      cordis.patch.yml
      index.js
      src/
        admission-guard.js
        guarded-pruner.js
        delivery.js
        candidate-planner.js
        truncate.js
        token-meter.js
        compact-coordinator.js
        manual-prune.js
        audit-store.js
        config.js
        ui/
      test/
        unit/
        integration/
        fixtures/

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

### Admission guard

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

### Guarded service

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

概念配置（实际字段必须同步实现 Config schema）：

    mode: balanced
    admission:
      enabled: false # save-token is the owner in the audited co-install profile
      defaultThresholdChars: 8192
      headChars: 4096
      tailChars: 1024
      preserveErrors: true
      preserveStructuredBlocks: true
    delivery:
      unknownMeansDelivered: true
    compactionOwner: external # exactly one of billion-context or dsh-live-compact; no local M4 engine
    manual:
      enabled: true
      requirePreview: true
      allowHistoricalRewrite: false
    tokenMeter:
      providerUsageFirst: true
      estimator: model-tokenizer
    audit:
      enabled: true
      storeContent: false
      retentionDays: 90

M2 仅在 save-token 缺席且用户显式选择 Context Editor 为唯一 admission writer 时设为 true。Cache-safe mode 下 allowHistoricalRewrite 必须强制 false；Billion Context active 且 range mapping 未验证时，即使 Force 也不得写。

## UI 与命令

初期优先使用 DSH 已公开的工具、slash command 或插件 UI 扩展点，不假设 Web UI 有与 OpenCode 相同的可注入面板。UI 扩展能力需从目标版本 host plugin metadata 和官方示例确认。

建议先交付 /context（只读统计与候选预览）、/context prune（预览并提交用户选择）、/context compact（安全旧区间 live compact）、/context audit（最近操作与 token 变化）。若目标 DSH 没有稳定 UI API，返回结构化 Markdown，不注入私有前端框架。

## 配置生效和回滚

普通 Config 通过 profile patch；volatile Config 使用 DSH Settings API；bundle 列表使用 dsh plugin --profile <name> add/remove。安装/更新前备份 profile package.json、cordis.patch.yml。回滚恢复内置 pruner row 和原 bundle 列表，不只是删除 package。

## 与外部插件共装（必读）

- 安装 `dsh-plugin-save-token` 时将 `admission.enabled: false`；本插件 M2 只作为缺少专用准入压缩器时的 opt-in fallback。
- `dsh-live-compact` 已提供 compaction/pruner 能力时，不安装本项目 `dsh-context-editor/pruner` shim，不与其争用 `toolResultPruner`。
- Billion Context active 时，禁止用本地 surface token 估算冒充 provider 输入量；provider 指标从其 ACP/status 读取。缺少 provider↔surface 映射时禁用 M5 写操作及 `--force`。
- IoT owns thinking rewrite；本项目不重新处理 reasoning block。
- 不以 package 安装、bundle row 或 marker 字符串作为运行中 owner 的充分证据。
