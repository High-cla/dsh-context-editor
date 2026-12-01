# ADR 0001 — Live Compact 的归属（M4 前置裁决）

- 状态：**提案（未实施）**
- 日期：2026-12-01
- 决策范围：M4（Live Compact）与当前 profile 里已安装的 `dsh-live-compact@1.1.14` 的关系

## 背景（实测事实）

`/c/Users/11/.dsh/profiles/web/node_modules/dsh-live-compact/cordis.patch.yml`：

```yaml
- insert:
    - id: compaction-spine
      name: dsh-live-compact
      config:
        takeoverPresets: true
```

`dsh --profile web --dump-config` 显示 `compaction-basic` 顶层 `disabled: true`，agent preset 组内启用
`compaction-basic` + `command-compact` + `tool-result-pruner`，组上声明
`isolate: { compaction: true, toolResultPruner: true }`。

DSH 的 `ctx.compaction` 是单一 `CompactionEngine` seam（`dsh-compaction/src/index.ts:119`）。
两个插件同时 `takeoverPresets` 会互相覆盖，后者静默胜出。

## 选项

| 选项 | 做法 | 代价 | 风险 |
|---|---|---|---|
| A. 不接管 | 本插件只做 M2 入场限幅 + M3 受控 pruner + M5 手动裁剪，Live Compact 交给 `dsh-live-compact` | M4 目标让渡 | 低；但自动 compaction 行为不受本插件审计 |
| B. 取代 | 实现自己的 `CompactionEngine`，安装时要求用户禁用 `dsh-live-compact` | 需完整重做范围规划/摘要/checkpoint | 高；两栈并存时行为不可预测 |
| C. 协作 | 只提供策略数据（cache spine、checkpoint floor、keep window），由 `dsh-live-compact` 消费 | 需要对方暴露扩展点 | 中；受第三方插件版本约束 |

## 建议

**暂选 A**，并在 M4 开工前重新评估：

1. M2/M3/M5 的价值不依赖接管 `ctx.compaction`（入场限幅与手动裁剪都可独立成立）。
2. 接管 `CompactionEngine` 属于「第二系统效应」高风险区：范围规划、摘要质量、checkpoint 语义都要从头验证。
3. 若 M4 仍要自研，**必须**在安装说明中要求先移除 `dsh-live-compact`（或关闭其 `takeoverPresets`），并在 `dump-config` 中验证只有一个 `compaction` provider。

## 未决

- `dsh-live-compact` 是否暴露可消费的策略接口（C 路线可行性）——未勘察。
- 用户对本插件「审计自己发起的压缩」的实际需求强度——未确认。
