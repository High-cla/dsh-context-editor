# 11. 发布与运行验收（P4）

> 状态：2026-12-01。本文是 `docs/10-follow-up-roadmap.md` P4 的落地说明：版本矩阵、canary 清单、审计字段与「不宣称什么」。机器可跑的检查在 `scripts/release-acceptance.mts`，它是只读的，且把无法证明的行标成 `MANUAL` 而不是 `PASS`。

## 1. 支持的版本矩阵

| 组件 | 本机实测 | 契约 |
|---|---|---|
| Node | `24.15.0` | `engines.node >= 22.18.0`（`package.json`） |
| DSH | `0.2.2-rc.5` | 与 `peerDependencies` 里 `@deepseek-ai/dsh-commands` / `dsh-llm` 同值 |
| Cordis | `~4.1.0` | 第二次 `provide` 同名服务会抛错，是单 owner 判定的依据 |
| profile | `~/.dsh/profiles/web` | `manual.contextAuthority: dsh-surface`，entry `id: context-editor` |
| billion-context | `0.1.218`（native 模式） | 只读探测；无 turn/seq 映射 API |
| dsh-live-compact | `1.1.14` | 1.1.15 才有 stand-down/只读恢复；本插件只读 checkpoint 事件 |
| save-token | `2.4.1` | 只读识别 marker，不重复压缩 |
| IoT thinking | `0.2.0` | thinking 改写归它，本插件不二次改写 |

rc 版本与正式版分别记录：rc 环境上的通过结果不能外推到正式版或其它 profile。

## 2. 一键检查

```bash
cd /d/git/dsh-context-editor && node scripts/release-acceptance.mts   # 只读，PASS/FAIL/MANUAL/INFO
cd /d/git/dsh-context-editor && node scripts/check-all.mts            # 9 套测试
```

`release-acceptance.mts` 检查：Node 版本、DSH 版本与 peer 一致性、profile entry 与 attestation、同 profile 的第三方 owner 版本、入口是否仍注册 admission、源码里是否出现 `sessions.fork` / `forkSession` / `openSession`、必需文档、注册脚本是否存在。

## 3. Canary 清单（隔离 Session）

1. 新建一次性 Session（不要用有历史记录的会话）。
2. 至少两轮对话，让第二轮之后有可截断的 suffix。
3. 点剪刀 → 回执必须同时出现：`boundary: turn/end seq`、`surface replacement seq`、`cache:` 行、`reconciliation:` 行、`spine:` 行、`billion-context:` 行、`operation <16 hex>`。
4. 会话 id 不变、无子会话、无导航跳转（`~/.dsh/sessions/--<cwd>--/` 下不出现新目录）。
5. 问「我上一条消息是什么」→ 模型只能答出保留前缀的最后一条（GUI 文字仍在，这是设计）。
6. 重启 GUI 打开同一会话 → 必须能正常加载（花括号合法性由 `scripts/session-format-legality-test.mts` 兜底）。
7. bili 侧日志应出现 `covered id(s) no longer on the wire … client-side deletion/truncation (benign)`，不应出现 `pf_delta_reanchor` 循环。

## 4. 每次操作的审计字段

回执包含且**不包含**以下内容：

- 包含：边界（turn、`turn/end` seq）、保留与移除的节点/消息数、按字符估算的 token、replacement seq、cache 决策与估算值（标注 `measured` / `assumed`）、下一次请求的对账状态、spine checkpoint 数量、bili 探测结果、operation id。
- 不包含：被移除消息的正文副本。插件不保存第二份载荷，`operationId` 只是这些结构的哈希（`src/truncate-session.ts`）。

## 5. 明确不宣称的事

- 不宣称「缓存无损」：截断点之后的 prefix cache 可能失效，回执只给估算与事后对账。
- 不宣称「任意 profile 安全」：只有 `contextAuthority: dsh-surface` 且 bili 判定不阻塞的 profile 才允许写入。
- 不宣称「界面文字被删除」：DSH 的转录由 append-only 日志派生，唯一真删除机制是 fork。
- 未完成 Bili mapping、Host idle 原子门或真实 usage 对账时，本插件保持实验性状态。