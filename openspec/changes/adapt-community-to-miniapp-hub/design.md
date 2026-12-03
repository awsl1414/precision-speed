# Design

## Context

固定前端 `6865ea3aebac498e31776fd14485d4cf461085c6`、Hub `f045c4d6e3175130f2d76e297a39abb35c3f20e6`。当前社区与维护页仍经旧云业务，Hub 的旧根与文档是受控，并非标准交付。目标以 Hub `add-precision-speed-community` 设计为配对合同；历史真实回环和领域交接仅证明各自冻结组合。保留 `add-mini-program-experience/network-community` 的交互及话题、配图的原型用法。

## Goals / Non-Goals

页面只消费社区业务端口；Hub HTTP 进入按当版协议校验的社区适配层，直接投影页面需要的字段，不收发或合成 CloudBase V1 兼容信封，不用旧 DTO 校验器取代目标合同。复用 B6 共享身份与可信配置；社区只管理业务视图、确认快照与恢复。共享身份、宿主、构建由对应 owner 串行交接。C2 不替换测速、排行、广告或全局构建运行时；C3 才收口全包。

## Decisions

### Hub HTTP 消费表

路径相对 `/api/v1/apps/{app}/precision-speed/community`。A 是可选当前 Bearer（仅没有 Authorization 时游客），P 是纯匿名，不解析会话；U 是必须有当前同应用 Bearer，O 仅本人，M 另验同应用现任维护者。对 A/U/O/M，坏或跨应用 Bearer、多值或错方案返回 401 及唯一 `WWW-Authenticate: Bearer`；不接受 PrecisionGuest，不因依赖故障降级。应用未知、停用、错产品先给 404；已启用的 Precision Speed 不另设社区开关。路径按段编码；JSON 写用 `application/json`，DELETE 无体。

**R7 首发仅 12 操作**：表中 1–10（第 4 行有首提、重提两项）及 `GET /me/context`，均不含媒体、话题、附件或维护，文字无 `202`。表中 11–20 和图片字节均为后续目标，不视为已上架。R7 标准 `canModerate:false`，没有可信维护时不显示操作，也不视为另一个产品开关。

| # / 业务操作       | 方法与路径                                                          | 权限及输入                                                                                                                                  | 成功投影                                                                                                                                                                                             |
| ------------------ | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 `list`           | GET `/posts`                                                        | A；`category?,cursor?,limit?` 查询                                                                                                          | `200 Page<PostSummary>`                                                                                                                                                                              |
| 2 `post`           | GET `/posts/{postId}`                                               | A；路径 `postId`                                                                                                                            | `200 PostDetail`；非公开 `404`                                                                                                                                                                       |
| 3 `replies`        | GET `/posts/{postId}/replies`                                       | A；`cursor?,limit?` 查询                                                                                                                    | `200 Page<Reply>`；不可见父帖 `404`                                                                                                                                                                  |
| 4 `submitPost`     | POST `/posts`（首提）或 `/posts/{postId}/submissions`（重提）       | U/O；R7 首提 `draftId,category,title,body`；重提 `mode`、`expectedRevision`，仅 `revise` 加已交付编辑字段。                                 | 首次公开 `201`，公开同键重放 `200`；B3 持久待审才有 `202`。`{postId,revision,submittedAtMs,state,publishedAtMs?}`                                                                                    |
| 5 `createReply`    | POST `/posts/{postId}/replies`                                      | U；JSON `{body}`                                                                                                                            | `201`，重放 `200`，`{reply,replyCount}`；隐藏父帖或已隐藏重放回复 `404`                                                                                                                              |
| 6 `deletePost`     | DELETE `/posts/{postId}`                                            | O；`expectedRevision` 正安全整数十进制查询必传，`unpublishedOnly=true` 可选                                                                 | `200 {removed:true}`；版本/未公开条件不符 `409`；本人下架删用当前修订且不带 `unpublishedOnly`                                                                                                        |
| 7 `deleteReply`    | DELETE `/replies/{replyId}`                                         | O；仅路径 ID，无版本                                                                                                                        | `200 {removed:true}`；同作者重放无新副作用                                                                                                                                                           |
| 8 `mine`           | GET `/me/posts`                                                     | U；`cursor?,limit?`                                                                                                                         | `200 Page<AuthorSummary>`；排除删除帖                                                                                                                                                                |
| 9 `myPost`         | GET `/me/posts/{postId}`                                            | O；路径 ID                                                                                                                                  | `200 AuthorDetail`；下架仅识别字段                                                                                                                                                                   |
| 10 `draftStatus`   | GET `/me/drafts/{draftId}/submission`                               | U；路径 ID                                                                                                                                  | `200 {post:null}` 或 `{post:{postId,revision,submittedAtMs,state,publishedAtMs?}}`；已删除无有效提交                                                                                                 |
| 11 `topicSearch`   | GET `/topics`                                                       | P；`query?,limit?`（1–20，默认 20）；无 cursor                                                                                              | `200 {items:[{topicId,name,publicPostCount}],exactTopicId?}`；查询非法 `422`、预算不足 `503`                                                                                                         |
| 12 `topicPosts`    | GET `/topics/{topicId}/posts`                                       | A；`cursor?,limit?`                                                                                                                         | `200 Page<PostSummary>` 加 `topic:{topicId,name,publicPostCount}`；未知 `404`、已知零帖为空页                                                                                                        |
| 13 `reserveImages` | POST `/me/drafts/{draftId}/image-reservations`                      | U；`{images:[{localImageId,sizeBytes,mime,replacesImageId?}],expectedRevision?}`，0–9 项、每草稿最多九个有效槽位                            | `200 {slots:[{localImageId,imageId,expiresAtMs,uploaded,uploadUrl?,formFields?}]}`；表单只随首次确认提交返回。原键查证只回原槽；全部已就绪才 `200`，不含上传地址和表单；其它已归因状态见图片恢复规则 |
| 14 `completeImage` | POST `/me/drafts/{draftId}/image-reservations/{imageId}/completion` | O；JSON `{}`，不传对象键                                                                                                                    | `200 {imageId,state:"ready",expiresAtMs}`                                                                                                                                                            |
| 15 `cancelImages`  | POST `/me/drafts/{draftId}/image-cancellations`                     | U；`{imageIds}`                                                                                                                             | `200 {cancelledImageIds}`，仅返回标记可清理的槽位，不影响已绑定或他人槽位                                                                                                                            |
| 16 `imageGrant`    | POST `/posts/{postId}/image-grants`                                 | `public:A`、`mine:O`、`report:M`；`{imageIds,variant,view,reportId?}`，1–9 不同图片 ID，`thumb/full`，`reportId` 仅 `report` 必传，无动作头 | `201 {token,expiresAtMs,images:[{imageId,url}]}`；错版、无此版精确安全引用、非维护者申请案件凭证、无同帖证据皆不暴露资源 `404`                                                                       |
| 17 `report`        | POST `/reports`                                                     | U；`{targetType,targetId,reason}`，`post/reply`；理由 `spam/personalInfo/inappropriate/other`                                               | `201 {result:"submitted",reportId}`，重放 `200 submitted`，新键重复 `200 duplicate` 同 ID；举报本人 `403`、首次举报隐藏或不存在目标 `404`                                                            |
| 18 `reports`       | GET `/moderation/reports`                                           | M；`state?`（`pending/processed`）、`cursor?,limit?`                                                                                        | `200 Page<ReportItem>`                                                                                                                                                                               |
| 19 案件详情        | GET `/moderation/reports/{reportId}`                                | M；路径 ID                                                                                                                                  | `200 ReportDetail`；不存在或过期 `404`；B3 前无图片字段                                                                                                                                              |
| 20 `takeDown`      | POST `/moderation/reports/{reportId}/resolution`                    | M；`{expectedTargetRevision}`                                                                                                               | `200 {reportId,state:"processed",outcome,processedAtMs}`，`takenDown/targetRemoved`；已处理返回原结论，未处理目标变版 `409`                                                                          |

R7 `retryUnchanged` 只从已保存的审核暂不可用快照重审；`revise` 修订驳回的问题项。服务按原草稿复验，客户端不在重提 JSON 再发 `draftId`，模式进入摘要。未交付的字段连 `null` 或 `[]` 都不发送；B3 前无待审版/`202`。下架或删除不重提。R7-D 只承接既有删除结构与新状态语义；不从公开详情读取下架帖修订。

- `Page<T>` 为 `{items,nextCursor,asOfMs}`，终页仅由 `nextCursor:null` 表示。一般页默认 20、最大 50；游标绑定读者、筛选和操作，固定首屏时间，30 分钟有效，每页复核可见性，空页有 cursor 继续。公共帖子发布时间倒序、回复发布正序、作者提交时间倒序、案件举报时间倒序；同毫秒用 ID 决胜。
- R7 文字响应只含已交付投影；B2 才新增按序 `topics` 和非负 `remainingTopicCount`（概要最多两项，详情全量），B3 才有真实图片及待审状态，B4 才有 `attachment` 裁剪快照。R7 作者下架仅 `postId,title,submittedAtMs,revision,state`，无正文或富字段。`mine` 存在时只为 `true`；案件只含当前合法证据，回复案件不借父帖图片。
- 文字 `PostSummary={postId,category,title,excerpt,nickname,publishedAtMs,replyCount,mine?}`；详情加 `body,revision`。`Reply={replyId,nickname,body,publishedAtMs,mine?}`。`AuthorSummary={postId,title,revision,submittedAtMs,state}`；非下架版作者详情加 `category,body,publishedAtMs?,issues?,revisionDraft?:{draftId}`。文字状态为 `published/rejected/reviewUnavailable/takenDown`；`published` 的回执须有 `publishedAtMs`。类别 `networkExperience/broadbandPlan`；UTC 安全整毫秒，帖版正安全整数。必需字段严格、相容新增响应字段可接受。

- 直接消费 Hub JSON，不接 `ok/data`。业务毫秒、版本、`asOfMs`、租约及 `publishedAtMs` 取合同字段，不以响应 `Date` 或本机时间补造。图授权时效按可验证的服务时间与在途预算校验。公开/本人/案件读不缓存服务响应；适配层拒绝错误形状/未知状态，不将协议失配显示为正常空结果。
- 表中除图授权外所有写都以动作标识发送 `Idempotency-Key`（1–128 可打印 ASCII 字节、无空白），以确认开始时间发送 `X-Mutation-Started-At-Ms`（Unix 毫秒十进制）。两头不用于 GET。应用、主体、操作和键共同限定回执；同键须同开始时间、路径、前置条件及规范负载；7 天窗口、开始最多超前 5 分钟、服务回执留 30 天。诊断 `x-request-id` 不是动作键；请求过期不是换键许可。

### 登录、错误与恢复接缝

B6 负责显式 `wx.login` 后的 `POST /api/v1/apps/{app}/sessions`（仅 `{code}`）、`GET /api/v1/apps/{app}/me` 和 `DELETE /api/v1/apps/{app}/sessions/current`；C2 不再建社区登录栈，不消费旧凭据。社区只在 B6 已验证作用域读取 `GET /me/context`，`200 {nickname:null|string,canModerate:boolean}`；读不分配昵称，`canModerate` 仅门控。登录后回到确认，不开始写或上传；会话生命周期、一次性码和注销沿用 B6，不改会话合同。

作用域为原 Hub 权威、应用、环境及验证主体，游客独立。会话过期、退出、换号、环境变化或无法确认宿主账号时停用旧私有视图与游标、取消在途字节、清图授权与临时引用、拦截迟到响应。重新验证同 UUID 不复用旧图授权。授权失效不以单个无 `mine` 结果推断；依赖故障不伪装游客。只注入可信 Hub；应用停用或依赖不就绪闭锁受影响路径，不使用独立开关、代理或回退。文字先行不注册富内容动作，尤其不发送自动裁剪后的提交。

| HTTP 状态与稳定码                                                                                                                             | 原业务错误 / 恢复                                                                                                                                                                                                                                                                                           |
| --------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `400 bad_request` / `413 payload_too_large` / `415 unsupported_media_type` / `422 invalid_input`                                              | `BAD_REQUEST`；语法坏 JSON、坏查询编码/报文为 400；合法但重复 JSON 成员（含嵌套）、未知字段、重复查询键或错型/语义输入为 422，拒绝 last-wins；保留草稿和安全字段问题，不尝试旧版本或旧形状。                                                                                                                |
| `422 cursor_invalid` / `invalid_score` / `media_invalid`                                                                                      | 分别为 `CURSOR_INVALID` / `INVALID_SCORE` / `MEDIA_INVALID`。游标从首页恢复；附件和图项仍保留，用户处理后重新确认。                                                                                                                                                                                         |
| `401 unauthorized` / `403 forbidden` / `404 not_found`                                                                                        | 分别为 `AUTH_REQUIRED`（会话端有 Bearer challenge）、`FORBIDDEN`、`NOT_FOUND`。会话 `401` 清对应凭据并重新确认；普通资源 `404` 不显示隐藏内容；图字节 `404` 无挑战，不把图授权失效当社区注销。                                                                                                              |
| `409 conflict` / `request_expired` / `upload_expired`                                                                                         | `CONFLICT` / `REQUEST_EXPIRED` / `UPLOAD_EXPIRED`，复查原状态或重传受影响项，不伪造新成功。发帖 `conflict` 的 `details.kind` 若为 `submission_superseded` 或 `action_unattributed`，分别表示原版被替代或旧回执缺版本出处；保留原结果证据，不把任一冲突转换为失败／成功回执或新键补发。当前 GET 只刷新资源。 |
| `422 content_rejected` / `503 service_unavailable` 且 `details.kind="review_unavailable"`                                                     | `CONTENT_REJECTED` / `REVIEW_UNAVAILABLE`；安全白名单 `details.issues` 保留字段、零基索引和枚举原因，不透传微信错误或原文。无此安全标记的 `503` 不作为审核结论。                                                                                                                                            |
| `429 too_many_requests`；`408 request_timeout` / `500 internal_error` / `502 bad_gateway` / `503 service_unavailable` / `504 gateway_timeout` | `RATE_LIMITED`（检查 `Retry-After`）；其余 `UNAVAILABLE`。响应丢失、畸形、客户端传输失败仍可能已提交；协议失配不能当成正常空数据或自动降级。                                                                                                                                                                |

HTTP 错误是 `{code,message,details}`，无约定详情时为 `null`。社区 `RATE_LIMITED`、`UNAVAILABLE`、`REVIEW_UNAVAILABLE` 是 `retryable:true`，其余稳定业务错误为 `false`；前者也不代表应自动重发。只用状态/码决策，不泄露令牌、请求正文、签名 URL、对象键或身份到诊断。遇未知写结果，保持原上下文及确认快照：发帖用 `draftStatus` 再按需用 `myPost` 核对原版/新状态；回复查父帖与回复、删除查原公开/本人视图、举报可按同键回执查证、下架查对应案件。读结果不足以归因时标为未知，不根据文本相同、普通 `404` 或空草稿证明写成功/未写入；在窗口内只按用户再次确认用原键重放，禁写时只读。冲突、过期或用户改内容要先查再确认新动作，不在不明确时换键补写。

**B3 含图回执**：只有持久待审交付后才接受首次含图 `202 pending`；可信 `200 published` 只确认同一原作用域、同键、同负载之原版本，校验帖 ID、版本及 `publishedAtMs >= submittedAtMs`，不放宽首提回执。未确认继续按原草稿/本人读查证。

### 图片字节与回调边界（B3）

签发表单与字节 GET 是两个独立接缝。按可信同应用 Hub F1 `POST /api/v1/apps/{app}/private-file-uploads/{upload}`，先 `uploadGrant` 后唯一 `file`，204 只暂存。不得改写 URL 或签名，不使用旧 COS 表单。登录且确认后才预留；multipart 只发授权字段和文件，不附会话凭据，禁止公开 ACL、任意跳转和改写签名。字节成功仍须同草稿封存为 `ready` 才能绑定。HEIC 仅客户端实际转成支持格式后提交；最多 9 图、每图最多 20,000,000 字节。

**图片预留回包丢失。** 原 Hub、应用、主体、环境和原会话仍有效，且该能力可写时，用户再次确认才发送原键、原开始时间、目标及原有序输入。全批原槽就绪时 `200` 无表单，使用原槽，不再上传；`409 conflict` 的 `details.kind="image_reservation_not_replayable"` 携带原顺序 `slots`，识别 `localImageId/imageId/state` 与 `ready` 的有效 `expiresAtMs`。`ready` 保留，`unsealed` 无新表单且不等于未上传，`closed` 仅表示 Hub 已确认原槽不可继续。保留本机选图，允许用户明确取消可归因的未封存原槽；只有受影响项的旧槽经原 Hub 确认关闭后，才可另行确认新预留这些项（携 `replacesImageId` 精确关闭前槽，已提交草稿携当前数值 `expectedRevision`），不重签其余图片。错会话、未知响应或普通 `404` 不表示原槽已关闭。停写时不发可能写入的原键 POST、取消或上传；有授权的原 Hub 只读证据不足就保留待查。不把配置关闭当作后端已撤销旧表单，不存表单作耐久恢复或自动换键。

先发对应 scope 的图授权，再请求 `GET /api/v1/apps/{app}/precision-speed/community/images/{imageId}/{variant}`，只发单个图授权 Bearer，核对可信目标、ID、变体且不重定向。净化 `200 image/jpeg` 或 `image/png`；`Cache-Control: private, no-store`，越权/失效 `404` 无挑战，暂不可用 `503`。90 秒凭证每次重验；按需 `thumb/full`，单图独立失败；离页、换号及迟到回包清临时引用和可清理文件，不承诺追回已下载字节。

只有 Hub 平台 A2 `GET/POST /webhooks/wechat/apps/{app}` 接受微信回调；M1 正式接线后才由 B3 消费持久结果。不新增社区回调或生产注册；前端不请求回调，不以模拟回调签收代替审核。

## Risks / Trade-offs

- 按已交付版本白名单校验 Hub DTO；不同时接受旧格式或按错误自动改道。路径、语义、枚举或游标需变更时走双方规格评审，不以客户端兼容分支规避。
- 旧云账号 HMAC 或旧回执不证明 Hub 归属。不迁旧授权/会话、不双写。真实数据与旧权威另授权。

### 附件：只消费成绩私存事实

用户在确认界面单独选择一条当前同应用已登录本人确认的私存结果。提交 `attachment:{resultId,expectedRevision}`，规范小写 UUID v4 与该结果私存字符串令牌（1–128 ASCII `[A-Za-z0-9._-]`）；不用帖子数值版或榜单 `publicationRevision`，不提交自报读数/报告。首提省略不附；修订省略保留已有，`attachment:null` 明确移除，替换重新确认；原样重提仅用保存版。同版公开时只读 `attachment:{source:"userShared",nodeLabel,downloadBps,uploadBps,latencyMs}`；与榜单 `userShare` 不同，不需上榜。独立登记由社区管理，成绩只交当前所有权和权威摘要。已公开的快照不随榜单撤回、私存到期/删成绩或清本机回写，确认时提示；删帖或下架退出公开投影。失败保留草稿和选择，不裁掉附件重发。

## Migration Plan

1. 先确定共享 Hub 入口与会话作用域，按 12 操作和目标向量直接实现社区页面；可独立用宿主/传输替身，不等真实 Hub、固定回环或节点。依赖故障只停受影响路径，未知写在原授权下读证或在恢复后明确同条件重放；不换账号/键、不恢复旧权威。
2. 接入后续可信窄能力，再完成 C3：删 `src/platform/wechat/{cloud,cloud-runtime}.ts`、旧 RPC/信封/DTO `shared/cloud/`、旧媒体/COS origin 和缓存键，清理 `server/adapters/cloudbase/`（嵌套清单/锁、云函数、私库、对象存储、清扫、发布脚本）及旧云专用 `server/modules/`、测试、配置模板、CI/脚本等引用。删除 `VITE_PRECISION_CLOUD_ENV`、旧媒体 origin 和旧成绩登记键；排行/历史的旧 import 来自成绩工位，两侧替换后才删共用旧依赖。保留微信原生宿主能力与获准直连，不留 Hub 代理、双写、后端选择、旧 token 回读。
3. 真实消费覆盖 `community/{index,detail,compose,mine,topic}.vue` 及 `moderation/{index,detail,result}.vue`；分别迁 `community/runtime`、`community-author/runtime`、`community-hashtags/public-runtime`、`community-media/{compose,read}-runtime` 、`moderation/runtime`。真实页面调用非零目标请求，故障零旧云；检查源码、依赖锁、微信及保留的 Web 产物，不靠空配置或裁页。保留旧历史回执但不跑新 C4 或双仓联调；旧包和真实库存另授权，用户手测。
