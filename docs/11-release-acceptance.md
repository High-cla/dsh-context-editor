# 11. 发布与运行验收（P4）

> 状态：2026-12-02。本文是当前发布验收基线：版本矩阵、canary 清单、审计字段与「不宣称什么」。机器可跑的检查在 `scripts/release-acceptance.mts`，它是只读的，且把无法证明的行标成 `MANUAL` 而不是 `PASS`。
>
> 当前机制为请求侧过滤：cut point 写入插件自己的状态文件，Session 事件日志不变。旧版日志写入方案及两类损坏日志的修复脚本不属于当前运行路径。

## 1. 支持的版本矩阵

| 组件 | 本机实测 | 契约 |
|---|---|---|
| Node | `24.15.0` | `engines.node >= 22.18.0`（`package.json`） |
| DSH | `0.2.2-rc.5` | 与 `peerDependencies` 里 `@deepseek-ai/dsh-commands` / `dsh-llm` 同值 |
| Cordis | `~4.1.0` | 插件只注册命令与一个 `agent/pre-step` 监听，不 `provide` 服务 |
| profile | `~/.dsh/profiles/web` | entry `id: context-editor`，`config: {}`（0.3.0 起不需要 `manual.contextAuthority`） |
| billion-context | `0.1.218`（native 模式） | 只读探测，仅用于回执告知；不参与放行判定 |
| dsh-live-compact | `1.1.14` | 1.1.15 才有 stand-down；本插件不碰 checkpoint |
| save-token | `2.4.1` | 归它管工具结果入口压缩 |
| IoT thinking | `0.2.0` | thinking 改写归它 |

rc 版本与正式版分别记录：rc 环境上的通过结果不能外推到正式版或其它 profile。

## 2. 一键检查

```bash
cd /d/git/dsh-context-editor && node scripts/release-acceptance.mts   # 只读，PASS/FAIL/MANUAL/INFO
cd /d/git/dsh-context-editor && node scripts/check-all.mts            # 16 套测试
```

`release-acceptance.mts` 检查：Node 版本、DSH 版本与 peer 一致性、profile entry、同 profile 的第三方 owner 版本、入口是否仍注册 admission、源码里是否出现 `sessions.fork` / `forkSession` / `openSession`、**源码里是否出现 `session.append(` / `surfaceOp`（日志必须保持关闭）**、**request seam（`dsh-agent-loop` 是否仍从 `session.deriveMessages()` 构建并 `markAgentLoopRequest`）**、必需文档、注册脚本是否存在、profile 是否把本包记成依赖并选中为 bundle（`profile bundle` 行；只有 bundle 才会出现在 Web 插件页）。

`check-all.mts` 的 16 套：cut filter、filter registry（生命周期）、cut point（纯选择）、receipt（确定性文案）、cut store（状态/并发）、command、status、真实宿主 Session 请求路径、idle gate、V4 format invariants、wiring、bili probe、token estimate、cost model、release acceptance、profile bundle 安装。

## 3. Canary 清单（隔离 Session）

1. 新建一次性 Session（不要用有历史记录的会话）。
2. 至少两轮对话，让第二轮之后有可裁剪的 suffix。
3. 点剪刀 → 回执必须同时出现：`cut point set after turn N · boundary message <id>`、`the stored log is untouched`、`cut point: …cuts.json`、`cache:` 行、`billion-context:` 行、`operation <16 hex>`。
4. 会话 id 不变、无子会话、无导航跳转（`~/.dsh/sessions/--<cwd>--/` 下不出现新目录），**日志行数不增加**（`zstd -dc <log> | wc -l` 前后一致，点剪刀本身不产生事件）。
5. 问「我上一条消息是什么」→ 模型只能答出保留前缀的最后一条（GUI 文字仍在，这是设计，见 `docs/09`）。
5.1 **必须再问一个实质问题**（例如「kotlin 是什么语言？」）→ 要拿到真正回答。答成「收到」式复读说明请求被切掉了新消息——那是 0.3.0-rc.1 的 bug，0.3.0-rc.2 已修（id 集合而不是前缀切片）。
6. 重启 GUI 打开同一会话 → 必须能正常加载；再发一条消息，确认 cut 仍生效（`agent/pre-step` 从 `cuts.json` 重装，`scripts/cut-store-test.mts` 与 `scripts/format-invariant-test.mts` 兜底）。
7. bili 侧应出现「某一轮请求的消息数明显低于 surface 节点数」的现象；若出现 `pf_delta_reanchor` 循环，说明 provider 侧不接受历史收缩，应改用 `/context-prune clear` 回退。
7.1 若该会话在 bili 侧已有折叠：点击后再发消息，日志里应只出现良性的 `covered id(s) no longer on the wire` / `fold snapshot retained, nothing reaped`；折叠摘要若以**新 id** 重新进入请求属正常（见 `docs/09`「折叠摘要不归本插件管」）。
8. `/context-prune status` → 必须报 `filter: installed`、`stored state: valid`、`consistency: consistent`，并且这次调用**不改变**日志与状态文件（前后字节一致）。
9. 重载插件（HMR 或重启 DSH）后，旧 Session 对象上不应残留 wrapper：再次 `status` 时若过滤器尚未重装应显示 `stored only`，发一条消息后重装成功再变回 `consistent`。
10. 手动把 `cuts.json` 改成 `not json` → 打开会话仍能加载；`status` 报 `stored state: invalid` 与 `consistency: not comparable`；此时 truncate 必须被拒绝并说明原因，且文件字节保持不变（对照 `scripts/cut-store-test.mts` 第 5 节）。

## 4. 每次操作的审计字段

回执包含且**不包含**以下内容：

- 包含：边界（turn、边界 message id）、保留与丢弃的消息数、**标注来源的** token 估算（宿主 token meter 或 `characters/4`，混合时写明）、`the stored log is untouched` 说明、cut point 文件路径、cache 估算（无价格表则 `not priced`）、bili 探测结果、operation id。
- 不包含：被丢弃消息的正文副本。插件不保存第二份载荷，`operation` 只是这些结构的哈希（`src/turn-cut-command.ts`）。

`/context-prune status` 另外只输出：过滤器是否安装、边界 id、记录 id 的**数量**、请求统计（applications / last kept / last dropped / last missing / 全 stale / 部分 stale）、状态文件种类与路径、本 Session 的 cut 摘要、一致性结论、最近一次恢复失败的原因。它不输出 dropped id 全列表，也不输出消息正文。

## 5. 明确不宣称的事

- 不宣称「缓存无损」：裁剪点之后不再发送，但那段此前可能已被 provider 缓存；回执只给估算。
- 不宣称「任意 profile 安全」：插件不写日志、不 `provide` 服务，但请求侧过滤依赖 `Session.deriveMessages()` 这一实现细节（唯一调用点 `dsh-agent-loop/lib/index.js:1091`）；DSH 升级后以 `scripts/request-path-test.mts` + canary 复核。
- 不宣称「界面文字被删除」：DSH 的转录由 append-only 日志派生，唯一真删除机制是 fork。
- 不宣称「跨会话生效」：cut point 以 Session id 为键，只影响该 Session 的请求。
