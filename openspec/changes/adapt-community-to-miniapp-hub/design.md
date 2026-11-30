# Design

## Context

- 本规划以两个 dev 基线（前端 `fc3b7d7`、Hub `f024ee4`）核对。Hub 活动 `openspec/changes/add-precision-speed-community/{design.md,specs/precision-speed-community/spec.md}` 的 R7 是目标合同；归档 `openspec/specs/precision-speed-community/spec.md` 描述 B1 受控实现，标准启动未装配，不能以其或当前 OpenAPI 的旧字段验收 R7。R7-D 隔离候选仅覆盖作者删除与案件保全；须与 R7 目标文字合同组合后验证。
- M0 `94d5889` 与前端原可选候选 `a9af2cf` 是[历史证据](contract-fixtures.md#历史候选不作为目标合同)，不作为目标接线基线。客户端领域流程仍由 `add-mini-program-experience/network-community`、`add-community-post-images`、`add-community-hashtags` 定义。

## Goals / Non-Goals

页面只消费社区业务端口；Hub HTTP 进入按当版协议校验的社区适配层，直接投影页面需要的字段，不收发或合成 CloudBase V1 兼容信封，不用旧 DTO 校验器取代目标合同。复用 B6 共享身份与可信配置；社区只管理业务视图、确认快照与恢复。共享身份、宿主、构建由对应 owner 串行交接。C2 不替换测速、排行、广告或全局构建运行时；C3 才收口全包。

## Decisions

### Hub HTTP 消费表

路径相对 `/api/v1/apps/{app}/community`。A=可匿名，U=有效同应用会话，O=仅本人（他人 `404`），M=当前应用维护者（维护入口非角色 `403`）；无认证时需会话的入口为 `401`，未知/停用/未开放应用先返回 `404`。路径 ID 按段编码；查询按白名单，布尔标志仅 `true`，可选缺省不发。JSON 写用 `application/json`，DELETE 无体。表是目标合同索引，不是 dev 路由表；11–16 和富内容只在对应批签收后消费；17–20 不属文字／作者先行。`GET /me/context` 是额外的 Hub 社区身份读取。

| # / 业务操作 | 方法与路径 | 权限及输入 | 成功投影 |
| --- | --- | --- | --- |
| 1 `list` | GET `/posts` | A；`category?,cursor?,limit?` 查询 | `200 Page<PostSummary>` |
| 2 `post` | GET `/posts/{postId}` | A；路径 `postId` | `200 PostDetail`；非公开 `404` |
| 3 `replies` | GET `/posts/{postId}/replies` | A；`cursor?,limit?` 查询 | `200 Page<Reply>`；不可见父帖 `404` |
| 4 `submitPost` | POST `/posts`（首提）或 `/posts/{postId}/submissions`（重提） | U/O；R7 首提 `draftId,category,title,body`；重提 `mode`、`expectedRevision`，仅 `revise` 加已交付编辑字段。 | 首次公开 `201`，公开同键重放 `200`；B3 持久待审才有 `202`。`{postId,revision,submittedAtMs,state,publishedAtMs?}` |
| 5 `createReply` | POST `/posts/{postId}/replies` | U；JSON `{body}` | `201`，重放 `200`，`{reply,replyCount}`；隐藏父帖或已隐藏重放回复 `404` |
| 6 `deletePost` | DELETE `/posts/{postId}` | O；`expectedRevision` 正安全整数十进制查询必传，`unpublishedOnly=true` 可选 | `200 {removed:true}`；版本/未公开条件不符 `409`；本人下架删用当前修订且不带 `unpublishedOnly` |
| 7 `deleteReply` | DELETE `/replies/{replyId}` | O；仅路径 ID，无版本 | `200 {removed:true}`；同作者重放无新副作用 |
| 8 `mine` | GET `/me/posts` | U；`cursor?,limit?` | `200 Page<AuthorSummary>`；排除删除帖 |
| 9 `myPost` | GET `/me/posts/{postId}` | O；路径 ID | `200 AuthorDetail`；下架仅识别字段 |
| 10 `draftStatus` | GET `/me/drafts/{draftId}/submission` | U；路径 ID | `200 {post:null}` 或 `{post:{postId,revision,submittedAtMs,state,publishedAtMs?}}`；已删除无有效提交 |
| 11 `topicSearch` | GET `/topics` | A；`query?,limit?`（1–20，默认 20）；无 cursor | `200 {items:[{topicId,name,publicPostCount}],exactTopicId?}`；查询非法 `422`、预算不足 `503` |
| 12 `topicPosts` | GET `/topics/{topicId}/posts` | A；`cursor?,limit?` | `200 Page<PostSummary>` 加 `topic:{topicId,name,publicPostCount}`；未知 `404`、已知零帖为空页 |
| 13 `reserveImages` | POST `/me/drafts/{draftId}/image-reservations` | U；`{images:[{localImageId,sizeBytes,mime}]}`，0–9 项、每草稿最多九个有效槽位 | `200 {slots:[{localImageId,imageId,expiresAtMs,uploaded,uploadUrl?,formFields?}]}`；表单只随首次确认提交返回。原键查证只回原槽；全部已就绪才 `200`，不含上传地址和表单；其它已归因状态见图片恢复规则 |
| 14 `completeImage` | POST `/me/drafts/{draftId}/image-reservations/{imageId}/completion` | O；JSON `{}`，不传对象键 | `200 {imageId,state:"ready",expiresAtMs}` |
| 15 `cancelImages` | POST `/me/drafts/{draftId}/image-cancellations` | U；`{imageIds}` | `200 {cancelledImageIds}`，仅返回标记可清理的槽位，不影响已绑定或他人槽位 |
| 16 `imageGrant` | POST `/posts/{postId}/image-grants` | `public:A`、`mine:O`、`report:M`；`{imageIds,variant,view,reportId?}`，1–9 不同图片 ID，`thumb/full`，`reportId` 仅 `report` 必传，无动作头 | `201 {token,expiresAtMs,images:[{imageId,url}]}`；错版、未绑定、非维护者申请案件凭证、无同帖证据皆不暴露资源 `404` |
| 17 `report` | POST `/reports` | U；`{targetType,targetId,reason}`，`post/reply`；理由 `spam/personalInfo/inappropriate/other` | `201 {result:"submitted",reportId}`，重放 `200 submitted`，新键重复 `200 duplicate` 同 ID；举报本人 `403`、首次举报隐藏或不存在目标 `404` |
| 18 `reports` | GET `/moderation/reports` | M；`state?`（`pending/processed`）、`cursor?,limit?` | `200 Page<ReportItem>` |
| 19 案件详情 | GET `/moderation/reports/{reportId}` | M；路径 ID | `200 ReportDetail`；不存在或过期 `404`；B3 前无图片字段 |
| 20 `takeDown` | POST `/moderation/reports/{reportId}/resolution` | M；`{expectedTargetRevision}` | `200 {reportId,state:"processed",outcome,processedAtMs}`，`takenDown/targetRemoved`；已处理返回原结论，未处理目标变版 `409` |

R7 `retryUnchanged` 只从已保存的审核暂不可用快照重审；`revise` 修订驳回的问题项。服务按原草稿复验，客户端不在重提 JSON 再发 `draftId`，模式进入摘要。未交付的字段连 `null` 或 `[]` 都不发送；B3 前无待审版/`202`。下架或删除不重提。R7-D 只承接既有删除结构与新状态语义；不从公开详情读取下架帖修订。

- `Page<T>` 为 `{items,nextCursor,asOfMs}`，终页仅由 `nextCursor:null` 表示。一般页默认 20、最大 50；游标绑定读者、筛选和操作，固定首屏时间，30 分钟有效，每页复核可见性，空页有 cursor 继续。公共帖子发布时间倒序、回复发布正序、作者提交时间倒序、案件举报时间倒序；同毫秒用 ID 决胜。
- R7 文字响应只含已交付投影；B2 才新增按序 `topics` 和非负 `remainingTopicCount`（概要最多两项，详情全量），B3 才有真实图片及待审状态，B4 才有 `attachment` 裁剪快照。R7 作者下架仅 `postId,title,submittedAtMs,revision,state`，无正文或富字段。`mine` 存在时只为 `true`；案件只含当前合法证据，回复案件不借父帖图片。
- 直接消费 Hub JSON，不接 `ok/data`。业务毫秒、版本、`asOfMs`、租约及 `publishedAtMs` 取合同字段，不以响应 `Date` 或本机时间补造。图授权时效按可验证的服务时间与在途预算校验。公开/本人/案件读不缓存服务响应；适配层拒绝错误形状/未知状态，不将协议失配显示为正常空结果。
- 表中除图授权外所有写都以动作标识发送 `Idempotency-Key`（1–128 可打印 ASCII 字节、无空白），以确认开始时间发送 `X-Mutation-Started-At-Ms`（Unix 毫秒十进制）。两头不用于 GET。应用、主体、操作和键共同限定回执；同键须同开始时间、路径、前置条件及规范负载；7 天窗口、开始最多超前 5 分钟、服务回执留 30 天。诊断 `x-request-id` 不是动作键；请求过期不是换键许可。

### 登录、错误与恢复接缝

B6 负责显式 `wx.login` 后的 `POST /api/v1/apps/{app}/sessions`（仅 `{code}`）、`GET /api/v1/apps/{app}/me` 和 `DELETE /api/v1/apps/{app}/sessions/current`；C2 不再建社区登录栈，不消费旧凭据。社区只在 B6 已验证作用域读取 `GET /me/context`，`200 {nickname:null|string,canModerate:boolean}`；读不分配昵称，`canModerate` 仅门控。登录后回到确认，不开始写或上传；会话生命周期、一次性码和注销沿用 B6，不改会话合同。

作用域为原 Hub 权威、应用、环境及验证主体，游客独立。会话过期、退出、换号、环境变化或无法确认宿主账号时停用旧私有视图与游标、取消在途字节、清图授权与临时引用、拦截迟到响应。重新验证同 UUID 不复用旧图授权。授权失效不以单个无 `mine` 结果推断；依赖故障不伪装游客。受控装配只注入可信 Hub；能力关闭是停用该能力，不是传输选择。文字先行不注册富内容动作，尤其不发送自动裁剪后的提交。

| HTTP 状态与稳定码 | 原业务错误 / 恢复 |
| --- | --- |
| `400 bad_request` / `413 payload_too_large` / `415 unsupported_media_type` / `422 invalid_input` | `BAD_REQUEST`；保留草稿和安全字段问题，不尝试旧版本或旧形状。 |
| `422 cursor_invalid` / `invalid_score` / `media_invalid` | 分别为 `CURSOR_INVALID` / `INVALID_SCORE` / `MEDIA_INVALID`。游标从首页恢复；附件和图项仍保留，用户处理后重新确认。 |
| `401 unauthorized` / `403 forbidden` / `404 not_found` | 分别为 `AUTH_REQUIRED`（会话端有 Bearer challenge）、`FORBIDDEN`、`NOT_FOUND`。会话 `401` 清对应凭据并重新确认；普通资源 `404` 不显示隐藏内容；图字节 `404` 无挑战，不把图授权失效当社区注销。 |
| `409 conflict` / `request_expired` / `upload_expired` | `CONFLICT` / `REQUEST_EXPIRED` / `UPLOAD_EXPIRED`，复查原状态或重传受影响项，不伪造新成功。发帖 `conflict` 的 `details.kind` 若为 `submission_superseded` 或 `action_unattributed`，分别表示原版被替代或旧回执缺版本出处；保留原结果证据，不把任一冲突转换为失败／成功回执或新键补发。当前 GET 只刷新资源。 |
| `422 content_rejected` / `503 service_unavailable` 且 `details.kind="review_unavailable"` | `CONTENT_REJECTED` / `REVIEW_UNAVAILABLE`；安全白名单 `details.issues` 保留字段、零基索引和枚举原因，不透传微信错误或原文。无此安全标记的 `503` 不作为审核结论。 |
| `429 too_many_requests`；`408 request_timeout` / `500 internal_error` / `502 bad_gateway` / `503 service_unavailable` / `504 gateway_timeout` | `RATE_LIMITED`（检查 `Retry-After`）；其余 `UNAVAILABLE`。响应丢失、畸形、客户端传输失败仍可能已提交；协议失配不能当成正常空数据或自动降级。 |

HTTP 错误是 `{code,message,details}`，无约定详情时为 `null`。社区 `RATE_LIMITED`、`UNAVAILABLE`、`REVIEW_UNAVAILABLE` 是 `retryable:true`，其余稳定业务错误为 `false`；前者也不代表应自动重发。只用状态/码决策，不泄露令牌、请求正文、签名 URL、对象键或身份到诊断。遇未知写结果，保持原上下文及确认快照：发帖用 `draftStatus` 再按需用 `myPost` 核对原版/新状态；回复查父帖与回复、删除查原公开/本人视图、举报可按同键回执查证、下架查对应案件。读结果不足以归因时标为未知，不根据文本相同、普通 `404` 或空草稿证明写成功/未写入；在窗口内只按用户再次确认用原键重放，禁写时只读。冲突、过期或用户改内容要先查再确认新动作，不在不明确时换键补写。

**B3 含图回执**：只有持久待审交付后才接受首次含图 `202 pending`；可信 `200 published` 只确认同一原作用域、同键、同负载之原版本，校验帖 ID、版本及 `publishedAtMs >= submittedAtMs`，不放宽首提回执。未确认继续按原草稿/本人读查证。

### 图片字节与回调边界（B3）

签发表单与字节 GET 是两个独立接缝；按 Hub 的实际私有对象目标、字段、时效和确认状态签收，不沿用旧 COS 表单或假定任意 2xx。登录且确认后才预留；multipart 只发授权字段和文件，不附会话凭据，禁止公开 ACL、任意跳转和改写签名。字节成功仍须同草稿封存为 `ready` 才能绑定。HEIC 仅客户端实际转成支持格式后提交；最多 9 图、每图最多 20,000,000 字节。

**图片预留回包丢失。** 原 Hub、应用、主体、环境和原会话仍有效，且该能力可写时，用户再次确认才发送原键、原开始时间、目标及原有序输入。全批原槽就绪时 `200` 无表单，使用原槽，不再上传；`409 conflict` 的 `details.kind="image_reservation_not_replayable"` 携带原顺序 `slots`，识别 `localImageId/imageId/state` 与 `ready` 的有效 `expiresAtMs`。`ready` 保留，`unsealed` 无新表单且不等于未上传，`closed` 仅表示 Hub 已确认原槽不可继续。保留本机选图，允许用户明确取消可归因的未封存原槽；只有受影响项的旧槽经原 Hub 确认关闭后，才可另行确认新预留这些项，不重签其余图片。错会话、未知响应或普通 `404` 不表示原槽已关闭。停写时不发可能写入的原键 POST、取消或上传；有授权的原 Hub 只读证据不足就保留待查。不把配置关闭当作后端已撤销旧表单，不存表单作耐久恢复或自动换键。

先发对应 scope 的图授权，再请求 `GET /api/v1/apps/{app}/community/images/{imageId}/{variant}`，只发单个图授权 Bearer，核对可信目标、ID、变体且不重定向。净化 `200 image/jpeg` 或 `image/png`；`Cache-Control: private, no-store`，越权/失效 `404` 无挑战，暂不可用 `503`。90 秒凭证每次重验；按需 `thumb/full`，单图独立失败；离页、换号及迟到回包清临时引用和可清理文件，不承诺追回已下载字节。

只有 Hub 平台 A2 `GET/POST /webhooks/wechat/apps/{app}` 接受微信回调；M1 正式接线后才由 B3 消费持久结果。不新增社区回调或生产注册；前端不请求回调，不以模拟回调签收代替审核。

## Risks / Trade-offs

- 按已交付版本白名单校验 Hub DTO；不同时接受旧格式或按错误自动改道。路径、语义、枚举或游标需变更时走双方规格评审，不以客户端兼容分支规避。
- 旧云账号 HMAC 不可反解，不以昵称、回执、相同 AppID 或实体 ID 推断跨库所有权。受控环境空库、合成用户和独立动作，不做双写、映射或迁移。`ScoreReportV1` 仍只从成功且已登记的本机历史生成，合成登记可过本地验证；Hub H2/H3 候选节点或测速 HTTP 不等于正式登记。报告为 `v:1,roundId,nodeId,methodId,finishedAtMs,downloadBps,uploadBps,latencyMs,networkType,deviceModel?`；轮次须为规范的 16 字节无填充 base64url，正 UTC 安全整毫秒且不超服务时钟，速率有限正数且按登记口径、延迟有限 0–30000 ms、网络和可选机型按登记判定。服务端以同应用轮次锁定首写归属及摘要，带图待审可形成私有确认快照但只有公开才展示；退役不能新接收，不覆写已公开快照。公开附件仅 `nodeLabel,source:"userShared",downloadBps,uploadBps,latencyMs,networkType`，不含轮次原件、设备型号或 IP，不入排行。

## Migration Plan

1. [C2 文字／作者先行](tasks.md#1-c2-text-owner--文字作者先行)只验证受控切片；不据旧候选启动目标生产。共享 B6、R7-D、正式 R7/R4 与 B2–B4 各有[独立门](tasks.md#依赖与签收边界)。
2. 新目标缺配置、关闭或故障时闭锁受影响功能。已发但未确认的动作保持待查：默认只走原 Hub 授权读；仍不明且恢复写入后，才可在原作用域、原窗口内按用户再次确认同键同负载重放。无授权/读不可用时不给出成功或可补发结论；不把凭据、游标、ID、草稿或动作转送旧后端。验收见 [F8](contract-fixtures.md#f8--闭锁与原-hub-查证p0)。
3. C3 收口目标包旧云依赖；C4 固定组合版本做全包受控联验。旧包、权威库存、归属、切换及恢复点另授权，不接回目标链路。缺真实资格、生产签收或真机证据不启用对应正式能力。
