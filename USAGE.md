# dsh-s2s 使用手册

> 同宿主 session 互联 + 静止会话唤醒。裁剪 fork 自 @dpskh/a2a(见 README 鸣谢)。

## 1. 挂载(profile patch)

装**新**插件必须用 **`- insert:`** 形式,且 `name` 指向**可解析的 ESM 入口文件**(不能是目录):

```yaml
- insert:
    - id: dsh-s2s
      name: ./dsh-s2s/lib/index.js
      config:
        lifecycle:
          autoResume: allow         # s2s_resume 用 name(标题)点名即拉起投递
        budget:
          maxHops: 6                # 发送侧防回环
          ratePerMinute: 10
        schedule: {}              # 会话内定时注入(s2s_schedule),可选
```

- `name` **相对补丁文件所在目录**解析。放进 **profile 根**的 `cordis.patch.yml` 时:包由 pnpm 装进 profile ⇒ `./node_modules/dsh-s2s/lib/index.js`(本机部署实际用的这一条);把仓库 symlink 到 `<profile>/dsh-s2s` ⇒ `./dsh-s2s/lib/index.js`。
- **不要**把这段放进包内的 `cordis.patch.yml`:那里相对包目录,`./node_modules/…` 会多出一层,必然找不到。
- 浏览器半边还要额外一步——**相对 profile 根**再插一行(少了它只有模型工具、没有面板):

```yaml
- insert:
    - id: s2s-history-host
      name: './s2s-history-host.mjs'
```

  该文件由本仓库 `lib/s2s-history-host.mjs` 复制到 profile 根,不经打包。
- 改配置后**由用户在终端重启对应 profile**(agent 不得代杀前台进程)。

## 2. 配置字段

| 块 | 字段 | 默认 | 说明 |
|---|---|---|---|
| `lifecycle` | `autoResume` | `allow` | 对静止会话:`deny` 仅入信箱;`allow` 拉起+投递 |
| | `mailboxDir` | `~/.dsh/s2s/mailboxes` | 信箱根 |
| `budget` | `maxHops` | 6 | hop 上限,超过拒绝 |
| | `ratePerMinute` | 10 | 每 (from,to) 对每分钟上限 |
| `schedule` | `timerIntervalMs` | 1000 | 会话内定时注入轮询周期(0=禁用) |
| `expectations` | `deadlineMs` | 600000 | 请求的应答期限,**从请求真正 landed 的时刻算**;过期转 `overdue` |
| | `timerIntervalMs` | 30000 | 超时巡检周期(0=禁用定时器,只能手工触发);短于期限,所以逾期最多迟一个周期 |

缺席的块不挂载(按需加载);`lifecycle`/`budget` 未配置时对应功能关闭。

## 3. 模型工具(13 个)

按「先看清现场 → 再动手 → 再核对结果」排。工具的 `description` 以 `src/tools.ts` / `src/digest.ts` 为准,下表是它的中文转写 + 使用时机。

| 工具 | 作用 | 什么时候用 |
|---|---|---|
| `s2s_digest` | 列已知会话**各自停在哪一步**:标题、短 id、最后活动时间、最后事件类型、回合是否仍开着。**只有标题/id/类型/时间,没有消息正文** | 不知道「该找哪个会话接活」时首选;挑出目标后,正文再用 `s2s_history` 或 `session_event_read` 取 |
| `s2s_peers` | 列**当前项目**内在线的对端会话(标题+状态);默认本项目,`all=true` 列所有项目 | 要发消息/唤醒前,先拿准确的**标题**当地址 |
| `s2s_sessions` | 列**当前项目**内的已知会话(标题+短 id+三态 live-idle/live-busy/dormant);默认本项目,`all=true` 列所有项目 | 需要找 **dormant** 会话(peers 只列 live)或按 `query` 过滤时 |
| `s2s_latest` | 在一条 **lineage** 里取**最新**的那个会话:按 name(标题)或 `session_id` 锚定任一成员,宿主追溯其 lineage 并返回最近创建的合格成员;缺 `createdAt` 的成员报为 unrankable,永不被选中。只读,只寻址不发送 | **交接之后**:要把消息发给继任者,而不是被它取代的那个会话 |
| `s2s_message` | 按 **name(标题,现读)** 或 `session_id` 发消息(带预算检查);live 会话立即投递,dormant 会话入队,`autoResume=allow` 时同时拉起。**`expect_reply: true`** 为这条消息开一个请求(回执带 `requestId`);**`reply_to_request_id`** 把这条消息显式挂成某个请求的回信;**`priority`**(`high`/`normal`/`low`,默认 `normal`)只排**信箱**的交接顺序(目标 dormant 或 `autoResume=deny` 时才有意义),**不重排** live 目标 inbox 里已有的东西 | 常规投递。**投递回执 ≠ 已送达**,见下面的 `reconcile`;要等答复见 §7 |
| `s2s_resume` | 用 **name(标题)** 点名(主寻址)或 `session_id` 显式唤醒 dormant:入信箱;`autoResume=allow` 则 `AgentRegistry.resume` 拉起并把队列交给它 | 明确要让一个静止会话醒过来并处理堆积消息时 |
| `s2s_status` | **自检**:ledger 后端与是否打开、各会话队列深度、上次 resume 的 preset 结果、history 是否持久;`session_id` 给出时还报该会话的 `delivery:`/`activity:`/`consumption:` 三行,以及全局的 `expectations:`/`sweep:` 两行(超时巡检状态与交付保证)。数值是**取样快照**,会漂 | 投递/唤醒行为反常时先跑它——用来区分**真降级**与**静默降级** |
| `s2s_reconcile` | 按 `msgId` 是否真出现在目标**会话日志**里,把已登记投递从 `inboxed` 推进到 `landed`——这就是把「写进信箱」变成「已送达」的判定步骤。可重复调用:进度单调、终态行不复活 | 想知道消息**到底进没进**对方日志时(`s2s_message` 的"queued"只是入队) |
| `s2s_history` | **多源合并**的最近消息:ledger 打开时以 ledger 为权威,目标**会话日志**作为「无存储后端也能跨重启」的兜底,进程内 memory 也参与。每行标 `source`,某源查空会**显式说明**而不是看起来像"没有消息" | 要读消息内容/复盘往来时;也用于 ledger 未登记(untracked)的投递——那些 `reconcile` 看不到 |
| `s2s_schedule` | 会话内定时注入:`list` 列任务 / `create`(`every_seconds` 周期或 `at_iso` 单次)/ `cancel(job_id)` 取消 | 要给**自己或别的会话**安排一个稍后触发的动作 |
| `s2s_expectations` | 列**请求/回信**台账:每条的 `requestId`、对端、状态、回信观测(是否有候选/是否明确关联)、逾期时刻、通知任务。`cancel: true` + `request_id` 可撤销一个等待 | 发过 `expect_reply` 后想知道**有没有回、回没到、超没超时**时;不用去看对方会话(见 §7) |
| `s2s_inbox` | 看/撤**还排在信箱里**的消息:只有目标 dormant 或 `autoResume=deny` 时才落在那儿。`list` 按**交接顺序**列出(先 `high`、再 `normal`、后 `low`,同档内按到达时间),每条带 age / mode / from / priority;`withdraw`(需 `session_id` 指向收方)先问账本再动文件:行可撤 ⇒ 删文件 + 注销行;行已交接 ⇒ 拒;行已终态/并发改/无行/账本未开 ⇒ 按各自真实结果回话,都不假称成功 | 想知道「我发出去的东西**还在排队**吗」,或要收回一条还没交出去的消息时。**已交给 live 目标的消息撤不回来**:`withdraw` 报 `S2S_NOT_RETRACTABLE` 并给出真实状态(`inboxed`/`landed`/`consumed`),不假装成功(见 §9) |
| `s2s_board` | **共享黑板**(移植自 `dsh-call-session`):`post` 留一条持久笔记、`list`/`read` 读、`close` 归档;**`post` 带 `request_id` 即回传闭环**——由回信方自己点名它回答的是哪个请求, 黑板条目是双方都能读的持久产物, 请求方的期望据此关闭 | 要让别的会话"看到"你留下的状态, 而不是赌一条消息能排到队; 想让请求方不用猜就能确认答复 |

## 4. 唤醒静止会话流程(name 为主寻址)

1. `s2s_sessions` 看每个会话的**标题**(即你改的名,如「开发」),不用记 id;**默认只列当前项目**,要看别的项目加 `all: true`(`s2s_message`/`s2s_resume` 仍可按 name/session_id 跨项目点名)。
2. `s2s_resume` `{ name: "开发", text, from? }`:
   - **标题是用户可随时改的**,但解析读的是**缓存的标题**(宿主的零 I/O 投影缓存,`sessionProjectionCache.cachedSnapshot`),所以**改名在下一个标题检查点后生效**,不是同一瞬间;这正是把"每个会话都读一遍日志"从寻址里去掉的代价。要立刻点名刚改名的会话,用它的完整 `session_id`(形如 `session-<uuid>`)。
   - `autoResume=allow`:拉起会话 → `agent.followup`(空闲)/`inject`(忙碌)投递 → 清空信箱。
   - `autoResume=deny`:仅入信箱 `~/.dsh/s2s/mailboxes/<sessionId>/*.json`,会话重开时自动 drain。
   - **同名冲突**:返回 ambiguous + 候选列表,用 `session_id` 精确点名;无匹配:返回 not-found + 所有带标题会话供选。
3. 拉起的会话**保留在 live-idle**(不自动归眠;OQ-5 语义未尽)。

## 5. 验证

- 单元/集成:插件内 `pnpm run typecheck`(0 错)+ `pnpm run test:gate`(**728 passed / 66 files**,逐文件基线在 `tests/.baseline-g2.json`)。
- profile 载入:`dump-config` 应见 `dsh-s2s` 行且**无** `entry "dsh-s2s" not found`。
- 全链路:重启 profile 后,在任一会话的工具列表应出现 `s2s_*` **13 项**(`src/tools.ts` 注册 12 个 + `src/digest.ts` 的 `s2s_digest`)。
- 浏览器半边:profile 根要有 `s2s-history-host.mjs` 那一行挂载(见 §1)。缺它时模型工具照常可用,但面板取不到消息——**面板不实时,先查这一行在不在**。

## 6. 只读会话历史面板(浏览器)

DSH Web 的两个入口渲染同一个面板:**侧栏底部的入口**(`sidebar.footer.action`)与**可并存的浮层**(`shell.overlay`,`id=s2s-dock`)。浮层是叠加的,不是替换;它只在卡片上接收指针事件,其余区域点击穿透,所以浮层开着时应用仍可操作。

- **实时**:面板打开 host 半边的 `/api/s2s-history/events`(SSE)。host 订阅两个进程内事件——`domain/changed`(只认 `s2s` 域)与 `session/event`(只认 `user/message`/`assistant/message` 且 append 面)——每来一次变化推一帧,面板据此重读。**不轮询**。
- **降级**:流不可用(host 半边没挂、浏览器不支持 `EventSource`/流式 fetch、或并发流达到上限 `MAX_STREAMS = 8` 被拒)**不静默**:状态行会写明正按兜底间隔重读。看到"降级"时不要直接判功能坏了,先看 host 那一行挂载与并发流数。
- **跳转**:点一条会话即跳到该会话(`uiWorkspace.openSession`)。
- **只读**:面板只读会话历史,**不唤醒**会话(`sessionQuery.readSession()` 回放校验但不让会话变 live),也不改写任何日志。
- **容量**:单次请求最多读 `MAX_SESSIONS_PER_REQUEST = 8` 个会话,每会话取最后 `MESSAGES_PER_SESSION = 60` 条(`src/host/index.js`);渲染上限是**全局** `FEED_RENDER_LIMIT = 400` 条(`src/client/index.js`)。超出部分需人工翻页。

## 7. 请求/回信与超时(expectations)

目标是让**发送方不翻对方会话**也能回答:送到了吗?动了吗?回了吗?超时了吗?

### 7.1 用法

```text
# A 侧:发一条请求
s2s_message(name="对端", text="…", expect_reply=true)
  → 回执给出 requestId=req-…,正文末尾会附带 [s2s-request] 附注(含 requestId 与 from-session)

# B 侧(收到附注后):显式回信
s2s_message(session_id="session-<A 的真实会话 id>", text="…", reply_to_request_id="req-…")

# A 侧:查看
s2s_expectations(request_id="req-…")        # 单条
s2s_expectations(session_id="session-<B>")  # 按对端列
s2s_expectations(request_id="req-…", cancel=true)   # 不再等这条
```

### 7.2 五种读数互不冒充(投递 / 活动 / 消费 / 回信 / 等待)

| 读数 | 位置 | 含义 |
|---|---|---|
| `delivery` | `s2s_status(session_id=…)` | 消息**真的进了对方日志**(`landed`);`inboxed` 不算 |
| `activity` | 同上 | 对方在落地之后**跑完过一轮**(`acted`);**不是消费证据** |
| `consumption` | 同上 | **恒为 `unknown(consumption-unobservable)`** —— 本机没有可靠消费证据,禁止用 `activity` 冒充 |
| `reply` | `s2s_expectations` | `none` / `inferred`(候选) / `explicit(awaiting-landing)` / `explicit` / `explicit(late)` / `unknown` |
| `status` | `s2s_expectations` | `pending` / `replied` / `overdue` / `cancelled` |

### 7.3 五条硬规则

1. **关闭等待 = 显式关联 AND 回信已在请求方日志 `landed`**。关联了但没到(`queued`/`dead_letter`)仍然是 `pending`。
2. **推断回信只用于观测**:`inferred` 会渲染成候选,但**不关闭等待,也不阻止超时** —— 否则一条无关回信就能让真没回的请求逃过超时。
3. **只有显式关联才算答复**:多个未关联请求同时开着时,系统报 `ambiguous` 并**拒绝猜**;此时用 `cancel` 撤掉死掉的那条,不要靠猜。
4. **逾期从请求真正 `landed` 的时刻算**,从创建时刻算会把投递耗时算成对方的错。**未被确认落地就永不判逾期**。
5. **迟到回信不抹掉逾期事实**:`overdue` 之后收到显式回信 → `replied`,同时**保留** `overdueAt`。

### 7.4 超时通知

定时器每 `expectations.timerIntervalMs`(默认 30s)巡检一次:到期的请求转 `overdue`,并向**请求方**投递一条
`[s2s-expect] requestId=… OVERDUE …`(正文说明"无需处理",且迟到回信仍会关闭它)。

- **交付保证:at-least-once**。通知任务**先落盘 `pending` → 再发 → 再标 `delivered`**,所以最坏情况是**重复一次**,不会静默丢失。
- 重复窗口 = 发送到标记之间;`notification` 行的 `attempts > 1` 就是重复的痕迹。**不承诺恰好一次**(通道没有幂等)。
- 通知的 `msgId = notif-<requestId>`,可按 `s2s_history` 对上账。
- 手工核对:`s2s_status` 的 `expectations:`(已投递/待发数 + 保证声明)与 `sweep:`(`armed`/间隔/`ticks`/上次结果)。

### 7.5 延迟来自哪里(2026-12-18 实测)

| 量 | 读数 |
|---|---|
| 发出 → 进入目标日志(1023 条) | 中位 **0.23s** ｜ p75 5.9s ｜ p90 **25s** ｜ p99 1674s ｜ 最大 89266s |
| 延迟分布 | `<1s` 625(61%)、`1–10s` 209、`10–60s` 131、`1–5min` 41、`>5min` 17 |
| 轮时长(turn/start→turn/end,1081 轮) | 中位 **121s** ｜ p75 274s ｜ p90 **675s** ｜ p99 3862s ｜ 最大 21942s |

| 发送→落地,按投递时机拆开 | **轮边界**(该轮第一批输入,`queue`):n=654,中位 **0.16s**,p90 0.66s,p99 187s,最大 89228s ｜ **轮中注入**(轮内已有 assistant/tool 事件,`steer`):n=369,中位 **9.07s**,p90 76.3s,p99 7354s |

三条结论:

1. **目标空闲时几乎是即时的**(61% 不到 1 秒)——broker 在进程内直接交接,没有网络/轮询环节。
2. **两种模式等的不是同一个东西**:`queue` 等**整轮结束**(轮边界),`steer` 等**下一个 step 边界**。轮边界的中位延迟很小(0.16s),是因为消息到达时目标多半空闲,那一刻就是边界;**目标正在跑轮时,`queue` 要等那轮走完**——本机轮长中位 121s、p90 675s,所以那批消息才显得「排队好一会」(轮边界样本里 >60s 的 23 条即此事)。`steer` 的等待=当前 step 的剩余时间,实测中位 9s。
2. **目标正在跑一轮时,`queue`(默认)把消息放进 `inbox.nextTurn`,必须等当前轮结束才被取走。** 等待上限 ≈ 该轮剩余时长,而本机典型轮长是 **2 分钟、p90 11 分钟** ⇒「排好一会」是这件事,不是丢包,也不是状态没刷新。
3. **长尾(17 条超 5 分钟,最长 24.8 小时)主要是 dormant 会话的信箱等待**:`autoResume=deny` 时消息只入信箱,要等会话被重开;要即时就用 `autoResume=allow`(发消息会顺带拉起)或 `s2s_resume` 点名。

**想「不等」只能换语义**:`mode: 'steer'` 在**下一个 step 边界**注入,延迟降到秒级;代价是 (a) **没有投递保证**(所在轮被取消则丢弃), (b) 目标把它当**轮内备注**,不是新任务。两种模式之间没有中间档:要么打断当前任务,要么等它结束。

**状态同步另有一层**:`landed` 由 reconcile 推进(投递后 8s 复核 + 30s retry 巡检 + 1h sweep + 启动自检),所以 `s2s_status` 的 `delivery:` 可能比真实落地再晚最多一个巡检周期;要立刻确认就调 `s2s_reconcile`。

### 7.6 边界(不做)

- **不抓会话正文、不抓思维过程、不抓工具原始输出**。
- **不自动回传**:已实测裁定「一个回答无法唯一归属到一条请求」——含入站消息的回合里 23.8% 消费了 ≥2 条请求,仅 2.0% 是"一入一出",所以 A 侧只能看到"有没有可信地收到一个回信",**不会被自动转发对方的回答**。

## 8. 限制

- **同宿主/单进程**拓扑;跨进程/跨机 DSH 请用上游 @dpskh/a2a;非 DSH 标准 A2A agent 需网关类插件。
- 与非 s2s 的 mesh(`a2a_*`)勿同挂:双 hub/双工具族/重复 presence。
- 命令面 `/s2s` 已随裁剪移除;live 多会话 join 依赖工具直连与 future broker。

## 9. 排队消息的优先级与撤回

消息只有**还没交给宿主**的时候才归本插件管。目标 dormant,或 `lifecycle.autoResume` 为 `deny`,它才落进信箱 `~/.dsh/s2s/mailboxes/<sessionId>/<15 位 createdAt>-<msgId>.json`(一个文件一条,前缀让 `readdir` 本身就是时间序);`drain` 读一条删一条交给宿主。live 目标的投递走 `agent.followup`/`inject`,消息随即进了**对方的 inbox** —— 那一刻起它就不在本插件手里。

- **优先级只作用于信箱**:`s2s_message` 的 `priority`(`high`/`normal`/`low`,默认 `normal`)决定**交接顺序** —— drain 时先交 `high`,再 `normal`,最后 `low`;同一档内仍按到达时间。**字段出现之前写下的旧条目按 `normal` 算**。它**不重排**已进入 live 目标 inbox 的东西:那个队列是宿主的。
- **硬边界**:已交接的消息活在宿主 inbox 里,重排或抽出等于**写别人的队列**(`AGENTS.md` I3)。所以 `s2s_inbox` 的 `withdraw` 只对**还在信箱**的条目生效,并且**先问账本再动文件**:
  - 行是 `inboxed`/`landed`/`consumed` ⇒ 报 `S2S_NOT_RETRACTABLE` 并给出真实状态,**一个文件都不删**;
  - 行是 `cancelled`/`dead_letter`/`legacy_unverifiable`(这类恰恰**会保留文件**) ⇒ 已不可投递,只清残留文件,回执明说"账本行未变",**不说"已离开信箱"**;
  - 行被并发写(`conflict`) ⇒ **什么都不删**,让人重试;
  - 账本没有这一行(`not-found`) ⇒ 文件才是权威,删文件并说明"没有可注销的行";
  - 账本未打开 ⇒ 只删文件,并明说**行状态未变**。
  任何一条分支都不许把"没办成"写成"办成了"(`AGENTS.md` I1)。
- **三种 `cancel` 互不冒充**:`s2s_schedule cancel` 撤的是**定时任务**(`job_id`);`s2s_expectations cancel` 撤的是**一个等待中的请求**(`request_id`);`s2s_inbox withdraw` 撤的是**一条还排在信箱里的消息**(`msg_id`)。作用对象不同,拿一个解释另一个必然读错。

```text
# 看:按交接顺序列出 high → normal → low(同档按到达),带 age / mode / from
s2s_inbox {action:"list", session_id:"session-..."}

# 撤:session_id 必须指向收方(信箱是收方的);已交接的报 S2S_NOT_RETRACTABLE,不给假成功
s2s_inbox {action:"withdraw", msg_id:"m-...", session_id:"session-<收方>"}
```

`list` 的 `session_id` 省略时读**本会话**的信箱。`withdraw` 的 `session_id` **必须**给出并指向**收方** —— 文件在收方目录里,省略只会去自己的信箱找,必然找不到。`msg_id` 来自发送回执或上一次 `list`;匹配按**解析出的完整 `msgId`**,不是文件名子串(真实 id 形如 `m-<epoch>-<后缀>`,子串会删掉另一条)。

## 10. 共享黑板与回传闭环(移植自 dsh-call-session)

黑板是一份**双方都能读的持久文件**(默认 `~/.dsh/s2s/board.json`), 数据模型沿用 `dsh-call-session@0.1.8`:
`{ version, updatedAt, posts: [{ id, topic, content, author, createdAt, status, requestId? }] }`。话题带命名空间, `telemetry:` / `call:` / `sys:` 为**保留前缀**, 写入即拒。

- **写**: `s2s_board {action:"post", topic:"task:build", content:"..."}` —— 写入是 tmp+rename 原子落盘, 同一进程内用串行链, 带 `expected_rev` 时是 CAS(过期即拒, 不覆盖别人的写)。
- **读**: `list` 按时间倒序(默认 20 条, 上限 100); `read` 报总条数与当前 rev。
- **归档**: `close` 只把状态改为归档, **不删**; 满了不静默丢最旧的一条, 而是拒绝新写并说明原因。

### 10.1 回传闭环(为什么它能闭环, 而 `auto_return` 不能)

C4 的实测结论是「一个回答**无法唯一归属**到一条请求」(688 个含入站回合里只有 2% 是一入一出), 所以自动回传被放弃。
黑板换了个方向: **由回信方自己点名**它回答的是哪个请求 ——

```text
# B 侧(回答方):把结果贴到黑板, 并写明它回答 req-...
s2s_board {action:"post", topic:"task:build", content:"构建通过, 详见 ...", request_id:"req-..."}

# A 侧(请求方):无需认领
s2s_expectations {request_id:"req-..."}
  → reply: board ... ｜ status: replied
```

- 关闭条件是 `boardReplyPostId` 存在, **不需要**"回信落进本会话日志"这一步 —— 台账条目本身就是双方可读的产物, 与"猜哪条 assistant 消息是答复"是两件事。
- 迟到的黑板答复**保留 `overdueAt`**, 显示为 `board(late)`; 已 `cancelled` 的请求不会因为黑板答复而复活。

### 10.2 宿主兼容(0.3.0-rc.1 → rc.5)

`peerDependencies` 的三段区间 `^0.1.0-rc.6 || ^0.2.0-rc.1 || ^0.3.0-rc.1` **覆盖 0.3.0-rc.1 到 rc.5**:
rc.1↔rc.2 之间, 六个 peer 包只有 `package.json`/README/注释差异(`dsh-tools` 一条注释、`dsh-session-projection` 两条注释、`dsh-agent-loop` 只改了被废弃的 `agents` 配置项)。**0.4.0-rc.1 不在区间内**; 区间本身表达不了"只接受测过的版本", 所以 rc.4 与 rc.5 都是单独重跑门禁取证的: 两档的 `lib/index.js` 都与上一档**逐字节相同**(rc.4 `4E658B14/380,693`; rc.5 `36E192C8/409,458`) ⇒ 我们用到的那部分类型面没变。**端到端(G7/G8)在换宿主大版本时仍须重跑**。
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
