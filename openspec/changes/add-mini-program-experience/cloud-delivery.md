# ADR-001 微信云开发业务交付

状态：拟议，供集成与实施确认。日期：2026-11-28。设计基线为 `dev@9853eea`。

## 背景

游客可测速、读本机历史、查询对比并浏览公开内容。显式确认后才登录和写入，社区图片和新话题只随通过审核的帖子公开。本文定义持久业务的部署与契约，单轮测速工位负责如何产生及证明一轮成功成绩。本机最近 100 条历史、网络信息、单位偏好和未提交草稿继续由小程序管理。公网和局域网 IP 仅供本人查看，业务接口、库表、对象键、审计及业务日志均不采集这两个值。

基线仓库的 `project.config.json` 配置了测试号，服务端目录仅有占位文件。协调者先用官方 DevTools CLI 确认旧测试号 `cloud env list` 返回 `-601059`，后确认正式 AppID `wx4019422773c0513e` 可列出环境 `cloud1-d4glydpw2e4d6678f`。这是协调者的环境发现证据。函数、数据库、对象存储、审核、回调、权限和真机链路仍待验收。AppID 与环境 ID 属于部署配置，实施时由协调者同步到构建注入和 DevTools 项目设置。

## 决策

### 运行入口与模块边界

| 入口 | 唯一职责 | 实现位置及接入方式 |
| --- | --- | --- |
| `precision_business` | 微信会话、排行、社区、话题、举报、读图及传图授权 | CloudBase 事件云函数。小程序在 `src/platform/wechat/` 显式 `wx.cloud.init({env})` 后使用 `wx.cloud.callFunction`，解开 `result`、归一化错误。 |
| `precision_media_http` | 接收微信加密事件；按实时权限代理图片字节 | 同环境 CloudBase HTTP 云函数，通过 HTTPS 网关挂载 `/wechat/message` 和 `/v1/community/image/{imageId}/{variant}`。无通用 RPC、重定向、目录列表或任意地址代理。 |
| `precision_maintenance` | 条件领取图片处理、审核收件、提交推进和清理任务 | 同环境事件云函数，服务端定时触发 `0 */1 * * * * *`，不开放给小程序或公网。 |

三个部署包从 `server/adapters/cloudbase/` 独立打包，包含所需业务模块、各自运行时依赖及锁定版本。选择仍受支持的 CloudBase V1（SCF），以实际获取定时触发、固定公网出口和微信事件入口能力，先在环境核验后端类型。业务模块只依赖数据、原子工作单元、时钟、随机数、成绩验证、审核和对象存取端口。适配层负责 CloudBase 文档库、腾讯云私有 COS、微信接口、凭据及日志脱敏。微信事件入口通过 `wx-server-sdk` 读取调用上下文，定时入口使用服务端 SDK 和运行角色；HTTP 入口按官方要求显式初始化服务端 SDK 凭据。业务端口由当前实现和内存替身共用，后续自有服务可按同一契约替换。页面使用 `src/features/` 的接口；云调用、上传文件、下载授权图片和宿主预览统一经过微信平台适配。

### 身份、确认与权限

1. `precision_business` 在每次调用内用 `cloud.getWXContext()` 读取微信提供的 `APPID、OPENID、ENV、SOURCE`。仅接受注入的预期 AppID/环境、直达 `wx_client`，验收环境另允许直达 `wx_devtools`。来源检查先于路由。忽略调用体中的身份字段并拒绝未知业务字段。公开方法不创建用户，按游客处理。无微信上下文的真实公开 HTTP 接入只有带能力凭证的图片读取。
2. 小程序第一次确认受限操作且没有有效业务会话时，保存原流程和草稿，展示「使用微信登录」。用户明确点击后调用 `identity.open`。云函数凭微信上下文取得身份，按 `(AppID, OPENID)` 查询或创建用户并分配稳定的「测速用户 + 随机短码」昵称，使用短码占位文档处理极少见的冲突。这个流程直接使用云调用身份。无需索取微信资料、手机号、UnionID，也无需自行调用 `wx.login` 换取 `session_key`。
3. `identity.open` 发放 256 位随机不透明业务会话，有效期 7 天，从服务端签发时刻计算。后端只存哈希，绑定用户、AppID 和环境。小程序按环境保存会话，只传给业务入口，失效时丢弃。每次受限操作同时核对有效会话和本次微信上下文所对应的用户，拒绝从另一微信账号重放。维护动作每次直读 `maintainers` 中启用的角色，角色撤销随下一次请求生效。角色管理走受权部署人员的控制台写入。
4. 登录成功返回原页，仅恢复可继续的状态。用户再点原操作确认才发业务请求。取消、失败或中途过期保存原数据，已完成图片上传可复用；预览不启动上传。前端确认表达用户操作意图，服务端把权限、参数、归属和状态校验作为实际写入条件。游客可读时，过期会话按游客重查并清掉过期的本人标识；受限操作返回 `AUTH_REQUIRED`。

### V1 请求和响应

业务调用使用 `{v:1,op,input,sessionToken?,mutation?}`。写入的 `mutation={requestId,startedAtMs}` 由客户端在确认后生成并保留到结果确定；`identity.open` 发放会话无需该对象。所有时间为 UTC Unix 整毫秒，速率为原始数值 bps，延迟为原始数值 ms。服务禁止隐式类型转换、非有限数值和未知键。

- 成功为 `{ok:true,data,requestId,serverTimeMs}`。服务端诊断 `requestId` 独立于客户端幂等键。集合响应为 `{items,nextCursor:null|string,asOfMs}`，需要时另带计数或主对象。
- 失败为 `{ok:false,error:{code,retryable,issues?:[{field,index?,reason}]},requestId,serverTimeMs}`。`issues` 给草稿标记具体字段/图片/话题。HTTP、SDK、数据库及微信审核原始响应在适配层消化，客户端按下表映射。

| 错误 | 触发条件和恢复 |
| --- | --- |
| `BAD_REQUEST`、`UNSUPPORTED_VERSION` | 参数或字段无效、协议不支持。标记字段或更新客户端。 |
| `AUTH_REQUIRED`、`FORBIDDEN` | 会话缺失、失效、账号切换；或已登录但缺少维护权限。本人资源对非本人返回 `NOT_FOUND`。 |
| `NOT_FOUND` | 资源缺失或对请求者不可见，公开接口统一响应。本人专属入口才返回本人帖子当前状态。 |
| `CONFLICT`、`REQUEST_EXPIRED`、`CURSOR_INVALID` | 版本过期、请求号复用时参数不同；或操作、游标超过有效期。读取最新状态再确认，游标失效从第一页恢复。 |
| `INVALID_SCORE`、`SCORE_EXPIRED` | 成绩凭据不完整、无效、使用了下线口径；或已到 168 小时截止。保留本机成绩。 |
| `MEDIA_INVALID`、`UPLOAD_EXPIRED` | 文件大小、格式、字节或上传租约无效。指出对应图片，重传或更换。 |
| `CONTENT_REJECTED`、`REVIEW_UNAVAILABLE` | 内容未通过；或审核平台限流、异常、缺少近期访问、超时。前者修改问题项，后者允许原样主动重试。 |
| `RATE_LIMITED`、`UNAVAILABLE` | 服务限流或暂不可用，`retryable=true`。传输失败结果未知时，复用原请求号。 |

**身份与排行**

| 操作 | 输入 | 输出及权限 |
| --- | --- | --- |
| `identity.open` | `{}` | `{sessionToken,expiresAtMs,nickname,canModerate}`，微信直达。 |
| `identity.session` / `identity.close` | `{}` | `{expiresAtMs,nickname,canModerate}` / `{closed:true}`，关闭后同一凭证重复关闭仍成功。 |
| `ranking.list` | `{cursor?,limit?,checkRecordIds?}` | 页项为 `{recordId,finishedAtMs,expiresAtMs,downloadBps,uploadBps,latencyMs,networkType,deviceModel?,mine?}`。`mine:true` 仅给当前本人。`checkRecordIds` 最多 100 项，响应 `unavailableRecordIds` 只返回已公开列表缓存中不再可用的 ID，供加载下一页合并前过滤。可游客。 |
| `ranking.compare` | `{scoreEvidence}` | `{asOfMs,sampleRevision,methodId,sampleCount,downloadBelowCount,uploadBelowCount,downloadPercentile:null\|number,uploadPercentile:null\|number}`。游客可调用，服务只使用经验证的成绩和选定版本的样本。 |
| `ranking.status` | `{scoreEvidence}` | `{state:'unpublished'\|'published'\|'withdrawn'\|'ended',recordId?,expiresAtMs,revision}`，本人用以核对当前/历史详情与超时结果。查询未曾使用该成绩的账号时不暴露其他账号状态，写操作仍校验成绩归属。 |
| `ranking.publish` | `{scoreEvidence,expectedRevision}` | 登录后返回最新的 `ranking.status` 数据。只允许写入预览中列明的成绩投影。首次 `expectedRevision=0`。 |
| `ranking.withdraw` | `{recordId,expectedRevision}` | 登录、确认所有权，返回当前公开状态与版本。已撤回无新增副作用；到期返回 `ended`，无需等待清理。历史中明确仍公开或上一次公开结果不明时先查状态，确认撤回成功或已经结束才删本机条目。 |

**社区、图片、话题和维护**

| 操作 | 输入 | 输出及权限 |
| --- | --- | --- |
| `community.list` / `community.post` / `community.replies` | `{category?,cursor?,limit?}` / `{postId}` / `{postId,cursor?,limit?}` | 公开或本人标识。列表项 `PostSummary`；详情 `PostDetail`；回复项 `{replyId,nickname,body,publishedAtMs,mine?}`。使用公开入口时，仅公开主帖及仍可见回复可读。 |
| `community.mine` / `community.myPost` | `{cursor?,limit?}` / `{postId}` | 登录，限本人。列表 `{postId,title,submittedAtMs,state,revision,imageCount,coverImageId?}`，详情返回全文、当前版本的图片与话题、附件及审核问题位置。状态 `pending,published,rejected,reviewUnavailable,takenDown`。已下架只返回列表身份与状态字段，不附图；本人删除后退出该列表。 |
| `community.reserveImages` | `{draftId,images:[{localImageId,sizeBytes,mime}]}` | 登录，返回 `{slots:[{localImageId,imageId,uploadUrl,formFields,expiresAtMs,uploaded}]}`。每草稿 0–9 张，仅未完成槽位签发表单。客户端 `wx.uploadFile` 复用仍有效的完成项。 |
| `community.completeImage` | `{draftId,imageId}` | 登录，校验预留对象并封存不可变输入，返回 `{imageId,state:'ready',expiresAtMs}`。 |
| `community.cancelImages` | `{draftId,imageIds}` | 登录，标记选中的未绑定上传可清理，返回 `{cancelledImageIds}`。保留草稿中计划复用的槽位。 |
| `community.submitPost` | `{draftId,postId?,expectedRevision?,category,title,body,scoreEvidence?,imageIds,topics}` | 登录。首次返回 `{postId,revision,state,submittedAtMs,publishedAtMs?}`；仅本人可从 `rejected/reviewUnavailable` 进入下一提交版本，传 `postId,expectedRevision`。图片 ID 按显示顺序，话题项为 `{topicId}` 或 `{name}`。纯文字审核成功时当场公开，带图的成功响应为 `pending`。 |
| `community.draftStatus` | `{draftId}` | 登录，以本人草稿键查询帖子。返回 `{post:null}` 或 `{post:{postId,revision,state,submittedAtMs,publishedAtMs?}}`，用于请求结果不明时查明是否已提交。 |
| `community.createReply` | `{postId,body}` | 登录且主帖仍公开。返回回复项和 `replyCount`，使用成功写入时刻作为发布时间。 |
| `community.deletePost` / `community.deleteReply` | `{postId,expectedRevision}` / `{replyId}` | 登录、本人，返回 `{removed:true}`。删除主帖即时屏蔽其回复，无需遍历更新全部子文档。 |
| `community.report` | `{targetType:'post'\|'reply',targetId,reason}` | 登录，对他人的可见内容。原因 `spam,personalInfo,inappropriate,other`。首次或同一请求重放返回 `{result:'submitted',reportId}`，同一举报者另开请求返回 `{result:'duplicate',reportId}`。 |
| `community.topicSearch` / `community.topicPosts` | `{query?,limit?}` / `{topicId,cursor?,limit?}` | 可游客。搜索返回 `{items:[{topicId,name,publicPostCount}],exactTopicId?}`，最多 20 个。聚合页返回 `{topic:{topicId,name,publicPostCount},items,nextCursor,asOfMs}`，按公开时间排序。 |
| `community.imageGrant` | `{postId,imageIds,variant:'thumb'\|'full',view:'public'\|'mine'\|'report',reportId?}` | 同一帖子 1–9 个、同一版本图片。返回 `{token,expiresAtMs,images:[{imageId,url}]}`。普通列表仅为首图取 `thumb`；本人和举报范围校验相应会话、所有权或维护权限。 |
| `moderation.reports` / `moderation.report` | `{state?,cursor?,limit?}` / `{reportId}` | 维护权限。列表每项是 `{reportId,targetType,preview,reason,reportedAtMs,state,outcome?}`。详情增加题录、正文、目标版本、可查看的图片 ID。均省略举报者标识、OpenID 和原始对象键。 |
| `moderation.takeDown` | `{reportId,expectedTargetRevision}` | 维护权限并确认。返回 `{reportId,state:'processed',outcome:'takenDown'\|'targetRemoved',processedAtMs}`。同目标已下架时幂等，作者已删除时返回 `targetRemoved`。 |

`PostSummary={postId,category,title,excerpt,nickname,publishedAtMs,replyCount,topics,moreTopics,imageCount,coverImageId?,mine?}`；列表只给前两个话题。`PostDetail` 补充 `body,topics,imageIds,attachment?,revision`，话题全量且有序。分类枚举是 `networkExperience,broadbandPlan`。附件是发帖时确认的 `{downloadBps,uploadBps,latencyMs,networkType}` 裁剪快照。列表摘要使用服务端截断，帖子标题/正文与回复先 `trim` 后按可见字符校验 1–40、1–1000、1–500。字段计数与 Unicode 规范化由服务端统一；客户端的校验用于即时反馈。

上传中用户选择停止时，客户端取消正在传输的任务、阻止继续调用 `submitPost`，保留草稿及允许复用的封存槽位。若已经发出提交但响应中断，读取 `draftStatus`，并保留同一提交标识用于查证；发现已提交后转到对应的帖子状态。

### 成绩接入及排行计算

- 测速工位交付 `ScoreVerifier.resolve(scoreEvidence) → {issuer,roundId,methodId,finishedAtMs,downloadBps,uploadBps,latencyMs,networkType,deviceModel?}` 以及失败分类。凭据由测速侧可信发行端生成，具有完整性、发行源和轮次唯一性校验，并以高熵保密凭据承载，游客可持有。云端允许的发行方、验签公钥及口径清单由环境注入，应用不持有签发密钥。审核实施前由测速工位说明服务器能验证哪些数据、如何证明完成时间和成功轮次、哪些观察仍来自客户端。设备连接类型和型号须标为客户端观察，未知型号省略。单纯由客户端上传三项数字、完成时间和口径后签名只证明收到这些值，无法据此称测量可信。若无法为成功结果提供约定证据，交协调者修订相应规格或接入契约后再上线排行写入及测速附件。
- 只接受预配置发行方、匹配本应用和环境的受众、已知口径、正的有限下/上传速率、非负有限延迟和非未来完成时间。网络类型限 `wifi,2g,3g,4g,5g,unknown`，设备型号只接受可信适配器识别的规范型号，无法核实时省略。由 `hash(issuer,roundId)` 导出内部 `scoreKey`。首次主动公开或发帖附件时在事务内认领到已登录用户（同一成绩已由同一人认领则复用）；任何比较读不会认领，其他账号不可重复公开或绑定。未公开的成功成绩保持在本地，比较只即时使用，业务日志省略凭据及输入值。最小认领文档保留键和所有者，用于识别还能作为附件使用的旧成绩；验签轮换须保留历史公钥。附件不受排行 168 小时限制，与排行撤回及本机历史清理相互独立。持有者主动分享凭据或客户端采样失真仍是测速侧信任边界。
- 每次排行查询固定服务器 `asOfMs`。列表包含截止前有效且主动公开的成绩，固定区间 `asOfMs - 604800000 < finishedAtMs <= asOfMs`。公开截止是完成后第 604800000 毫秒。重新公开保持原截止，仅更新 `publishedAtMs`；比较成功样本排除同一 `scoreKey` 而非此人全部成绩。全地区和设备共池，比较再匹配同一 `methodId`。排序以 `finishedAtMs desc, publishedAtMs desc, _id desc` 为准。公开时间和截止来自服务端，显示时区与单位在查看端处理。
- 每口径维护独立递增 `sampleRevision`。发布时在同一事务创建样本区间 `[fromRevision,toRevision)`（开放端存安全整数常量）并更新活动记录与口径版本；撤回时关闭区间并同事务增版本。一次比较验完凭据后读取口径版本并固定当次服务器时钟，随后聚合该版本有效的区间、时间界限和排除键，`$group` 一次求总数及两种严格低于数。捕获版本后发生的公开或撤回不改变该版本的样本，撤回成功后的新查询必须读到新版本。百分位按 `floor(100 * below / n)`，相同速率只计分母；`sampleCount < 20` 时返回两个 `null`。前端从 50/75/90 选高于当前下载百分位的最小目标。复算向量包括 `n=80,downloadBelowCount=60,uploadBelowCount=66`，对应下载 75%、上传 82%，下一下载目标 90%。
- 用 `methodId,sampleRevision,asOfMs,scoreEvidence` 和保留期内的样本区间复算，不在业务日志中复制私人输入。样本区间仅包含内部轮次键、口径、时间、原始下载/上传和版本区间，无所有者、型号或网络地址。必须在正式环境证明跨实例的版本读和事务可见性、聚合返回正确且在压测预算内；这里的复现方案不推定实际读一致性已达标。

### 云文档模型与索引

选择 CloudBase 文档型数据库，同一环境内所有集合对小程序原生直读直写关闭，统一设 `read:false,write:false`，运维只授权到所需环境。客户端只能通过业务函数获得最小响应。用于确定性寻址的 ID 使用服务端定义的带域分隔哈希。表中未列方向默认升序，`↓` 表示降序，除主键及标明唯一的约束外均为普通索引。

| 集合 | 内容、索引和分权 |
| --- | --- |
| `users, nickname_claims, sessions, maintainers` | 用户键由 AppID 和 OpenID 的带密钥摘要得到。昵称占位按短码主键；会话按 token 哈希定位，加 `(expiresAtMs,_id)`。维护角色按用户键定位，启用状态由运维管理。用户所需 OpenID 直接由受限调用上下文取得；异步审核任务只暂存相应提交所需的 OpenID。 |
| `score_claims, rank_records, rank_clocks, rank_intervals` | 认领和活动记录使用 `scoreKey`。活动记录保存所有者、公开字段、状态及版本；索引 `(state,finishedAtMs↓,publishedAtMs↓,_id↓)` 与 `(expiresAtMs,_id)`，近期列表只读取活动、有效记录。口径版本用 `methodId` 作键。区间键用 `(scoreKey,fromRevision)`，索引 `(methodId,finishedAtMs,fromRevision,toRevision)` 与 `(purgeAtMs,_id)`。 |
| `posts, replies` | 帖保存所有者、昵称快照、提交版本、文字、图片 ID、话题顺序、可选成绩快照和可见回复数。索引 `(state,publishedAtMs↓,_id↓)`、`(state,category,publishedAtMs↓,_id↓)`、`(ownerId,submittedAtMs↓,_id↓)`。回复索引 `(postId,state,publishedAtMs,_id)`；父帖可见性是公开读的额外条件。两集合均加 `(purgeAtMs,_id)`。 |
| `topics, topic_links` | 话题键由规范化名称导出，`normalizedName` 唯一，保留首次公开的显示名、当前公开数和 `discoverable`。索引 `(discoverable,normalizedName,_id)`。关联主键 `(topicId,postId)`，索引 `(topicId,publishedAtMs↓,postId↓)` 及 `(publishedAtMs↓,topicId,postId)`，仅存仍公开的关联。 |
| `reports, report_cases, moderation_actions` | 举报主键 `(reporterId,targetType,targetId)`，索引 `(reportedAtMs↓,_id↓)`、`(targetType,targetId,reportedAtMs,_id)`。案件状态键 `(targetType,targetId)`，所有举报从案件即时读处理结果。动作审计存维护者内部 ID、目标版本、动作、时刻、请求号。案件和动作审计均加 `(purgeAtMs,_id)`。 |
| `media_uploads, media_assets, image_grants` | 槽位键 `(ownerId,draftId,localImageId)`，保存预留的唯一 staging 键、租约和终止时刻。媒体资产按 `imageId`，保存上传批次、封存版本、派生对象键、绑定帖子版本和状态。槽位/资产索引 `(state,cleanupAtMs,_id)`。短时图像授权按 token 哈希，带 `(expiresAtMs,_id)` 索引。 |
| `work_items, moderation_traces, moderation_inbox, mutation_receipts` | 工作项确定键 `(kind,entityId,revision,attempt)`，索引 `(state,nextRunAtMs,_id)`。审核映射和收件按 `(AppID,traceId)` 定位，各有 `(state,nextRunAtMs,_id)` 和 `(purgeAtMs,_id)`。幂等账本键 `(actorId,op,requestId)`，保存规范化负载摘要与确认结果标识，索引 `(purgeAtMs,_id)`。 |

应用按公共响应字段逐项投影。列表显示自己结果用布尔 `mine`，对外没有原始身份、会话、审核内容、内部对象键、头像或 IP。规格定义的业务状态由业务模块判定，控制台集合设置仅作第二层隔离。加载旧文字帖时，缺失图片或话题字段视为零项。

### 幂等、事务、分页与话题

- 变更把业务文档、版本和幂等回执放在同一 `runTransaction`，使用确定键的 `doc` 读写。对同一发帖 `draftId` 使用确定的首个帖子键，重发同一动作始终读同一帖子。幂等键绑定规范化负载；重复提交命中时返回已确认动作的标识和当前可见状态。同键不同负载冲突。请求窗口 7 天，按服务端时间，允许未来偏移 5 分钟用于时钟误差，回执保留 30 天。窗口外先用状态接口确认，用户可在资源状态允许时开启新动作。已删除/下架、到期、版本冲突等均按当前状态判定。事务冲突有限重试，外部审核、对象 IO 和定时等待放在事务外。
- 帖子公开、最多 5 个话题的关联及计数、状态变更同一事务。删帖或下架原子关闭主帖、删话题关联、减计数并安排清理。回复写入读公开父帖，同时更新父帖可见回复数，删除或下架只对第一次可见到不可见的跃迁减一次。举报写入在事务内检查可见性和异主；下架、案件处理和维护审计同事务，所有同目标举报立即继承案件结论。作者删除被举报目标时同事务将对应未处理案件结论设为 `targetRemoved`。主帖下架后，独立回复举报仍能由维护者按该举报审核，普通读者已无法读取回复。
- 页大小默认 20、最多 50。游标封装 `{version,op,filters,viewerScope,firstPageAsOfMs,lastScannedSortTuple,expiresAtMs}` 并加服务端 MAC，有效 30 分钟，避免把内部用户键直接编码进可读游标。读更多按排序键的严格字典序翻页，沿用筛选及首屏时间锚点（公开内容 `publishedAtMs <= firstPageAsOfMs`）。用当次时钟和当前可见性过滤，前推到最后扫描项，最多扫描页大小的五倍，仍有候选时返回可继续的游标。公开社区按 `publishedAtMs,_id` 倒序，回复按同组合正序，作者按 `submittedAtMs,_id` 倒序，举报按 `reportedAtMs,_id` 倒序。话题关联按 `publishedAtMs,postId` 倒序并再次核验父帖。客户端以 ID 去重，刷新放弃旧游标。排行榜下一页也验证当前缓存记录 ID，已撤回、不再匹配或到期项移出；只有首屏或整页刷新成功才更新显示时间。刷新失败时保留上次已知可用记录和更新时间，并以最近可用的服务器时间偏移去掉已满截止期的项。
- 话题名去掉一个开头 `#`、首尾 Unicode 空白，连续空白转单个 ASCII 空格，做 NFC；长度按固定 Unicode 版本的字素分割计算 2–20，允许文字、十进制数字、空格及 `-`，组合标记仅可修饰文字，至少包含一个文字或数字。比较键按同一固定版本做拉丁大小写折叠，保留首次公开的显示名。去重保留首个位置。提交候选时校验名称、只对新名称做微信文本审核，提交顺序保存在当前版本；并发创建同名统一取同键及归并后的首次公开名。
- 搜索只显示 `discoverable=true` 的话题。用相等、前缀和转义的包含查询按优先级填充前 20，组内按规范化名称及 ID 排序。空搜索在有效 `topic_links` 中按话题聚合最近公开时间，降序取前 20 并核验当前计数；删除最后一篇后从公共选择器移除，已知话题地址仍可返回名称和零帖，便于从话题页发帖。聚合或包含搜索超出查询预算时返回可重试错误，禁止返回误导的空命中。客户端的 # 触发、光标回退和顺序均由本机草稿维护。

### 私有上传、审核与读图

1. **分配及上传。** 使用同地域独立的腾讯云私有 COS 桶，关闭公共 ACL 和 CDN。服务预留随机 staging 键和 15 分钟租约，用角色临时授权签 COS POST Object policy，限制桶、精确键、5 分钟有效期及 `content-length-range=1..20_000_000` 字节，固定表单字段。这是本文对「20 MB」的十进制字节解释。微信端用 `wx.uploadFile` 的 multipart 表单（`name=file`）、`onProgressUpdate`、`abort`，COS `success_action_status=204` 后仍需调用完成确认。绑定前 `completeImage` 从预留键核对对象存在、大小和 ETag，先登记封存任务，再用 `x-cos-copy-source-If-Match` 条件复制到服务端独占键，复核封存元信息并提交 ready 状态。每次封存尝试写独立目标键，事务只认领一个，失败竞争者交清理。重放写表单只可改 staging 内容。ready 资产 24 小时内可在同用户同草稿复用。触发发布只引用可用的资产 ID，服务从表内解析对象键。
2. **提交及解码。** 发帖、回复及新话题用现行 `msgSecCheck` V2：论坛 `scene=3`，回复 `scene=2`，发帖分别检查正文及标题，新话题逐项检查。只接受 `errcode=0,result.suggest=pass`。带图帖把当版内容、附件、话题与封存图片绑定，事务写入 `pending` 和每图待处理项。定时工作者使用锁版本和 lease，以真实字节判别 JPEG、PNG 或静态 WebP，限制解码资源并拒绝动画、损坏和处理失败。HEIC 仅在客户端可转成支持格式时上传。先应用原方向，再重编码为 JPEG/PNG，去掉 EXIF/GPS 等非必要元数据及原始文件名，保留一张大图和按原比例缩小的缩略图。大图编码按顺序优先保分辨率，再调整质量，最后缩小尺寸，输出限制为 5 MiB，预留 SCF Web 响应的 6 MB 上限；媒体审核使用同一份净化大图。单图处理错误返回其序号及原因。须在正式环境验收长截图可读及最大输入、输出边界。
3. **发审核与落回调。** 定时工作者通过服务器 HTTPS `/cgi-bin/stable_token`（`grant_type=client_credential, force_refresh=false`）取得并按响应期限缓存凭证，只在凭证错误时限次刷新重试。工作者为审核专用净化大图生成 40 分钟 COS GET 地址，调用 V2 `POST /wxa/media_check_async`，`media_type=2,version=2,scene=3,openid=<提交者>`，私存返回的 `trace_id` 映射到 `postId,revision,imageId,attempt,contentHash`。账号需近两小时访问过小程序，任务超过 35 分钟无有效结果、获取错误或遭限流时保持不公开，转 `reviewUnavailable` 并由作者主动原样重试，不循环消耗额度。
4. **接收并推进。** `/wechat/message` GET 按微信消息推送规范校验 `signature,timestamp,nonce`，通过后原样回 `echostr`。POST 仅接收 JSON 安全模式，校验 `msg_signature` 后按协议解密并核对接收 AppID。认证成功的 `Event=wxa_media_check` 按 `(AppID,trace_id)` 持久去重后快速回复 `success`；队列或数据库错误返回可重试失败，其他合法事件安全确认。先到的回调留在收件箱，定时工作者与稍后写入的映射关联；未知 trace 不能发布。仅接受当版、同资产摘要且当前 attempt 的结果，重复、历史版本和已删除/下架状态只能确认或归档。只有 `errcode=0,version=2,suggest=pass` 是通过，`review/risky` 标当版问题图和 `rejected`，错误和未知结果归 `reviewUnavailable`。相互冲突的有效回调触发告警并暂停该尝试推进。最后一张通过后同事务重新核对当版全部审核结果并公开帖子、附件、话题关联及计数；发布时间是服务端公开时间。调用超时或 trace 未写入造成的外部重复任务通过 attempt 隔离，回调可能多到，发布只能提交一次。
5. **每次读图授权。** `imageGrant` 签发 90 秒随机不透明能力凭证，记录帖子版本、允许的图片/变体、视图及必要的业务会话。小程序通过 `wx.downloadFile` 的 `Authorization: Bearer <token>` 下载到临时文件。HTTP 入口核对凭证和资产引用，再读当前帖子；公共视图要求仍公开，作者视图核对有效会话、本人及未下架/删除状态，举报视图核对有效会话、当前维护角色及目标为同一帖子。授权通过才从 COS 代理相同的净化内容，成功以 `200,image/jpeg|image/png` 返回，无效或已撤销为 `404`，后端暂时错误为 `503`，每种响应均发 `Cache-Control: private, no-store`。下架或删除后的新下载即使持有之前的授权也失败。已下载到设备的字节无法收回，客户端离页清理临时文件和引用。作者列表用净化首图；处理尚未产出或单图读取失败时显示占位并允许单图重试。公开详情按顺序加载图组，使用 `wx.previewImage` 从点中项开始预览已下载的临时文件，私人范围设置 `showmenu:false`。真机验收长图、顺序、有失败项时的重试以及退出位置。

### 清理、留存与运行恢复

| 数据或对象 | 失效和清理 |
| --- | --- |
| 排行活动记录与样本 | 公开读按查询时钟即时截断。活动记录在截止后清理公开投影；用于确认为「公开已结束」的最小状态随本机发布记录和精简服务端标记保留。样本区间于原公开截止后再留 7 天供内部复算；只有当前有效区间参与新查询。 |
| 未绑定上传、失败和孤儿 | 已取消的槽位过 POST 签名安全期后清理，未完成 15 分钟租约、未绑定 ready 资产 24 小时过期。staging 前缀配置 2 天 COS 生命周期兜底。封存及派生一律先登记确定对象键再分步写入；定时清理核对引用和当前版本，保留仍被使用的资产。发现键无登记或无引用，经 24 小时宽限、再次核验才删除。已提交原始封存源在净化写入完成并记录派生摘要后删除。 |
| 已删除、下架和被替换图片 | 事务先使普通读权限失效、再生成清理任务。无举报的删除或已被替换资产 24 小时后物理清理；有举报需要的净化证据对对应维护入口保留，处理关闭后最长 30 天。长期待处理案件 7 天告警并由维护人处理。公开帖活跃图片不做按创建日期自动过期。 |
| 已移除的文字、回复和案件 | 无待处理举报的已删除正文、附件和子回复在 24 小时后清理；有待处理举报时仅在对应案件入口保留核查所需内容，处理完最长 30 天。案件结束 30 天后清理其举报条目和处理留存，仍需向作者显示下架的仅留帖子标识、所有者、标题和状态。删除后只留最小去重标记到动作重放截止。内容和最小身份归属按账号隐私处理流程清理。 |
| 会话、读图凭证、审核和运维记录 | 会话 7 天、图像授权 90 秒，按读取即时拒绝，定时清除。无需重试的审核任务完成后立即移除其中的 OpenID。trace、孤儿回调、完成任务的脱敏元数据留 48 小时供幂等排障；操作回执及处理审计留 30 天。 |

每次触发按索引取最多 50 条到期候选，在剩余执行预算内领取，领取时事务重读状态、版本和租约。每个实例最多同时处理两张图，租约至少覆盖一次函数执行上限，以实测设置函数执行时限。重试采用退避和有上限的次数，达到上限进入待运维处理并告警。对象删除可重入，COS 已无该对象视同成功；只在确认删除后完成任务。监控发布到回调时延、卡住的审核与清理租约、微信额度、回调错误、页和聚合延时、角色去权后的拒绝。日志仅记录诊断编号、内部事件类型、错误码和阶段耗时；不记录登录/回调密钥、URL query 签名、Authorization、用户正文、原图、OpenID 或 IP，HTTP 网关亦需关闭相关访问日志字段。回滚时先暂停受影响新写入和定时推进，保留有效读和已有资产，后端兼容旧客户端契约后再恢复。

### 验证与交付矩阵

| 顺序 / 负责人 | 输入与实施边界 | 通过标准与当前证据 |
| --- | --- | --- |
| C0 协调者 + 应用管理员 | 确认正式 AppID、环境归属、区域、账户角色；将公开 AppID 和环境 ID 下发到 DevTools 及构建变量。使用已有正式环境完成首次试验版联调，本地契约和回调替身独立验收。 | 协调者已验证正式 AppID 可以列出环境。旧测试号只可跑本地契约，与实际云端资格无关。 |
| C1 服务实现者 | 建立业务 V1 端口与内存实现，注入时钟、随机、环境、微信身份、定时器、COS、审核、权限和成绩替身；实现真实适配、三个部署包、索引和规则配置。 | 同一契约套件可切换内存与独立测试环境适配。替身模拟错误、超时和乱序，实库验证事务冲突、权限、组合索引和 TTL 清理，避免由替身推断真实行为。待实现。 |
| C2 测速工位 + 服务实现者 | 提供验证器映射、可信字段来源、抗跨账号/跨环境重放、历史验签和口径变化策略。把 `scoreEvidence` 置于本轮结果和本机历史，客户端只在对比、主动公开或选作附件时发送。 | 用固定签发向量验证篡改、伪造、跨口径、同轮重复、另账号使用及旧有效附件。单轮传输由对应工位验收。当前为跨工位依赖。 |
| C3 业务联调 | 接入 [身份和排行任务](./tasks.md#2-身份与排行) 与 [社区任务](./tasks.md#3-社区和广告)；先文字与公开读，再维护、话题及配图。 | 断网后原操作重放、登录返回停在确认页，A/B/游客三方越权验证；时间 T−168h、19/20 条、相同速率、自身排除、撤回+重发、跨页并发；历史删除前同步撤回。待实施。 |
| C4 媒体与维护联调 | 实施 [配图任务](../add-community-post-images/tasks.md) 和 [话题任务](../add-community-hashtags/tasks.md)。用微信真事件覆盖消息安全模式。 | 私有对象探测、COS 签名大小边界、上传终止/重试及覆盖竞态、EXIF 方向与 GPS 清除、9 张回调乱序/重复/先到、状态重提、跨账号及伪造签名；有效旧读图凭证在删帖/下架后拒绝，新话题与计数始终跟随公开状态。待正式环境验证。 |
| C5 运维交付 | 按下节创建或授权资源，运行 app 真机试验版、可观测性及清理演练，再切正式开放。 | 验收出示构建、两账号 iOS/Android、微信真实审核回调、跨实例撤回与可复算对比、清理重放及角色撤权证据，当前均待运行。 |

测试夹具还须包含：同完成/公开号时刻稳定排序；服务端小数与两位显示值相同但原值不同；同一请求号两个负载；删除父帖与新回复并发；每人同目标一次举报；同名、Unicode、零话题页及并发计数；已下架案件证据只可由对应维护者查看。微信开发者工具的登录态、近期访问、图片来源、网络域名和真实回调不可由本地 fixture 替代。

### 部署和管理员手动清单

1. 项目管理员确认上述正式号为发布主体，并在 DevTools 登录有权限的账号、开启服务端口、核对小程序云开发环境绑定、区域、计费和数据库/函数额度。实施者通过配置注入客户端环境 ID，函数部署注入预期 AppID/环境。旧测试号用于本地契约。发布前先记录导出/恢复点和代码版本，部署代码及运行配置与小程序版本可追溯。
2. 环境管理员开通文档型数据库和同地域私有 COS 桶，按表建集合、索引和客户端拒绝规则。业务函数的运行角色可签发 staging POST、读取并条件封存预留对象；维护函数的运行角色可在所需前缀处理、读写和删除，另有按前缀巡检的列表权限。事件函数用角色临时凭证访问 COS。HTTP 函数使用独立 CAM 凭据显式初始化 Node SDK 和 COS SDK，权限限本环境所需数据库访问、净化前缀 `GetObject`，禁用 COS 写入和删除；业务代码只读取授权和当前内容、只将验签结果写入收件箱。确认这些权限在目标环境可收窄并经验证，避免沿用管理员通用密钥。启用 staging 生命周期，确认 Bucket 未配置公共读。维护验收微信账号调用 `identity.open`，管理员以唯一昵称查询用户键并在 `maintainers` 开通，使用退出、换号及去权路径验收。
3. 实施者按当前支持的 `Nodejs24.11` 和入口类型打包，按 CloudBase CLI 函数配置声明根目录、版本、函数类别、参数与触发器。HTTP 包带 `scf_bootstrap` 并监听 `0.0.0.0:9000`。部署包锁定实际验收过的 `wx-server-sdk`、CloudBase Node SDK、COS SDK 和图像编解码依赖版本。客户端云函数调用规则只放行 `precision_business`，按来源与环境验权；为维护及 HTTP 函数设 `invoke:false` 禁用 SDK 客户端调用，开放必要的服务端触发和上文 HTTP 网关路径。分别提供非秘密配置 `WX_APPID,CLOUDBASE_ENV,COS_BUCKET,COS_REGION,MEDIA_ORIGIN,SCORE_ISSUER_KEYS`；平台端受权注入 `WX_APP_SECRET,WX_CALLBACK_TOKEN,WX_CALLBACK_AES_KEY,IDENTITY_HASH_KEY,CURSOR_SIGNING_KEY,MEDIA_HTTP_SECRET_ID,MEDIA_HTTP_SECRET_KEY`。AppSecret 仅供发起审核的业务与维护入口，回调密钥及 HTTP 专用 CAM 凭据仅供 HTTP 入口，客户端及构建包只得到公开配置。为两个审核调用入口配置固定公网出口，在微信接口 IP 白名单登记并验证真实凭证刷新与额度。
4. 管理员在 CloudBase HTTP 网关以正式 HTTPS 域名挂载图片和推送两条路径，关闭共享缓存，使回调能在 443 到达；在微信小程序管理后台配置 COS 桶的 `uploadFile` 合法域名及图片代理的 `downloadFile` 合法域名，验证真机域名校验打开时可用。确认隐私保护指引披露相册/拍照、配图的存储和内容安全处理，核对该账号对应的微信隐私要求、实际处理目的和留存签署。摄像头/相册权限不足时仍可发文字帖。
5. 在小程序后台的消息推送设置提交 `<MEDIA_ORIGIN>/wechat/message`、Token、EncodingAESKey，选择安全模式和 JSON，完成 GET 验证后用真实 V2 图片任务触发 POST。核对媒审是否可用、首图与大图、需近期访问、未发布账号额度和回调延迟。密码、令牌和 AES 密钥只由持有人在官方受权配置写入；协调者验收仅留脱敏的操作结果。
6. 在正式环境试验版逐项验收并记录矩阵证据后再开相应写入。持续运行告警与清理，批准具体留存日数与合作账号运维责任。当前完成的云端证据仅为协调者确认环境可列出，部署和资源变更均待用户或获授权的实施者执行。

## 后果与考虑过的方案

- 公开排行可按当时口径、窗口与版本复算，撤回后的新查询与发帖附件的生命周期独立。精确比较依赖样本聚合吞吐，口径版本文档写入串行化。上线前的压测需给出可接受的查询时间和发布冲突率，并据实设容量阈值。
- 私有对象加代理会增加一次授权及服务端读流，换来在每次新下载时即时检查删除及下架。与直接分发 COS 临时读链接相比，持有早先业务凭证也必须接受最新权限检查。审核服务使用与普通读者隔离的短时下载地址。
- 只用小程序直读云数据库会把含身份、草稿与举报的投影和业务事务分散到端上，难以统一授权。业务函数统一负责 ACL、跨集合一致性和审计；文档库迁移时须保持端口契约及同一组测试。

## 规格与官方 API 核对

| 决策面 | 仓库依据 | 官方映射 |
| --- | --- | --- |
| 微信身份、业务调用与本机数据 | [产品文档](../../../docs/product/precision-speed.md#使用权限与登录)、[小程序基础与登录](./specs/mini-program-shell/spec.md)、[测速历史](./specs/speed-test-history/spec.md) | `wx.cloud.init/callFunction`、`cloud.getWXContext`。[微信小程序云开发](https://docs.cloudbase.net/quick-start/frameworks/wechat-miniprogram) · [微信调用上下文](https://developers.weixin.qq.com/miniprogram/dev/wxcloud/reference-sdk-api/utils/Cloud.getWXContext.html) |
| 排行、口径和持久一致性 | [排行](./specs/speed-test-ranking/spec.md)、[单轮测量值](../add-network-speed-test/specs/network-speed-test/spec.md) | 服务端 `doc` 事务、索引及聚合。[事务](https://docs.cloudbase.net/database/transaction) · [索引](https://docs.cloudbase.net/database/data-index) · [聚合](https://docs.cloudbase.net/api-reference/server/node-sdk/database/aggregate) · [数据库规则](https://docs.cloudbase.net/database/security-rules) |
| 社区和话题 | [社区与举报](./specs/network-community/spec.md)、[话题](../add-community-hashtags/specs/community-hashtags/spec.md) | 微信文本安全 V2 和环境数据库授权。[文本审核](https://developers.weixin.qq.com/miniprogram/dev/server/API/sec-center/sec-check/api_msgseccheck.html) |
| 上传、脱敏和下载 | [配图](../add-community-post-images/specs/community-post-images/spec.md)、[产品文档配图](../../../docs/product/precision-speed.md#帖子配图) | 选图、上传、下载、全屏预览及 COS 私有表单、条件复制、对象读取。[wx.chooseMedia](https://developers.weixin.qq.com/miniprogram/dev/api/media/video/wx.chooseMedia.html) · [wx.uploadFile](https://developers.weixin.qq.com/miniprogram/dev/api/network/upload/wx.uploadFile.html) · [wx.downloadFile](https://developers.weixin.qq.com/miniprogram/dev/api/network/download/wx.downloadFile.html) · [wx.previewImage](https://developers.weixin.qq.com/miniprogram/dev/api/media/image/wx.previewImage.html) · [COS POST Object](https://cloud.tencent.com/document/api/436/14690) · [COS 条件复制](https://cloud.tencent.com/document/product/436/10881) · [COS GET Object](https://cloud.tencent.com/document/api/436/7753) |
| 审核凭证、图片审核及推送 | [配图的审核与隐私要求](../add-community-post-images/specs/community-post-images/spec.md#requirement-图片隐私和下架联动) | 稳定凭证、`mediaCheckAsync` V2、`wxa_media_check`、加密推送。[稳定凭证](https://developers.weixin.qq.com/miniprogram/dev/server/API/mp-access-token/api_getstableaccesstoken.html) · [图片审核及异步结果](https://developers.weixin.qq.com/miniprogram/dev/server/API/sec-center/sec-check/api_mediacheckasync.html) · [微信消息推送](https://developers.weixin.qq.com/miniprogram/dev/framework/server-ability/message-push.html) |
| 定时、HTTP、角色及手动设置 | [接入设计](./design.md#scaffold)、[配图联动任务](../add-community-post-images/tasks.md#3-联动验收) | [函数配置](https://docs.cloudbase.net/cli-v1/functions/configs) · [后端类型能力](https://docs.cloudbase.net/cloud-function/v2) · [定时触发器](https://docs.cloudbase.net/cloud-function/timer-trigger) · [HTTP 云函数](https://docs.cloudbase.net/cloud-function/develop/how-to-writing-functions-code) · [Web 响应上限](https://cloud.tencent.com/document/product/583/56124) · [HTTP 网关](https://docs.cloudbase.net/service/access-cloud-function) · [函数访问控制](https://docs.cloudbase.net/cloud-function/security-rules) · [运行角色](https://cloud.tencent.com/document/product/583/47933) · [固定出口 IP](https://cloud.tencent.com/document/product/583/38198) · [COS 生命周期](https://cloud.tencent.com/document/product/436/17029) · [小程序网络域名](https://developers.weixin.qq.com/miniprogram/dev/framework/ability/network.html) · [微信隐私协议开发指南](https://developers.weixin.qq.com/miniprogram/dev/framework/user-privacy/PrivacyAuthorize.html) |
