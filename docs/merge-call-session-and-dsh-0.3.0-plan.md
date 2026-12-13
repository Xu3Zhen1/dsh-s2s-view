# 合并 dsh-call-session 黑板 + 兼容 DSH 0.3.0-rc.1 —— 方案

> 状态：**方案 A 首版已部署、G7 通过；第二批本地 G1–G3 通过，待部署复验，G8 未验；方案 B 未开始**。§1.1 为升级前记录，最新结果见 §4。
> 依据全部来自实测（`plugin_manager`、包内 grep、`board.json`），不来自推测。
> 日期 2026-12-13。

---

## 0. 结论摘要

| 事项 | 裁决 |
|---|---|
| **先做哪个** | **先修 0.3.0 兼容**。插件当前 `incompatible-version` 被拒，一行未加载；任何合并都不可验证。 |
| **合并什么** | 吸收三种行为，按 B3 拆为四个工具：`s2s_board_post/list/get/clear`（共用前缀）。 |
| **不并什么** | `session_call`（与 `s2s_message` 重复且**无送达确认**）、`session_create`（与"唤醒已存在会话"的定位冲突）、上游 Web 看板 UI。 |
| **要不要复制代码** | **不复制**。只借鉴行为契约，按本仓不变量重写。若将来确需复制，必须保留 MIT 版权头并在此登记。 |
| **上游** | `github.com/popu2do/dsh-call-session`，MIT，Copyright (c) 2026 dsh-call-session Contributors，实测版本 **0.1.8**（CHANGELOG 记为 2026-10-10）。 |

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

## 3. 未决问题

1. `dsh-context` 0.73.0 是否已提供黑板/呼叫能力？**先查，避免重复造。**
2. `posts` 表的容量上限是否要可配（上游是配置项 `maxCapacity`）？倾向：配置项 + `LEDGER_LIMITS` 默认值。
3. `scope=global` 与 `s2s_sessions all:true` 的跨工作区语义要对齐，还是先只做 `workspace`？倾向先只做 `workspace`。
4. 上游若发布支持 0.3 的新版并修好 `session_call` 的送达语义，是否改回"两者共存"？暂不预设，按 §2.7 推进。

---

## 4. 实测记录（实施后回填）

| 日期 | 项 | 结果 |
|---|---|---|
| 2026-12-14 | A 本地 | G1 通过；G2 664 例 / 61 文件（基线 652，新增 6 例）；G3 三项通过。开发依赖仍为旧版，不能代替实机。 |
| 2026-12-14 | 只读预演 | index B4B3ED05 → A5942B0C / 293091 B；client 03A15D75 / 102849 B、host 9CE32847 / 16784 B 不变。未安装，§1.7 的加载、握手、缓存增量、G7/G8 待验。 |
| 2026-12-14 | 首版 eeda0ba2 实机 | 已加载，握手 fired=1，G7 examined=1 landed=1。digest 被旧 Session.create 探针拦截，状态时间命中 4、未命中 344（累计调用），lifecycle 不可用，未执行 G8。 |
| 2026-12-14 | A 第二批本地 | digest 只读 sessionQuery.readSession，按调用隔离；G1、G2 667/61（基线 652/61）、G3 通过。预演仅 index A5942B0C → 5ACB8877 / 291394 B，未部署。 |

复验：部署后对本会话执行 `s2s_digest(limit=1, session_id=完整ID)`，应有真实事件类型且无构造错误。前后采样 `s2s_status`：时间主路径按调用分为 stateTime、noStateReader、noStateResult、noTitleSnapshot、invalidTitleTime、stateReadError；无结果不能直接归因为格式过旧。`titleSnapshot.updatedAt` 仅用于候选排序，不是活动时间。lifecycle 的 configured 指父配置是否传入，boundAtApply 指注册时是否绑定，current 区分 absent、bound、unbound、lookup-error；未绑定不能唤醒。G8 需获准的休眠目标验证预设保真。
