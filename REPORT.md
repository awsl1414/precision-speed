# 统一登录入口拦截 + 发帖后内容闪烁：交付报告

工作树 `unified-login-gate`（分支 `awsl1414/unified-login-gate`），基线 `dev@7cace29`。
提交顺序：文档先行 → 登录拦截实现 → 闪烁修复（单独提交）。

| 提交                                                               | 内容                                                                                                   |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `4193aa9` docs: 统一登录入口拦截的动作清单与三态文案               | `docs/product/precision-speed.md`、`src/features/identity/README.md`、OpenSpec 变更提案/设计/任务/规格 |
| `3b86cc5` feat(identity): 统一登录拦截点，登录成功后自动继续原动作 | 动作目录、执行入口、写入器接入、页面入口、测试                                                         |
| 本文所在提交                                                       | `REPORT.md`                                                                                            |

## 1. grep 事实基线（基线 `7cace29` 上的实际状态）

### 1.1 登录校验实际发生在哪里

| 入口                   | 基线实现                                                                                                                   | 校验时机                                     | 登录后                      |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- | --------------------------- |
| 浏览社区列表、切换筛选 | `pages/community/index.vue:79` 先 `confirmGuestRead()` 再读列表                                                            | 不校验登录（游客读）                         | —                           |
| 看帖子详情、回复       | `detail.vue` 走 `loadForViewer(token)`，`sessionToken` 可为 `undefined`                                                    | 不校验登录（公开读）                         | —                           |
| 发帖                   | `pages/community/index.vue:132` `compose()` 直接 `openPage`；`topic.vue:90`、`mine.vue:197` 同形                           | **无判断**：任何身份都能进发帖页             | —                           |
| 写回复                 | `detail.vue` `openReply()` 直接打开输入框                                                                                  | **无判断**，直到点「发送回复」才由写入器校验 | `confirm-again`，要再点一次 |
| 发帖/回复真正写出去    | `hub-write.ts:205` `identity.ensureSession(actions[op])`                                                                   | 事后：用户填完内容、点确认之后               | 同上                        |
| 删除                   | `detail.vue:381/392` 仅按 `reply.mine`/`post.mine` + `ownsContent()` 判断归属，未登录时入口直接隐藏                        | 无登录判断                                   | —                           |
| 举报                   | `detail.vue` `openReport()` 直接打开原因选择；`moderation/report-prompt.ts:79` 在 `confirm()` 里 `ensureSession('report')` | 事后                                         | `confirm-again`，要再点一次 |
| 维护                   | `moderation/access.ts:24` `ensureSession('moderate')`                                                                      | 事后                                         | 同上                        |

统计：**唯一**的社区写操作登录校验是 `hub-write.ts:205` 一处 `ensureSession`；详情页有 6 处直接读 `identity.currentCredential()`
（`detail.vue:170/381/392`、`draft.ts:340/368/488`）用于归属比对，但没有一处表达「这个动作需要登录」。
`mine.vue:69-78` 用 `refreshSession()` + `currentCredential()` 把整页切成 `view='login'`，是本轮唯一的「页面自己判断登录」实现。

### 1.2 文案重复与混用

| 位置                                       | 基线文案                                                                           |
| ------------------------------------------ | ---------------------------------------------------------------------------------- |
| `hub-write.ts:221`                         | 「登录已失效。请再次确认并重新登录。」                                             |
| `hub-write.ts:213`                         | 「暂时无法核验登录状态，请稍后重试。」                                             |
| `write.ts:141`（`AUTH_REQUIRED`）          | 「登录已失效。请再次确认并重新登录。」（与 `hub-write.ts:221` 重复，措辞一字不差） |
| `draft.ts:465`（上传时鉴权失效）           | 「登录已失效，草稿已保留。请再次确认并重新登录。」（同义第三种写法）               |
| `mine.vue:74`、`draft.ts:419`              | 「暂时无法核验微信账号…」                                                          |
| `identity/index.ts` `identityDescriptions` | 9 条登录弹层说明，其中 4 条写着「再次确认」，与产品要求的自动继续冲突              |

结论：同一件事有 3 种写法；「会话过期」与「网络失败」在 `hub-write.ts` 里虽有区分，但页面层与草稿层各写了一遍，未共享定义。

## 2. 改动与理由（文件:行）

### 2.1 单一拦截点

| 文件:行                                                                             | 改动与理由                                                                                                                                                                                                                                            |
| ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/features/identity/gate.ts:1-105`                                               | 新增动作目录：`community.browse`/`community.viewPost` 声明 `requiresAuth: false`，`community.publishPost`/`reply`/`delete`/`report` 声明 `true` 并带提示动作键。`requiresAuth` 写在声明里，不按页面推断。                                             |
| `src/features/identity/gate.ts:113-172`                                             | `createIdentityGate`：判定顺序 ①不需要登录→直接跑 ②`currentCredential()` 非空→直接跑（同步投影，不发请求）③否则 `ensureSession`，`confirm-again` 后重读凭据并继续。给出 `execute`/`guard` 与按动作名的 `executeOperation`/`guardOperation`。          |
| `src/features/identity/copy.ts:1-35`                                                | 三态文案集中一处：`loginRequirementMessage(label)`（「需要登录后才能<动作>。」）、`authFailureMessage(error)`（`AUTH_REQUIRED`→「登录已失效，请重新登录。」，其余→「暂时无法核验登录状态，请稍后重试。」）。`index.ts` 改为 re-export，避免循环依赖。 |
| `src/features/community-author/sources.ts:34-40,74,88-96`                           | `CommunitySources.gate`：闭锁与 Hub 两种装配都给出同一个入口实例，页面只用它。                                                                                                                                                                        |
| `src/features/community/hub-write.ts:44-58,205-291`                                 | `confirm` 的登录校验改经 `gate.execute`：原来 `ensureSession` + 句柄比对的那一段整理成 `commit(credential)` 交给入口执行。登录成功后继续发送，不再返回 `confirm-again` 让用户重点。**准备分支（`if ('prepare' in source)`）未改动**，见 §5。          |
| `src/features/community/write.ts:141`、`src/features/community-author/draft.ts:465` | `AUTH_REQUIRED` 与上传鉴权失效改用 `authFailureMessage`，与登录提示同源。                                                                                                                                                                             |
| `src/features/identity/index.ts:1-5`                                                | 只保留导出，文案迁到 `copy.ts`；`identityDescriptions` 中社区四条改为「需要登录后才能…」，成绩/历史/维护四条保持「由用户继续确认」（它们仍走 `ensureSession`，不在本次范围）。                                                                        |

### 2.2 入口拦截（页面不再自己判断登录）

| 文件:行                                          | 改动                                                                                                                          |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `src/pages/community/index.vue:132-148`          | `compose()` 先 `guardOperation('community.publishPost')`，通过后打开页面                                                      |
| `src/community/pages/topic.vue:90-108`           | 同上（话题页发帖入口，保留预填参数）                                                                                          |
| `src/community/pages/mine.vue:196-206`           | 同上（「我的发帖」里的去发帖）                                                                                                |
| `src/community/pages/detail.vue:299-318`         | `openReply()` 先 `guardOperation('community.reply')`，成功后打开回复框；`await` 后重查页面状态，避免期间状态变化              |
| `src/community/pages/detail.vue:326-346`         | `openReport()` 先 `guardOperation('community.report')`                                                                        |
| `src/community/pages/detail.vue:414-436,438-462` | `offerDeletePost`/`offerDeleteReply` 先 `guardOperation('community.delete')`；`performContentAction` 改为 `void` 调用异步入口 |

### 2.3 文档与规格（先行提交）

| 文件                                                                                                       | 内容                                                                                                                                                                                                                            |
| ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `docs/product/precision-speed.md:44-78`                                                                    | 新增「哪些动作需要登录」（动作 × 是否需要登录 × 未登录时的表现）与「登录提示的三种说法」；改写使用身份表、登录与返回流程图、发帖和回复流程图；删除「游客可填写草稿/选择举报原因」「游客也能先选图和预览」等与新行为冲突的旧说法 |
| `src/features/identity/README.md:12-24`                                                                    | 动作目录、`guard`/`execute` 的判定顺序与「不要用 `ensureSession` 当入口判断」的原因                                                                                                                                             |
| `openspec/changes/unify-login-entry-gate/{proposal,design,tasks}.md` + `specs/community-auth-gate/spec.md` | 新能力的规格增量与验收场景，`pnpm spec` 17/17 通过                                                                                                                                                                              |

## 3. 闪烁：根因判定与证据

### 3.1 触发条件

写完一条回复（或删除一条回复）之后。发帖本身走的是 `redirectTo` 到详情页，新页面首次加载只有一帧 `loading`；真正出现「先消失再出现」的是**写完内容后的重取**。

### 3.2 观察到的现象（数据层，非录屏）

`detail.vue` 在写回成功后会重取正文：`sendReply()` 成功 → 先更新 `replyCount`（第 1 帧，回复列表还在）→ `void loadPost(true)`。
基线 `loadForViewer` 的实现是：

```text
detail.vue:157   const version = ++readVersion
detail.vue:158   pager?.dispose()            ← 旧分页器丢掉
detail.vue:194   pager = createCommunityPager(...)   ← 每次重取都新建
detail.vue:205   void pager.reset()          ← reset 发布 { items: [], status: 'loading' }
```

`pager.reset()` 走 `load('loading')`：`items = []` 后立刻 `publish('loading')`。于是回复区在第 2 帧变成空列表 + 「正在加载回复…」，等 GET 回来第 3 帧才整块填回。基线代码里 `loadPost(true)` 被 5 处调用（`detail.vue:246/377/386/511/518`），其中 377/511/518 都是写成功后的重取。

### 3.3 判定

**根因是「列表重取时先清空再填充」**（候选 2），具体成因是「每次重取都 dispose 并新建分页器」。不是候选 1（本路径没有本地插入 + 重取两次写），不是候选 3（`v-for` 的 key 用 `replyId`，重建列表时 key 未变；闪烁来自数据帧而非 key 不稳），候选 4（图片加载态）在回复区不适用。

我的判断依据是数据帧序列与调用点，**没有录屏**：这台机器是 Linux，没有微信开发者工具，无法在真机/IDE 里复现视觉效果（见 §4.3）。

### 3.4 证据（可重跑）

`tests/community-hub-migration/pager-refresh.test.ts` 把两种写法的发布帧记录下来：

- 沿用同一分页器 `refresh()`：`['refreshing', 'ready']`，刷新帧保留原有 2 条回复，随后替换为 3 条。
- 重建分页器（基线写法）：`['loading', 'ready']`，第一帧 `items.length === 0`。

运行：`node --test tests/community-hub-migration/pager-refresh.test.ts` → 2/2 通过。

### 3.5 修复

`src/community/pages/detail.vue`：`keepContent` 重取且会话未变时沿用原分页器 `refresh()`（新增 `pagerToken` 记录分页器所属会话，会话换了仍重建，避免用旧会话读取）；回复区的加载占位改为只在没有回复时显示。提交 `d529c01`，与登录拦截分开。

**未在本次修复的同类问题**（同样是「先清空再填充」，但涉及整页状态机，需要真机确认后再动）：

- `mine.vue:51-63` `clear()` + `load()`：每次 `onShow` 都把作者详情/列表清空再取。
- `pages/community/index.vue:66-71`：`loading`/`refreshing` 时 `coverRevision++`，会让所有封面组件重新挂载（图片加载态）。这两处已写进本报告作为后续项，未改代码。

## 4. 验证

### 4.1 命令结果

| 命令                  | 结果                                                                            |
| --------------------- | ------------------------------------------------------------------------------- |
| `pnpm typecheck`      | 通过（无输出）                                                                  |
| `node --test tests/`  | 580 个用例，535 通过，0 失败（45 为仓库既有的跳过项）                           |
| `pnpm lint`           | 0 error，10 warning（均为既有文件的 `no-use-before-define` 等告警，非本次引入） |
| `pnpm spec`           | 17 passed / 0 failed                                                            |
| `pnpm rulesync:check` | 未运行（本次未改 `.rulesync/rules/`）                                           |

新增用例：

- `tests/identity/gate.test.ts`（11 例）：动作目录读写属性；读动作不读会话；已登录零额外请求且只执行一次；未登录弹登录且登录后自动继续（只弹一次）；取消、`busy`、会话过期与网络失败两种说法；闭锁身份；三态文案互不相同。
- `tests/community-author/login-gate-write.test.ts`（6 例）：已登录写操作不发额外请求；**未登录时 `prepare`/`confirm` 调用数为 0（不发写请求）**，登录完成后只发一次并 `saved`；取消不发；网络失败/会话过期各自的说法。
- `tests/community-hub-migration/pager-refresh.test.ts`（2 例）：闪烁数据帧证据。

### 4.2 验收对照

| 判据                                            | 结论                                                                                                                                                                                                   |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 未登录点发帖/回复/删除 → 直接弹登录，不发写请求 | 入口 `guardOperation` 拦截（4 处页面入口）；写入器层用 `prepare/confirm` 调用数 = 0 断言                                                                                                               |
| 登录完成后自动继续原动作                        | `gate.execute` 在 `confirm-again` 后重读凭据继续；`login-gate-write.test.ts` 断言 `prepare/confirm` 各 1 次                                                                                            |
| 已登录用户零额外网络请求                        | 已登录路径只读 `currentCredential()`（同步投影）；用例断言 `ensureSession` 未被调用、请求计数为 0。另外实测确认：接入前后一次回复写入的请求集合相同（session、2 次 `me/context`、1 次 `POST replies`） |
| 浏览社区列表不需要登录                          | 读动作 `requiresAuth: false`，`guardOperation('community.viewPost'/'community.browse')` 直接放行；`confirmGuestRead()` 逻辑未改                                                                        |
| 闪烁有根因判定                                  | §3，含可重跑的帧序列证据                                                                                                                                                                               |
| 文案三态区分                                    | `copy.ts` 一份定义，写模块与登录提示同源，用例断言三者互不相同                                                                                                                                         |

### 4.3 真机 / IDE 验证状态：**缺口**

这台机器是 Linux，没有微信开发者工具（`/Applications` 不存在，`wv ide doctor` 无从运行），也没有 `.env.local`，因此：

- 未做截图/录屏验收，未在真机或 DevTools 里实际点「发帖 → 登录 → 自动继续」。
- 未跑 `wv screenshot` / `wv compare`。
- 页面入口的拦截行为由单元/契约用例覆盖（合成身份面 + 合成 R7 客户端），**不能替代宿主验证**。建议在有 DevTools + Hub 配置的机器上复验：未登录点发帖/写回复/删除/举报各一次，确认弹层出现、登录后自动继续、请求列表里没有提前发出的写请求；并在详情页写一条回复，确认回复列表不再整块消失。

## 5. 需要协调者裁决 / 已知边界

1. **`hub-write.ts` 的 `confirm` 主体被重组**：登录校验段改由 `gate.execute` 驱动，同一个函数里把「校验 + prepare + confirm」抽成 `commit(credential)`。**准备分支（`if ('prepare' in source)` 及其 DTO 处理）一行未改**，但它与工位 B 在同一函数内，合并时会有冲突，需要按「登录在 `gate.execute` 内、prepare 在 `commit` 内」的边界手工合并。
2. **改了 `tests/community-hashtags/rendered-topics.test.ts`（不在可写路径清单内）**：该用例断言话题页点「发帖」会直接跳转，与新的入口拦截冲突。夹具只装配话题端口、没有身份面，因此两次点击都停在登录校验。我把这两处断言改成校验「停在登录校验且不跳转」，预填改由控制端口单独验证。若协调者希望保留原断言，需要为夹具补一条身份面注入。
3. **`tests/community-hub-migration/pages.test.ts` 的一处断言调整**：原来用「最后一条请求」当写入回包；改为因登录校验不再触发 `me/context` 读取，身份投影的 GET 与本行写入并发，顺序变了（请求总数不变，仍是 session + 2 次 context + 1 次 replies）。改为按「POST + 回复路径」查找。
4. **未接入自动继续的老路径**：`moderation/report-prompt.ts:79`、`moderation/access.ts:24` 与排行/历史的成绩操作仍用 `ensureSession` 直调，登录成功后会返回 `confirm-again`（要用户再点一次）。举报的**入口**已由本次拦截覆盖（正常路径不会走到那个分支），但举报原因选择后的会话过期边界、以及成绩/维护动作不在可写路径内，未改。
5. **闪烁的另一处同类问题**（`mine.vue` 每次 `onShow` 清空重取、列表页 `coverRevision++` 重挂封面）未修，理由写在 §3.5。
