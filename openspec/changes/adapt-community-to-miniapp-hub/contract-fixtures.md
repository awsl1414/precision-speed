# 社区契约夹具与联验

## 1. 范围与证据

[设计的 HTTP 表](design.md#hub-http-消费表)为目标范围；本文是合成输入与预期，不是执行记录。文字先行用 F1–F4、F6、F8、F9 的文字／作者子集；F4 中维护动作仅用于预置及服务端授权读回。F5、F7 以及完整举报维护按能力交付再验。R7 活动合同优先于当前 B1 实现和旧 OpenAPI；正式 R7 装配须生成/同步 OpenAPI、补 Bruno 场景并核实际客户端消费，不以旧字段覆盖目标。

### R7-D 服务端候选与前端待验

`PS.COMMUNITY.R7-D.Apply.Docs`：Miniapp Hub `dev@f024ee4` 的 R7-D 候选（`task_101aef5155ac`，验收记录 `docs/miniapps/precision-speed/r7-author-removal-verification.md`）已在隔离 PostgreSQL 验证下架后作者删除与案件保全。HTTP 路径与 DTO 不变。前端 `dev@fc3b7d7` 尚未接入这项候选行为：在 Hub-only 社区适配中覆盖本人下架态可确认删除、帖子使用本人详情的当前修订、未知回执只在同会话作用域以原动作键查证，以及删除后移除本人投影。关联案件仍只能由同应用有权限的维护者读取其原结论和证据。此记录不改变已发布行为，不勾选前端联验、媒体或可信清扫任务。

上段「HTTP 路径与 DTO 不变」仅指 R7-D 的删除/案件候选相对其受控基线；不表示 R7 的 mode 与文字投影已落地。F4 分开验证两者组合，R7-D 原行为证据不能代签正式 R7、清扫或前端联验。

### 历史候选不作为目标合同

- M0 合成夹具原文：前端基线 `fc3b7d7:openspec/changes/adapt-community-to-miniapp-hub/contract-fixtures.md`（Hub M0 `94d5889`）；旧 F8 的新 CloudBase 动作、旧 F9 的 V1 兼容以及空富字段等只供历史定位。
- 前端原可选候选 `awsl1414/precision-speed-community-client-spec@a9af2cf` 的同路径 `tasks.md` 记录：Node 24.22.3 新套件 31/31；全套 133/135，基线 `45946b3` 重现两项旧信封夹具失败；定向 lint、类型、默认/受控/误配置微信构建和严格规格通过，全仓 lint 仍有既有问题。其受控选择及只读标志、独立会话、旧回执和合成上传只作历史证据；实际供应商未签、真实附件未开放。`dev@fc3b7d7` 不含该提交，不移植旧双路径或视作 C2 实测。
- Hub B1 归档记录是受控文字/维护，不是标准启动或目标 R7；见 Hub `docs/miniapps/precision-speed/dispatch-plan.md` 的「R7-D 作者删除与案件保全对账」「B6 会话适配与回环联验对账」。R7-D 原报告位于 `task_101aef5155ac` 候选归档（Rust 维护 4/4、文字 7/7，既有 Bruno 19/19、26/26；新增删除序列待补 Bruno）。B6 前端候选 `docs/product/hub-session-verification.md`（`ps-b6-hub-session` 工位产物，未合入本仓）与 Hub B6b `task_0a902189fe8f` 配对（已有 20 次会话回环 HTTP，不含社区消费者写入）。不把候选计为已合入。

## 2. 固定输入

- 用已启用且开放社区的 `precision-speed`、另一启用应用与未开放应用；甲乙同昵称/不同 UUID、独立维护者和另一应用账号。同名草稿与相同不透明 ID 用来检查分区。各轮独享库/namespace、合成时钟、会话与按需审核/对象替身，无外网。
- 旧云宿主及旧媒体只装失败哨兵，计 SDK、RPC、媒体、存储及代理触发数，非零即失败；不为它们准备可成功的路径。B3 上传字段与成功状态以当批实际契约为准。

## 3. 风险优先级

- **P0**：确认前写入、身份/证据串用、故障改道、重复写和未审核公开，优先 F1/F3/F4/F5/F6/F8/F9。
- **P1**：字段精度、分页、话题/媒体顺序和附件投影，核 F2/F5/F7；响应正确不替代跨请求后置状态及副作用断言。

## 4. 请求、响应和后置条件

以下 `C` 指 `/api/v1/apps/precision-speed/community`，`S` 指 `/api/v1/apps/precision-speed`；不是实际请求字符。`<...>` 为合成占位符。时钟基线 `1800000000000` 毫秒。业务写均校验方法、实际路径、单个认证头、对应 JSON（DELETE 无体）及动作头；对响应断言状态、类型、空值与头，再核读回、权限和业务副作用。日志只留脱敏关联，不保存原始请求/响应或凭据。

### F1 — 会话、确认与账号分区（P0）

| 请求                                                            | 合成响应 / 断言                                                                                                                                                                                                                  |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 无认证 `POST S/sessions`，JSON `{"code":"synthetic-one-use-a"}` | `201 {"token":"<bearer-a>","token_type":"Bearer","expires_at":"2027-01-22T08:00:00Z","user":{"id":"11111111-1111-4111-8111-111111111111"}}`；返回头 `no-store`、`x-request-id`；时钟在过期前；不得带 appId/OpenID 或复用当次码。 |
| 甲 `GET S/me`；`GET C/me/context`                               | 分别 `200 {"user":{"id":"11111111-1111-4111-8111-111111111111"}}`、`200 {"nickname":null,"canModerate":false}`。未分配昵称仍能绑定 UUID；无发布、上传或举报请求。                                                                |
| 另一应用令牌请求 `GET C/me/posts`                               | `401 {"code":"unauthorized","message":"未认证","details":null}`，`WWW-Authenticate: Bearer`，不取出甲的内容；对 `GET C/posts` 可匿名且无 `mine`，依赖故障另测 `503`，不伪装游客。                                                |
| 甲 `DELETE S/sessions/current`                                  | `204` 无体；重放 `401`；模拟响应丢失时本机同样清旧会话，甲另一会话不受影响。                                                                                                                                                     |

模拟 `400 invalid_login_code` 与兑换超时：只在用户显式重试时拿新码；登录过程零社区写和上传。乙虽同昵称但不同 UUID；另一应用、环境和旧响应都不能回填甲的内容。甲重新验证同一原 Hub 主体后才可查证，不复用旧图授权。Hub 单仓核撤销与最终事务先后，前端替身核换号/迟答与零写。

### F2 — 公开读、作者投影、分页和字段（P1）

```http
GET C/posts?category=networkExperience&limit=1

200 OK
Cache-Control: no-store
x-request-id: fx-page-1

{"items":[{"postId":"p-text","category":"networkExperience","title":"合成帖","excerpt":"仅作验证","nickname":"测速用户 A1","publishedAtMs":1799999999900,"replyCount":0}],"nextCursor":"cursor-page-a","asOfMs":1800000000000}
```

- 空页带非空 cursor 继续，`null` 才结束。换筛选、读者、应用或超过 30 分钟复用 cursor 得 `422 cursor_invalid`；以当前作用域无 cursor 重读首屏。期间新帖不插入原窗口，隐藏帖不返回。真实空页与依赖故障分开。
- 同帖详情加正文与修订，甲会话才有 `mine:true`；匿名/乙不返回 `mine:false`，文字投影无图、话题、附件。公开详情/回复在父帖隐藏后均 `404`；本人按提交时间分页；本人下架详情见 F4，非本人 `404`。
- 不以 `Date` 或本机时钟改写 DTO 毫秒。重复/未知字段、非法页长与畸形响应不能变成功；GET 前后业务状态一致。

### F3 — R7 文字首提、重提与同键查证（P0）

```http
POST C/posts
Content-Type: application/json
Authorization: Bearer <bearer-a>
Idempotency-Key: fx-first-text
X-Mutation-Started-At-Ms: 1800000000000

{"draftId":"d-text","category":"networkExperience","title":"合成帖","body":"仅作验证"}

201 Created
x-request-id: fx-submit-1

{"postId":"p-first","revision":1,"submittedAtMs":1800000000000,"state":"published","publishedAtMs":1800000000000}
```

- 丢首次响应：甲用 `GET C/me/drafts/d-text/submission` 读回同一版本，乙同名草稿得 `{"post":null}`。读回证据不足且允许写时，只在用户再次确认后按原键/同负载重放，可信 `200 published` 仍只有一帖、一版及一次计数。原键改正文、开始时间或前置条件 `409 conflict`；超过 7 天 `409 request_expired`，开始超前超过 5 分钟拒绝。不得换键补发。
- 同版拒绝同键仍为 `422 content_rejected`，安全字段相同、无再审；带审核标记的暂不可用发帖亦不以原键重审。独立修订发布新版本后，用原首提键或已被替代的原重提键重放，期望 `409 {"code":"conflict","details":{"kind":"submission_superseded"},...}`，无版本、正文或当前状态。重提回执绑定实际产出版。另用隔离库预置相匹配的旧无版本回执，仍占键且返回 `409 conflict/action_unattributed`，不回填、不附资源。两种不能用新键重发；同稿另一首提键为普通 `409`，不生成别名。删或下架后重放为 `404`。
- 另造两个独立文字草稿：`p-unavailable` 的当前版 `reviewUnavailable` 用 `POST C/posts/p-unavailable/submissions` 发送 `{"mode":"retryUnchanged","expectedRevision":1}`；`p-rejected` 的当前版 `rejected` 按被拒正文修订，用同重提端口发送 `{"mode":"revise","expectedRevision":1,"body":"已修订合成正文"}`。新确认使用新键；审核通过返回 `201`，核对仅同帖升版并公开，原样模式复用已保存快照；未经确认不发。改错问题项、本人旧版本、下架或已删不发布；隔离错主体与同名草稿。
- 对首提或重提注入未交付的 `imageIds:[]`、`topics:[]`、`scoreReport:null`；另对重提注入 `retryUnchanged:true`、`draftId` 或混合模式。目标客户端不发；Hub 直测按合同拒绝（`422 invalid_input`），不增加帖子/版本/公开计数。客户端收到文字 `202 pending`、旧信封或畸形成功不确认为成功，不切换协议。

### F4 — 回复、删除、举报与维护（P0/P1）

| 顺序与请求                                                                                                                                                           | 预期及读回                                                                                                                                                                                                                                                     |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 乙 `POST C/posts/p-text/replies`，`{"body":"合成回复"}`                                                                                                              | `201 {"reply":{"replyId":"r-a","nickname":"测速用户 B2","body":"合成回复","publishedAtMs":1800000000000,"mine":true},"replyCount":1}`；丢响应后读父帖及回复，身份和文本不能单独证明是本次；同键 `200`、计数仍 1。                                              |
| 乙 `DELETE C/replies/r-a`；甲 `DELETE C/posts/p-text?expectedRevision=1&unpublishedOnly=true`（目标仍公开）                                                          | 乙 `200 {"removed":true}` 重放不减第二次；甲 `409 conflict`；不带 `unpublishedOnly` 的新确认才可匹配版本删除，`200 {"removed":true}`，父帖及回复公开读 `404`。错作者 `404`；两个 DELETE 都无体。                                                               |
| 独立案件种子：乙 `POST C/reports`，`{"targetType":"post","targetId":"p-case","reason":"spam"}`                                                                       | `201 {"result":"submitted","reportId":"case-a"}`；同键 `200 submitted`，新键 `200 duplicate` 同 ID；自己举报 `403`；已隐藏目标首次举报 `404`。                                                                                                                 |
| 维护者 `GET C/moderation/reports?state=pending`、`GET C/moderation/reports/case-a`，再 `POST C/moderation/reports/case-a/resolution`，`{"expectedTargetRevision":1}` | 确认本应用案件最小文字投影，不含举报者标识或 B3 富字段。错版 `409`，正确版 `200 {"reportId":"case-a","state":"processed","outcome":"takenDown","processedAtMs":1800000001000}`。作者先删的竞争分支为 `targetRemoved`。去权维护 `403`，原结论与处理时刻不覆写。 |

**先行 R7-D**：先用 Hub 事务夹具建立已下架帖与有效案件（不要求客户端维护页）。甲读 `GET C/me/posts/p-case`，仅 `{postId,title,submittedAtMs,revision,state:"takenDown"}`；记录真实当版修订。甲确认新动作，发 `DELETE C/posts/p-case?expectedRevision=<当前修订>`（两动作头且无体，不带 `unpublishedOnly`），得 `200 {"removed":true}`。另测带限定、过版 `409`，非本人 `404`、错应用认证失败，原适用的未公开删除仍可带限定。下架回复仍用原 DELETE 路径、无版本。丢回执按 F8：作者列表/详情/草稿读回及公开隐藏不单独归因；停写期间保持待查，恢复后只可用原键/同条件确认。确认后作者投影退出，公开帖及回复仍 `404`，不重复扣计数/审计；当前同应用维护者仍读原结论、处理时刻与有效文字证据。举报人、跨应用与去权维护者不得读取；注入回执落库失败，状态/计数/案件/审计不变。图片证据与正式清扫不在此先行签收。

### F5 — 签名上传、读图与局部失败（B3，P0）

- B3 目标（非 R7）：用 `POST C/me/drafts/d-image/image-reservations` 预留，按实际返回的签发字段、可信私有目标、时效和成功条件传 multipart；F1 同应用私有 POST 先 `uploadGrant` 后 `file`，其 204 仅为暂存；不沿用旧 COS 字段或目标。错域、过期、非法 ACL/重定向、错误状态、取消均不封存。仅发授权字段与 `file`，不附会话令牌。
- `POST C/me/drafts/d-image/image-reservations/img-a/completion`，`{}` → `200 {"imageId":"img-a","state":"ready","expiresAtMs":1800086400000}`；仅此后可提交绑定。成功传输但封存超时，保留原草稿/槽位查证，重放不覆盖已封存字节；已封存预留回包 `uploaded:true` 无地址/表单。另在未绑定夹具 `POST C/me/drafts/d-cancel/image-cancellations`，`{"imageIds":["img-unused"]}` → `200 {"cancelledImageIds":["img-unused"]}`；取消重复、已绑定或异主槽位不新增副作用。测 9 图边界和非法字节；不能自动改发纯文字。
- 预留回包模拟丢失，原会话、原键和精确原输入显式查证。合成分支 A：全批已封存，`200` 仅有原槽且 `uploaded:true`，零表单、零重复上传。分支 B：混合批 `409 conflict`，`details:{"kind":"image_reservation_not_replayable","slots":[{"localImageId":"a","imageId":"img-ready","state":"ready","expiresAtMs":1800086400000},{"localImageId":"b","imageId":"img-unsealed","state":"unsealed"}]}`。只取消 `img-unsealed`；取消未知或普通 `404` 仍待查，确认取消或原键查得 `closed` 后，用户才能用新动作仅预留 b（以 `replacesImageId` 指明确认关闭前槽），a 不变。分支 C：确知原预留未提交，仍可写时再次确认原键原样才首做；缺证、错会话、停写不发任何写或上传。Hub 隔离验停写后旧表单不能再领取或提交，已开始对象 I/O 不当可追回。
- 在 B3 已交付字段及持久审核接线下，带图首次 `202 pending`；丢响应同主体查询草稿。末图通过后同键合法 `200 published` 确认原版，验证只公开一次且 `publishedAtMs` 合法；同键改负载、未通过审核及坏回执不能公开。
- B3 公开后，匿名 `POST C/posts/p-image/image-grants`（无动作头），`{"imageIds":["img-a"],"variant":"thumb","view":"public"}` → `201` 短期授权。向受信授权 URL `GET` 仅发图授权 Bearer，`200 image/png`、`Cache-Control: private, no-store`、无跳转；大图单独授权。错图/变体/应用/帖版、90 秒边界及失效 `404` 无挑战；存储 `503` 不留失败文件，文字及其余图可用。
- 私有本人帖图仅本人 `view:"mine"`，授权绑定当前会话；另用对应帖子举报 `view:"report"` 带 `reportId`，去权后旧凭证立即不能用于新请求（已下载不可追回）。非维护者申请案件图 `404`，回复举报不能访问父帖图。受控字节为合成净化图，不测试真实微信回调；由 Hub B3 复用 M1 与唯一 A2 `/webhooks/wechat/apps/{app}` 验审核乱序、重复与失效不会提前公开；客户端回调请求数为零。

### F6 — 错误语义和未知结果（P0/P1）

- R7 用正文拒绝 `422 content_rejected`、审核不可用 `503 service_unavailable` 带 `details.kind="review_unavailable"` 和安全字段问题；无该标记的 `503` 不是审核结论。B2 签收后再测试话题问题索引。保留草稿，`429` 尊重 `Retry-After`，`409` 按稳定码区分冲突、动作过期及 B3 授权过期，皆不自动重写。
- 注入 `408/500/502/503/504`、传输中断与畸形 `2xx`；写不报成功，也不凭单次私有 `404`、空草稿或文字相同证明结果。依具体合同查原草稿、本人详情、原目标或案件；发帖当前视图没有原动作出处，不能独自确认。另测旧服务对旧键给后版 `200`，不得以旧协议样本证明成功；前端本仓只对照冻结的目标 R7 向量。`submission_superseded` 停止原键重放，`action_unattributed` 保持待查；均不自动写、不靠文案分类。

### F7 — 话题与附件（B2/B4，P1）

- `GET C/topics?query=%E5%AE%BD%E5%B8%A6&limit=20` → `200 {"items":[{"topicId":"tag-a","name":"宽带","publicPostCount":1}],"exactTopicId":"tag-a"}`。`GET C/topics/tag-a/posts?limit=20` 返回 `Page<PostSummary>` 加相同 `topic`；最后一帖移除后搜索无该项、直达 `200 {"items":[],"nextCursor":null,"asOfMs":1800000002000,"topic":{"topicId":"tag-a","name":"宽带","publicPostCount":0}}`，未知 ID `404`。分别注入非法查询、预算不足和有序 3 标签的投影，概要显示 2 和 `remainingTopicCount:1`、详情显示全部 3；仅公开时计数。
- 按成绩 `ps-speed-score-v1-reconcile.2` 的 `attachment.request`：`{"attachment":{"resultId":"d0000000-0000-4000-8000-000000000003","expectedRevision":"fixture-result-rev-3"}}`。同一已确认本人私存成绩、独立附件登记，随帖公开后只读 `attachment:{"source":"userShared","nodeLabel":"合成节点","downloadBps":10000000,"uploadBps":4000000,"latencyMs":28}`。拒绝帖子数值版 `3`、榜单版 `fixture-publication-rev-9`、异主及失效结果、未登记口径；撤榜后同一未过期私存令牌仍可合法单独附帖。失败不自动剥离附件发布，不入榜单，旧报告/网络制式样本保留在历史记录。

### F8 — 闭锁与原 Hub 查证（P0）

| 故障注入                                                             | 客户端请求与后置断言                                                                                                                                                   |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 缺可信配置、明示关闭或未交付能力                                     | 明确不可用，受影响动作零发送；富内容选择保留，不裁掉后发文字。不同未受影响的 Hub 能力可独立使用。                                                                      |
| 同一纯文字提交到 Hub 后丢响应，再停新写（分别注入提交已落库/未落库） | 若原 Hub 读仍启用且原主体获授权，只读原草稿或目标，能归因才确认；不可达、被拒或证据不足保留待查。停止确认和后台重试；停写期间新增业务写/上传为零。未查到不是补发许可。 |
| 写仍关闭、同昵称乙、另一应用/环境或旧回包迟到                        | 不发送甲的原动作、令牌、游标、ID、图授权或草稿到其他作用域；旧回包不回填当前视图，受保护缓存不可复用。                                                                 |
| 恢复同 Hub 写且重新授权原主体                                        | 已确认不再写；仍待查且在窗口内、用户再次确认后才允许原键、原开始时间、原目标版本和原负载。验证同一结果及一次副作用；过期/冲突不换键补发。                              |

对四组以及正常路径，都断言旧 SDK/RPC、旧媒体、旧对象及经 Hub 代理调用旧云次数为 **0**；不设置第二个可用后端，不重绑草稿转发。凭据、私有数据和在途任务留在原权威，不能模拟旧云成功作为恢复证据。

### F9 — 候选链路无旧云依赖（P0）

在受控候选的社区实际消费链（而非独立 mock 函数）测游客读、明确登录、确认写、只读查证、故障/缺配置及能力关闭。记录 HTTP/宿主调用并断言只到可信 Hub 及已签收的私有对象传输；对旧 SDK、云函数、旧媒体及存储以及 Hub 代理用失败哨兵，零触发。检查接线和可达构建入口不接受旧 DTO、开关或凭据。禁网空配置构建只证明可构建与缺配置闭锁；全包旧依赖退出由 C3、双端贯通由 C4 另验，不以 C2 替代。

## 5. 独立执行顺序

保留 F1–F9 原场景定位，当前映射 F-COM-01（F1/F8）、02（F2）、03（F3/F4/F6/F8 的文字作者）、04（F4 举报维护）、05（F7 话题）、06/07（F5 写图／读图）、08（F7 附件）、09（F9/C3）。各仓用同一请求口径独立验证；前端真实装配仅换传输和宿主，不接 Hub。无新回环，以下历史编号及记录不计当轮进度。

## 6. 独立的正式前置（未签收）

R7 首发只 12 操作；Hub 正式接线须标准静态产品绑定、唯一 Bearer 401、T1 可信主体和 R2 最终栅栏、标准 OpenAPI 与受影响 Bruno。本仓可先模拟 DTO，坏 JSON 语法与坏查询编码为 `400 {code:"bad_request",message,details:null}`，合法重复（含嵌套）/未知/语义无效为 `422 invalid_input`；错误不可当成功。将另一应用 Bearer、成绩 PrecisionGuest、重复 Authorization 分别送可选公开读，401 仅 Bearer，不悄悄游客。纯文字不发 `202`，案件或媒体不得造假上架。正式维护角色、精确证据、F1 停写与各图用途、媒体收敛和用户手测分别记录；受控证据不代签。

## 7. 文字／作者受控联验记录

固定前端 `dev@fc3b7d7` 的 B6 与 C2 候选（实现和测试指纹 `321e8df4f9050106602c3b9faad095aa96e454f69f188f2450a3ad60ad24da8a`），配对 Hub `dev@f024ee4` 的 R7 文字与 R7-D 候选（跟踪差异指纹 `c16d0baf04589d860f9d6bc7d48d6095afd355d6be10e4718f44f11feea05dd4`）。Orca `task_4b2d2cd8be72` 在真实 Loco 回环与独享 PostgreSQL 完成 79 次 TCP 请求，其中 58 次来自候选前端。登录不发业务写、两种重提、原版重放与两类归因拒绝、停写只读查证、换号迟到隔离、回执写失败回滚及删除后案件保全均有证据。此受控链路的五类旧云调用均为零。

Hub 报告：`docs/miniapps/precision-speed/c2-text-owner-loopback-verification.md`。联验沿用执行前的夹具版本；本节仅登记证据，不改变请求合同。未访问真实微信、生产或用户数据。依赖见[先行派发](tasks.md#1-c2-text-owner--文字作者先行)。

### 后续核对：Hub R7 标准装配候选

Hub `dev@f024ee4` 的 `ps-r7-runtime`（Orca `task_e08dfa807a38`）补验正式 Hooks、默认关闭和同应用 T1、12 个文字／作者操作的实际 OpenAPI 及合成库存迁移。新增 29 次 Hub HTTP，Bruno 文字 32/32、维护 23/23；后者独走受控夹具。Hub 报告：`docs/miniapps/precision-speed/r7-runtime-verification.md`。本次前端仍为 `dev@fc3b7d7` 上述固定候选，文字与作者的请求和响应不变，不重跑先前 79 次双仓请求。F4 的案件布置和维护只用于取证，不能用于目标包；标准装配不暴露举报或维护，`canModerate` 为 `false`。前端不增加社区独立开关或第二后端；下一步在页面接线验收中查正式入口、停写与会话隔离。两仓未合入对应候选，不签前端页面、完整 C2/C3/C4、真实微信或权威库存迁移。

## 8. B2 话题候选与 F7 隔离验收

Hub `dev@f024ee4` 的 `ps-b2-topics`（Orca `task_3925671b6757`）在固定 R7 上用可逆接线完成 Rust 5/5、Unicode 向量 1/1、回环 Bruno 10/10 与临时 OpenAPI 验证。Hub 报告：`docs/miniapps/precision-speed/b2-verification.md`；专属补丁 `24991f6707d1…b340000799`，接线 `3a852f3b281a…ac32bdbe`。返回的列表与聚合概要最多两项并带真实 `remainingTopicCount`，详情为全量有序项；旧无话题帖投影为空，新传输不接受 `moreTopics` 别名。B2 只固定话题 Unicode 18.0.0，不改变普通文字分段。前端仍以 `dev@fc3b7d7` 的受控 C2 基底记录，未运行 F7 客户端消费、未接页面，不改变旧包。不得把 Hub 的 Bruno 当作小程序联验。

后继 Hub `dev@f024ee4` 的 `ps-r7-b2-runtime`（`task_82e338a33d79`）在标准 CLI／Hooks 上补验 14 个操作、真实 OpenAPI、合成升级及话题/文字 Bruno 10/10＋32/32（维护 23/23 仅夹具）。证据为 Hub `docs/miniapps/precision-speed/r7-b2-runtime-verification.md`；组合清单 `7440b67c36f2…7599cd7ab`。P2 擦除 `408` 阻断工作区合入门，不是 F7 的已知 wire 失败；可用此冻结隔离候选补验 F7 的精确、前缀、包含、零帖直达、错应用、预算耗尽和有序话题，正式页面或启用仍不能代签。

前端 `dev@fc3b7d7` 的 `ps-c2-f7-topics`（`task_f1ccf8bc54b3`）已核冻结候选 14/14、Node 37/37、类型、定向 ESLint 和禁网静态构建。新增用例的 99 次是注入请求，不是真实 HTTP；旧云探针为零只适用于这些用例。候选严格消费概要最多两项且详情最多五项、无精确命中省略 `exactTopicId`，不兼容旧字段或显式 `null`。已确认冻结 OpenAPI 的内联列表上限及精确 ID 空值声明与运行行为不符；应修 Hub 文档生成，不放宽客户端。见[固定前端证据](../../../docs/product/c2-f7-verification.md)。静态构建不证明目标包去除旧云。

固定双仓联验（`task_dc8eec69e38c`）已核：同一 R7+B2 89 路和前端 14 路，在标准 Hooks、独享 PostgreSQL 与合成微信/T1 下通过 8 组，49 次真实 TCP（前端 45）。验实际搜索及预算、概要／详情、审核位置、原键同版重放、换号停写、末帖删除与零帖直达；独立库对账通过，旧依赖调用为零。Hub 报告 `docs/miniapps/precision-speed/c2-f7-loopback-verification.md`，报告指纹 `163ddce28885…9c`。Hub 候选 OpenAPI 校正分页引用与可省略的精确 ID，红 0/2→绿 2/2，前端未改。外应用 `404` 只证该应用能力关闭；已启用双应用下的后端游标隔离留待合流补验。P2 工作区门仍失败，不签正式 2.2、页面、测速附件、完整 C2 或启用。

B4 附件前置（Hub `task_9f9e50b80beb`）已经用 F7 合成报告通过独立纯准入 8/8，核规范轮次、登记组合、数值边界与六字段裁剪。Hub 报告 `docs/miniapps/precision-speed/b4-attachment-admission-verification.md`。未接发帖或排行、无 HTTP 或公开版事务，不证明轮次归属、当前版本可见或真实登记可用；原型确认、客户端消费和 2.2 的附件部分不签。小程序使用方式不变。

## 9. B3 私有图片域内候选与 F5 待验

Hub `dev@f024ee4` 的 `ps-b3-media-lifecycle`（`task_9df84d19dc3b`）用固定 R7/B2 验了域内槽位、封存、取消和引用释放，B3 定向 3/3、R7 与 F1 各 1/1。Hub 报告：`docs/miniapps/precision-speed/b3-media-lifecycle-verification.md`。本轮没有图片 HTTP 路由或客户端交互；不从合成 F1 结果推断签发表单、未封存动作重放、真实截止、`202`、读图或客户端恢复已交付。正式 F5 须用平台用途受限的签发、同槽恢复及精确代次期限，按实际 OpenAPI 验正负例。仍不接受旧 COS 表单、自动换键或删图后降级发送。

后继 Hub `ps-b3-reservation-atomic`（`task_1837d266b90c`）的 `docs/miniapps/precision-speed/b3-reservation-verification.md` 已核独享库 8/8。共享事务确认后才交新表单；原预留键只查原槽；已知精确未绑定槽取消后能阻断旧通用表单的新领取及最终权威追加。未证实跨旧实例全局停写，也未接正式图片 HTTP：不能用一次 `404`、空读或客户端时间推断关闭并补图；停写走批准的同源查证或保持待查。小程序操作、F5/F8 和启用状态均不变。

Hub `task_1e5ab43ede55` 的 `docs/miniapps/precision-speed/b3-admission-composition-verification.md` 已核独享 PostgreSQL 受理 4/4 与旧 B2 定向 1/1。合成身份下，单图／九图的同版候选、原动作回执和已审核话题（含明确空列表）一起提交；待审不可公开。未接真实图片 HTTP，不新增 `202`，不证明驱动丢提交确认、后台取图、公开、停写或客户端恢复已经贯通。沿用 F5/F8 的待验条件、草稿和同源查证语义。

后继 Hub `task_67543a68e5ed` 的 `docs/miniapps/precision-speed/b3-publication-verification.md` 已核真实隔离 PostgreSQL 的原版公开：最后一个审核回执确认后仍不公开，独立事务才同时写入精确绑定、原版公开、话题计数与一条最小事实；失败不得留下部分效果。尚未接入客户端 `202`、短图授权/字节或生产调度；不改变本仓 F5/F8、当前页面操作及任务勾选。

Hub `task_52ae541b7bb0` 的 `docs/miniapps/precision-speed/b3-image-read-verification.md` 已核隔离 `public` 和已绑定 `mine` 的 90 秒票据与净化字节，Rust 35 次 HTTP 行为断言、Bruno 3/3。案件图因同帖精确保留证据及正式维护授权不足而不开放；未绑定作者图不借 M1 票据。正式 HTTPS/OpenAPI 装配、可信清扫及前端 F5 消费均待验，不改变正式接口、用法或任务勾选。
