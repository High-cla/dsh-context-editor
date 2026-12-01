# 02. 缓存前缀保护与裁剪算法

> 本文的缓存模型与替换协议仍然有效；其中关于 toolResultPruner 接管、admission 自动裁剪的实现段落属于历史方案（P1 已删除对应模块）。当前实现只做 turn 尾部原地截断。

## Prefix cache 模型

DSH 请求缓存按序列化后请求前缀的一致性理解，而不是按消息 ID 或时间戳理解。对于 prefix cache，只有请求开头连续一致的部分有机会复用；从第一个变化位置开始，后续尾部通常需要重新计算。

- 在消息首次进入 session surface 前裁剪，是最有价值的优化窗口。
- 已被 provider 请求消费的节点，即使仍可通过 surface replacement 改写，也不应被自动改写。
- N→1 replacement 会改变被替换位置及其后的模型可见序列；不等于保留完整缓存前缀。
- “保留缓存前缀”定义为：不改写已固定前缀节点，并把变更限制在前缀边界之后。
- 命中还受 provider、模型路由、system prompt、工具 schema、generation 参数和 TTL 影响。

## Cache Spine

维护逻辑状态，不伪造 provider 内部缓存状态：

    type CacheSpine = {
      sessionId: string
      generation: number
      immutableThroughSurfaceIndex: number
      immutableThroughSeq?: number
      routeFingerprint: string
      systemFingerprint: string
      toolsetFingerprint: string
      updatedAt: number
    }

Seq 不保证与 surface 顺序单调一致；替换后必须按 surface projection 顺序计算。Fingerprint 仅用于发现路由/系统头变化，不能替代 DSH 原生状态。Fork/resume/branch 必须建立独立 lineage。

## Delivery classifier

DSH cache-safe-tool-result 参考实现采用保守判定：对候选节点 n，检查其后续事件是否出现 assistant/message 或 assistant/attempt。后者即使请求失败，也按可能已经交付处理。

    type Delivery = "undelivered" | "delivered" | "unknown"

    function classifyDelivery(session, node) {
      if (typeof session.snapshotEvents !== "function") return "unknown"
      try {
        const later = session.snapshotEvents(node.seq + 1)
        if (later.some(e =>
          e.type === "assistant/message" ||
          e.type === "assistant/attempt"
        )) return "delivered"
        return "undelivered"
      } catch {
        return "unknown"
      }
    }

这是需要按 DSH 版本重新验证的判定模型，不是跨版本永久契约。若上游新增正式 request watermark API，应优先使用它。

- undelivered：还需检查 session 活跃状态、tool pairing、surface membership、范围与竞态。
- delivered：禁止自动 replacement。
- unknown：禁止 replacement，记录 skip reason。
- assistant/attempt 也按 delivered，避免把“已发送但未成功完成”误判为未发送。

## Admission-time Tool Result Guard

首选挂载点是 DSH tools/post-execute waterfall：工具已执行，但结果尚未 append 为新的 tool/result surface node。

流程：
1. 调用并 await next()，尊重前序 waterfall 决策。
2. 前序返回 block 时原样返回。
3. 前序已返回 accept + value 时默认不二次改写。
4. error 结果保留完整诊断，除非策略明确允许压缩重复日志。
5. 成功结果按工具类别设阈值。
6. 保留头部、尾部、关键错误行、退出码、路径、行号和内容 hash。
7. 返回 DSH waterfall 决策，不直接 append session event。

截断形态：

    [HEAD: 关键上下文]
    [PRUNED: N chars / estimated M tokens; sha256=...; source locator]
    [TAIL: 最后输出、错误摘要、退出码]

文本截断按 Unicode code point 操作，避免拆开 UTF-16 surrogate pair；若保护 grapheme cluster，应使用 Intl.Segmenter 并单测 CJK/emoji。富内容块保持原顺序，不把 image/audio/file block 当普通文本切片。

初始阈值建议（需基准测试调整）：

| 结果类型 | 阈值建议 | 保留规则 |
|---|---:|---|
| 普通工具短输出 | 8k chars | 不处理 |
| read/search 大输出 | 12k chars | 路径/命中、关键片段、尾部 |
| build/test | 16k chars | 首个失败、最后失败、summary、exit code |
| bash 成功长日志 | 8k chars | 首尾 + 可重取文件指针 |
| bash 错误 | 24k chars | 根因与错误附近窗口 |
| 未知工具 | 8k chars | 保守限幅，保留可信 locator |

## Guarded toolResultPruner

DSH compaction-basic 通过 Cordis service toolResultPruner 取得裁剪器。上游 cache-safe-tool-result 指出该服务没有可订阅事件钩子；要阻止官方 pruner 改写已交付节点，需要在同一 Cordis scope 提供替代 service，并在 profile composition 中明确禁用内置 row、插入自定义 row。

实现必须精确匹配当前 DSH 内置 pruner 方法契约（核对 pruneContent、pruneSession）；对已交付节点不调用 append、不 rollback、不补偿 replacement；仅对未交付节点允许按官方 surface replacement 协议处理；无法证明状态时 skip；用 dsh --profile <name> --dump-config 验证 row scope；不修改 node_modules/@deepseek-ai/dsh*。

## Live Compact / Billion Context 与 checkpoint spine（外部能力边界）

本节是与外部 compact owner 协同的安全约束，不是本项目 M4 的实现规格。本项目不再实现这一套轮末切片器或层级摘要器：Billion Context active 时由它负责 provider-side 长历史折叠；否则可由 dsh-live-compact 单独负责本地轮末切片。不得让两个引擎同时写同一历史区间。

对外部 owner 的观察/集成必须遵守“切点单向推进”，而不是任意窗口滚动重写：

1. 仅在 assistant turn 完成且没有 pending tool call 时规划。
2. 从稳定 spine 之后寻找最老的、已完成、工具配对平衡的连续区间。
3. 不跨过最新 checkpoint/card；checkpoint 是切点地板。
4. 保留最近若干轮原文，默认 3 轮。
5. 新区间达到最小收益阈值才 compact。
6. 使用 DSH 官方 checkpoint/compaction API，不伪造官方 checkpoint event。
7. 旧 checkpoint 不再次摘要或覆盖。
8. 新 user message、Agent 恢复、停止/取消、fork 或新工具调用时废弃旧 plan 并重新 preview。

私有 checkpoint 必须与官方 compaction checkpoint 隔离，避免被官方 compaction 当普通摘要二次压缩。

## 手动裁剪语义

- Cache-safe only：仅裁剪 spine 之后、可证明未交付且明确归 Context Editor 所有的 DSH surface 尾部；无法执行就提示原因。
- Force historical edit：用户确认后可能替换已交付历史，提示从首个变化 token 起可能 cache miss/尾部重算；它不能绕过 Billion Context folded-range、Live Compact checkpoint/shadow、save-token locator 或 IoT thinking 的所有权保护。
- Billion Context active 且 provider range ↔ DSH surface 映射未验证时，M5 写操作（包括 Force）必须拒绝；本地 surface 变短不代表 provider-side 上下文同步变短。

Replacement 约束：start/end 是当前 surface node；范围按 surface 顺序；工具调用组完整平衡；新 event 的 sourceEventSeqs 覆盖所有被 shadow 节点；surfaceOp 精确形状为 { op: "replace", startSeq, endSeq }；replacement event type 必须允许进入 surface；提交后重新读取原生 deriveMessages/session projection。

## Token 与缓存统计

优先级：Provider 实际 usage > 目标模型 tokenizer > cl100k/o200k 等近似词表。字符数不能等同 token，尤其 CJK、代码、JSON、图片和多模态内容。UI 必须标记 estimate 来源。

    cache_hit_ratio = cached_input_tokens /
      (cached_input_tokens + uncached_input_tokens)

同时报告 input_tokens、cached_tokens、uncached_tokens、output_tokens、estimated_saved_tokens。比较同模型、同路由、相似任务；只看 cache hit 百分比会误导。无 provider 测试只能证明 surface 算法边界，不能证明实际缓存命中。