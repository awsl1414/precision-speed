# 社区配图审核 CloudBase 事务

实现 [配图审核领域端口](../../../modules/community-media-review/README.md) 和 [云交付契约](../../../../openspec/changes/add-mini-program-experience/cloud-delivery.md#私有上传审核与读图) 的数据库接入。部署边界为一个 AppID 对应一个 CloudBase 环境。数据库句柄须绑定所配环境，工作项和 trace 同时按 `appId`、`environmentId` 校验，HTTP 收件沿用记录里的 `appId`。帖子、话题、媒体绑定共享该环境的业务库。

## 发帖与定时入口

`withCloudbaseImageReviewSubmissionTransaction(raw, { scope, media, community }, async (review) => result)` 接收现有微信 SDK 事务，向回调提供 `ImageReviewSubmissionTransaction`。在一个 raw 事务内只装配一次。复用同一实例的 `cloudbaseCommunityMediaTransactions(raw, scope, mediaService)` 返回的 `media` 和 `community`，使审核登记能读到媒体端口刚绑定的资产，也使审核端口能读到社区端口暂存的帖子。一次提交先读业务幂等回执，再调用 `bindPostImages`、`stagePostImageReview`，之后写同版本帖子和回执。取消使用同一个 `review` 端口调用 `cancelPostImageReview`。回调返回后端口将工作项写回 raw 事务，最终提交和重试由外层业务执行器管理。

`createCloudbaseImageReviewStore({ scope, getDatabase })` 返回 `ImageReviewStore & { purgeExpired(window): Promise<{scanned, removed}> }`，维护入口可将其直接传给 `createCommunityMediaReview`。目标锁定接口为 `@cloudbase/node-sdk@3.17.2` 和 `@cloudbase/database@1.5.1`，按业务运行时锁文件复用已验证的协议。Node SDK 装配使用目标环境、关闭传输层重试（`retries: 0`），再使用对应的 `database()`。HTTP 入箱继续使用现有 SDK 和字段协议。 [HTTP 入箱](../media-http/README.md#收件事务)

### 当版帖子字段

| 字段                     | 写入者及语义                                                                                                                                                                                                                                                                        |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `imageIds`               | 发帖端按显示顺序保存 1–9 张当版已绑定的图片 ID。                                                                                                                                                                                                                                    |
| `reviewSubmissionDigest` | 发帖端在文字、话题和可选测速附件通过时保存规范化提交的 SHA-256 小写十六进制摘要。覆盖分类、标题、正文、有序图片、有序的规范化话题请求和已验证的附件快照。摘要使用提交时的内容，排除并发归并产生的公开话题名、请求号、服务时间、版本和身份凭证。审核暂不可用后原样重提沿用同一摘要。 |
| `reviewTopicApproval`    | 发帖端保存 `prepareTopicSubmission` 的 `TopicApproval`。内容是 `post: {postId, ownerId, revision}` 与有序 `topics: [{topicId, name, normalizedName, reviewedNewName}]`。无话题也保存空列表及对应版本证明。                                                                          |
| `topics`                 | 发帖端从批准证据逐项投影 `{topicId, name}`，保持相同顺序供作者查看。公开事务保留该顺序并写入现有话题库最终采用的显示名，同时新增关联及增加计数。                                                                                                                                    |
| `attachment`             | 发帖端可选保存已验证的测速分享快照。沿用作者读模型的 `source: 'userShared'`、`nodeLabel`、`networkType`、`downloadBps`、`uploadBps`、`latencyMs`，可保留内部口径字段。                                                                                                              |
| `reviewFailure`          | 维护端保存当版审核问题。重提及公开后由对应写事务清除。                                                                                                                                                                                                                              |
| `reviewPublication`      | 维护端仅在公开事务写入 `{revision, images: [{imageId, contentDigest}], attachment: boolean}`。按图片顺序记录审核过的净化大图摘要，布尔值记录当版是否有已确认附件。证明随帖子保留，可供后续公共投影核验当前版本、绑定和快照。                                                        |

新待审版本写入时省略旧版 `reviewPublication`、`reviewFailure` 和 `publishedAtMs`。公开事务再次读取当版已通过的工作、trace、收件及绑定资产，确认净化大图摘要和两个变体的有效对象登记。帖子切换到 `published` 后，既有读图授权按当前帖子状态及绑定开放当版图片。帖子公开证明、附件快照、话题和计数与该切换一起提交。作者详情和公共富内容投影的接线由业务入口工位完成。没有新证据字段的旧文字帖仍可按原逻辑读取。

## 事务边界

- 每次事务尝试分配新的点读缓存，缓存缺失值并对覆盖更新提供读己写。工作、trace、收件和帖子推进以最后一次暂存状态写回，每个文档最多一次写入。媒体读写继续使用原有 MediaStore 缓存，话题继续使用现有事务端口。
- 真正缺失的单文档返回 `null`，包括旧 SDK 的空结果和 `DOCUMENT_NOT_FOUND`。集合缺失、读写拒绝和数据损坏保留为错误。新工作和 trace 使用确定主键的插入，依赖唯一约束解决并发读取空键后的同时创建。工作状态整条替换以移除失效的 OpenID 和锁字段。
- CloudBase 使用快照隔离。每次完成图片结果会对同版帖子推进内部 `reviewProgressVersion`，使并行完成依赖同一帖子写冲突再重读整组，避免两笔分别把最后两图推进完后遗留待审帖子。最终核验的已消费收件通过调度字段改动参与写冲突检测。HTTP 冲突先提交时，发布事务重试后重新判断结果。发布后到达的冲突只归档。收件写操作仅提交 `state` 和 `nextRunAtMs`，首条结果、冲突、首次接收和到期时间继续供 HTTP 重投去重。 [CloudBase 事务规则](https://docs.cloudbase.net/database/transaction)
- 维护事务在 SDK `runTransaction(..., 0)` 外仅对确认的事务冲突或重复写作最多三次退避重试。微信 SDK 的 `-501001` 兼容分支只在回调退出前记录，提交阶段的传输错误及其他未知结果直接返回。下一调度周期重新按持久状态领取。审核请求、对象操作与扫描在事务外执行。
- 最后通过的九图五话题路径最多点读 65 个文档，写入 21 个文档。若 trace 刚绑定且回调先到，同事务增加一次 trace 写入。每张图分别点读工作、trace、收件、资产和两个对象登记，另读主帖和五组话题及关联。客户端提交的九图绑定、草稿槽位、审核工作、帖子和回执使用另一笔原子事务。目标环境须实测九图首发、替换九图重提、九图五话题最终发布及两张图并发完成的耗时和重试，覆盖 CloudBase 的 10 秒事务上限。 [CloudBase 事务限制](https://docs.cloudbase.net/database/transaction#事务限制)

## 扫描和权限

点读使用内置唯一 `_id`。扫描对每个状态分别执行前缀等值、时间有界的查询，仅投影时间与 `_id`。每个分支和合并结果均至多 50 条，按时间和 `_id` 升序对工作和收件合并、去重。事务领取或回收时重读状态及截止时间。收件只回收 `processed/archived`，工作只回收 `done/cancelled`，trace 按保留期限回收。

| 集合                | 到期候选普通升序组合索引                                | 留存回收普通升序组合索引                              |
| ------------------- | ------------------------------------------------------- | ----------------------------------------------------- |
| `work_items`        | `(appId, environmentId, kind, state, nextRunAtMs, _id)` | `(appId, environmentId, kind, state, purgeAtMs, _id)` |
| `moderation_inbox`  | `(appId, state, nextRunAtMs, _id)`                      | `(appId, state, purgeAtMs, _id)`                      |
| `moderation_traces` | 按 `_id` 绑定和读取                                     | `(appId, environmentId, purgeAtMs, _id)`              |

目标环境用包含其他工作 kind、其他 AppID、大量未来与已结项记录的数据验收。逐条确认每个单状态分支命中表列索引、时间范围内有序限量返回，查询计划无集合全扫或阻塞排序。记录索引名、扫描与返回数量及耗时，确认同时间的 `_id` 顺序和回收查询。可从 CloudBase 数据库慢查询日志核对命中情况。 [文档索引管理](https://docs.cloudbase.net/database/data-index) · [查询性能诊断](https://docs.cloudbase.net/recipes/optimize-database-query-performance)

| 运行身份       | 本适配所需的最小数据操作                                                                                                                                                                                                                                           |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 业务           | 对 `work_items` 点读、插入、替换，沿用当前发帖的帖子、回执和媒体权限。                                                                                                                                                                                             |
| 审核扫描与推进 | 对 `work_items` 读、替换、删除。对 `moderation_traces` 读、插入、替换、删除。对 `moderation_inbox` 读、更新调度、删除。对 `posts` 点读、更新。对 `media_assets` 和 `media_objects` 点读。对 `topics` 和 `topic_links` 点读、插入、更新。需能开始、提交及回滚事务。 |
| HTTP 收件      | 对 `moderation_inbox` 点读、插入、更新冲突。需能开始、提交及回滚事务。                                                                                                                                                                                             |

沿用服务器端角色边界和小程序直读写拒绝规则。为运行角色仅授予目标环境的数据面权限，索引、集合和规则管理留给部署管理员。目标环境仍需确认服务端身份的 CAM 授权粒度，按表用正向操作及越权操作验证。COS 派生和媒体对象回收的权限由各自端口另行配置。 [CloudBase CAM 授权粒度](https://cloud.tencent.com/document/product/598/98174) · [客户端规则](https://docs.cloudbase.net/database/security-rules)

## 本地验证

使用实际 Node.js 24.11.1。SDK 冒烟需要从业务 `runtime` 清单和锁文件复制到临时目录，经 `npm ci` 安装依赖。替身模拟无读己写的快照、写冲突和提交响应丢失。测试覆盖两种锁定 SDK 的序列化，以及同一事务中发帖绑定与审核登记、九图跨事务并发、失效租约、收件去重和冲突、混合队列及发布回滚。目标环境索引、权限和延时仍待云上验证。

```sh
node --test tests/cloud-media-maintenance/*.test.ts
node --permission --allow-fs-read='*' tests/cloud-media-maintenance/sdk-smoke.mjs /path/to/locked-runtime
```
