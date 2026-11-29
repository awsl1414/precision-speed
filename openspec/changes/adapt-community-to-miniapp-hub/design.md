# Design

## Context

- 客户端代码证据固定为 `dev@675aaac`；Hub 工作树 `dev@d0aaf9e` 包含 M0 `94d5889`，且该社区变更目录在两提交间无差异。协议以 Hub `openspec/changes/add-precision-speed-community/{design.md,dispatch-plan.md,tasks.md,specs/precision-speed-community/spec.md}` 为准。B1a 正在实施；下文社区 HTTP 均为合同，不是已运行接口。平台会话则已有代码和归档规格 `openspec/specs/miniapp-sessions/spec.md`。
- 客户端现有领域流程仍由 `add-mini-program-experience` 的 `network-community`、`add-community-post-images`、`add-community-hashtags` 定义。本变更补后端选择与恢复，不改这些规格。

| 客户端只读证据（相对仓库根） | 接缝和已观察现状 |
| --- | --- |
| `shared/cloud/{index,community,community-author,media,topics,moderation}.ts` | V1 请求 `v/op/input/sessionToken?/mutation?`，响应 `ok/data` 或 `ok/error`，带 `requestId/serverTimeMs`；以下映射以这些输入/输出的实际类型为准。 |
| `src/platform/wechat/{cloud,cloud-runtime}.ts`、`shared/cloud/wechat.ts`、`server/adapters/cloudbase/business/request.ts` | 微信 `wx.cloud.callFunction` 发送 `precisionBusinessRequest`；旧服务也解析平坦 V1，混合信封拒绝，信封或平坦业务字段不是自报身份来源。CloudBase 身份仍由可信微信宿主上下文与旧凭据核对。 |
| `src/features/community/{index,write,pager,runtime}.ts`、`src/features/community-author/{client,draft,runtime}.ts`、`src/features/community-hashtags/{public-client,public-runtime}.ts`、`src/features/moderation/{client,runtime}.ts` | 工厂已有 `call` 或 `{call,identity}` 注入、严格 DTO 校验与展示状态；分页识别 `CURSOR_INVALID`；作者确认可根据草稿或本人详情恢复版本。`write.ts` 含图旧回执只接受 pending，`draft.ts` 用昵称及会话令牌共同限定旧草稿。 |
| `src/features/identity/{contracts,index}.ts`、`src/pages/{community,moderation}/` | 身份端口有凭据读取、写入及会话请求，`ensureSession` 在显式登录后回 `confirm-again`；发帖、回复、自删、举报及下架继续走这些页面确认，不新建登录栈。 |
| `src/features/community-media/{contracts,platform,compose-runtime,read-runtime,read}.ts`、`src/platform/wechat/{community-media,community-image-read}.ts` | 来源选择、上传、同草稿封存和读图是独立接缝；旧上传只接受配置 HTTPS 根地址、受限 COS 表单及 `204`，下载以 Bearer 图授权访问旧路径，检查状态和临时文件，能取消并清理。 |
| `server/modules/identity/index.ts`、`server/adapters/cloudbase/business/ranking-release.ts`、`tests/{community-client,community-client-write,community-author-client,community-topic-client,community-media-wechat,moderation}/` | 旧键是应用身份的单向 HMAC，不等于 Hub UUID；当前已发布成绩登记无活跃组合。已有测试可作为旧路径回归，不能据此确认线上状态或授予正式测量资格。 |

## Goals / Non-Goals

社区使用同一业务适配契约与页面状态机，端口之外不感知 Hub DTO、CloudBase 信封或微信宿主。使用社区-local 运行时注入而非全局替换 `cloudRuntime`；测速、排行、广告、云函数发布、生产配置、数据迁移与页面重构均不在此变更。公共宿主/构建配置若确需更改，C1 先申请独占文件，不以本设计作扩白名单依据。

## Decisions

### HTTP 与旧 RPC 适配表

下表路径相对 `/api/v1/apps/{app}/community`。A=可匿名，U=有效同应用会话，O=仅本人（他人 `404`），M=当前应用维护者（维护操作非角色 `403`）；无认证时需要会话的入口为 `401`。业务字段保持原 camelCase，路径 ID 逐段编码，查询按字段白名单编码，可选缺省不传，布尔标志只允许 `true`。JSON 写用 `application/json`；DELETE 绝不发送正文。表中省略字段不得以 `undefined`、多写一份或自行转型的形式上网。

| # / 旧 RPC | 方法与路径 | 权限及映射后的输入 | 原客户端数据投影（成功码） |
| --- | --- | --- | --- |
| 1 `community.list` | GET `/posts` | A；`category?,cursor?,limit?` 查询 | `200 Page<PostSummary>` |
| 2 `community.post` | GET `/posts/{postId}` | A；路径 `postId` | `200 PostDetail`；非公开 `404` |
| 3 `community.replies` | GET `/posts/{postId}/replies` | A；`cursor?,limit?` 查询 | `200 Page<Reply>`；不可见父帖 `404` |
| 4 `community.submitPost` | POST `/posts`（首提）或 `/posts/{postId}/submissions`（重提） | U/O；首提 JSON `draftId,category,title,body,imageIds,topics?,scoreReport?`；重提同字段加 `expectedRevision,reuseConfirmedAttachment?,retryUnchanged?`；`postId` 只在路径 | 新已公开 `201`；带图待审核 `202`；同键当前公开 `200`、仍待审 `202`。`{postId,revision,submittedAtMs,state,publishedAtMs?}` |
| 5 `community.createReply` | POST `/posts/{postId}/replies` | U；JSON `{body}` | `201`，重放 `200`，`{reply,replyCount}`；隐藏父帖或已隐藏重放回复 `404` |
| 6 `community.deletePost` | DELETE `/posts/{postId}` | O；`expectedRevision` 正安全整数十进制查询必传，`unpublishedOnly=true` 可选 | `200 {removed:true}`；版本/未公开条件不符 `409` |
| 7 `community.deleteReply` | DELETE `/replies/{replyId}` | O；仅路径 ID，无版本 | `200 {removed:true}`；同作者重放无新副作用 |
| 8 `community.mine` | GET `/me/posts` | U；`cursor?,limit?` | `200 Page<AuthorSummary>`；排除删除帖 |
| 9 `community.myPost` | GET `/me/posts/{postId}` | O；路径 ID | `200 AuthorDetail`；下架仅识别字段 |
| 10 `community.draftStatus` | GET `/me/drafts/{draftId}/submission` | U；路径 ID | `200 {post:null}` 或 `{post:{postId,revision,submittedAtMs,state,publishedAtMs?}}`；已删除无有效提交 |
| 11 `community.topicSearch` | GET `/topics` | A；`query?,limit?`（1–20，默认 20）；无 cursor | `200 {items:[{topicId,name,publicPostCount}],exactTopicId?}`；查询非法 `422`、预算不足 `503` |
| 12 `community.topicPosts` | GET `/topics/{topicId}/posts` | A；`cursor?,limit?` | `200 Page<PostSummary>` 加 `topic:{topicId,name,publicPostCount}`；未知 `404`、已知零帖为空页 |
| 13 `community.reserveImages` | POST `/me/drafts/{draftId}/image-reservations` | U；`{images:[{localImageId,sizeBytes,mime}]}`，0–9 项、每草稿最多九个有效槽位 | `200 {slots:[{localImageId,imageId,expiresAtMs,uploaded,uploadUrl?,formFields?}]}`；已封存不发上传地址与表单，重放核验租约 |
| 14 `community.completeImage` | POST `/me/drafts/{draftId}/image-reservations/{imageId}/completion` | O；JSON `{}`，不传对象键 | `200 {imageId,state:"ready",expiresAtMs}` |
| 15 `community.cancelImages` | POST `/me/drafts/{draftId}/image-cancellations` | U；`{imageIds}` | `200 {cancelledImageIds}`，仅返回标记可清理的槽位，不影响已绑定或他人槽位 |
| 16 `community.imageGrant` | POST `/posts/{postId}/image-grants` | `public:A`、`mine:O`、`report:M`；`{imageIds,variant,view,reportId?}`，1–9 不同图片 ID，`thumb/full`，`reportId` 仅 `report` 必传，无动作头 | `201 {token,expiresAtMs,images:[{imageId,url}]}`；错版、未绑定、非维护者申请案件凭证、无同帖证据皆不暴露资源 `404` |
| 17 `community.report` | POST `/reports` | U；`{targetType,targetId,reason}`，`post/reply`；理由 `spam/personalInfo/inappropriate/other` | `201 {result:"submitted",reportId}`，重放 `200 submitted`，新键重复 `200 duplicate` 同 ID；举报本人 `403`、首次举报隐藏或不存在目标 `404` |
| 18 `moderation.reports` | GET `/moderation/reports` | M；`state?`（`pending/processed`）、`cursor?,limit?` | `200 Page<ReportItem>` |
| 19 `moderation.report` | GET `/moderation/reports/{reportId}` | M；路径 ID | `200 ReportDetail`；不存在或过期 `404` |
| 20 `moderation.takeDown` | POST `/moderation/reports/{reportId}/resolution` | M；`{expectedTargetRevision}` | `200 {reportId,state:"processed",outcome,processedAtMs}`，`takenDown/targetRemoved`；已处理返回原结论，未处理目标变版 `409` |

重提沿用同原 `draftId`：`rejected` 修改对应问题项，`reviewUnavailable` 原样；显式 `retryUnchanged:true` 保持分类、标题、正文和图片顺序，不传 `topics`、`scoreReport` 或复用标志，由已保存内容复用。未带标志的旧形状只有规范负载摘要相同才可被 Hub 接纳。`reuseConfirmedAttachment:true` 与新报告互斥。下架/删除不可重提；匹配版本且不限定 `unpublishedOnly` 时可删本人已下架帖，但不抹除案件证据。公开投影及非公开返回均按 M0 的字段和可见性封闭映射；只允许业务字段进入旧严格校验器，不盲传 Hub 将来新增的可忽略字段，也不靠类型转换接受错误形状或未知状态。

- `Page<T>` 为 `{items,nextCursor,asOfMs}`，终页仅由 `nextCursor:null` 表示。公开帖子、话题及作者/案件按合同排序，回复按发布正序，同毫秒用 ID 决胜；一般页默认 20、最大 50。`asOfMs` 固定首屏，游标 30 分钟有效；绑定读者、筛选和操作，当前可见性每页重验，空页有 cursor 仍可继续。游客和会话页不可互换；不要把错游标、服务错误或缺数据伪装成空页。
- 公共列表最多两个有序话题和余数 `moreTopics`（否则 `false`）；详情全量有序话题，`moreTopics` 仍按摘要定义，不能据此裁剪详情。旧文字数据缺相应富字段仍按现有默认投影空值。`mine` 存在时只为 `true`。作者下架仅 `postId,title,submittedAtMs,revision,state`；驳回/暂不可用用私有 `issues,revisionDraft?` 恢复。案件只含当前合法证据，回复举报不借用父帖图片。账号、对象元数据、原始报告和未授权证据不得进入页面 DTO。
- HTTP 成功没有 `ok/data`；若沿用旧调用端口，在适配边界合成预期的响应外壳，`requestId` 用 `x-request-id`。`serverTimeMs` 如接口需要可由响应 `Date` 转换；缺失时仅可用本机时间填不参与业务的兼容显示元数据，不把它当服务器时钟。业务毫秒、版本、`asOfMs`、租约、已确认 `publishedAtMs` 各取 DTO；非安全整数或无效日期不能用本机时钟补造。公开/本人/案件读不缓存服务响应；图授权的时效检查沿用可验证的服务时间与在途预算，不能用为兼容而合成的显示时间判定授权仍有效。
- 表中除图授权外所有写都由原 `mutation.requestId/startedAtMs` 映射 `Idempotency-Key`（1–128 可打印 ASCII 字节、无空白）和 `X-Mutation-Started-At-Ms`（Unix 毫秒十进制）。两头不用于 GET。应用、主体、操作和键共同限定回执；同键须同开始时间、路径、前置条件及规范负载；7 天窗口、开始最多超前 5 分钟、服务回执留 30 天。诊断 `x-request-id` 不是动作键；请求过期不是换键许可。

### 登录、错误与恢复接缝

Hub 社区身份仍由社区确认流程调用：`identity.open` 对应显式 `wx.login` 后 `POST /api/v1/apps/{app}/sessions`，仅 `{code}`、无 bearer，`201 {token,token_type:"Bearer",expires_at,user:{id}}`；`identity.session` 使用单个认证头 `GET /api/v1/apps/{app}/me`，`200 {user:{id}}` 并调用社区 `GET /me/context`，`200 {nickname:null|string,canModerate:boolean}`。新登录使用登录响应的 UUID 并读社区 context；GET 不创建昵称，不从 UUID 推断昵称。固定 7 天，不滑动或刷新；校验 RFC 3339 到期时间，服务始终负责最终认证。退出 `DELETE /api/v1/apps/{app}/sessions/current`，`204` 无正文；重复 `401` 或响应不明都清本机旧凭据/视图，不假定撤销其它会话。登录码只兑换一次，失败后用户重试必须重新调用 `wx.login`；`invalid_login_code` 可提示重取码，`login_blocked` 拒绝，限流遵守 `Retry-After`，不得套用社区动作键。CloudBase 原身份和积分/排行流程保持原样。

Hub bearer 不会在每次微信调用中自动确认宿主账号。分区键为 `backend+app+环境+已验证账号`，匿名单独分区；Hub 用 `/me` 或登录取得的 UUID，CloudBase 沿用既有所有权边界，不把旧昵称/旧 token 解释成 Hub 身份。显式换号、退出、失效、后端切换或不能确定宿主账号时，暂停私有视图及动作，取消在途上传/下载，清图片授权和缓存，拦截旧异步响应，明确登录核验后只恢复本分区。即使 UUID 不变也重新授权图片；状态无法核验不默认当同账号。`canModerate` 只为 UI 门控，去权时按服务结果移除私有证据。公开读无有效凭据是游客；有效会话变为无效时清掉本人标记、核验身份并重新读首屏，不能从某条无 `mine` 的普通帖子推断已退出；身份依赖故障不折算成游客成功。

| HTTP 状态与稳定码 | 原业务错误 / 恢复 |
| --- | --- |
| `400 bad_request` / `413 payload_too_large` / `415 unsupported_media_type` / `422 invalid_input` | `BAD_REQUEST`，按安全字段问题保留草稿；旧 V1 适配在本地拒绝非 1 为 `UNSUPPORTED_VERSION`，未注册 HTTP 版本仍是网关 `404`。 |
| `422 cursor_invalid` / `invalid_score` / `media_invalid` | 分别为 `CURSOR_INVALID` / `INVALID_SCORE` / `MEDIA_INVALID`。游标从首页恢复；附件和图项仍保留，用户处理后重新确认。 |
| `401 unauthorized` / `403 forbidden` / `404 not_found` | 分别为 `AUTH_REQUIRED`（会话端有 Bearer challenge）、`FORBIDDEN`、`NOT_FOUND`。会话 `401` 清对应凭据并重新确认；普通资源 `404` 不显示隐藏内容；图字节 `404` 无挑战，不把图授权失效当社区注销。 |
| `409 conflict` / `request_expired` / `upload_expired` | `CONFLICT` / `REQUEST_EXPIRED` / `UPLOAD_EXPIRED`，复查原状态或重传受影响项，不伪造新成功。 |
| `422 content_rejected` / `503 service_unavailable` 且 `details.kind="review_unavailable"` | `CONTENT_REJECTED` / `REVIEW_UNAVAILABLE`；安全白名单 `details.issues` 保留字段、零基索引和枚举原因，不透传微信错误或原文。无此安全标记的 `503` 不作为审核结论。 |
| `429 too_many_requests`；`408 request_timeout` / `500 internal_error` / `502 bad_gateway` / `503 service_unavailable` / `504 gateway_timeout` | `RATE_LIMITED`（检查 `Retry-After`）；其余 `UNAVAILABLE`。响应丢失、畸形、客户端传输失败仍可能已提交；协议失配不能当成正常空数据或自动降级。 |

HTTP 错误是 `{code,message,details}`，无约定详情时为 `null`。社区 `RATE_LIMITED`、`UNAVAILABLE`、`REVIEW_UNAVAILABLE` 是 `retryable:true`，其余稳定业务错误为 `false`；前者也不代表应自动重发。只用状态/码决策，不泄露令牌、请求正文、签名 URL、对象键或身份到诊断。遇未知写结果，保持原上下文及确认快照：发帖用 `draftStatus` 再按需用 `myPost` 核对原版/新状态；回复查父帖与回复、删除查原公开/本人视图、举报可按同键回执查证、下架查对应案件。读结果不足以归因时标为未知，不根据文本相同、普通 `404` 或空草稿证明写成功/未写入；在窗口内只按用户再次确认用原键重放，禁写时只读。冲突、过期或用户改内容要先查再确认新动作，不在不明确时换键补写。

**含图回执差异（C1 局部适配）**：Hub 首提/重提含图新提交仍为 `202 pending`。可信 `200 published` 只进入同应用、同环境、同账号、同动作键与原语义相同的 Hub 重放分支，校验 `postId`、版本和 `publishedAtMs >= submittedAtMs`；前置不明或 DTO 不合法时回草稿/本人查证。它确认原提交，不触发再次发表或重复 UI 计数。不更改 CloudBase `isPostReceipt` 的旧判定，也不接受 Hub 首次含图 `200` 作为正常回执。

### 图片字节与回调边界

1. 上传是向 **预留结果的受限私有对象表单** 发 multipart `POST`，不是社区业务 JSON，也不是新固定 Hub 路由。完成选图后，只有再次确认和有效登录才预留并上传；传 `name=file`、授权表单原字段和本地文件，绝不带 Hub 会话 bearer 或 CloudBase 凭据。核对已配置可信 HTTPS 目标、权限/签名字段和有效期，不允许公共 ACL、任意跳转或重写签名字段。支持进度和取消；暂存传输成功后仍需同草稿完成接口封存，只有 `ready` 可绑定。HEIC 只在客户端转成实际受支持静态格式后发送；最多 9 图、每图最多 20,000,000 字节。**CloudBase/合成夹具**复用现有根 URL、`key`、`policy`、`success_action_status=204` 及微信 `204` 判定；M0 不钉 Hub 供应商字段和响应状态，B3/C1 必须共同核对实际版目标、签名表单和成功判定，不能把夹具当通用合同或把任意 2xx 当成功。
2. 下载先在对应 scope 请求 `imageGrant`，再 `GET /api/v1/apps/{app}/community/images/{imageId}/{variant}`，仅发 `Authorization: Bearer <图授权>`，不是会话令牌。使用配置可信地址并校验授权条目与应用、ID、变体匹配，不跟重定向。`200 image/jpeg` 或 `image/png`，`Cache-Control: private, no-store`，越权/失效 `404` 无挑战，暂不可用 `503`；90 秒凭证、每次服务重验。CloudBase 继续 `GET /v1/community/image/{imageId}/{variant}`。用微信下载临时文件接缝；离页、换号或旧响应迟到清引用和可清理文件，不承诺追回已下载字节。列表首图用 `thumb`，详情预览按需 `full`，单图独立失败。
3. 旧 `GET/POST /wechat/message` 与 Hub `GET/POST /api/v1/apps/{app}/community/wechat-callback` 均是服务端微信协议入口，不计入 20 RPC 或两个客户端字节端口；客户端不调用、生成回调请求或模拟签收代替审核。作者只从授权的草稿/本人查询观察异步状态。

## Risks / Trade-offs

- 沿用严格 DTO 适配比直接全量转发多一层映射，但能隔离版本和敏感字段；失败不会自动改道。新增可忽略字段可由显式投影隔离；路径、语义、枚举或游标不兼容时两端先建规格和版本策略，不修改旧 V1。
- 旧云账号 HMAC 不可反解，不以昵称、回执、相同 AppID 或实体 ID 推断跨库所有权。受控环境空库、合成用户和独立动作，不做双写、映射或迁移。`ScoreReportV1` 仍只从成功且已登记的本机历史生成，合成登记可过本地验证；Hub H2/H3 候选节点或测速 HTTP 不等于正式登记。报告为 `v:1,roundId,nodeId,methodId,finishedAtMs,downloadBps,uploadBps,latencyMs,networkType,deviceModel?`；轮次须为规范的 16 字节无填充 base64url，正 UTC 安全整毫秒且不超服务时钟，速率有限正数且按登记口径、延迟有限 0–30000 ms、网络和可选机型按登记判定。服务端以同应用轮次锁定首写归属及摘要，带图待审可形成私有确认快照但只有公开才展示；退役不能新接收，不覆写已公开快照。公开附件仅 `nodeLabel,source:"userShared",downloadBps,uploadBps,latencyMs,networkType`，不含轮次原件、设备型号或 IP，不入排行。

## Migration Plan

1. C0 仅规格；C1 在现有端口实现可选社区适配并保留 CloudBase 默认。完整 Hub B1a–B4 和客户端候选 C1 经 V0 联验后才可交付受控选择；不是上线批准。
2. 退回 CloudBase 时停止新 Hub 写入，待查 Hub 快照只允许原环境授权读；若不可读维持待查。新动作按旧路径、旧会话重新确认；仅解除绑定、重新选择资源并重新确认的独立新草稿可以发到旧路径。保留旧版客户端及旧服务数据的读取与回退处置，不删除两库数据、不自动双写或导入。
3. V1（目标云/真机）和 V2（数据/切换）分别签收；正式测量登记独立签收。缺少对应证据维持默认，详见 [验收夹具和发布前置](contract-fixtures.md)。
