# dsh-s2s — DeepSeek Harness 的 Session-to-Session 同宿主会话互联

> 一个 cordis 插件,让**同一台宿主上的多个 DSH session 互相对话**——按**会话名(标题)**点名即可,并支持**拉起已结束(静止)的 session**。

**实现思路受 a2a 启发,但并非其 fork**:a2a 是跨主机 mesh(hub + WebSocket + presence);而 s2s 是**同宿主单进程**路径,因此**不继承其 hub/网络层**,只借鉴了它的**注入习语**(空闲→`followup`、忙碌→`inject`)。s2s 用一个**进程内 broker** 直接投递,**零 TCP 端口、零 WS、零重连**。原 a2a 版实现留在 main 历史里的 tag `vendor-base`(`vendor: import @dpskh/a2a upstream main snapshot`),作参照。(跨进程/跨机 mesh 请直接用 a2a;非 DSH 标准 A2A agent 需网关类插件。)

> 使用手册见 [USAGE.md](USAGE.md);场景与最佳实践见 [docs/BEST_PRACTICES.md](docs/BEST_PRACTICES.md);设计证据稿见 [docs/SOLUTION.md](docs/SOLUTION.md)(v0.2 历史基线)。

---

## 它是什么 / 不是什么

| | s2s(本项目) | a2a |
|---|---|---|
| 拓扑 | **同宿主/单进程** | 跨进程/跨机(可信局域网) |
| 传输 | **进程内 broker 直投,零端口** | hub server + WebSocket |
| 寻址 | **name(标题)主寻址,现读不缓存** | roster / presence |
| 静止会话 | ✅ 按名**拉起**(`AgentRegistry.resume`)(a2a 没有) | ❌ 仅在线接收方 |
| 防回环 | ✅ 发送侧 hop/限速 | ❌ |
| 浏览器 UI | ✅ **只读会话历史**(侧栏入口 + 浮层;实时通道 + 会话跳转) | ❌ 无 |
| 命令面 | ❌ 无(精简) | ✅ |

> ★ 浏览器半边是**只读**的:它读会话历史、发出去的消息仍只走模型工具。它需要 profile 根另挂一份 host 半边(`s2s-history-host.mjs`)——见下文「挂载」。

## 功能一览

- **进程内投递**:`S2sBroker.deliver(sessionId, {from,text})` → `ctx.agents.get(...)` → `agent.followup`(空闲)/`inject`(忙碌)。零网络、零序列化。
- **name 主寻址**:`s2s_resume(name: "开发", ...)` / `s2s_message(name: "产品", ...)`;标题取自**标题缓存**(0.1.7+ 读宿主的零 I/O 投影缓存,其余宿主读本地缓存),因此**改名在下一个标题检查点后生效**,而非同一瞬间;同名→`ambiguous`(用 `session_id` 消歧),查无→`not-found`+候选。
- **拉起静止会话**:入信箱 → `autoResume=allow` 时 `AgentRegistry.resume` 拉起 → 投递;拉起的会话保留 live-idle(不自动归眠)。
- **10 个模型工具**:`s2s_digest`(列已知会话的停止点:标题、短 id、最后活动时间、最后事件类型、回合是否仍开着;只给元数据不给正文)/ `s2s_peers`(本项目 live)/ `s2s_sessions`(本项目 标题+三态;`all=true` 全量)/ `s2s_latest`(在一条 lineage 里取最新的那个会话;交接后按名投递到继任者而不是被替代者)/ `s2s_message`(发/唤醒)/ `s2s_resume`(显式唤醒)/ `s2s_status`(自检:ledger 后端与是否打开、各会话队列深度、上次 resume 的 preset 结果、history 是否持久;用于区分**真降级**与**静默降级**)/ `s2s_reconcile`(按 `msgId` 是否出现在目标会话日志里,把已登记投递从 `inboxed` 推进到 `landed`;可重复调用、进度单调)/ `s2s_history`(多源合并的最近消息:ledger 权威、目标会话日志兜底、进程内 memory 参与,每行标 source)/ `s2s_schedule`(会话内定时注入)。
- **只读会话历史面板**:DSH Web 侧栏入口 + 可并存的浮层;消息页由 host 半边的 `/api/s2s-history/events` 推送变化(SSE),面板据此刷新,不靠轮询;点一条会话即跳转。仅读,不改写任何会话。
- **持久信箱**:`~/.dsh/s2s/mailboxes/<sessionId>/*.json`,原子写、时序命名、损坏自愈。
- **按需加载**:`lifecycle`/`budget` 配置块缺席即不挂载;broker/discovery/tools 恒挂(核心)。

> 详细用法见 [USAGE.md](USAGE.md)。

## 挂载

装**新**插件必须用 **`- insert:`** 形式,且 `name` 指向可解析的 ESM 入口(不能是目录)。`name` **相对补丁文件所在目录**解析,所以它取决于你把这段放进哪个 patch、以及包放在哪:放进 **profile 根**的 `cordis.patch.yml`、且包由 pnpm 装进 profile ⇒ `./node_modules/dsh-s2s/lib/index.js`(本机部署实际用的这一条);若是把仓库 symlink 到 `<profile>/dsh-s2s` ⇒ `./dsh-s2s/lib/index.js`。

> ★ 别把这段放进**包内**的 `cordis.patch.yml`(上游 bundle 自带的那份):那里相对的是包目录,`./node_modules/dsh-s2s/…` 会被解析成 `node_modules/dsh-s2s/node_modules/dsh-s2s/lib/index.js`,多一层,必然找不到。

```yaml
- insert:
    - id: dsh-s2s
      name: ./node_modules/dsh-s2s/lib/index.js
      config:
        lifecycle:
          autoResume: allow       # s2s_resume 用 name 点名即拉起投递
        budget:
          maxHops: 6
          ratePerMinute: 10
```

零端口:无需配 hub/server(那已是跨机 a2a 的事)。

**浏览器半边还要两步**,少任一步都只有模型工具、没有面板:

1. `node_modules/dsh-s2s` 的 `package.json` 要有 `dsh.client.platform: "web"` 与 `exports["./client"]`。客户端由 client-modules **按包名**装配 —— 不能再为它单写一行 `name: dsh-s2s/client`,否则会被判成"包名/子路径"而**静默不加载**。
2. host 半边**相对 profile 根**再插一行(它的路径锚在 patch 文件所在目录):

```yaml
- insert:
    - id: s2s-history-host
      name: './s2s-history-host.mjs'
```

> 该 `.mjs` 由本仓库 `lib/s2s-history-host.mjs` 复制到 profile 根,不经打包。**面板不实时,先查这一行在不在。**

## 路线图

- ✅ **进程内重构(R1)**:去掉 hub/WS 网络层,`S2sBroker` 进程内直投;零端口。
- ✅ **name 主寻址(R2)**:按会话标题点名,现读不缓存;同名/查无显式处理。
- ✅ **静态会话拉起(R2)**:`AgentRegistry.resume` 拉起 + 信箱 + drain + 防双开。
- ✅ **预算(R3 部分)**:发送侧 hop/限速。
- ✅ **会话内定时唤醒(R4)**:`s2s_schedule`(每 N / 定点拉起,到点 idle 才注入 / busy 推后 / dormant 交 s2s)。设计见 [docs/SCHEDULE.md](docs/SCHEDULE.md)。
- ✅ **只读历史面板(T20/T21)**:侧栏入口 + 可并存浮层;host 半边推送变化帧(SSE),面板不轮询;点会话即跳转。
- 🔲 **待做**:`s2s-etiquette` skill(何时找谁、礼节与汇报规范)。
- 🔲 **待做**:历史/信箱持久化强度调优;面板单次请求只读 8 个会话、每会话取最后 60 条(`src/host/index.js` 的 `MAX_SESSIONS_PER_REQUEST` / `MESSAGES_PER_SESSION`),而渲染上限是 **全局 400 条**(`src/client/index.js` 的 `FEED_RENDER_LIMIT`)——超出部分需人工翻页。
- 🔲 **可选项**:与外部标准 A2A agent 互通(需独立网关,本包不做)。

## 开发

```sh
pnpm install
pnpm run typecheck     # 0 错
pnpm run test          # 616 passed / 56 files
pnpm run build         # 三份产物,见下
```

| 产物 | 来源 | 大小 / SHA256 前 16 位 | 机制 |
|---|---|---|---|
| `lib/index.js` | `src/*.ts` | 264,383 B ／ `DB70C26B54003D1F` | tsdown(**剥** `//` 注释) |
| `lib/client.js` | `src/client/index.js` | 102,849 B ／ `03A15D753BE88496` | 字符串拼接(**不剥**) |
| `lib/s2s-history-host.mjs` | `src/host/index.js` | 16,784 B ／ `9CE328479EFB8A53` | 逐字节复制(**不剥**) |

> 三类产物机制不同,所以**"改注释会不会进产物"因文件而异**:后两者任何注释改动都会进产物。也正因如此,`pnpm run build` 不是只跑 tsdown——还要拼装 `lib/client.js` 并把 host 半边复制过去;只跑 `tsdown` 会重新输出**上一次**的产物。

## License

MIT。

