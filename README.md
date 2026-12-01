# DSH Context Editor

面向 DeepSeek Harness（DSH）的缓存前缀感知上下文裁剪插件设计与开发文档。

本仓库包含实验性 DSH 插件源码、运行时勘察报告和设计/协同文档。M0/M1/M2/M3/M5 有对应实现或本机测试证据；尚不是公开发布的稳定插件（package 当前为 private / 0.0.0-m0），也不代表已完成全 provider、全 profile 的联合验收。所有 API 与组合行为必须按目标 DSH 版本重新验证。

## 文档导航

- [产品与架构设计](docs/01-architecture.md)
- [缓存前缀保护与裁剪算法](docs/02-cache-prefix-and-pruning.md)
- [DSH 插件集成与配置](docs/03-dsh-integration.md)
- [安全边界与数据一致性](docs/04-safety-and-consistency.md)
- [实施计划、测试与验收](docs/05-implementation-and-tests.md)
- [参考项目与取舍](docs/REFERENCES.md)
- [M0 运行时勘察报告](docs/06-runtime-recon.md)（实测证据，DSH 0.2.2-rc.5）
- [交接说明](docs/07-handoff.md)（换会话起点）
- [外部插件协同与能力归属](docs/08-plugin-coordination.md)
- [ADR 0004：多插件单写入者](docs/adr/0004-plugin-coordination.md)
- [ADR 0001：Live Compact 归属](docs/adr/0001-compaction-ownership.md)

## 核心决策

1. **Admission first**：工具结果首次进入 session surface 前只允许一个准入压缩器；已有 save-token 时由它负责。
2. **Cache Prefix First**：已经交付给 provider 的节点不可被自动改写。
3. **协同优先**：长历史压缩交给 Billion Context 或 Live Compact；thinking 改写交给 IoT；本项目不重复实现这些引擎。
4. **尊重 append-only**：通过 DSH 支持的 surface replacement 操作形成模型可见投影，不直接编辑底层日志。
5. **诚实报告缓存代价**：N→1 replacement 会从首个变化 token 起影响后续 prefix cache；不能承诺任意裁剪后仍完全命中缓存。
6. **Preview before commit**：展示目标、风险、预计 token 节省和缓存影响，再由用户确认。

目标是在减少长会话上下文成本的同时，最大限度保留稳定的系统提示、工具定义、历史前缀和已完成任务的关键状态；任何不确定状态都优先保留原文。
