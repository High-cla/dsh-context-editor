# 08. 外部插件协同与能力归属

> **2026-12-01 追记（bili native 取证）**：`billion-context 0.1.218` 的 native 模式不止写 session 事件——它用 `installNativeFetchIntercept` 拦 provider wire，`rebuildMessages` 剔除 covered 区间、注入 summary 锚、剥掉自家载体，因此 **provider 历史 = bili 投影 ≠ DSH surface**；外部状态按 `x-bili-plugin-conversation`（= session id）索引，落 `~/.local/state/billion-context/` 与 `~/.local/share/billion-context/sessions/index.db`。但它对「客户端改写历史」有正式接受路径（`detectUnannouncedHistoryRewrite` → `markCompactionBoundary` → `resetSessionCompression` / `reserveRefsThrough` / `pruneRefsToLiveIds`，`client-side deletion/truncation` 标 benign，pf 失配用 `400 pf_delta_reanchor` 自愈）；唯一复活口子是 surface 变 0 条时的 `recoverEvictedView`。本插件写入门据此分两类：proxy/attach/rewrite 永远拒绝，native 与 bili 工具证据在 `manual.contextAuthority: dsh-surface` 下放行，写入端保证截断后 ≥1 条模型可见消息。

> 状态：2026-12-01 代码/文档审查结论。DSH 运行时事实以 `docs/06-runtime-recon.md` 的 0.2.2-rc.5 本机证据为准；第三方插件行为以各自仓库当前 README / CHANGELOG 为准。安装了包不等于它正在接管当前会话。

## 1. 产品定位：协调层，不是第二套压缩引擎

`dsh-context-editor` 负责：
- 读取 DSH session surface，并明确区分宿主本地历史与 provider 实际请求上下文；
- 展示策略归属、处理状态、token/缓存证据和冲突诊断；
- 在没有专用插件承担某个 seam 时，提供显式 opt-in 的准入限幅；
- 在宿主视图与 provider 视图一致、且没有外部压缩锁定时，提供用户显式的预览/裁剪；
- 对其他插件拥有的内容保持只读，不重写它们的 marker、checkpoint、spill locator 或归档。

它不再把 Live Compact、长期层级压缩、结构化 tool-output compressor 或 thinking rewriter 作为本项目要另写一份的能力。

## 2. 能力归属矩阵

| 阶段 / 对象 | 主责组件 | 自动性 | Context Editor 的职责 |
|---|---|---|---|
| 工具结果首次进入 surface 前 | `dsh-plugin-save-token` | 工具结果自动经过压缩/去重策略；符合门槛才改写 | 观测，不再二次压缩。仅在 save-token 未安装/未启用时，才启用本项目 M2 作为简化 fallback |
| 工具结果进入历史后的旧结果处理 | 当前 profile 的唯一 `toolResultPruner` 所有者（例如 dsh-live-compact 或 cache-safe pruner） | 由该所有者按其阈值/阶段触发 | 不并列注册第二个同名 service；不安装本项目 pruner shim 与现有所有者争抢 |
| 长会话的分层折叠与按需恢复 | `billion-context` | DSH 原生插件/代理模式下，由模型调用上下文管理工具，代理侧执行 compress/decompress | 不实现第二套分层摘要；显示 provider-side 指标/来源，并保护其折叠区间和工具 |
| 回合结束的本地增量 compact | `dsh-live-compact`（仅在 Billion Context 不拥有该泳道时） | 每轮结束自动检查候选；超过门槛才切片 | 不接管 `ctx.compaction`；不复制其切点、备份、shadow、checkpoint 及失败恢复逻辑 |
| thinking block | `dsh-plugin-iot-thinking` | 启用后在 `llm/stream` 的 block-end 按档位改写 | 不二次摘要/删除 reasoning；保留其生成后的结果和原生 block 语义 |
| 用户显式历史编辑 | `dsh-context-editor` | **非自动**，必须 preview + apply | 只允许操作 DSH 自己拥有且能证明 provider 对齐的范围；否则拒绝写入 |

## 3. 与四个指定项目的协同契约

### 3.1 billion-context：provider-side 长会话压缩所有者

`billion-context` 的 DSH 插件模式通过模型侧 context-management tools 和代理执行分层 compress/decompress；压缩范围保留在其自己的状态/历史机制中，不等同于 DSH 本地 session surface 的原地改写。

重要后果：
- DSH 本地 transcript 可能仍保留未折叠历史；本地 `session.surface` 的 token 估算不能冒充下一次 provider request 的真实输入量。
- 开启 Billion Context 时，Context Inspector 必须分开显示 `DSH surface estimate` 与 `provider effective context`。后者优先读取 Billion Context 的 `/acp` 或 `GET /__bili/plugin/status`（并标注 `contextTokensSource`）；无法读取时显示 unknown，不用本地值填补。
- Billion Context 管理的 folded range、compress/decompress 工具及其 marker 对本项目是只读边界。本项目的 surface replacement 不能假定会同步修改 Billion 的 provider-side session。
- **已实现（2026-12-01，M7）：** `/context-prune provider` 打印 provider 侧读数，preview 头部固定多一行 `provider: …`，与 `surface: …` 分开。端点发现顺序：插件配置 `provider.statusUrls` → `BILLION_CONTEXT_STATUS_URL` → `BILLION_CONTEXT_PROXY` + `/__bili/status` → 默认 `127.0.0.1:8787` / `:8788`。任一环节失败、非 200、JSON 不可读、或 200 但没有数值字段，都判 `unknown` 并列出探测过的端点；**没有可靠数据时绝不回落到本地 surface 估算**（`src/provider-status.ts`，`scripts/m7-provider-status-test.mts`）。本机实测：两个端点分别 `fetch failed` / `HTTP 404` → `provider: unknown`。
- **Billion Context active 时，当前 M5 `--force` 不可作为绕过保护的通用开关。** 未具备 provider range ↔ DSH surface 的可验证映射前，手动写入必须拒绝。该规则现在在 `src/write-guard.ts` / `src/prune-command.ts` 中以 fail-closed guard 实施。

本项目不实现 M4 自己的层级摘要、解压工具、代理或模型决策提示。

### 3.2 dsh-live-compact：回合结束本地 compact 的可选所有者

其独立能力包括本地回合结束扫描、增量切片、checkpoint/spine、shadow 原文备份与失败时保留原段。它不是本项目应重写的模块。

所有权规则：
- 没有 Billion Context active 时，可以让 dsh-live-compact 单独接管回合结束 compact。
- Billion Context active 时，必须确认 Live Compact 已进入 stand-down 兼容路径；不能让两个引擎同时改写同一会话。
- Live Compact README 当前将 1.1.14 作为默认安装版本；1.1.15 是显式安装的兼容版本，增加 `SPINE_STAND_DOWN=1` 下由 Billion 负责新压缩、Live Compact 只读恢复旧卡片的路径。只有确实需要旧卡片恢复时才评估 1.1.15；不要因版本号更新就默认升级。
- 运行状态须用 `dsh-live-compact status` / 日志确认；`package.json` 中存在依赖或 `takeoverPresets` 配置本身，不足以证明当前会话的唯一 active owner。

**M3 冲突：** Live Compact 可能在隔离 agent scope 中提供 `toolResultPruner`。本项目的 `packages/pruner-shim` 若在相同 consumer scope 提供同名 service，会成为另一个 provider。联合 profile 不应启用该 shim；除非运行时审计证明没有外部 provider，且明确选择 Context Editor 作为唯一 pruner owner。

### 3.2.1 P2 组合矩阵（2026-12-01 实测口径）

| profile 组合 | 探测结果 | 写入裁决 | 覆盖测试 |
|---|---|---|---|
| 无 bili（无状态目录） | `mode: absent` | 允许（有 attestation 或无 bili 证据） | `scripts/p2-adapters-test.mts` 第 3 例 |
| bili native + 本 Session 有 generation | `mode: native` | 仅 `dsh-surface` 放行；回执记录 generation | 第 2 例 / `scripts/p4-audit-test.mts` 第 4 例 |
| bili proxy / attach / provider rewrite | `mode: proxy` | 永远拒绝（attestation 也不放行） | 第 1 例 |
| bili 状态不可读 | `mode: unknown` | 永远拒绝 | 第 4 例 |
| save-token 活跃（历史里有 marker） | 不影响探测 | 允许（只读识别，不重复压缩） | `scripts/p4-audit-test.mts` 第 7 例 |
| IoT 活跃（thinking 已改写） | 不影响探测 | 允许（本插件不动 reasoning） | 同上（thinking 不参与 writer 路径） |
| spine 有 checkpoint | 只读识别 | checkpoint 晚于边界 / 边界落在 span 内 / 未结束 → 拒绝 | `scripts/p2-adapters-test.mts` 第 6–9 例 |

## 3.3 dsh-plugin-save-token：工具结果准入阶段的主责

`dsh-plugin-save-token` 已覆盖本项目 M2 想解决的大部分场景：
- 在 `tools/post-execute` 准入阶段处理工具输出；
- 优先使用结构感知、可逆压缩（包括 TOON-style 无损编码），而不是单纯 head/tail 截断；
- 通过 DSH `spillStore` 保存原文，并提供 `save_token_expand` / locator；
- 对短时间重复输出做 dedupe，并提供 token/缓存统计面板；
- 可选 compaction assist 默认关闭。

所以本项目 M2 必须是**后备能力而非并行压缩器**：
- profile 已启用 save-token：设置 `context-editor.admission.enabled: false`；
- 只有 save-token 缺席/停用且用户显式选择 Context Editor owner 时，才设为 `true`；
- 不按 marker 文本猜测插件是否活跃，不自动与另一个 waterfall listener 争夺写入顺序；
- 本项目手动裁剪遇到 `[save-token #…]` marker、`save_token_expand` 返回或 spill locator 时必须跳过，除非通过 save-token 正式 API 验证了可恢复性；
- planner 与 pruner 双层排除 `save_token_expand` 和 spill marker，即使用户输入具体 seq 或使用 `--force` 也不改写；
- **已实现（2026-12-01）：** M2 准入门同样识别外部 pointer（`src/external.ts`：`[save-token #…]`、`save_token_expand`、`[±N chars]`、`[live-compact …]`），命中即整条结果原样放行，`/context-prune admission` 记 `left alone (other plugin owns the payload): N`；非 text 块（thinking/image）不参与折叠也不被改写；
- **已实现（2026-12-01）：** M3 挂载单所有者守卫（`mountPruner`）——scope 内已有 `toolResultPruner` provider 时 stand-down，探测失败时 fail-closed，避免与 Live Compact 撞同一 isolate key；
- 不实现第二套 spill store、expand 工具、TOON 编码、结构压缩和 dedupe。

### 3.4 IoT Items of Thoughts：thinking block 的唯一改写者

当前 DSH 形态是 `dsh-plugin-iot-thinking`：在 `llm/stream` 的 thinking `block-end` 改写 thinking block，正文、工具调用、usage 和 finish 原样透传；失败或不满足策略时回退原文。其目标不是一般 transcript compaction。

协同规则：
- Context Editor 不读取 thinking 原文来生成第二份摘要，不将 reasoning 默认归类为可丢弃噪声；
- Inspector 可以展示 block 类型、长度和 IoT 状态/账本引用，但不得再次写入该 block；
- 不将 IoT 的 `thinking-rewritten` 事件当作压缩节省量；应以其 `block-replaced` 账本事件为准；
- 当前 M0 的 web profile 依赖清单未记录 IoT 已安装，需单独确认是否启用；不能把参考项目状态当作运行状态。

本项目不实现 thinking block 改写、档位 prompt、额外模型调用或 IoT 的事件账本。

## 4. 当前 M0 profile 的实测事实与未闭合项

`docs/06-runtime-recon.md` 记录的环境是 DSH 0.2.2-rc.5 / Node 24.15.0；当时 profile 依赖包括：
- `dsh-live-compact@1.1.14`
- `billion-context@0.1.218`
- `dsh-plugin-save-token@2.4.1`

同一份 profile dump 显示 preset 内存在隔离的 `compaction` / `toolResultPruner` 服务组，并记录 Live Compact 的 `takeoverPresets: true`。这说明有明确的接管冲突面，但不单凭安装清单推断 Billion Context 代理正在处理每一次 provider request。IoT 未出现在该清单中。

上线前必须逐 profile 验证：
1. Billion Context native plugin 是否 active，provider request 是否真的经过代理；读取 `/acp` 或 plugin status。
2. Live Compact 是否 owner、stand down 或只读 restore；读取 `dsh-live-compact status` 和运行日志。
3. `toolResultPruner` 在实际 agent scope 中只有一个 provider。
4. save-token 是否 active；确认 M2 关闭，并用 `/context-prune admission` 与 save-token 自身 dashboard 分开计量。
5. 若 IoT 已启用，确认每块 thinking 只发生一次 rewrite，且失败回退原文。

## 5. 推荐联合配置

当前记录的 profile 已安装 save-token，因此首要配置是：

```yaml
- id: context-editor
  config:
    admission:
      enabled: false # save-token owns tool-result admission
```

其余决策：
- 不安装/启用 `dsh-context-editor/pruner` shim，除非明确选择它作为唯一 `toolResultPruner` provider。
  已实现硬门槛（`src/pruner.ts` `mountPruner`）：无 `enabled: true` 直接 stand-down（reason 含 `explicit opt-in`），
  即使 junction 让内置包名解析到本项目也不接管；有 owner 或 ownership 不可验证时同样不注册。
- 选择且只选择一个回合结束/长历史 compaction owner：Billion Context 或 Live Compact。若二者协同，按 Live Compact 版本说明启用 stand-down / legacy read-only restore，不让两边同时提交新 compact。
- Billion Context active 时，provider-side 统计以其 status/ACP 为准；M5 写操作 fail closed，直到能映射 provider ranges。
- IoT thinking rewrite 保持独立；Context Editor 不处理 reasoning。
- 本项目 M4 与 M6 暂不自研；未来只能做外部 status/preview/recovery adapter，不复制摘要引擎。

## 6. 联合验收

- 大型 JSON/table/read/build 输出：save-token 进行一次准入改写；Context Editor Admission Guard 计数不增长；展开 marker 后原文可恢复。
- 同一工具重复输出：只由 save-token 负责 dedupe；不得再出现 Context Editor 截断 marker。
- 回合结束：验证只有一个 compaction owner 提交 replacement/checkpoint；若 Billion active，Live Compact 不写新切片。
- Provider accounting：Billion active 时对比 `/acp` / status 与 DSH surface estimate，两个指标不得混标。
- Thinking：IoT active 时对照 `block-replaced` / `block-kept` 账本；Context Editor 不增加二次 rewrite。
- Manual prune：对 save-token marker、Billion fold range、Live Compact checkpoint/shadow card、IoT reasoning 和 delivered prefix 一律执行保护测试；provider ↔ surface 映射不明时拒绝提交。

## 7. 证据来源

- [billion-context](https://github.com/ranxianglei/billion-context) — [DSH client guide](https://github.com/ranxianglei/billion-context/blob/master/docs/clients.zh-CN.md)
- [dsh-live-compact](https://github.com/Tranquillitatis-Lab/dsh-live-compact) — [README](https://github.com/Tranquillitatis-Lab/dsh-live-compact/blob/main/README.md) / [CHANGELOG](https://github.com/Tranquillitatis-Lab/dsh-live-compact/blob/main/CHANGELOG.md)
- [dsh-plugin-save-token](https://github.com/vibe-any/dsh-plugin-save-token) — [README](https://github.com/vibe-any/dsh-plugin-save-token/blob/main/README.md)
- [IoT-items-of-thoughts](https://github.com/Roninton/IoT-items-of-thoughts) — [DSH plugin README](https://github.com/Roninton/IoT-items-of-thoughts/blob/main/dsh-plugin-iot-thinking/README.md)


## 8. M5 写权限闸门（已实现）

`manual.contextAuthority` 的值为 `unknown`（默认）、`billion-context` 或 `dsh-surface`：
- `unknown`：拒绝所有 M5 写入；预览仍可用。
- `billion-context`：拒绝所有 M5 写入，直到未来实现并验证 provider range ↔ DSH surface 双向映射。
- `dsh-surface`：运维人员确认当前请求上下文由 DSH surface 直接代表后，才开放 M5；这是一项显式配置声明，不是插件自动证明。

即使配置声明 `dsh-surface`，运行时发现以下任一正证据仍会拒绝：`BILLION_CONTEXT_PROXY`、`BILLION_CONTEXT_ATTACH`、`BILI_PROVIDER_REWRITES`、`BILLION_CONTEXT_NATIVE=dsh`，或本 session 已出现 Billion 工具 `compress` / `decompress` / `search_context` / `acp_status` 调用。未出现这些信号不等于自动证明无 Billion Context；因此默认仍为 unknown。拒绝信息明确说明 `--force` 不能绕过。

该闸门只保护命令路径的手动写操作，不替代 provider 端的完整兼容性集成测试。
