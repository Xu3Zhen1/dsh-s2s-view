# 兼容 DSH 0.3.0-rc.1 + 合并 dsh-call-session 黑板 + 回传闭环 —— 三方案

> 状态（as-of 2026-12-14）：**方案 A 已全部上线并通过验收**（4 个断裂已修、G7 与 G8 均通过、
> 门禁 671/62、`lib/index.js` `16F1007C / 292,903`、pin `aab5c9f2`）；**方案 B 未开始**
> （黑板的独立定位不变）；**方案 C 已定契约、未编码**（见 §3）。
> §1.1 是升级前的现状记录，**最新实测结果见 §5**。三条线互不混合。
> 依据全部来自实测（`plugin_manager`、包内 grep、运行时探针、`board.json`），不来自推测。
> 日期 2026-12-14。

---

## 0. 结论摘要

| 事项 | 裁决 |
|---|---|
| **先做哪个** | **先修 0.3.0 兼容**。插件当前 `incompatible-version` 被拒，一行未加载；任何合并都不可验证。 |
| **合并什么** | 吸收三种行为，按 B3 拆为四个工具：`s2s_board_post/list/get/clear`（共用前缀）。 |
| **不并什么** | `session_call`（与 `s2s_message` 重复且**无送达确认**）、`session_create`（与"唤醒已存在会话"的定位冲突）、上游 Web 看板 UI。 |
| **要不要复制代码** | **不复制**。只借鉴行为契约，按本仓不变量重写。若将来确需复制，必须保留 MIT 版权头并在此登记。 |
| **上游** | `github.com/popu2do/dsh-call-session`，MIT，Copyright (c) 2026 dsh-call-session Contributors，实测版本 **0.1.8**（CHANGELOG 记为 2026-10-10）。 |
| **三条线不混合（定案）** | **A 管兼容性验收成果，B 管黑板的独立定位，C 管请求与回复闭环。** 任何一条线的改动不得借用另一条线的状态。 |
| **方案 C 的核心不是加状态** | 是让发送方**不读对方会话**就能区分「未送达 / 已送达未见处理 / 已观察轮次结束未回传 / 推断关联回信 / 明确关联回信 / 已超期 / 证据不足」。 |
| **C 明确不做** | 阻塞式 RPC（发出去等回信的同步调用）。理由见 §3.10。 |

---

## 1. 方案 A：兼容 DSH 0.3.0-rc.1

### 1.1 现状判据（实测原文）

`plugin_manager` 报告：

```json
{"name":"dsh-s2s","version":"0.4.0-s2s-view.15","enabled":true,"installed":true,
 "error":{"code":"incompatible-version",
  "incompatible":[{"name":"dsh-s2s","version":"0.4.0-s2s-view.15",
   "runtimeVersion":"0.3.0-rc.1",
   "requirements":{"@deepseek-ai/dsh-agent":"^0.1.0-rc.6 || ^0.2.0-rc.1", ...}}]}}
```

`enabled:true` 只是保存的选择，`error` 才是裁决。**本插件当前 0 个工具被注册。**

### 1.2 被移除的接口（在 0.3.0-rc.1 的包内实测，不是读指南推断）

| 接口 | 本仓用法 | 0.3.0-rc.1 实测 |
|---|---|---|
| `sessionProjectionCache.cachedSnapshot(header, keys)` | `src/discovery.ts:440`、`src/digest.ts:242` | `@deepseek-ai/dsh-session-projection-cache@0.3.0-rc.1` 内 **0 命中** ⇒ **已移除** |
| `sessionProjectionCache.cachedPredecessorTitle(header)` | `src/discovery.ts:441` | 同上，**0 命中** ⇒ **已移除** |
| `sessionProjections.snapshot(session, keys)` | 未使用 | 存在（`lib/index.js:285`） |
| `sessionProjections.getProjectionsFromCache(header, keys)` | 未使用 | 存在（`lib/index.js:304` 文档面） |

对应升级指南：`docs/upgrade-guide/v0.2.3-alpha.4/session-state-map`、
`.../projection-cache-cached-snapshot-options`，过渡项见
`v0.2.2-alpha.2/projection-snapshot-scope`。

### 1.3 后果（为什么必须改，而不是"反正有守卫"）

两处代码都有 `typeof ... === 'function'` 守卫，所以**不会崩，只会降级**：

- `discovery` 的 L1 标题快路径失效 → 退回 L3 **逐会话读日志**（历史实测 238 会话约 4.7 s）
- `digest` 的 `updatedAt` 排序键失效 → 退回 `createdAt` → 有界页可能漏掉"旧但最近活跃"的会话

**这正是危险的地方：不报错。** 因此在方案里把"降级可见"列为必做项，而不是可选项。

### 1.4 改动设计

**单一适配器**（新增 `src/projection-read.ts`，`discovery.ts` 与 `digest.ts` 共用）：

```
readProjectionTitle(header) -> { title } | undefined
 1) sessionProjections.getProjectionsFromCache(header, ['title'])，未命中再传 {acceptLowerFormatVersion:true}
 2) sessionProjectionCache.cachedSnapshot(header, ['title'])，未命中再试 cachedPredecessorTitle(header)
 3) undefined                                                                          // 交给各自 L3/回退
```

- 两形态都试，因此**同一份代码可跑 0.2 与 0.3**，回退不需要回滚代码。
- `digest.ts` 走同一模块的 `readProjectionUpdatedAt`。0.3 的 `values.title` 是 string|null，不能拿它读时间；改读 `sessionData.getStatesFromCache(header, ['titleSnapshot'])?.states.titleSnapshot?.updatedAt`，再尝试旧对象值。只影响入页，打印仍报日志 `lastAt`。
- **失败不抛**：适配器内部吞掉异常并计数（沿用 `discovery.ts` 既有做法），由下面第 2 项呈现。

### 1.5 必做：把降级变成可观测（G9）

`s2s_status` 新增一行：

```
projection-cache: fromCache=N cachedSnapshot=M predecessor=P fallbackL3=K titleMiss=T stateTime=S legacyTime=L timeMiss=U errors=E (lastPath=…)
```

计数自模块加载起累计。前三项为新、旧、旧前驱标题命中（含明确无标题）；fallbackL3 是实际发起的单条读，titleMiss 是有 header 但缓存无答案；stateTime/legacyTime/timeMiss 分别为新旧时间命中和无时间，errors 为可选接口异常次数。全零也可能是尚未查询或只命中 L0。
配套测试：三个 fake（只有新 API / 只有旧 API / 两者都无）各断言一次，并断言计数出现在状态行里。

### 1.6 peer 范围与风险

```
"@deepseek-ai/dsh-*": "^0.1.0-rc.6 || ^0.2.0-rc.1 || ^0.3.0-rc.1"
```

- **否决**"像上游那样不声明 dsh-* 范围"：那样升级永不被挡，但**真不兼容时静默出错**——本仓三不变量（I1 如实、G9 不静默降级）与它冲突。
- 残留风险：0.3.0-rc.1 的**其它** break 本文未穷举。兜底不靠文档，靠实测：
  - **G7**：真实投递 → `s2s_reconcile` 得 `landed ≥ 1`
  - **G8**：唤醒 dormant 目标 → `preset=as-recorded`
  - 若 G7/G8 任一失败：**撤回 `|| ^0.3.0-rc.1`**，保持 0.2 声明，把失败形态写进本文"实测记录"一节。

### 1.7 验收判据（逐条可跑）

1. `plugin_manager` 中 `dsh-s2s` **无 `error`**，且 `rows` 非空。
2. 工具可用：`s2s_status` 回 `handshake fired=1`。
3. 对已知有缓存且未命中 L0 的会话执行发现和摘要，对比两次状态，确认 `fromCache` 和 `stateTime` 分别增长。
4. G1 `typecheck` = 0；G2 `test:gate` 不减；G3 build + `verify-bundle ×3`。
5. G7 / G8 如上。
6. 产物三锚与 `scripts/deploy-lib.mjs --dry-run` 一致。必须安装带新版 peer 声明的完整包，仅同步 lib 不会解除拒载。

---

## 2. 方案 B：合并黑板（吸收 `board_*`）

### 2.1 出处与许可

| 项 | 值 |
|---|---|
| 上游 | `https://github.com/popu2do/dsh-call-session` |
| 许可 | **MIT**，`Copyright (c) 2026 dsh-call-session Contributors` |
| 实测版本 | `0.1.8`（CHANGELOG：2026-10-10） |
| 本机安装形态 | profile 依赖 `dsh-call-session@0.1.8`（registry），`board.json` 在包目录内 |
| **取用原则** | **清洁室**：只取行为契约（字段语义、容量/过期策略、只回标题不回正文的拉取方式），**不复制其代码**。 |

> 若实施时发现必须复制某段代码：在该文件头保留 MIT 全文与上述版权行，并在本节追加"借用了什么、来自哪个文件"。**没有这一步就不许复制。**

### 2.2 收什么 / 不收什么

| 上游能力 | 收？ | 理由 |
|---|---|---|
| `board_post`（发布大文本产物） | ✅ | s2s 结构上做不到：`s2s_message` 的正文**必然进对方上下文**，6 KB 产物会污染；s2s 也无"按需拉取"语义 |
| `board_list`（按需拉取） | ✅ | 同上；且要保留"默认只回标题/大小/摘要"的形态 |
| `board_clear`（归档/清理） | ✅ | 与既有"终态不复活、只归档不删"一致 |
| `session_call` | ❌ | 与 `s2s_message` 同一投递习语（steer/followup），但**不进账本** ⇒ 两套路径只有一套可确认 |
| `session_create` | ❌ | 本仓定位是**唤醒已存在会话**，不是造 root 会话；且涉及 preset 组合（G8 面），风险高 |
| Web 协作看板 UI | ❌ | 本仓客户端是轻量面板，不自建全局面板 |

### 2.3 黑板真实用途（为什么要收）

`board.json` 现存 **3 条真实条目**，构成一次完整交付：

| id | 大小 | 内容 |
|---|---|---|
| `post-1796651687580-falw9g` | 6109 字符 | Pelican SVG **源码**；正文记"pwsh PTY 挂了，无法直接写 `F:\DSH\TTA\pelican-bicycle.svg`" |
| `post-1796654863936-q6w5le` | 346 字符 | `[落盘回报]`：已写入、5919 字节、UTF-8 无 BOM、LF |
| `post-1796654954725-m844cm` | 349 字符 | `[落盘回报]`：5918 字节、按原样写入、sha256 `39ffd9bc…` |

⇒ 黑板被当成**跨会话大产物搬运的兜底通道**，并有落盘校验回报。这不是试验残留。

### 2.4 数据模型（新表，与 `messages` 零耦合）

`posts`（domain table，字段风格对齐 `src/ledger-schema.ts`）：

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | string | `post-<epochMs>-<rand>`，与上游同形，便于迁移 |
| `topic` / `tags` | string / string[] | 检索面 |
| `content` | string | 正文；**只在单条读取时返回** |
| `contentBytes` / `sha256` | number / string | 让拉取方能校验（上游实践要求） |
| `authorSessionId` / `authorTitle` / `authorWorkspace` | string | 归属，供 `board_clear` 授权判断 |
| `createdAt` / `expiresAt?` | number | 过期只归档，不删 |
| `status` | `active` \| `archived` | 与账本终态风格一致 |
| `scope` | `workspace` \| `global` | 默认 `workspace` |

容量：`maxPosts` 默认 **200**（对齐上游 `maxCapacity`），进 `LEDGER_LIMITS` **单一落点**，
并同步 `ledger-schema.spec.ts` 的"每常量只有一处定义"断言。

### 2.5 新增不变量（不碰 I1–I3）

- **B1** board 是**内容存储**，不得混进 `messages` 表；board 任何失败**不得影响投递**（沿用"记账永不压过投递"）。
- **B2** `board_post` 回执只声明**已存**；**禁止**出现 `delivered` / `landed` 字样。
- **B3** `board_list` 默认**只回** `id/topic/tags/contentBytes/sha256/createdAt/author`，**不回正文**；正文用 `board_get(id)` 单取。这条是**与上游的关键差异**，必须写进工具描述。
- **B4** `board_clear` 只归档；仅作者会话或显式 `force` 可归档他人条目；**不物理删除**。
- **B5** 过期条目：`expiresAt` 到期转 `archived`，由既有 sweep 推进（不新起定时器）。

### 2.6 现有黑板数据迁移

一次性脚本 `scripts/import-board-json.mjs`：
1. 读 `board.json`（3 条），逐条 `upsert` 到 `posts`；
2. **保留原文件不动**（只读，不改写、不删除）；
3. 打印导入条数与 id 列表，供人工核对；
4. 幂等：同 `id` 重复导入覆盖同一条，不产生重复。

### 2.7 弃用顺序（先共存，后卸载）

| 阶段 | 动作 | 判据 |
|---|---|---|
| 0 | 修 0.3.0 兼容并上线 | §1.7 全绿 |
| 1 | 新增 `s2s_board_*`，与 call-session **共存** | 四工具可用；核对导入前源记录数和 id；`board_list` 不回正文，`board_get` 单取 |
| 2 | 观察期：新工具被实际使用至少一次 | 至少一条 `s2s_board_post` 产生并可 `board_get` 取回 |
| 3 | 卸载 `dsh-call-session` | 卸载后 `s2s_board_*` 仍工作；原 `board.json` 保留存档 |

### 2.8 本仓库内的注释说明（用户明确要求）

实施时在**这些位置**写注释，缺一不收：

| 位置 | 注释内容 |
|---|---|
| `src/board.ts` 文件头 | 上游仓库 URL、MIT 版权行、**"行为契约参考、未复制代码"**、与上游的三处差异（B3/B4/B5） |
| `src/board.ts` 各工具定义 | 每个工具的"已存 ≠ 已送达"措辞（B2） |
| `src/index.ts` 注册处 | 一行指向本文件 |
| `README.md` | 新增"跨会话黑板"小节 + 上游致谢 + 本文件链接 |
| 本文件 §2.1 | 若发生代码复制，追加借用清单 |
| 提交信息 | 注明上游仓库与许可 |

---

## 3. 方案 C：回传闭环（设计稿，未实施）

> **状态：C0 复评通过，C1 已获准开工。** 本节的状态名、约束与判据是实施前的**裁决**，不是建议；
> 首轮 4 处契约缺口（§3.2.1 / §3.3.1 / §3.4.1 / §3.6–3.7）已补齐；复评新增两处一致性缺口
> （§3.3.2 观测与生命周期分离、§3.8 C3 退出条件）也已收口。**C2/C3 前的统一项已清零。**
> 与 A、B 两条线**不混合**（A 管兼容、B 管黑板、C 管请求/回复闭环）。
> 起因是一个真实缺陷：**消息回传全靠对方自觉**——对方只在自家会话里输出答案、不调 `s2s_message`，
> 发送方就拿不到，也无从判断拿到没拿到。

### 3.1 缺陷定位（已核到代码行）

- **`reply_to` 只是自由文本标签，不是关联键。** `src/tools.ts:635` 的 schema 描述原文是
  "Optional context label for the receiver."；它落库为 `replyTo`（`src/ledger-schema.ts:205`），
  只被原样回显进投递头（`src/broker.ts:139`）与历史渲染（`src/history.ts:214`）。
  **没有任何东西把「我发出的 m1」与「我收到的 m2」连起来。**
- **状态机只走到投递。** `consumed` 在枚举中声明（`src/ledger-schema.ts:46`），并在 **6 处**被当作
  "已消费"跳过（`src/ledger.ts:679 / 1116 / 1342 / 1494 / 1554 / 1662`，逐个核过），但
  **`src/` 内 `consumed` 的写入点为 0**：`ledger.ts` 的写入只有 `status: 'queued' | 'dead_letter'`
  以及 `advance → inboxed/landed`。⇒ **`consumed` 是"枚举里有、路径不存在"的幽灵状态**。
  **裁决（C0 评审）：保留原枚举，不强行制造生产路径；也不让它成为 C2 的前置条件。**
  若宿主没有可靠消费证据，显式报 `unknown(consumption-unobservable)`（见 §3.2.1）。
- **观察层同样断。** 2026-12-14 一次唤醒验收中，对方的回复只在**目标会话的投影缓存**
  （`~/.dsh/storages/session_projcache/sessions/<id>.json`，写入时间 09:48:29）里可见，
  **从未经过插件**；发送方无法区分"没送达 / 送达了没处理 / 处理了没回传 / 回传了但没关联"。
- ⇒ 一句话：**插件建模的是消息，不是请求与回复。** 没有 request/response 语义，"回信"在结构上就不存在。

### 3.2 五条状态链必须分开（禁止合并）

| 维度 | 状态 | 事实依据 |
|---|---|---|
| **投递** | `queued → delivering → inboxed → landed` | 目标会话日志中可见该 `msgId` |
| **消费** | `consumed` | **可验证的消费证据**，不得仅凭"该 id 出现在会话枚举里" |
| **活动** | `acted / stalled / unknown` | 关联轮次的**结束**证据（`turn/end`） |
| **回复** | `pending / replied / overdue / cancelled` | 独立 expectation 记录 |
| **关联可信度** | `explicit / inferred` | 显式引用，或唯一候选推断 |

**硬约束：不得向现有消息状态机追加 `acted` / `replied` / `overdue`。** 追加会覆盖并丢失投递事实
（一条消息可能确实送到了，但对方没回——这两件事必须能同时成立）。

正因为分链，一条消息可以同时是 **`landed + acted + overdue`**：确实送到了、对方也跑完了一轮、
但**没有收到关联回复**。这正是当前无法表达、也最需要识别的情形。

#### 3.2.1 三个事实不能互相冒充（C0 评审裁决）

| 事实 | 证据 | **不代表** |
|---|---|---|
| `landed` | 消息进入目标日志 | 已消费 |
| `acted` | 目标在消息之后出现轮次结束 | **该轮处理了这条消息** |
| `replied` | 符合关联条件的回信已落入**请求方**日志 | 回答正确 |

反例：目标正在处理另一项任务，期间收到消息，随后**原任务**结束 ⇒ 出现 `turn/end`，
但**不能证明它处理了新消息**。

- `acted` 的内部命名取 **`turnEndedAfterLanding`**，避免被读成"已消费"。
- `consumed` **保留原枚举，不制造生产路径**；无可靠消费证据时明确报
  `unknown(consumption-unobservable)`，**不得用 `acted` 冒充消费**。
- **C2 的可靠锚点是 `requestId + msgId + 真实双端身份 + landed 证据`，不是 `consumed`。**
  因此即使最终证实消费不可观测，C2 仍可正常推进。

### 3.3 每个状态都要有可观测来源，且"不成立"不能默认成"没发生"

| 判定 | 来源 | 不成立时怎么报 |
|---|---|---|
| `landed` | `sessionQuery.readSession()` 中的 `msgId` 行（I3 允许的唯一读取） | 日志不可读 ⇒ `unknown(日志不可读)`，**不得报 not-arrived** |
| `consumed` | **待 C1 定义**（候选：该 msgId 出现在某轮 `turn` 的输入侧且该轮已 `turn/end`；或宿主有消费回执——需实测） | 证据不足 ⇒ `unknown`，不猜 |
| `acted` | 该 msgId 之后出现 `turn/end`（`s2s_digest` 已能读 `turn → turn/end #seq`） | 无 seq 可锚 ⇒ `unknown` |
| `replied` | **合法关联成立 AND 回信 `msgId` 已在请求方日志确认 `landed`** | 已关联但回信未落地 ⇒ `pending(回信排队/待确认)`，**不得判 replied** |
| `overdue` | 已到截止时间 **AND** 未取消 **AND** 尚无「截止前落地的明确关联回信」（§3.3.2） | 证据不可读 ⇒ `unknown`，**不得当成确定未收到** |

**纪律**：证据不足是一个**独立答案**（`unknown` + reason），不是 `pending` 的同义词——
否则"查不到"会被读成"还没发生"。

#### 3.3.1 `replied` 必须包含反向送达确认（P0）

只判"已关联"违反 I1 的对称性。反例：A→B 的 m1 已 `landed`；B→A 的回信 m2 已关联，
但 m2 仍可能 `queued`，甚至最终 `dead_letter` —— **A 根本没收到，却被显示成 `replied`**。

```
replied = 合法关联成立 AND 回信 msgId 已在请求方日志中确认 landed
```

| 回信状态 | expectation 判定 |
|---|---|
| 已关联，`queued` | `pending`（回信排队中） |
| 已关联，`inboxed` | `pending`（回信待确认） |
| 已关联，`landed` | `replied` |
| 已关联，`dead_letter` | **未收到**，显示回传失败原因 |
| 无法验证 | `unknown` + reason |

**原请求与反向回信必须执行同一个送达判据。**

**不得用 `updatedAt` 判断先后。** `src/ledger.ts:1733–1739` 落地时写入的是
`{ status: 'landed', landedSeq: seq, updatedAt: now }`，其中 `updatedAt` 是**对账时刻**、
不是实际落地时刻；拿它做先后会误拒"回信先发生、原请求后被对账发现"的快速回信。

#### 3.3.2 回信观测与 expectation 生命周期必须拆开（P0）

下面三条旧条款曾互相冲突：

- §3.3：到期且**未关联**才判 `overdue`；
- §3.4.1 ⑧：推断关联**不关闭**等待；
- §3.9：推断关联已落地判 `replied`。

三者同时执行 ⇒ 推断回信**既不关闭等待、又因"已关联"而永远无法超时**。

**裁决：回信观测是事实，expectation 生命周期是状态机，两列分开记。**

| 场景 | 回信观测 | expectation.status |
|---|---|---|
| 尚无回信 | `none` | `pending` |
| 推断回信已落地 | `inferred` | `pending` |
| 推断回信已落地，但已过截止 | `inferred` | **`overdue`** |
| 明确回信尚未落地 | `explicit(待确认)` | `pending` 或 `overdue` |
| 明确回信已落地 | `explicit` | **`replied`** |
| 明确回信迟到 | `explicit(late)` | `replied`，**保留 `overdueAt`** |

```
关闭等待 = explicit 合法关联 AND 反向 landed

逾期     = 已到截止时间
          AND 未取消
          AND 尚无「截止前落地的明确关联回信」
```

- **推断回信只影响"观测"，不影响"生命周期"**：界面可以显示"看到一条疑似回信"，
  但它**既不能关闭等待，也不能阻止 overdue**。
- 证据不可读时仍独立标注 `unknown`，**不得把不可验证当成确定未收到**。

### 3.4 自动关联的六条约束

"有且仅有一个打开的 expectation"只是**必要条件，不是充分条件**。以下六条**必须同时满足**：

1. **方向相反**：A→B 的请求，只允许关联 **B→A** 的回信。
2. **身份可信**：使用宿主的真实会话身份（resolved session id），**不信任消息头里自由填写的 `from`**
   （那是调用方可以随便写的字符串）。
3. **时间有效**：回信必须发生在原请求 **landed 之后**。
4. **显式优先**：已有 `reply_to_request_id` 的显式关联**不得被推断覆盖**（`reply_to` 仍是自由标签）。
5. **不篡改**：自动关联只写**关联元数据**，**不得改写原消息正文，也不得改写用户填写的 `reply_to`**。
6. **`inferred` 恒可见**：任何渲染都必须标"推断"，**禁止显示成确定回复**。

#### 3.4.1 再补三条（C0 评审追加）

**⑦ 显式关联使用专用字段。** 既有 `reply_to` 保持自由文本标签、不改历史语义；
新增 `reply_to_request_id?: string` 承载显式关联。**显式请求 ID 无效时必须报错，
不得偷偷降级为推断关联**（那会把"用户指定错了"伪装成"系统猜对了"）。

**⑧ 推断关联不得消除明确回复的等待。** 即使只有一个打开的 expectation，对方也可能
恰好发来**另一件事**：

| 关联方式 | 展示回信 | 关闭明确回复等待 |
|---|---|---|
| `explicit`，已落地 | 是 | **是** |
| `inferred`，已落地 | 是，**标注推断** | **否** |
| 多候选歧义 | 不自动关联 | 否 |

否则一条无关回信就能让真正未回复的请求**逃过超时检测**。

**⑨ 关联必须幂等。** 同一回信 `msgId` 被重复对账、重启重放，**不得重复关闭请求或重复通知**。
后到的明确关联可以**取代推断结论**，但**不得抹去历史证据**（保留原推断记录与时刻）。

### 3.5 ⑤ 受控自动回传 `auto_return`（仅可行性审查，不并入首批）

①＋②＋④只把"回传"变成**可观测**，没有让它**自动**。对方不调 `s2s_message` 时，仍拿不到答案。
因此预留第五项，但**首批不做**：

- **默认关闭**，由**请求方显式开启**，并受**目标侧授权**约束（目标方可以拒绝）。
- 只回传**能唯一归属**到该请求的结果。
- **不抓取整个会话，不读取思维过程，不转发工具原始输出。**
- 无法可靠归属 ⇒ **拒绝自动转发**，只保留 `acted` 事实（宁缺勿编）。
- 已有显式回复时**不得重复回传**。
- C4 只做**可行性验证**，尤其验证"唯一归属"这个判据能否成立；不成立就砍掉，不硬凑。

### 3.6 数据模型（独立表，不动 `messages`）

`expectations`（domain table，与 `messages` **零耦合**，同 §2.5 B1 的理由）：

| 字段 | 说明 |
|---|---|
| `requestId` | 每次请求一个，`s2s_message` 返回值里带出 |
| `msgId` | 对应投递行，用于 `landed`/`acted` 判定 |
| `fromSessionId` / `toSessionId` | **真实会话身份**，用于方向校验 |
| `createdAt` / `deadlineAt` | 到期判定的两个锚点 |
| `status` | `pending / replied / overdue / cancelled` |
| `linkSource` | `explicit / inferred / none` |
| `requestLandedAt?` | **原请求实际 `landed` 的时刻**；对账发现时刻不算（§3.3.1） |
| `inferredReplyMsgId?` / `explicitReplyMsgId?` | **两个字段并存**，不共用一个可覆盖的 `repliedMsgId`（推断与明确可能同时存在） |
| `linkHistory[]` | `{ replyMsgId, source, decidedAt }`：每次关联决策留痕；幂等重放不追加重复项 |
| `overdueAt?` / `replyLandedAt?` / `cancelledAt?` | 三个时刻分开记：**逾期确实发生过**，迟到回复不得覆盖它 |
| `notificationId?` | 通知任务的**稳定幂等键**（§3.7.1） |
| `schemaVersion` | **不预设升版**，见 §3.6.1 |

#### 3.6.1 版本纪律：新增独立表不预设升版

`docs/ledger-backup-and-schema-upgrades.md` §2.1 的两条硬规则是：
①**只增字段**（additive-only，optional 或带 `default`）；②**破坏性改动**才
`bump LEDGER_DOMAIN_VERSION`（该常量注释原文：*Bumped only for breaking layout changes*）。

⇒ **新增一张独立表不属于破坏性布局变化**，不得顺手升版。实施前逐条验证：

1. 旧账本能否**直接打开**（不迁移）；
2. 旧 `messages` 行能否正常读取；
3. 回滚是否可行（删表后旧代码仍工作）。

三项都通过 ⇒ **不升版**；任一不通过才升，并在 §5 记下落盘证据。

### 3.7 定时检查（不能只靠用户查状态）

- **必须有实际的定时检查**：复用既有 30s retry timer，或在 ledger sweep 上加一路；
  不能只在 `s2s_status` 被调用时才判定到期。
- **通知去重不能只靠 `notifiedAt`**：存在两个崩溃窗口——
  ①先发通知、尚未写标记 ⇒ 崩溃 ⇒ **重复通知**；
  ②先写标记、尚未发通知 ⇒ 崩溃 ⇒ **永久漏通知**。
  改用**持久化通知任务 + 稳定幂等键**（`notificationId`），见 §3.7.1。
- **迟到回复**：`overdue` 之后收到关联回信 ⇒ 转 `replied(late)`，并**保留原 `overdue` 时刻**
  （陈旧事实不覆盖：逾期确实发生过）。
- **重启恢复**：`pending`/`overdue` 重新进入检查队列；已通知标记从盘读。

#### 3.7.1 交付保证必须声明，不能承诺"恰好一次"

若通知通道不支持幂等，就**明确声明交付保证**（建议 at-least-once）与**可能的重复窗口**；
不得在文档、状态或回执里承诺严格恰好一次。判据：声称 at-least-once 就不许静默丢；
声称恰好一次就必须有幂等证据，否则改成前者。

### 3.8 实施顺序

| 阶段 | 内容 | 退出条件 |
|---|---|---|
| **C0** | 契约、证据来源、状态转换、数据迁移设计（本节） | 本节评审通过 |
| **C1** | `acted`（内部名 `turnEndedAfterLanding`）活动观测；**可**核实现有 `consumed` 是否有生产路径，但**不以制造它为目标** | 实机上把一条消息判成 `landed + acted`；`consumed` 结论如实写明（无证据则 `unknown(consumption-unobservable)`） |
| **C2** | `expect_reply` / `reply_to_request_id`、独立 expectation、显式与推断关联、**双向 landed 判定** | 显式与推断各跑通一次；`inferred` 渲染可见；回信未落地时判 `pending` 而非 `replied` |
| **C3** | 超时检测、一次性通知、重启恢复、迟到回复 | 定时到期能**自发触发**；**正常重启**不重发已确认完成的通知；**崩溃恢复**符合 §3.7.1 声明的交付保证；通道支持幂等时验证同 `notificationId` 重复提交无重复效果，**不支持时允许已声明的重复窗口但不得静默漏发** |
| **C4** | `auto_return` 可行性验证（不实现） | 给出"唯一归属"是否成立的结论 |

**准入条件（C0 评审结论）**

| 阶段 | 准入 |
|---|---|
| C0 整体架构 | ✅ 通过 |
| C0 证据与状态转换 | 🟡 补齐 §3.2.1 / §3.3.1 / §3.4.1 / §3.6–3.7 后复评 |
| C1 活动观测 | 契约补齐后可启动，**不要求制造 `consumed`** |
| C2 请求与回信关联 | **不依赖 `consumed`**，依赖**双向 landed** |
| C3 超时与恢复 | 必须包含**崩溃窗口**与**幂等**验证 |
| C4 自动回传 | **仅研究，不授权实现** |

### 3.9 验收标准

发送方**不翻阅对方会话**即可准确区分下列七种情形；这是本方案的主判据，**不是"新增了几个状态"**：

| # | 情形 | 判读 |
|---|---|---|
| 1 | 未送达 | 无 `landed`，且有具体的未达原因 |
| 2 | 已送达但未见处理 | `landed`，无 `acted` |
| 3 | 已观察轮次结束但未回传 | `landed + acted`，无关联回信 |
| 4 | 观察到**推断关联**回信（等待未关闭） | 回信观测=`inferred`（渲染标注）；expectation 仍 `pending`/`overdue`，**不判 `replied`** |
| 5 | 已收到**明确关联**回信 | `replied` + `linkSource=explicit` |
| 6 | 已超期 | `overdue`（逾期时刻保留；**即使推断回信已落地仍算超期**） |
| 7 | 证据不足 | `unknown` + reason（日志不可读 / 无 seq 可锚 / 重放校验失败） |

**边界**：回信是否**真正回答了问题**属于**内容验收**，投递状态机不得冒充。
状态机只回答"有没有、可不可信地收到一个回信"。

**反例（必须判错，否则判据不成立）**

| # | 反例 | 期望 |
|---|---|---|
| 1 | 无关轮次结束（对方在处理别的任务） | **不得**认定已消费 |
| 2 | 回信已关联但未落地（`queued` / `dead_letter`） | **不得**认定已收到 |
| 3 | 唯一候选收到无关反向消息 | **不得**静默关闭"明确回复"等待 |
| 4 | 回信先发生、原请求后对账 | **不得**因 `updatedAt` 的对账时间误拒 |
| 5 | 通知发送与持久化之间崩溃 | 恢复行为符合 §3.7.1 声明的交付保证 |

### 3.10 明确不做

- **阻塞式 RPC**（`s2s_request` 发出去等回信）：不做。占用调用方轮次、收益与风险不匹配；
  需要同步语义时由调用方自行多次 `s2s_reconcile`。
- **抓取会话正文 / 思维过程 / 工具原始输出**：不做，`auto_return` 也不做。

### 3.11 C4 结论：`auto_return` 的「唯一归属」**不成立**（2026-12-15 实测）

判据来自本工作区 24 个会话的**现行 v4 日志**（只读探针 `scripts/probe-c4-attribution.py`；
日志是**多帧 zstd**，必须 `read_across_frames=True`，否则只解出第一帧——这一点先验证过，
否则所有计数都会读成 0）。

| 量 | 读数 |
|---|---|
| 会话 / 收到过 s2s 消息的会话 | 24 / 18 |
| s2s 入站消息 / 落在任何 turn 之外 | **1023 / 0** |
| 日志内 turn / 含入站的 turn | 1077 / **688** |
| 每个 turn 的入站条数分布 | 1→524（76.2%），**≥2 → 164（23.8%）**，最多 14 |
| 含入站 turn 的 assistant 消息条数 | 0→19，1→**14**，其余 655 个 turn 都是 ≥2，最多的 turn 有 188 条 |
| **1 入站 + 1 assistant（唯一归属的必要形态）** | **14 / 688 = 2.0%** |

三条各自独立地否掉「唯一归属」：

1. **一个 turn 可以消费多条请求**（23.8%，最多 14 条）⇒ 无法回答"这条答案是回给哪一条的"。
   这不是偶发：176 次多入站不是噪声，是常态分布的长尾。
2. **一个 turn 会产出多条 `assistant/message`**（688 个入站 turn 里只有 14 个恰好一条）⇒
   **不存在"一个回答对象"**可以整体转发；转哪一条都是选择，而选择就是猜测。
3. **即便 1 入站 + 1 assistant 那 2%**，也只是**形态上**的候选：assistant 消息可能只是过场
   文本（工具前后语），而"这段文字是否真的回答了该请求"属**内容验收**——§3.9 的边界明确
   规定投递状态机不得冒充内容验收。

⇒ **唯一归属不成立，按 §4 第 8 条裁决：放弃 `auto_return`。** 方案 C 止步于"可观测"：
`landed` / `acted` / `inferred` / `overdue` 都只回答"有没有、可不可信地收到"，**不自动回传任何正文**。
`auto_return` 不实现，也不为它预留表结构或字段。

---

## 4. 未决问题

1. `dsh-context` 0.73.0 是否已提供黑板/呼叫能力？**先查，避免重复造。**
2. `posts` 表的容量上限是否要可配（上游是配置项 `maxCapacity`）？倾向：配置项 + `LEDGER_LIMITS` 默认值。
3. `scope=global` 与 `s2s_sessions all:true` 的跨工作区语义要对齐，还是先只做 `workspace`？倾向先只做 `workspace`。
4. 上游若发布支持 0.3 的新版并修好 `session_call` 的送达语义，是否改回"两者共存"？暂不预设，按 §2.7 推进。
5. **`consumed`（已裁决）**：允许不可观测，**不阻塞 C2**；无证据时显式报
   `unknown(consumption-unobservable)`；**禁止用 `acted` 冒充消费**。若要真正观测，
   需另立专用判据并实测（C1 可开展，但不作为目标）。
6. **`deadlineAt`（已裁决）**：从**原请求实际 `landed` 的时刻**（`requestLandedAt`）开始计时；
   另设**投递等待上限**（尚未 `landed` 时走另一条超时）。**默认时长待实测**，不拍脑袋。
7. **通知通道（已裁决）**：必须有**主动通知能力**，不能只靠查询；具体通道在 **C3 前验证**；
   去重键为 `notificationId`，交付保证按 §3.7.1 声明。
8. **`auto_return`（已裁决，2026-12-15 结案）**：维持 **C4 可行性审查**；**唯一归属不成立即放弃**，
   方案 C 就止步于"可观测"，不宣称"自动回传"。
   **实测已裁：不成立 ⇒ 放弃**（判据与读数见 §3.11；含入站的 turn 中 23.8% 消费 ≥2 条请求，
   仅 2.0% 是"1 入站 + 1 assistant"的必要形态，且该形态仍不构成内容归属）。

---

## 5. 实测记录（实施后回填）

| 日期 | 项 | 结果 |
|---|---|---|
| 2026-12-14 | A 本地 | G1 通过；G2 664 例 / 61 文件（基线 652，新增 6 例）；G3 三项通过。开发依赖仍为旧版，不能代替实机。 |
| 2026-12-14 | 只读预演 | index B4B3ED05 → A5942B0C / 293091 B；client 03A15D75 / 102849 B、host 9CE32847 / 16784 B 不变。未安装，§1.7 的加载、握手、缓存增量、G7/G8 待验。 |
| 2026-12-14 | 首版 eeda0ba2 实机 | 已加载，握手 fired=1，G7 examined=1 landed=1。digest 被旧 Session.create 探针拦截，状态时间命中 4、未命中 344（累计调用），lifecycle 不可用，未执行 G8。 |
| 2026-12-14 | A 第二批本地 | digest 只读 sessionQuery.readSession，按调用隔离；G1、G2 667/61（基线 652/61）、G3 通过。预演仅 index A5942B0C → 5ACB8877 / 291394 B，未部署。 |
| 2026-12-15 | **C4 唯一归属探针** | 24 会话 / 1023 条 s2s 入站 / 688 个含入站 turn：**23.8% 的 turn 消费 ≥2 条请求**（最多 14），**仅 2.0%（14/688）是"1 入站 + 1 assistant"** 的必要形态，且该形态仍不构成内容归属 ⇒ **唯一归属不成立，`auto_return` 放弃**（§3.11）。探针 `scripts/probe-c4-attribution.py`；日志是**多帧 zstd**，必须 `read_across_frames=True`，否则只解出第一帧、所有计数读成 0（先验证过这一条）。 |

复验：部署后对本会话执行 `s2s_digest(limit=1, session_id=完整ID)`，应有真实事件类型且无构造错误。前后采样 `s2s_status`：时间主路径按调用分为 stateTime、noStateReader、noStateResult、noTitleSnapshot、invalidTitleTime、stateReadError；无结果不能直接归因为格式过旧。`titleSnapshot.updatedAt` 仅用于候选排序，不是活动时间。lifecycle 的 configured 指父配置是否传入，boundAtApply 指注册时是否绑定，current 区分 absent、bound、unbound、lookup-error；未绑定不能唤醒。G8 需获准的休眠目标验证预设保真。
