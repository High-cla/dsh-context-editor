# 04. 安全边界与数据一致性

## 威胁模型

竞争状态包括 Agent 正在执行/排队、tool call 已写入但 result 未写入、新用户消息/steer/cancel/resume、provider 请求已组装但 settlement 未出现、session fork/恢复、其他插件并发 replacement，以及 DSH API 版本不兼容。

默认策略：不能证明安全就拒绝修改。

## 活动状态与事务边界

DSH session log/surface 是 append-only。不能照搬 CodeNomad 的 SQLite 原地删除，因为 DSH 持久化模型不同。

执行前检查：当前 agent turn 已完成；无 pending tool call；无正在执行、停止、恢复或重放状态；session identity、fork lineage、workspace/project root 一致；预览 revision 仍与当前 surface 内容一致；所选范围仍存在且 surface 顺序未变化；tool pairing 边界完整；不存在其他 compaction transaction。

若 DSH 提供 compaction lock/transaction/claim API，使用官方 API；若无公开并发 fence，则缩小到单一同步提交点，遇到并发即 abort，不自行假造 native claim。

## Preview revision / CAS

预览不写 session。建议数据：

    type Preview = {
      sessionId: string
      surfaceGeneration: string
      revision: string
      selectedNodes: Array<{
        seq: number
        type: string
        contentHash: string
        estimatedTokens: number
        delivery: "undelivered" | "delivered" | "unknown"
        reason: string
      }>
      estimatedSavings: number
      cacheImpact: "none" | "tail-recompute-possible" | "unknown"
    }

Revision 输入包括 session id/fork lineage、surface 顺序、seq/type/source refs、规范化内容、tool call id/result pairing 和宿主暴露的 surface version。Route/system/toolset fingerprint 用于提示缓存风险。

提交时重新读取原生 projection 并计算 revision。revision 不匹配返回 conflict；不得自动重用旧 indexes。

## Replacement 约束

surfaceOp 只使用精确字段 op、startSeq、endSeq；两端必须是当前 surface node；范围按 surface 顺序解释；新 event 的 sourceEventSeqs 覆盖所有被 shadow 的 surface nodes；replacement event type 必须属于 SurfaceEventType；不生成不受支持的 event type；不更改原 event log、历史 usage/cost、session metadata 或 checkpoint；不做物理删除、日志重写或 VACUUM。

## Tool pairing 与内容完整性

- assistant tool-call 与 tool/result 必须完整配对。
- 禁止删除单边 call 或 result。
- 单独替换 tool/result 且保留 callId/source identity，必须有官方支持路径。
- 失败结果默认保留完整诊断；仅压缩重复栈帧/重复行，保留根因与尾部上下文。
- image/audio/file 等非文本 block 默认保留。
- 文件指针包含可验证路径/URI、大小、hash、编码与读取方式；不可引用临时文件或过期 sandbox 路径。

## 幂等、超时与重试

DSH append-only 模型下，不能照搬数据库删除后的 receipt 方案。建议每次 plan 生成随机 operationId；operationId 放入可审计插件 metadata/私有 log event（宿主允许时）；提交前检查 operationId 是否已完成；同一 operationId 重试时读取权威 projection；不确定提交结果时先 reconcile，不生成新 indexes/plan；通知失败不应导致 replacement 被重复提交。若宿主不能保证原子幂等，明确降级为重读确认，不宣称 exactly-once。

## 审计与隐私

审计记录 operationId、session id、时间、策略版本、处理 seq/type/tool、内容 hash、token 前后估算、skip reason、revision、commit result 和缓存风险。

默认不保存原文、不复制完整 tool output、不把敏感内容写入日志。可恢复备份需单独加密、限定目录/权限/保留期；默认不做内容备份。

## 错误码

| 错误 | 含义 | UI 行为 |
|---|---|---|
| SESSION_BUSY | Agent 正在执行/恢复 | 等待后重新预览 |
| PENDING_TOOL_CALL | 工具调用组未完成 | 保留内容 |
| DELIVERY_UNKNOWN | 无法判断是否已交付 | 按 delivered 处理 |
| CACHE_SPINE_CROSSED | 目标落在不可变前缀 | 仅允许显式 Force |
| REVISION_CONFLICT | 预览后历史变化 | 丢弃旧 plan，重新预览 |
| UNBALANCED_RANGE | tool pairing 不完整 | 禁止提交 |
| UNSUPPORTED_SURFACE | DSH API/event schema 不匹配 | 关闭写能力 |
| OPERATION_UNCERTAIN | 超时，提交结果未知 | 重读权威历史 |

## 与 CodeNomad 安全模型的区别

CodeNomad 的 session-pruning 针对 OpenCode 原生 SQLite V2 split/inline storage、native claim 和 transaction fence。其 BEGIN IMMEDIATE、busy_timeout、SQLite CAS、blob_ref 释放和 receipt 不能移植到 DSH。

可复用的是显式操作意图、preview + canonical revision、执行状态 fail closed、身份检查与并发 fencing、幂等、提交后通知和重读权威历史。DSH 实现必须使用 DSH append-only event log 和 surface replacement 契约。