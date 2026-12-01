# DSH Context Editor

面向 DeepSeek Harness（DSH）的用户显式 Session 尾部截断与缓存成本对账插件。

本仓库当前仍是实验性实现（package 为 private / 0.0.0-m0），当前 PR 的能力与未来目标架构必须区分。目标 DSH 版本、provider 和 profile 的行为均需真实集成验证。

## 文档导航

- [产品与架构设计](docs/01-architecture.md)
- [缓存前缀保护与裁剪算法](docs/02-cache-prefix-and-pruning.md)
- [DSH 插件集成与配置](docs/03-dsh-integration.md)
- [安全边界与数据一致性](docs/04-safety-and-consistency.md)
- [实施计划、测试与验收](docs/05-implementation-and-tests.md)
- [参考项目与取舍](docs/REFERENCES.md)
- [M0 运行时勘察报告](docs/06-runtime-recon.md)（实测证据，DSH 0.2.2-rc.5）
- [交接说明](docs/07-handoff.md)
- [外部插件协同与能力归属](docs/08-plugin-coordination.md)（历史协同审查）
- [手动裁剪按钮](docs/09-manual-prune-button.md)
- [后续开发路线图](docs/10-follow-up-roadmap.md)（后续架构与阶段验收的权威入口）
- [ADR 0004：多插件单写入者](docs/adr/0004-plugin-coordination.md)
- [ADR 0001：Live Compact 归属](docs/adr/0001-compaction-ownership.md)

后续实现以 10 号路线图的职责矩阵为准。早期文档中 Admission fallback、普通 tool-result prune、自动 compaction 等设计属于历史方案或当前代码现状，不是继续扩展的目标。

## 固定职责

1. **入口层：save-token。** 工具结果进入 Session 前的压缩、去重和可逆存储由 dsh-plugin-save-token 负责；本插件不再建立第二个 tools/post-execute admission 改写器。
2. **Thinking：IoT。** thinking block 的改写由 IoT 负责；本插件不重复摘要或删除 reasoning。
3. **后台折叠：Billion Context。** 长历史 provider-side 折叠与恢复由 billion-context 负责；本插件不实现第二套摘要、代理或 compaction 引擎。
4. **旧卡片：spine 1.1.15。** 只读恢复旧卡片；本插件不新建、更新或删除 checkpoint / shadow。
5. **本插件：用户显式截断与缓存对账。** 只在用户选择的 Assistant turn 之后截断当前 Session 的模型可见 surface，并负责 Host 安全门、操作回执、缓存成本调度和下一次请求对账。

## 主功能语义

在已完成的 Assistant 回合操作区提供“从此处截断后续上下文”按钮。选中回合及之前内容保留；同一 Session 中后续模型可见 surface 尾部被替换。点击即选择边界，不创建 child Session、不 fork、不打开/切换其他对话，也不再弹出重复确认框。

DSH append-only 日志和 UI 历史转录仍保留。操作不回滚工具副作用、文件变更、inbox、request header/config 或第三方插件账本。若 Host idle 状态、外部 owner、replacement lineage 或 provider ↔ surface 映射无法证明安全，必须 fail closed。

缓存代价以**保留前缀**及下一次真实 provider usage 为依据。被截断的 suffix 不再发送，不能直接把它此前的 cache hit 全部记作损失；预计值与实测值必须分开展示。
