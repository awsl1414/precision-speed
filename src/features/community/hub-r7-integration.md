# Hub R7 文字／作者客户端接线

这是社区文字与作者的 Hub 消费层（`hub-r7-*.ts`）。合同来自固定前端基线 `0c93d2f7d75e37e593baf70a7f62d6e91a908203` 与冻结配对变更 [`adapt-community-to-miniapp-hub`](../../../openspec/changes/adapt-community-to-miniapp-hub/design.md) / Hub `add-precision-speed-community` 的设计、规格与 F1/F2/F3/F4/F6/F8/F9 夹具。只实现 R7 首发 12 个 method/path。

## 接线现状

- `platform/wechat/hub-runtime.ts` 是唯一受信装配入口，也是唯一后端出口：`VITE_PRECISION_SPEED_HUB_TRUSTED` 与配置都合格时才产出实例，否则 `hubCommunityRuntime` 为 `undefined`，来源层据此给出闭锁端口，不存在第二条后端路径。
- 页面经 `features/community-author/sources.ts` 的 `communitySources` 取读、写、作者投影和登录，不直接接触本消费层或会话内核。
- 举报与维护由 [`features/moderation/sources.ts`](../moderation/sources.ts) 的独立 Hub 端口消费；话题读取由 [`features/community-hashtags/public-runtime.ts`](../community-hashtags/public-runtime.ts) 绑定。二者与 R7 共用同一会话与身份实例。
- 媒体（上传与读图）走 Hub 社区配图路由（`/me/drafts/*/image-reservations` 与 `/images/*`）；随帖测速附件 Hub 尚未交付，带附件的提交会被 Hub 以未实现能力拒绝。
- 游客可浏览社区是已定产品行为：冷启动会话快照是 `unavailable`，公开读会被内核拒绝。`pages/community/index.vue` 在 `onLoad` 里先调 `communitySources.confirmGuestRead()`（组合层实际实现为 `assembly.community.confirmGuestRead()`）再读列表，把「这一页按无会话游客读」的本地决定交给 `confirmGuest()`；内核只拒绝功能不可用与已是目标状态，时序状态不构成拒绝理由（详见 `platform/hub/README.md`）。它与成绩上报的 `guest.confirmGuestRound` 语义平行但用途不同，不共用路径；不能放到应用启动，也不能在 401、404 或依赖故障后重试。
- 本仓尚无用真实 Hub 的联调证据；合成装配证据在 `tests/community-hub-r7/`、`tests/moderation/`、`tests/hub-session/` 和 `tests/hub-trusted/`。

## 真实装配交给共享宿主工位

`createHubR7Community()`（`hub-r7-client.ts`）仅供接受可信配置的组合层调用。`origin/app/environment` 缺失或不匹配时不发送受影响操作。不要从页面、调试链接或服务响应更换权威。

B6 `createHubSessionClient()` 的 [受限社区出口](../../platform/hub/README.md#同代社区出口仅组合层) 与会话共享同一凭据持有方，组合层只把该 `CommunitySessionPort` 注入社区客户端。不能从社区复制令牌或通过存储取回，也不能拿 `checkSession` 或旧 `/me` 证明微信未换号：

- 提供同一配置绑定的 `appBase/environment` 和 `current()`。`member` 必须是 B6 当前已确认且有效的同应用 UUID；真正无会话才用 `guest`，待确认、身份不可确定、过期/401 待重新验证或依赖故障用 `unavailable`。代次不可复用；退出、换号、过期、环境或访问权变化时同步通知 `onChange`。
- `requestOnce(expectedSession, request, onTermination?)` 必须核验同代再发；只有当前 `member` 带唯一 Bearer。宿主必须提供可辨认的单值头及严格 JSON，重复成员（含嵌套）必须在解码前拒绝，客户端无法从折叠的对象恢复证据。其余传输门槛见 B6 接线说明；合成端口不声明 `wx.request` 能满足这些义务。
- B6 负责 401 失效；`onTermination` 是专属原任务的同步收尾机会，发生在旧代封闭后、会话变更广播前。消费者在回调中只结算并移除仍在途的原任务，使用 `sessionTermination(reason)` 映射 `AUTH_REQUIRED` 或 `PROTOCOL`，不要重验当前代、启动新请求或自行清会话。普通回包仍须检查代次；旧代或已取消任务不能收到终止回调。B2 合流时将话题帖的旧 `invalidateUnauthorized` 分支替换为这个收尾接缝，并拒绝话题帖 `result` 上未由 B6 结算的裸 401；匿名搜索端口和解码不变。
- 不在工厂或登录里自动读取或发送确认动作。会话通知到来时组合层清空旧视图、作者快照、游标及其它受保护缓存并取消未完任务；使用 `current()/isCurrent()` 守护调用方异步回填。失去处置权即禁用相应按钮。若环境配置被撤回，停用或销毁原实例，不将其原动作转发到另一个实例。临时停写且授权读仍开放时保留原实例。

## 响应字段策略

两套守卫分工，不要混用：

- `shape()`（`hub-r7-contract.ts`）是严格白名单，只守**客户端提交的请求体**。多一个键说明调用方与契约脱节，必须在发出前拒绝。
- `responseShape()` 守**服务端响应**：只校验登记过的字段，Hub 新增可选字段不参与判定，也不再让整页读取失败。未登记字段由 `hub-read.ts` 的 `toSummary`/`toDetail`/`toReply` 逐字段拷贝时丢弃，页面 DTO 只带登记字段。

仍保留严格白名单的响应字段只有两处：帖子附件快照 `scoreAttachment`（多一个键就是隐私泄露，见 `score-contract` 的第 6 节裁剪规则）与作者下架详情的五字段裁剪。前者判据只此一份，`community/index.ts` 的 `isPostScoreAttachment` 引用它。

Hub 新增字段时先改 `hub-r7-contract.ts` 的类型与可选 guard，再在 `hub-read.ts` 投影；漏掉投影不会崩页，只是页面读不到该字段。

## 页面写窗的使用方式

- 社区列表、详情与回复使用 `list/post/replies`，本人列表、详情和草稿用 `mine/myPost/draftStatus`，确认页可读 `context`。`nextCursor` 是客户端的作用域句柄，只用在原实例/代次/筛选/页长/路径；`null` 才结束。`CURSOR_INVALID` 或换代后丢弃游标，从新范围首屏明确刷新。响应毫秒取服务端字段，不用本机时间补造。
- 真实确认方提供一次动作的合法 `key` 和确认时刻 `startedAtMs`；`prepare*` 只存内存快照，不发 HTTP。发帖、回复与删回复分别使用 `prepareFirstPost/prepareReply/prepareDeleteReply`，删回复可附原父帖 ID 供只读查证（不上行到 DELETE）。作者页面使用 [`hub-r7-author.ts`](../community-author/hub-r7-author.ts) 的三个助手消费当前代的**原始** `myPost` 详情，不使用列表、公开版、昵称、旧/自造对象或 Vue 深代理作为权威。下架删除取当前版且不带 `unpublishedOnly`；被拒/审核暂不可用版删除保留该条件。`revise` 发确实编辑的文字字段，未提供的字段由 Hub 继承；审核、NFC/字素限制、有意义的规范变更及对应问题项判定由 Hub 作准，客户端不以 UTF-16 长度或本机归一化替代。不得剥离用户选择的富字段后调用文字接口。
- 一次显式确认才调用 `confirm(handle)`。`201` 首做、`200` 合同回执会明确保留原版，贴文校验首版或目标的下一版，删除只认 `{removed:true}`。确认后的移除由页面收口：退出对应集合同一条，并重新读可见状态，不靠普通 404 减计数。回执可见条件和一次副作用仍由 Hub 保证。限流按 `Retry-After` 等待；没有后台自动重放。
- 网络中断、取消、坏响应或依赖异常后保留原句柄，`inspectOriginal` 仅用同权威、同应用、同环境且当前重新验证的同 UUID 查原草稿、本人目标或原父帖/回复。它返回当前资源证据，不会把空草稿、同文回复、普通 404 或后来版本改判成动作结果。停写期间不能调用会发网的原操作。恢复写后仍仅能在原窗内由用户再确认原句柄；窗口截止、冲突或其它不明结果不要创建替换键。`superseded` 停止原键，但允许经当前版本重新确认真正的新业务动作；`unattributed` 停止原键并保留待查、无成功或失败认定。`discardUnsent` 只用于未发送的确认。客户端不持久化凭据、草稿或动作账本；进程/实例销毁后的待查交给后续恢复设计，不可以新实例换键代替恢复。

## 本地验证与界限

```sh
node --test tests/community-hub-r7/client.test.ts tests/hub-session/session.test.ts
tsc --ignoreConfig --noEmit --strict --exactOptionalPropertyTypes --noUnusedLocals --noUnusedParameters --target ES2022 --module esnext --moduleResolution bundler --allowImportingTsExtensions --lib ES2022 src/features/community/hub-r7-*.ts src/features/community-author/hub-r7-author.ts
```

Node v26.13.1 / TS 7.0.2：定向用例 31/31，包含 R7 消费层和 B6 合成装配；定向源码及测试严格类型检查通过（测试引用 Pi 本地已有 `@types/node`）。原候选在同一合法 401 回放返回 `SESSION_CHANGED`，现在仅原任务返回 `AUTH_REQUIRED`，同代其它任务仍取消。没有连真实 Hub、微信、测速节点或其他外网，也没有构建、安装依赖、切换现有流量或运行真实授权/案件保全验收。无真实宿主、真实资格或可信配置仍须保持关闭；不据本切片勾选 OpenSpec 或判全包退云完成。
