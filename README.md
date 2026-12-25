# dsh-s2s — DeepSeek Harness 的 Session-to-Session 同宿主会话互联

> 一个 cordis 插件,让**同一台宿主上的多个 DSH session 互相对话**——按**会话名(标题)**点名即可,并支持**拉起已结束(静止)的 session**。

> **本仓 = `dsh-s2s-view`**，是 **`ashuai/dsh-s2s` 的 GitHub fork**（fork 于 2026-09-28），也是本项目的二次开发主干。包名**仍叫 `dsh-s2s`**且不打算改（client 半边按包名装配，改名会静默失败，见 `AGENTS.md` §3）——它**与父仓同名**。所以：见到 `dsh-s2s` 是**包名**（也是父仓名），见到 `dsh-s2s-view` 才是**本仓/本工作区**。
>
> **代码来源**是另一层，别和 fork 关系混了：本仓的 git 历史从 `@dpskh/a2a` 的 main 快照开始（`e1a17e8`，tag `vendor-base`），`dc57073 feat!: rebrand dsh-s2s` 发生在 **fork 之前**的历史里。⚠️ fork 关系只写在 GitHub 的仓库元数据里，**不进 git 历史、也不进任何文件**——用 `git log`／grep 搜 `ashuai` 会得到 0 命中，那个 0 **不能**用来推断"没有父仓"。

**起点是 a2a,现在不是 a2a 了**:本仓从 `@dpskh/a2a` 的 main 快照起步(tag `vendor-base`),随后在 `0ebc697` 做了 `refactor!: rewrite as a lean, independent same-host s2s plugin`,**整层去掉继承来的 hub + WebSocket mesh**,改成进程内 broker 直投(**零 TCP 端口、零 WS、零重连**),只保留它的一条习语:空闲→`followup`、忙碌→`inject`。此后加的都是 a2a 没有的东西——持久账本、可判定的送达语义、dormant 拉起、只读历史面板。

> ★ 术语提醒:`REPOSITORY.md` 仍写 "trimmed fork",`0ebc697` 写的是 "independent ... plugin"。**两种说法都指同一段历史**,只是口径不同(代码来源 vs 当前形态)。若你只读 README,以本节为准。

> 使用手册见 [USAGE.md](USAGE.md);场景与最佳实践见 [docs/BEST_PRACTICES.md](docs/BEST_PRACTICES.md);设计证据稿见 [docs/SOLUTION.md](docs/SOLUTION.md)(v0.2 历史基线)。

---

## 它是什么 / 不是什么

| | s2s(本项目) | a2a |
|---|---|---|
| 拓扑 | **同宿主/单进程** | 跨进程/跨机(可信局域网) |
| 传输 | **进程内 broker 直投,零端口** | hub server + WebSocket |
| 寻址 | **name(标题)主寻址,现读不缓存** | roster / presence |
| 静止会话 | ✅ 按名**拉起**(`AgentRegistry.resume`,并保 `preset` 层)(a2a 没有) | ❌ 仅在线接收方 |
| 送达语义 | ✅ **`landed` 由目标日志的 `msgId` 推导**,且持久;"已入信箱" ≠ "已送达" | `delivered`/`failed`/`disconnected` 有,但**内存态、不持久** |
| 防回环 | ✅ 发送侧 hop/限速 | ❌ |
| 浏览器 UI | ✅ **只读会话历史**(侧栏入口 + 浮层;推送驱动 + 会话跳转) | Web 协作控制 |
| 命令面 | ❌ 无(精简) | ✅ `/a2a` |

> ★ 浏览器半边是**只读**的:它读会话历史、发出去的消息仍只走模型工具。它需要 profile 根另挂一份 host 半边(`s2s-history-host.mjs`)——见下文「挂载」。

## 功能一览

- **进程内投递**:`S2sBroker.deliver(sessionId, {from,text})` → `ctx.agents.get(...)` → `agent.followup`(空闲)/`inject`(忙碌)。零网络、零序列化。
- **name 主寻址**:`s2s_resume(name: "开发", ...)` / `s2s_message(name: "产品", ...)`;标题取自**标题缓存**(0.1.7+ 读宿主的零 I/O 投影缓存,其余宿主读本地缓存),因此**改名在下一个标题检查点后生效**,而非同一瞬间;同名→`ambiguous`(用 `session_id` 消歧),查无→`not-found`+候选。
- **拉起静止会话**:入信箱 → `autoResume=allow` 时 `AgentRegistry.resume` 拉起 → 投递;拉起的会话保留 live-idle(不自动归眠)。
- **13 个模型工具**:`s2s_digest`(列已知会话的停止点:标题、短 id、最后活动时间、最后事件类型、回合是否仍开着;只给元数据不给正文)/ `s2s_peers`(本项目 live)/ `s2s_sessions`(本项目 标题+三态;`all=true` 全量)/ `s2s_latest`(在一条 lineage 里取最新的那个会话;交接后按名投递到继任者而不是被替代者)/ `s2s_message`(发/唤醒;`priority` 只排**信箱**的交接顺序,不进 live 目标的 inbox)/ `s2s_resume`(显式唤醒)/ `s2s_status`(自检:ledger 后端与是否打开、各会话队列深度、上次 resume 的 preset 结果、history 是否持久;用于区分**真降级**与**静默降级**)/ `s2s_reconcile`(按 `msgId` 是否出现在目标会话日志里,把已登记投递从 `inboxed` 推进到 `landed`;可重复调用、进度单调)/ `s2s_history`(多源合并的最近消息:ledger 权威、目标会话日志兜底、进程内 memory 参与,每行标 source)/ `s2s_schedule`(会话内定时注入)/ `s2s_expectations`(请求/回信台账:每条的 `requestId`、状态、回信观测、逾期时刻;`cancel` 撤掉一个等待)/ `s2s_inbox`(看/撤**还排在信箱里**的消息:`list` 按 `high`→`normal`→`low` 的交接顺序列,`withdraw` 撤一条仍未交出的;已交到宿主 inbox 的报 `S2S_NOT_RETRACTABLE`,不给假成功)/ `s2s_board`(**共享黑板**:`post`/`list`/`read`/`close`,带 `request_id` 时即**回传闭环**,见下)。
- **共享黑板 + 回传闭环**:黑板是双方都能读的持久文件(`~/.dsh/s2s/board.json`),数据模型沿用 `dsh-call-session`;保留话题前缀 `telemetry:`/`call:`/`sys:` 写入即拒。**回传闭环**走黑板而不是猜消息:回信方在 `post` 里自己点名 `request_id` ⇒ 请求方的 expectation 关闭(`reply: board`)。这是被 C4 实测逼出来的唯一可行形态——助手消息无法唯一归属(688 个含入站回合里仅 2% 是一入一出),而黑板条目由回信方点名、双方可读,不需要推断,也不需要"落进我日志"这一步。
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

> 编号取自本仓 `plan/开发计划书-初稿.md` §15 的里程碑 **M0–M5**(每关都有客观退出条件),**不是**上游的编号。上游 `@dpskh/a2a` 是跨机 mesh;本仓的路线是"同宿主 + 可离线投递 + 送达可判定",两者目标不同。

| 里程碑 | 我们建了什么 | 状态 |
|---|---|---|
| **M0 · 止血** | `s2s_digest` 回填;`msgId` 落进目标日志(投递可被 grep 验证);唤醒 dormant 会话时补全 `setup`(**不丢 preset 层**) | ✅ |
| **M1 · 构建正规化** | `pnpm run build` 一条链产出三份产物;`verify-bundle` 逐字节比对 + marker 断言 | ✅ |
| **M2 · 账本可用** | 持久消息账本替换进程内 200 条 Map;`inboxed → landed → consumed` 由目标日志推导;多源合并(账本 → 会话日志 → 进程内)且**每行标来源**;文案不再无条件说 Delivered | ✅ |
| **M3 · 账本健壮** | 崩溃恢复(`delivering` 行复位、`dead_letter` 不复活);保留策略;串行化 + CAS 防丢失更新;僵尸行 24h 出路 | ✅ |
| **M4 · 寻址升级** | lineage 血缘 + 独立工具 `s2s_latest`(交接后找到继任者)。**交接闸(T17)已按裁定移出**——其依赖的事件族在当前宿主 0 命中,属已退役机制 | ✅ |
| **M5 · 队列与视图** | 退避死信;只读会话历史面板(侧栏 + 浮层),由 host 半边**推送变化帧**驱动**而非轮询** | ✅ |

**当前批次(T20/T21)**:面板从"5s 自己轮询"改为 host 订阅两个进程内事件、每变化推一帧;本轮修掉了精确 SSE 路由缺 `requestBody` 导致请求在处理函数前就失败的问题,以及会话跳转**调了不存在的 `sessions.open`** 的问题。两项均已真机验收。

**与上游的路线差异(三条,不是"我们少了什么")**
- **可达性**:上游明确"**Live recipients only** —— 接收方不在线即失败,没有离线投递";我们做的是**入信箱 + 可拉起 dormant 会话**,且拉起时保 `preset` 层。
- **送达语义**:上游有 `delivered`/`failed`/`disconnected`,但**是内存态、不持久**;我们把 **`landed` 变成可由目标日志里的 `msgId` 推导的持久事实**,并把"写进信箱"与"已送达"**分开报**(`AGENTS.md` I1),另外给不可读日志单独一条僵尸出路。
- **界面**:上游有 Web 协作控制与 `/a2a` 命令面;我们**去掉命令面**,只留**只读**面板——读历史不唤醒会话、不写别人日志(`AGENTS.md` I3)。

**未做**
- `s2s-etiquette` skill(何时找谁、礼节与汇报规范)。
- 面板仍需人工翻页:单次请求读 8 个会话、每会话取最后 60 条(`MAX_SESSIONS_PER_REQUEST` / `MESSAGES_PER_SESSION`),渲染上限是**全局** 400 条(`FEED_RENDER_LIMIT`)。
- 与外部标准 A2A agent 互通(需独立网关,本包不做)。

## 与 dsh-call-session 的关系(黑板已合并,其余仍不并)

同一个宿主里装了另一个跨会话插件 `dsh-call-session`(registry 包,`0.1.8`)。两者**不是替代关系**,重叠只有一处,分工明确:

| 能力 | 由谁提供 | 说明 |
|---|---|---|
| 发消息 + 送达确认 | **本包** `s2s_message` / `s2s_reconcile` | 上游 `session_call` 用的是同一种 steer/followup 投递,但**不进账本** ⇒ 两条路径只有一条可确认。合并后只保留本包这条。 |
| 唤醒 dormant(保 preset) | **本包** `s2s_resume` | 上游 `session_call` 在目标空闲时也会唤醒,但**不复现 preset**。 |
| 大产物搬运(黑板) | **本包**(`src/board.ts` + `s2s_board`) | 原先靠上游:本包 `s2s_message` 的正文**必然进对方上下文**,6 KB 产物会污染,也没有"按需拉取"语义。现已移植:同一数据模型与保留话题前缀,`post`/`list`/`read`/`close`,并接上回传闭环。 |
| 创建同级 root 会话 | **宿主** `schedule_create`(`target.create`) | **不并**。宿主已有路径,但语义绑在 schedule 上;上游 `session_create` 已随 `dsh-call-session` 卸载。详见 §13。 |

- **方案与判据**:`docs/merge-call-session-and-dsh-0.3.0-plan.md`(含升级兼容与合并两部分、验收表、弃用顺序)。
- **上游**:`https://github.com/popu2do/dsh-call-session`,**MIT**,`Copyright (c) 2026 dsh-call-session Contributors`。**清洁室实现**:只借鉴行为契约(数据模型、保留话题前缀、容量、`list` 只回首行摘要不回正文),**未复制代码**;文件头登记了上游与差异。
- **与上游的四处差异(已实现)**:①`close` 只归档不删;②`list` 不回正文全文;③**满额拒绝新写**而不是静默淘汰最旧;④无 TTL/过期时钟、无防抖、无 web/host-gateway/client 半边。

## 升级兼容(DSH 0.3.0-rc.1 → rc.5)

**现在支持 `0.3.0-rc.1` → `0.3.0-rc.5`**(`peerDependencies` 为 `^0.1.0-rc.6 || ^0.2.0-rc.1 || ^0.3.0-rc.1`,rc.2–rc.5 都落在 `^0.3.0-rc.1` 内)。历史上本包曾被 `0.3.0-rc.1` 以 `plugin_manager` 的 `incompatible-version` 拒绝(一行未加载),原因不是宿主改名,而是当时 `peerDependencies` 只到 `^0.2.0-rc.1`。

**逐包比对(rc.1 → rc.2)**:`dsh-agent` / `dsh-llm` / `dsh-session` / `dsh-storage-domain` 只差 `package.json` 与 README;`dsh-tools` 差一条注释;`dsh-session-projection` 差两条注释(`lib/index.js` 无代码差异);`dsh-agent-loop` 只改了被废弃的 `agents` 配置项。所以"兼容 rc.1"不是推断,是这两个版本共用同一套接口。

**两个边界,写清楚免得被误读**:

- **不含 `0.4.0-rc.1`**。要支持它得加 `|| ^0.4.0-rc.*`,而那是未经 G7/G8 验证的加载路径。
- **区间会顺带放过小版本**(区间表达不了"只接受测过的版本") —— 所以 rc.4 与 rc.5 都是**单独实测**的,见本节末尾。

**一个已闭的缺口 + 一个仍存在的口径**:①`devDependencies` 已从 `0.1.0-rc.6` 抬到 `0.3.0-rc.5`(G1 现在编译的是与宿主同代的面);②`agent.followup` / `inject` / `status` / `inbox` 实际来自 `dsh-agent-loop` 的 `ReactLoopAgent`,不在 `dsh-agent` 的 `Agent` 上 —— 已把 `dsh-agent-loop` 显式声明进 `peerDependencies`(issue #2)。

历史背景:两处投影读接口在 `v0.2.3-alpha.4` 已被**移除**,本包用 `typeof` 守卫适配:

- `sessionProjectionCache.cachedSnapshot(header, keys)` → `sessionProjections.getProjectionsFromCache(header, keys)`
- `sessionProjectionCache.cachedPredecessorTitle(header)` → 无替代(同批移除)

两处都有 `typeof` 守卫,所以**不会崩、只会静默降级**(标题快路径退回逐会话读日志;`s2s_digest` 排序退回 `createdAt`),降级已变成 `s2s_status` 可读计数。设计与判据见 `docs/merge-call-session-and-dsh-0.3.0-plan.md` §1。

## 开发

```sh
pnpm install
pnpm run typecheck     # G1 · 0 错
pnpm run test          # 跑一遍,看输出(751 passed / 68 files)
pnpm run test:gate     # G2 · 同上跑一遍,但按"每个 spec 文件的用例数不得低于基线"判定
pnpm run build         # G3 · 三份产物,见下
```

| 产物 | 来源 | 大小 / SHA256 前 16 位 | 机制 |
|---|---|---|---|
| `lib/index.js` | `src/*.ts` | 375,317 B ／ `10756F17…` | tsdown(**剥** `//` 注释) |
| `lib/client.js` | `src/client/index.js` | 102,849 B ／ `03A15D753BE88496` | 字符串拼接(**不剥**) |
| `lib/s2s-history-host.mjs` | `src/host/index.js` | 16,784 B ／ `9CE328479EFB8A53` | 逐字节复制(**不剥**) |

> 三类产物机制不同,所以**"改注释会不会进产物"因文件而异**:后两者任何注释改动都会进产物。也正因如此,`pnpm run build` 不是只跑 tsdown——还要拼装 `lib/client.js` 并把 host 半边复制过去;只跑 `tsdown` 会重新输出**上一次**的产物。

**G2 为什么不是"不低于某个数"**:旧判据写"不低于 125",而当时套件已经有 616 个用例——**删掉 491 个也照样过**。现在的判据按 `tests/.baseline-g2.json` **逐文件**比对:任何 spec 文件少一个用例、或整个文件消失,都会让 `test:gate` 退出码 1。基线只许通过 `pnpm run test:baseline` 主动重录,重录会留下这份 JSON 的 diff。
它**测不到**什么:某个 spec 文件用例数不变、但断言被掏空——那只能靠变异测试(注入已知回归,确认套件变红),没有自动化。

## License

MIT。

**rc.4 与 rc.5 都已实测（本项目自己的读数）**：

| 宿主 | 日期 | G1 | G2 | 产物 `lib/index.js` | 与上一档对照 |
|---|---|---|---|---|---|
| `0.3.0-rc.4` | 2026-12-19 | 0 | 759/759(70 文件) | `4E658B14 / 380,693` | 与 rc.2 **逐字节相同** |
| `0.3.0-rc.5` | 2026-12-25 | 0 | 774/774(73 文件) | `36E192C8 / 409,458` | 与 rc.4 **逐字节相同** |

两次结论一致：**产物字节相同 ⇒ 这几个小版本在本包实际使用的类型面上没有变化，不需要改代码**；peer 区间 `^0.3.0-rc.1` 本来就覆盖它们。注意这只是"我们用到的那部分接口没变"，不等于宿主 `d.ts` 全集没变。**端到端（G7/G8）在换宿主大版本时仍须重跑**。
## 11. 批次收集(`s2s_batch`,对应 issue #5)

**要解决的问题不是"消息太多",而是"每条消息各自唤醒一次"**：N 条入站 = N 个排队轮次，正文 0 字也各付一次模型调用（#5 实测 4 条 → 4 次调用）；而 `s2s_expectations` 是**逐请求**的，8 个成员就是 8 个等待、8 次超时通知，没有任何机制能合并。

```text
# 负责人：开一批
s2s_batch {action:"open", key:"build-42", members:"session-a,session-b", timeout_seconds:3600}
  → batch-xxx — 2 member(s), deadline …

# 成员：交结果（不发消息、不唤醒任何人）
s2s_batch {action:"submit", batch_id:"batch-xxx", text:"构建通过，日志见 …"}
  → stored. Still waiting on 1 member(s). No message was sent …

# 负责人：查（读到也会结算已超时的批次）
s2s_batch {action:"status", batch_id:"batch-xxx"}
```

### 11.1 四条硬规则

1. **`submit` 不发消息**——结果落在板话题 `batch:<id>`；一批只发**一条**通知。这条是整套设计的意义所在。
2. **通知靠原子领取，不靠"收齐就发"**——`claimedAt` 在账本串行链里 CAS；两个成员同时交齐、或巡检重放，都只会产生一行通知。
3. **迟交只留档、不改结论**——超时后的提交写入板（可读），但批次的 `status`/`missing` 不再变化。
4. **不承诺 exactly-once**——账本与宿主不是一个事务；通知与期望通知共用同一条 at-least-once 通道（可能重复，不会静默丢）。

### 11.2 读面口径

- `collected 7/8` 表示**已存储且可读**，**不表示负责人已审阅**（I1）。
- `missing` 列出未交成员；非成员提交会单列在 `non-members:`（**不计入**，也不静默丢弃）。
- 同一 `(owner, key)` 重开同名单 → 复用；名单不同 → **拒绝**（否则会往调用方已改变的名册里收集）；已结算的批次不复用，新一轮是新批次。

### 11.3 到期结算在哪发生

在**已有的 30s 巡检**里（`expectations-timer.ts`）：只处理已过 `deadlineAt` 且未领取的批次，因此常规 tick 不产生额外 I/O。**不依赖负责人来读**——批次的存在前提就是负责人在忙。
## 12. 静默守望(`quiet-watch`,对"忘记回复"的兜底)

**要解决的问题**：消息发出去，对方干完活**忘记回复**——这不是记性差，而是把协议义务交给了一个没有记忆的执行者。任何"请记得回我"的措辞只能降低概率。

**机制**：收到请求 → 需要回复才观察 → **已回复即撤销** → 未回复且目标**转为静默**才触发一次兜底。

### 12.1 判据顺序(顺序即规格)

1. `cancelled` → 停。
2. **已回复** → 停(撤销观察)：显式回信**已落地**，或黑板上已有该 `requestId` 的板答。
   `inferred` 候选**不算**已回复(I1)。
3. 请求**未落地** → 不判(时钟未开始)。
4. `openTurn` 或距最后事件 < 静默窗口 → 继续观察。
5. 否则 → 触发**一次** `[s2s-quiet]` 通知(通知 id = `quiet:<requestId>`，重启不重发)。

### 12.2 为什么是"静默"而不是这两个更省事的做法

| 做法 | 问题 |
|---|---|
| 单个 `turn/end` | 只说明**某一回合**结束；目标可能还有后续回合并最终回复 ⇒ 误报是结构性的 |
| 把固定 deadline 压短 | 目标**还在忙**也开火；本仓轮长 p90 675s > 600s ⇒ 误报是结构性的 |
| **静默窗口** | 只在目标**真的停下**且无回信时开火，且**可撤销** ⇒ 误报更少、常见情形更早 |

### 12.3 数据来源：必须现读日志

账本里的 `sessions` 表**只有定义与注册，全仓没有任何写入点**(2026-12-19 核查) ⇒ 它读出来永远是空表，用它做判据等于永不触发。因此守望**现读目标会话日志**：成本 ∝ 未结期望数(通常 0–8)。

读不到(无 `sessionQuery`、读失败、形状不认识)一律判为 `unreadable` —— **"未观测到"绝不当作"静默"**，否则一次宿主形状变更就会变成一串误报。

### 12.4 默认关闭，显式开启

`quietWindowMs` 缺省 `0`(关闭)。**新通知种类不该在宿主没同意时冒出来**。开启方式(patch 配置)：

```yaml
- id: s2s-expectations
  name: dsh-s2s
  config:
    quietWindowMs: 120000      # 静默 2 分钟即判定；推荐值见 src/quiet-watch.ts
```

### 12.5 措辞红线

兜底通知只能写：**"目标已停止活动且没有关联回信"**。
**不得写"没处理"**——目标可能被打断、可能崩了、也可能干完忘了。能观测到的只有"没有回复"。

### 12.6 与其他能力的分工

| 场景 | 谁负责 |
|---|---|
| 多成员派工、要收齐 | `s2s_batch`(忘记 = `missing`) |
| 单点 1:1、要答复 | **静默守望** |
| 不需要回复的通报 | 不产生期望(见 §11 的回传闭环与 `reply_required` 方向) |
| 最终兜底 | 固定 `deadlineMs` 的 overdue 通知(不变) |

## 13. 会话创建(对应 issue #6):路在宿主,但绑在 schedule 上

**结论先给**:不并入本包。但"本包做不了"不是理由——**宿主本身就能造会话**,只是**模型能触达的那个入口叫 `schedule_create`**。

### 13.1 三条实测事实(宿主 `0.3.0-rc.4` 与 `0.3.0-rc.5` 各核一遍,结论一致)

**① 模型工具层只有 schedule 能造会话。** `@deepseek-ai/dsh-tool-schedule` 的 `schedule_create` 带 `target`:

```text
kind = "session"    → 投给已有会话,不造新会话
kind = "new_once"   → 首次投递时造一个会话,之后都投给它
kind = "new"        → 每次投递都造一个新会话
create = { cwd?, agentPreset? }        ← 全部参数就这两个
```

**② 服务层其实能造空会话。** `@deepseek-ai/dsh-api-session-controller` 的 `createSession(request)`:`request.sessionId` 缺省时直接 mint 一个新会话(`createMinted`),接受 `cwd` / `agentPreset` / 放置规则。`dsh-schedule` 就是这么调的:

```text
dsh-tool-schedule.schedule_create
  → dsh-schedule.createAgent(sessionId, create)      // 该工具包里就这三行
  → sessionController.create({ sessionId, cwd?, agentPreset? })
  → ctx.agents.create({ sessionId, agentOptions, meta: { cwd, agentPreset } })
```

**③ 模型侧没有任何 `create_session` 工具。** `dsh-tool-session-control` 只注册 `session_send_message`(只能发给**已存在**会话);`dsh-tool-session-query` 只读;subagent 那套造的是 **subagent 子级**,不是普通同级会话;`dsh-tool-agent-team` 是任务板。

### 13.2 所以"让会话来创建新会话"今天怎么做

用 `schedule_create`,把 `target` 写成三态之一(`create` 在两态里都是必填):

```jsonc
{
  "title": "…", "prompt": "…",
  "rrule": "DTSTART…\nRRULE:FREQ=DAILY;COUNT=1",
  "target": { "kind": "new_once", "create": { "cwd": "G:\\…", "agentPreset": "ptc" } }
}
```

**代价写清楚(这也正是本包不另造一个工具的理由)**:

- **要造会话,先造一个投递任务**:没有"只建会话、不带第一句 prompt"的模型入口。想要空会话只能走服务层 API(`ctx.sessionController.createSession(…)`),那不是工具,且要自己处理 preset 冲突/放置规则。
- **会话是投递的副产物**:`new_once` 在**首次投递**时创建会话;`new` 每次投递新建。语义绑在 schedule 上,不是通用的 create。
- **preset 组合面**:`agentPreset` 直接决定新会话的 preset 层——与 G8(唤醒保真)是同一块风险面。

### 13.3 结论

不新增 `s2s_create`:宿主已有路,再加一条等于**两个入口各自维护 preset 与放置规则**;本包定位仍是"唤醒已存在的会话"。真要"建一个空会话",那是宿主 API 的事,不是本插件的工具面。
