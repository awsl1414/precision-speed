# 社区契约夹具与联验

## 1. 范围与证据

[设计表](design.md) 的 20 项、两种客户端字节传输和平台会话是验收范围；微信回调只在 Hub 端联验，客户端不得调用。以下为 M0 `94d5889` 的**合成**请求/响应及预期，不是在线调用记录。双方签收前，对照 Hub 最终 OpenAPI、Bruno 与客户端实际消费字段；当前尚无 B1a–B4 或真机执行结果。

## 2. 固定输入与剩余差异

- 小程序夹具接入一个已启用且开放社区的 `precision-speed`、另一启用应用和一个未开放应用。设两个应用内账号甲乙、独立维护者和另一应用账号；测试把某些不透明实体 ID / 昵称设成相同以验证隔离。用可控时钟、会话、审核和对象替身；旧云函数用宿主替身，多次执行用独立库及新 namespace，不访问外部服务。
- 含图 `200 published` 仅是已确认同键重放；见 `F3`。签名 `204`、根 URL 与样例字段按现有 CloudBase 接缝构造，Hub B3/C1 签收实际供应商契约，见 `F5`。未批准的云、数据和测量输入见第 6 节。

## 3. 风险优先级

- **P0**：身份和上下文串用（私有/案件/字节泄露）、确认前发送、重复写、过期及关开关后错库重放、未审核公开；先用 F1、F3、F5、F6、F8 卡住这些边界。
- **P1**：分页与旧客户端等价、错误映射、话题/图片顺序和附件语义；F2、F4、F7、F9 保证内容可读、可恢复、不偷删数据。

## 4. 请求、响应和后置条件

以下 `C` 指 `/api/v1/apps/precision-speed/community`，`S` 指 `/api/v1/apps/precision-speed`；`C`/`S` 并非实际请求字符。`<...>` 是 CI 在测试进程内替换的不透明占位符，不能作为真实凭据。示例时钟为 `1800000000000` 毫秒；可增长时钟用于审核和换页。除特别标明，HTTP 写均带方法、实际路径、单个相应认证头、JSON 内容类型（DELETE 无体）和设计规定的动作头。断言响应状态、允许字段类型、空值与头、是否发出后续请求，再核对后置状态；不比较不同后端的 ID 字面值。

### F1 — 会话、确认与账号分区（P0）

| 请求 | 合成响应 / 断言 |
| --- | --- |
| 无认证 `POST S/sessions`，JSON `{"code":"synthetic-one-use-a"}` | `201 {"token":"<bearer-a>","token_type":"Bearer","expires_at":"2027-01-22T08:00:00Z","user":{"id":"11111111-1111-4111-8111-111111111111"}}`；返回头 `no-store`、`x-request-id`；时钟在过期前；不得带 appId/OpenID 或复用当次码。 |
| 甲 `GET S/me`；`GET C/me/context` | 分别 `200 {"user":{"id":"11111111-1111-4111-8111-111111111111"}}`、`200 {"nickname":null,"canModerate":false}`。未分配昵称仍能绑定 UUID；无发布、上传或举报请求。 |
| 另一应用令牌请求 `GET C/me/posts` | `401 {"code":"unauthorized","message":"未认证","details":null}`，`WWW-Authenticate: Bearer`，不取出甲的内容；对 `GET C/posts` 可匿名且无 `mine`，依赖故障另测 `503`，不伪装游客。 |
| 甲 `DELETE S/sessions/current` | `204` 无体；重放 `401`；模拟响应丢失时本机同样清旧会话，甲另一会话不受影响。 |

模拟 `400 invalid_login_code` 与兑换超时：只在用户再按登录后用新码；判断零业务写。乙返回同昵称不同 UUID，旧 app/env 的帖子和草稿即使 ID 相等也不可见；旧请求迟到不回填，甲以新 token 登录才可查甲同后端动作，图片要重新授权。

### F2 — 公开读、作者投影、分页和字段（P1）

```http
GET C/posts?category=networkExperience&limit=1

200 OK
Cache-Control: no-store
x-request-id: fx-page-1

{"items":[{"postId":"p-text","category":"networkExperience","title":"合成帖","excerpt":"仅作验证","nickname":"测速用户 A1","publishedAtMs":1799999999900,"replyCount":0,"topics":[],"moreTopics":false,"imageCount":0}],"nextCursor":"cursor-page-a","asOfMs":1800000000000}
```

- 下一页为 `{"items":[],"nextCursor":"cursor-page-b","asOfMs":1800000000000}`，继续请求；终页 `nextCursor:null` 才结束。首屏之后插入新帖、隐藏候选帖验证不穿入窗口、不呈现不可见项；换筛选、切游客/账号或超过 30 分钟时以旧 cursor 得 `422 cursor_invalid`，客户端只发相同当前筛选的无 cursor 首屏；不拼接游标字串或挪到另一后端。
- 对同帖请求 `GET C/posts/p-text`，在列表形状加 `body,imageIds:[],revision:1`；甲认证时才有 `mine:true`，匿名/乙不得负值占位。`GET C/posts/p-text/replies` 用分页形状，检查回复顺序、`replyId/nickname/body/publishedAtMs` 及 `mine`。父帖隐藏时两资源 `404`，不返回空回复页替代。`GET C/me/posts` 按提交时间分页而非发布时间；`GET C/me/posts/p-text` 下架回 `{"postId":"p-text","title":"合成帖","submittedAtMs":1799999999800,"revision":1,"state":"takenDown"}`，无正文或图片。陌生人请求本人详情 `404`。
- 保留 DTO 毫秒和 ID；注入不同 `Date` 断言它不改变 `asOfMs` 或 `publishedAtMs`。注入重复/未知请求字段、非法分页数字/JSON 及畸形回包，确认适配层不将失败归为成功、读操作不写业务记录。

### F3 — 首提、重提、重放与未知回执（P0）

```http
POST C/posts
Content-Type: application/json
Authorization: Bearer <bearer-a>
Idempotency-Key: fx-first-image
X-Mutation-Started-At-Ms: 1800000000000

{"draftId":"d-image","category":"networkExperience","title":"合成图帖","body":"仅作验证","imageIds":["img-a"]}

202 Accepted
x-request-id: fx-submit-1

{"postId":"p-image","revision":1,"submittedAtMs":1800000000000,"state":"pending"}
```

- 假设 F5 已封存 `img-a`。丢弃首次响应，甲读 `GET C/me/drafts/d-image/submission` 得 `200 {"post":{"postId":"p-image","revision":1,"submittedAtMs":1800000000000,"state":"pending"}}`；游客公开 GET `404`，乙同名草稿 `200 {"post":null}`。全图通过后，原请求按确认重放：`200 {"postId":"p-image","revision":1,"submittedAtMs":1800000000000,"state":"published","publishedAtMs":1800000001000}`；查草稿返回同一已公开版本，只有一帖、一个版本和一次公开计数。失配账号/键/负载不是确认路径；可信回执不合法（如缺 `publishedAtMs`）则同后端查证，不能判已发。旧 CloudBase 含图回执继续只接受旧形状，不套用 Hub `200` 特例。
- 原键改正文、换开始时间或换前置条件 `409 conflict`；超过 7 天 `409 request_expired`，开始超前超过 5 分钟按输入校验拒绝。不自动换键重试。另建纯文字首提 `201 published`，新键不是重放；若仍提交同已确认草稿不能再造一帖。
- 用独立的审核失败版夹具 `p-retry`，同草稿 `d-retry`，`POST C/posts/p-retry/submissions`，JSON `{"draftId":"d-retry","category":"networkExperience","title":"合成重提","body":"原样正文","imageIds":["img-retry"],"expectedRevision":1,"retryUnchanged":true}`。不传 `postId/topics/scoreReport/reuseConfirmedAttachment`；新确认用新键，成功 `202`、版本变 2，审核后原重提键重放 `200 published` 仍为 2。另测驳回版改问题项的重提、旧版本冲突、复用已确认附件和新报告互斥、删除或下架不复活。

### F4 — 回复、删除、举报与维护（P0/P1）

| 顺序与请求 | 预期及读回 |
| --- | --- |
| 乙 `POST C/posts/p-text/replies`，`{"body":"合成回复"}` | `201 {"reply":{"replyId":"r-a","nickname":"测速用户 B2","body":"合成回复","publishedAtMs":1800000000000,"mine":true},"replyCount":1}`；丢响应后读父帖及回复，身份和文本不能单独证明是本次；同键 `200`、计数仍 1。 |
| 乙 `DELETE C/replies/r-a`；甲 `DELETE C/posts/p-text?expectedRevision=1&unpublishedOnly=true`（目标仍公开） | 乙 `200 {"removed":true}` 重放不减第二次；甲 `409 conflict`；不带 `unpublishedOnly` 的新确认才可匹配版本删除，`200 {"removed":true}`，父帖及回复公开读 `404`。错作者 `404`；两个 DELETE 都无体。 |
| 独立案件种子：乙 `POST C/reports`，`{"targetType":"post","targetId":"p-case","reason":"spam"}` | `201 {"result":"submitted","reportId":"case-a"}`；同键 `200 submitted`，新键 `200 duplicate` 同 ID；自己举报 `403`；已隐藏目标首次举报 `404`。 |
| 维护者 `GET C/moderation/reports?state=pending`、`GET C/moderation/reports/case-a`，再 `POST C/moderation/reports/case-a/resolution`，`{"expectedTargetRevision":1}` | 列表含 `reportId,targetType,preview,reason,reportedAtMs,state`，详情另含 `targetRevision,imageIds` 和已有证据字段，不含举报者 ID。错误目标版本 `409`，正确版 `200 {"reportId":"case-a","state":"processed","outcome":"takenDown","processedAtMs":1800000001000}`。同键或已处理重读只见原结论和时刻；作者先删除的竞争分支为 `targetRemoved`。去权维护 GET/POST `403`；作者私有简记仍可读，公开和作者读图均拒绝，独立回复案件不借父帖图。 |

### F5 — 签名上传、读图与局部失败（P0）

- `POST C/me/drafts/d-image/image-reservations`，`{"images":[{"localImageId":"local-a","sizeBytes":1000,"mime":"image/png"}]}` → `200 {"slots":[{"localImageId":"local-a","imageId":"img-a","expiresAtMs":1800000900000,"uploaded":false,"uploadUrl":"https://upload.example.invalid/","formFields":{"key":"<staging-key>","policy":"<fixture-policy>","success_action_status":"204"}}]}`。示例签名字段为合成占位；测试另外注入只针对该夹具的签名，禁止发往真实主机。multipart `POST` 到配置匹配的根地址，以原字段和 `file` 传输，夹具返回 `204`，检查进度、无会话头；换域、过期签名、非法 ACL/重定向、错误状态和取消都不能确认。Hub 实际字段、地址约束与状态待 B3/C1 签收，不以这个示例规定供应商表单形状。
- `POST C/me/drafts/d-image/image-reservations/img-a/completion`，`{}` → `200 {"imageId":"img-a","state":"ready","expiresAtMs":1800086400000}`；仅此后可提交绑定。成功传输但封存超时，保留原草稿/槽位查证，重放不覆盖已封存字节；已封存预留回包 `uploaded:true` 无地址/表单。另在未绑定夹具 `POST C/me/drafts/d-cancel/image-cancellations`，`{"imageIds":["img-unused"]}` → `200 {"cancelledImageIds":["img-unused"]}`；取消重复、已绑定或异主槽位不新增副作用。测 9 图边界和非法字节；不能自动改发纯文字。
- F3 公开后，匿名 `POST C/posts/p-image/image-grants`（无动作头），`{"imageIds":["img-a"],"variant":"thumb","view":"public"}` → `201 {"token":"<grant-a>","expiresAtMs":1800000092000,"images":[{"imageId":"img-a","url":"https://hub.example.invalid/api/v1/apps/precision-speed/community/images/img-a/thumb"}]}`（发放时钟为 `1800000002000`）。向授权 URL `GET` 仅发 `Authorization: Bearer <grant-a>`，`200 image/png`、`Cache-Control: private, no-store`，无跳转；大图另用 `full` 授权。重签只另发授权，无动作键；错 variant、图、应用、帖版、90 秒边界及失效 `404` 无 challenge，存储故障 `503`，不残留下载文件且其它内容可用。
- 私有草稿图仅本人 `view:"mine"`，授权绑定当前会话；另用对应帖子举报 `view:"report"` 带 `reportId`，去权后旧凭证立即不能用于新请求（已下载不可追回）。非维护者申请案件图 `404`，回复举报不能访问父帖图。受控字节为合成净化图，不测试真实微信回调；由 Hub B3 独立断言审核乱序、重复与失效不会提前公开。

### F6 — 错误语义和未知结果（P0/P1）

- 合成 `422 {"code":"content_rejected","message":"内容未通过审核","details":{"issues":[{"field":"topics","index":0,"reason":"rejected"}]}}` → `CONTENT_REJECTED`、不可自动重试，保留字段位置和草稿。`503 {"code":"service_unavailable","message":"暂不可用","details":{"kind":"review_unavailable","issues":[{"field":"body","reason":"unavailable"}]}}` → `REVIEW_UNAVAILABLE`、可显式恢复；同状态但 `details:null` → `UNAVAILABLE`，不能擅自标为审核不通过。测试 `429` 保留 `Retry-After`，`409` 三码各自进入不同恢复分支；这些失败路径均无第二次自动发写。
- 注入 `408/500/502/503/504`、传输中断与畸形 `2xx`，验证写不报成功，按原草稿/目标/案件查证，若无可靠证据仅同键同负载且在窗口内由用户确认；禁写不重放。额外测试参数型错误、404、401 和字节 404 的独立恢复，不凭提示文案归类。

### F7 — 话题与附件（P1）

- `GET C/topics?query=%E5%AE%BD%E5%B8%A6&limit=20` → `200 {"items":[{"topicId":"tag-a","name":"宽带","publicPostCount":1}],"exactTopicId":"tag-a"}`。`GET C/topics/tag-a/posts?limit=20` 返回 `Page<PostSummary>` 加相同 `topic`；最后一帖移除后搜索无该项、直达 `200 {"items":[],"nextCursor":null,"asOfMs":1800000002000,"topic":{"topicId":"tag-a","name":"宽带","publicPostCount":0}}`，未知 ID `404`。分别注入非法查询、预算不足和有序 3 标签的投影，概要显示 2 和 `moreTopics:1`、详情显示全部 3；仅公开时计数。
- 在 B4 合成登记中提交 `scoreReport`，样例 `{"v":1,"roundId":"AAAAAAAAAAAAAAAAAAAAAA","nodeId":"fixture-node","methodId":"fixture-method","finishedAtMs":1799999999000,"downloadBps":10000000,"uploadBps":1000000,"latencyMs":20,"networkType":"wifi"}`。只在公开版读到 `{"nodeLabel":"合成节点","source":"userShared","downloadBps":10000000,"uploadBps":1000000,"latencyMs":20,"networkType":"wifi"}`；待审不可公开，无报告、设备或 IP。将 `methodId` 换未登记组合，同轮换摘要或异主在独立用例拒绝整次提交（`422 invalid_score` 对应输入错误），原有草稿和用户选择不丢失，不自动发送无附件版、不产生排行请求。具体正数范围按合成登记配置，不从真实测速结果采样。

### F8 — 回退与保留待查（P0）

模拟 F3 发送后断线，再停止 Hub 新写：受控客户端只读请求原 Hub 草稿，不可用则待查；记录 CloudBase 无该业务写、无 Hub 凭据、ID、游标、图片或动作键透传。CloudBase 新动作按独立确认完成；可继续的草稿解除后端绑定，重新选受保护资源并确认，使用新 CloudBase 键，不作为原动作补发。复查同名草稿、两个相同样例 ID 和迟到响应互不串用。

### F9 — CloudBase V1 与默认版（P1）

合成 `wx.cloud.callFunction` 调用 `precision_business`，使用原云环境，其 `data` 为 `{"precisionBusinessRequest":{"v":1,"op":"community.mine","input":{"limit":20},"sessionToken":"<old-cloud-session>"}}`，应用依然接受同一内部对象的旧平坦版，不接受混合。旧 SDK `result` 中的成功结构为 `{"ok":true,"data":{"items":[],"nextCursor":null,"asOfMs":1800000000000},"requestId":"fx-cloud-1","serverTimeMs":1800000000000}`；旧 error 则 `{ok:false,error:{code,retryable,issues?},requestId,serverTimeMs}`，仍经校验。默认和旧版的公开、作者及富内容回归只走旧函数和 `/v1/community/image/{imageId}/{variant}`；不启动 Hub 登录、媒体路由或回退双写。新客户端关开关后相同。测速/排行/广告保持原配置及请求行为。

## 5. 受控执行顺序

1. C1 优先跑客户端 mock 的请求映射和 P0 状态机，再跑全部操作、字节和旧页面套件（命令见 [tasks.md](tasks.md)）。检查两版构建、请求计数、复验同键和状态，而非只断言 HTTP 成功；请求 ID 用于诊断，报告不含凭据、正文、私有图或实际身份。
2. V0 核对 Hub B4、客户端 C1 版本；在 Hub 本机回环、专库以及客户端微信/媒体/旧函数替身运行同一组 F1–F9。检查 B1a–B4 对照 OpenAPI 与 Bruno；签收两端状态、JSON、头、DTO 和业务后置条件；记录实际命令、非零断言数、失败/跳过。释放专库、退出替身，核对只留脱敏结果。任何权限、回执、回退或兼容失败阻断受控启用。

## 6. 独立的正式前置（未签收）

| 前置 | 须单独获授权并提供的实际证据 |
| --- | --- |
| V1 目标云与真机 | 微信应用归属和会话兑换、近期访问、文本/图片审核资格及出口、签名安全模式回调、可信 `request/uploadFile/downloadFile` 域名/网关头、私有对象最小权限及回收、跨实例一致与去权。iOS/Android 双账号真机核对登录回跳、换号、相册/相机权限、HEIC 实际转换、长图/顺序/失败清理、慢网进度/取消/重试和输入法/光标、回退。不以 DevTools、Node 或替身证明实际宿主能力。 |
| V2 权威数据与切换 | 获授权的脱敏库存、可信账号/角色归属映射（无法证明不导入或认领）、未映射/孤儿/冲突裁决、媒体与案件引用及计数对账、保留/删除义务、恢复点和回退后的已接受写及在途审核处置。旧令牌、媒体授权、回执不迁移；是否保留旧库只读历史、停写窗口、切换策略另决，不在 C0 导入或改生产。 |
| 正式测量登记 | 两端另签同版节点和 `methodId`、协议/测量档、限制、使用许可与真机实测；Hub 测速候选、合成成绩和历史排行不是证据。未签收不得接收真实附件，不能用猜测的节点映射绕过。 |

V0 通过不替代这三项；C0 未访问真实 API、云、用户数据或真机。
