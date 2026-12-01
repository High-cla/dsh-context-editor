# 01. 产品与架构设计

> 本文描述的是**历史设计方案**（admission fallback、surface inspector、自动裁剪矩阵）。P1 之后实现的唯一能力是「用户点击的 turn 尾部原地截断」，见 [10-follow-up-roadmap.md](10-follow-up-roadmap.md) 与 [05-implementation-and-tests.md](05-implementation-and-tests.md)。

## 产品定位

dsh-context-editor 是 DSH 的上下文治理层，不是替代官方 compaction 的摘要器，也不是对 append-only 日志做物理删除的数据库工具。

目标能力：
- 逐条查看模型可见的 session surface：角色、工具名、时间、字符数、估算 token、预览。
- 区分不可变缓存前缀、尚未交付的可变尾部、当前轮活动内容和历史 checkpoint。
- 在没有 save-token 等专用准入压缩器时，提供可选的工具结果确定性限幅。
- 观测 Billion Context / Live Compact 的状态与压缩归属，不接管第二套自动 compact engine。
- 用户主动选择历史技术内容或消息组，执行精确 surface replacement；外部压缩范围无法映射时只读。
- 将长期记忆蒸馏列为暂缓项，优先复用 Billion Context 的分层压缩/恢复能力。
- 展示 token 变化、裁剪范围、策略版本和缓存风险。

非目标：不直接编辑 SQLite/事件日志文件；不绕过 DSH compaction/session API；不在 Agent 执行中、工具调用未配对或 provider 请求状态不明时强制裁剪；不把模型摘要当无损内容；不承诺 provider cache hit。

## 架构

    DSH profile composition
      dsh-context-editor
        admission fallback           save-token 缺席时才启用
        surface inspector            区分 host view / provider view
        manual prune command         显式 preview / apply
        ownership diagnostics        检测冲突并 fail closed
      policy engine
        cache-prefix ledger
        delivery-state classifier
        tool-pairing validator
        candidate planner
        revision / audit
        token estimator + provenance
      DSH native session surface
        append-only event log
        surface projection
        supported surfaceOp replace
      Provider request
        actual prompt bytes / prefix cache / usage telemetry

## 四条处理通道

| 通道 | 触发 | 对象 | 策略 | 缓存风险 |
|---|---|---|---|---|
| Admission Guard | 工具执行结束、结果入历史前 | 新 tool result | save-token 主责；Context Editor 仅 opt-in fallback | 最低 |
| Historical Compact | 回合完成/上下文增长 | 旧轮次与长历史 | Billion Context 或 Live Compact 单一所有者 | 由所有者报告 |
| Manual Prune | 用户主动选择 | 允许编辑的 DSH-owned 范围 | 精确 replacement；外部范围只读 | 明确提示尾部重算 |
| Thinking Rewrite | thinking block-end | reasoning block | IoT 主责；本项目不处理 | 由 IoT 账本报告 |

## 内容保留等级

| 等级 | 对象 | 默认动作 |
|---|---|---|
| P0 | system/developer 指令、工具 schema、profile 注入头 | 永不自动裁剪 |
| P1 | 已进入 provider 请求的稳定前缀节点 | 永不自动改写 |
| P2 | 当前轮 user、assistant 未完成消息、活动 tool call | 禁止裁剪 |
| P3 | 已完成 tool call/result、旧 reasoning、冗长成功输出 | 按策略裁剪 |
| P4 | 重复日志、可重取文件内容、旧测试输出 | 压为指针/摘要 |
| P5 | 已沉淀的长期项目事实 | 迁移到记忆层，按需注入 |

普通用户消息和 assistant 最终答复默认不可自动删除。Reasoning 是否可移除取决于 DSH 实际 surface 映射，不得假定所有 reasoning 都是独立可删 part。

## 策略优先级

1. 新工具结果 admission-time 截断。
2. 大型可重取输出保留文件路径/摘要/关键片段。
3. 已完成旧轮次 live compact，切点单向推进。
4. 用户明确选择历史范围做精确 replacement。
5. 最后才调用原生模型摘要 compaction；将其视为有损操作。

## 用户体验

主面板显示上下文总量、窗口占比、system/tools 固定开销、history 估算量。逐条显示 role/tool、token 估算、时间、预览、是否已交付、是否可裁剪。默认按原始 surface 顺序展示；排序/筛选只改变 UI，不改变模型顺序。

Preview 显示保留项、替换项、预计 token 节省、缓存风险起点和不可执行原因。提交后重新读取 DSH 权威 session projection，不用本地 transcript 覆盖 UI。

模式：
- Safe：仅 admission-time + 明确未交付节点。
- Balanced：允许安全旧轮次 live compact。
- Manual：允许显式裁剪历史，但展示 cache invalidation warning。
- Audit-only：只统计预览，不写 session。

## 不变量

不变更 P0/P1；不裁剪活动回合；不产生孤立 tool call/result；未知状态不视为安全；不修改已被 provider 请求消费的历史字节；不在提交结果未知时乐观更新 UI；每次操作均可解释原因、保留内容与预计收益。

外部插件职责与组合限制见 [08-plugin-coordination.md](08-plugin-coordination.md) 和 [ADR 0004](adr/0004-plugin-coordination.md)。
