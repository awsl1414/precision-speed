# 社区配图审核服务端契约

本模块推进带图帖的当前提交版本。依据为[配图规格](../../../openspec/changes/add-community-post-images/specs/community-post-images/spec.md)、[话题规格](../../../openspec/changes/add-community-hashtags/specs/community-hashtags/spec.md)及[云交付契约](../../../openspec/changes/add-mini-program-experience/cloud-delivery.md#私有上传审核与读图)。

## 发帖、重提与移除

- 发帖路由先完成身份、规范化、文字和话题审核，确认附件快照。在同一个事务中读取幂等回执，以现有 `bindPostImages` 绑定封存资产，再调用 `stagePostImageReview`，最后写入同版本的 `pending` 帖子和幂等回执。幂等重放直接按回执取当前状态。新动作使用 `insertWork` 的唯一主键约束。任何一步失败时回滚整笔事务。
- `StageImageReview` 使用可信身份的 `ownerId`、`openId` 与服务器提交时间。`expectedRevision` 为 0 时创建版本 1。新版本保存有序 `imageIds` 及 `reviewSubmissionDigest`，清除上一版 `reviewFailure`。`submissionDigest` 由业务入口对规范化提交内容计算 SHA-256，覆盖分类、标题、正文、有序图片、话题及附件，省略请求号、时间、期望版本和身份凭证。相同已确认内容在重试时使用相同摘要。
- 首次采用 `submit`。作者修改未通过的帖子时采用 `revise`。审核暂不可用的帖子由作者再次确认，采用 `retryUnchanged`，核对当前版本、完整提交摘要和图片顺序。从失败版本重提时，旧版活动任务在同一事务撤销。保留已绑定的图片时可复用净化对象，新版本需要自己的审核结果。
- 修订时移除全部图片可走现有纯文字公开流程，在该事务调用 `cancelPostImageReview` 撤销当版任务。删除或下架时也在变更事务中调用该方法，与媒体解绑、留存、话题和计数处理一并提交。任务领取和结果消费还会复核主帖当前版本和可见状态。

## 存储与索引

每套维护装配使用一个 AppID 和环境，工作项的查询及存储由该作用域隔离。`ImageReviewStore.transaction` 对点读和写入提供可串行化事务，包含缺失键的读取。事务体可以有限重试，事务内读取须看到本事务已暂存的更新。`scanDue` 在事务外按 `(nextRunAtMs,_id)` 合并本模块工作项与本 AppID 收件候选，先过滤工作种类和活动状态，最多返回 50 条。有需要时为过滤增加前缀索引。候选只传 `kind` 和 `id`。

| 集合                | 主键和字段                                                                                                                                                                                                                                                                                                                 | 扫描与回收                                                                                                                                                                                                           |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `work_items`        | `imageReviewWorkId` 复用现有 `['work_item',kind,entityId,revision,attempt]` 哈希。`kind` 为 `community.imageReview`，`entityId` 是帖子和图片 ID 的域分隔哈希。公共字段为 `id,kind,entityId,postId,revision,imageId,attempt,deadlineAtMs`。`id` 持久化为 `_id`。每张图每版建立 `attempt=1`，租约重领仅递增 `leaseVersion`。 | 活动状态按 `(state,nextRunAtMs,_id)` 扫描。`done/cancelled` 按 `(purgeAtMs,_id)` 回收，保留 48 小时。                                                                                                                |
| `moderation_traces` | `imageReviewTraceKey(appId,traceId)` 与收件箱使用同一确定键，两个集合各自保存 `_id`。字段为 `postId,revision,imageId,attempt,contentHash,requestedAtMs,state,purgeAtMs`。`state` 为 `bound/conflict`。                                                                                                                     | 业务推进按主键读取。`(purgeAtMs,_id)` 维护保留期限，绑定后保留 48 小时。                                                                                                                                             |
| `moderation_inbox`  | 读取 HTTP 回调已落库的规范化记录，将 `_id` 映射为 `id`。消费只更新 `state` 和 `nextRunAtMs`，保留首次结果、冲突、首次接收和到期时间，供 HTTP 事务持续去重。                                                                                                                                                                | 扫描 `(state,nextRunAtMs,_id)` 的 `pending/conflict`。`processed` 为结果已消费，`archived` 为未知、冲突或已失效。按 `(purgeAtMs,_id)` 回收。 [HTTP 入箱字段](../../adapters/cloudbase/media-http/README.md#收件事务) |
| `posts`             | 点读需提供 `postId,ownerId,state,revision,imageIds`、可选 `reviewSubmissionDigest` 和 `reviewFailure`。失败保留当前版内容，`reviewFailure.issues` 使用 `{field:'imageIds',index,reason}`，`index` 为图片在这一版中的 0 起序号。                                                                                            | `failPost` 只写匹配版本且处于 `pending/rejected/reviewUnavailable` 的帖子。`publishPost` 只写匹配版本且处于 `pending` 的帖子。                                                                                       |

`putWork` 按整条记录替换，以便移除 OpenID、租约等已失效字段。`putTrace` 创建时依赖唯一 `_id`，碰撞时重读并提交 `conflict`。清理执行器按到期索引分页，在删除前重读状态。工作项只清理 `done/cancelled`，收件只清理 `processed/archived`。原件、派生对象、可读变体和举报证据仍由现有媒体及社区模块管理。

## 领取与状态推进

| 工作状态         | 持久化补充字段                                                          | 允许的后续操作                                                                                                             |
| ---------------- | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `pending`        | `openId,leaseVersion,nextRunAtMs`                                       | 到期且当版帖子仍待审时领取。                                                                                               |
| `processing`     | `openId,leaseVersion,nextRunAtMs`，运行时间为租约到期时间               | 在租约内净化封存源。过期可递增锁版本领取，净化暂时失败可有界退避，处理租约最多三次。格式不支持和无效图片直接记录当图问题。 |
| `requesting`     | `leaseVersion,contentHash,requestedAtMs,nextRunAtMs`，写入时清除 OpenID | 事务提交后发起一次审核请求。只有这一未过期的租约能绑定 trace。调用失败、结果不明或租约过期皆结束为暂不可用。               |
| `waiting`        | `proof:{traceKey,contentHash},nextRunAtMs`，运行时间为回调截止          | 用匹配的收件推进。到期事务先检查是否已有按时收到的回调。                                                                   |
| `done/cancelled` | `purgeAtMs`。`done` 有 `outcome`，由回调完成时保留 `proof`              | 供汇总和查重。仍未公开的当前版若出现回调冲突，可将关联结果改为暂不可用。                                                   |

- `createCommunityMediaReview` 接收可注入时钟、事务、`ImageReviewProcessor` 和 `ImageReviewGateway`。定时入口调用 `runBatch({stopAtMs})`，预留函数终止余量。部署配置 `leaseMs` 应覆盖一次函数执行上限。每个实例同时处理最多两张图。同实例重叠批次跳过。扫描与外部请求按同一服务时钟控制，处理器和审核网关分别遵守传入的截止时间。`handled` 统计访问的候选数，`diagnostics` 只返回脱敏事件枚举。
- `beginDerivation/commitDerivation` 可直接使用现有媒体服务的登记和写回逻辑。`process` 在事务外读取登记的封存键，解码、重编码和核验已登记派生对象，返回两种变体的净化 MIME、大小和 SHA-256。提交派生结果后使用同一大图做审核及后续授权读取。对象操作时限取派生租约、工作租约和批次截止的最早值。 [现有派生及清理协议](../community-media/README.md#对象存储及处理)
- `gateway.request` 在事务外签发净化大图的 40 分钟审核专用 COS GET 地址并提交 V2 `scene=3,media_type=2`。网关管理 `stable_token` 的有效期和有限的凭证错误刷新，并按微信要求处理用户访问时间限制。限流、调用超时及其他不明受理结果归 `unavailable`。`requesting` 为已承诺的单次请求，定时恢复时直接完成为暂不可用。只有作者确认后的新版本会新发请求。
- 认证及首次写箱由现有 HTTP 服务负责。trace 绑定同事务读取可能先到的收件。无映射的记录在等待窗结束后归档，绑定仍可在等待窗内即时消费。收件时间需位于 `[requestedAtMs, submittedAtMs + 35 分钟)`。仅 V2、零错误码并且 `pass` 通过，`review/risky` 记录问题图，其余归暂不可用。已生效结果、当前摘要、版本和 attempt 必须匹配。冲突暂停当前未公开的尝试，由维护入口上报脱敏告警。已公开、旧版、删除、下架的回调只归档，回调不会引发下架。
- 首个失败后撤销该版尚未发送的工作，已发送的结果仍可补充当版反馈。存在明确不通过的问题图时，反馈 `CONTENT_REJECTED` 及有序的问题图。只有暂时错误时反馈 `REVIEW_UNAVAILABLE`，作者可原样重试。两类反馈分别使用 `rejected` 和 `reviewUnavailable`。
- 最后一张通过时，同一事务重读当前版所有工作、资产摘要、trace 和收件冲突。`publishPost` 应在这一事务内更新帖子及公开时刻、确认附件和当前图片可见性、创建话题关联并更新计数。接入已有话题发布函数时使用提交时保留的审核证据与顺序。发布端口失败同时回滚工作结果和收件状态，维护入口可再次执行。 [话题公开契约](../community-topics/README.md)

OpenID 只在等待处理或持有处理租约的活动工作项暂存，进入审核申请、取消或结束时移除。客户端复用作者详情的最小问题字段投影。维护入口只可记录批次脱敏诊断、阶段及耗时。

## 本地验证

在 Node.js 24.11.1 执行 `node --test tests/community-media-review/*.test.ts`。确定时钟和内存事务替身覆盖封存源派生、真实收件格式、乱序回调、版本及 attempt 隔离、租约恢复、失败和并发发布回滚。CloudBase 的事务、扫描、回收及接线说明见适配文档。 [CloudBase 审核事务](../../adapters/cloudbase/media-maintenance/README.md)
