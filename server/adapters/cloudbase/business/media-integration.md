# 社区图片 CloudBase 持久化

`createCloudbaseMediaStore` 接收已绑定目标环境的数据库和事务执行器。每个库对应一个 AppID。微信入口传入 `cloud.database({ throwOnNotFound: false })`，业务装配可沿用已有事务执行器。使用 CloudBase Node SDK 的入口将 `nodeCloudbaseMediaCollections` 传给 `cloudbaseMediaRunner`，查询直接使用同一个 Node SDK 数据库。 [云交付契约](../../../../openspec/changes/add-mini-program-experience/cloud-delivery.md#云文档模型与索引)

## 集合和索引

集合使用内置唯一 `_id`。以下组合索引均为升序普通索引。为表中集合以及 `posts`、`sessions`、`maintainers`、`reports`、`report_cases` 应用小程序客户端规则 `{"read":false,"write":false}`。 [CloudBase 索引管理](https://docs.cloudbase.net/database/data-index) · [CloudBase 数据库安全规则](https://docs.cloudbase.net/database/security-rules)

| 集合            | 主键和字段                                                                                                                                                                                                                          | 清理索引                                                                            |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `media_uploads` | 单槽位用 `(ownerId,draftId,localImageId)` 的域分隔摘要，保存 `imageId`、`state`、`stagingKey`、`uploadUntilMs` 和 `cleanupAtMs`。草稿索引用 `(ownerId,draftId)` 的独立域摘要，按序保存最多九个 `localImageId`。空草稿移除索引文档。 | `(state,cleanupAtMs,_id)`。资产到期、取消或绑定时，同事务退役槽位并从草稿索引移除。 |
| `media_assets`  | `_id` 为 `imageId`。保留所有者、草稿、本地图片 ID 和当前状态所需的字段，包括封存、净化变体、版本绑定或退役原因。绑定状态使用 `cleanupAtMs:null`。                                                                                   | `(state,cleanupAtMs,_id)`                                                           |
| `media_objects` | `_id` 为 `(environmentId,key)` 的域分隔摘要，保存环境、准确键、对象类型、可领取状态、清理时刻及适用的读写和清理租约。                                                                                                               | `(environmentId,state,cleanupAtMs,_id)`                                             |
| `image_grants`  | `_id` 为随机凭证的 SHA-256 摘要。记录到期时刻、帖子版本、有序图片 ID、变体和视图。本人及举报视图记录业务会话摘要和使用者，举报视图额外记录举报 ID。                                                                                 | `(expiresAtMs,_id)`                                                                 |

业务运行身份读写上述媒体集合，读帖子、会话、维护角色和举报证明。定时运行身份按工作职责读写媒体资产和对象登记、删除到期记录、读取帖子及案件证明。HTTP 读图身份只需读取 `image_grants`、`media_assets`、`media_objects`、`posts`、`sessions`、`maintainers`、`reports` 和 `report_cases`，以及完成只读事务所需的权限。HTTP 验签入口的收件箱写权限和 COS 净化前缀读取权限按云交付契约单独配置。 [部署与权限要求](../../../../openspec/changes/add-mini-program-experience/cloud-delivery.md#部署和管理员手动清单)

## 事务装配和留存

- 发帖使用 `cloudbaseCommunityMediaTransactions(raw, scope, mediaService)`，将同一组媒体和社区端口交给 `withCloudbaseImageReviewSubmissionTransaction`。审核文字和新话题在事务外完成，最终事务重新读取回执和草稿版本，绑定有序图片并登记当版审核工作。待审帖同时保存规范提交摘要、话题审核证明和已确认的测速快照。事务失败时，图片绑定、话题、附件登记、帖子和回执一起回滚。 [审核工作存储契约](../media-maintenance/README.md#当版帖子字段)
- 带图提交在文字审核通过后返回 `pending`。审核拒绝时，作者可修订同一帖并更换或移除图片。审核暂不可用时，使用最新版本和新的动作编号原样重试。重放原动作返回该帖当前状态。文字或话题拒绝保留本人可查的版本和问题位置，图片不进入审核队列。替换和移除在同一提交事务取消旧版活跃任务。
- `community.putPost` 和 `moderation.putPost` 在删除、下架的版本递增前调用 `removePostImages`，保留有效案件所需的净化图。维护清理在留存期限到达时传入移除后的当前版本调用 `releaseRemovedPostImages`，并在清除帖子图片引用前完成这一步。无证据的移除资产在 24 小时后进入物理清理。有证据的资产在到期释放时立即进入物理清理候选。
- 业务签发本人或举报授权时，先用微信上下文校验会话归属，再用 `hashIdentitySessionToken` 取得 `issueImageGrant` 所需的会话文档键。签发和下载依据事务内当前帖子、资产、会话及维护角色。举报证明从 `reports` 定位同一主帖的 `report_cases`，核对目标版本。已移除主帖递增后的版本可承接有效的原版证据。已处理案件按 `purgeAtMs` 截断，最晚在处理后 30 天截止。凭证及会话到期的比较包含截止时刻，定时删除只是物理回收。
- 清理并行读取三个资产状态、一个对象环境分区及授权到期索引。各查询只投影候选键与截止时刻，按截止时刻和 `_id` 排序，最多读取请求的批量。合并后最多返回 50 条供领取。领取在事务内重新核对实际状态、时间及租约。对象存取在事务外进行。 [CloudBase 事务](https://docs.cloudbase.net/database/transaction)

## 业务函数接入

`precision_business` 提供 `community.reserveImages`、`community.completeImage`、`community.cancelImages` 和 `community.imageGrant`。上传操作须提供绑定本次微信账号的业务会话和 V1 `mutation`，按草稿槽位和资产状态重放。读图授权的 `public` 支持游客，`mine` 校验本人，`report` 校验当前维护角色和对应案件。授权地址为 `<MEDIA_ORIGIN>/v1/community/image/{imageId}/{variant}`，凭证由客户端通过请求头传递。

- 给业务函数提供同地域的 `COS_BUCKET`、`COS_REGION` 和独立的 HTTPS 网关源 `MEDIA_ORIGIN`。配置缺失时媒体操作返回 `UNAVAILABLE`，身份和文字社区等服务仍可用。现有 `PRECISION_WX_APPID`、`CLOUDBASE_ENV` 和身份密钥配置沿用业务入口。 [业务函数配置](../README.md) · [COS 桶、角色和域名](../media-cos/README.md#桶与权限)
- 为事件函数绑定最小权限运行角色，由 SCF 注入 `TENCENTCLOUD_SECRETID`、`TENCENTCLOUD_SECRETKEY`、`TENCENTCLOUD_SESSIONTOKEN`。函数优先读取每次调用的 `context`，兼容该对象中 JSON 编码的 `environment`，平台环境变量作为回退。管理员需验证热实例凭据更新，以及临时凭据能覆盖 5 分钟表单有效期。 [SCF 事件上下文](https://cloud.tencent.com/document/product/583/9210) · [临时凭据更新](https://cloud.tencent.com/document/faq/583/9180)
- 开通上文的集合权限和索引、私有桶和 staging 生命周期。按隔离环境实测核对 60 秒封存租约和签名有效期后 60 分钟的 staging 清理缓冲能够覆盖实际执行和上传落盘时延。
- 缺少媒体接入配置时，带图发帖返回 `BAD_REQUEST` 并标记 `imageIds`。配置齐备后使用现有媒体入口和 `WX_APP_SECRET` 进行发帖审核。正式开放前需确认定时审核、清理及 HTTP 代理均已运行。 [配图验收矩阵](../../../../openspec/changes/add-mini-program-experience/cloud-delivery.md#验证与交付矩阵)
- 公共列表、详情、话题聚合、作者公开版本及举报证据按当前帖子版本核对 `reviewPublication`、媒体绑定和两种净化对象的登记。公共详情只返回通过核对的图片 ID 和用户分享字段。作者私有版本可查当版图片 ID 和问题位置，实际字节继续由现有读图授权校验。下架或删除保留有有效案件引用的净化证据，维护会话、角色或案件失效后拒绝授权。旧文字帖可按原入口读取。

### 测速附件

`community.submitPost` 可携带 V1 `scoreReport`。以 `SCORE_CATALOG_REVISION` 选用包内正式登记，当前 `precision-speed-empty-v1` 没有可接收的节点和口径。本地冒烟通过业务装配显式注入合成登记。首个确认版本在同一发帖事务登记 `score_claims` 的轮次归属、规范报告摘要及首次接受时间，并保存附件快照。相同报告可复用，跨账号或变更已登记轮次返回 `INVALID_SCORE`。重复请求及同帖重审复用已确认快照。

新确认附件使用 `RANKING_PUBLICATION_LIMIT` 和 `RANKING_PUBLICATION_WINDOW_SECONDS` 的阈值及窗口，按账号在 `rank_rate_limits` 使用独立计数。业务入口需要对这两个集合点读和写入权限。附件随帖子发布，即使测速完成已超过排行窗口也可提交，公开后随帖子留存。 [成绩接入契约](../../../../openspec/changes/add-mini-program-experience/cloud-delivery.md#成绩接入及排行计算)

## 本地验证

用 Node.js 24.11.1 执行以下命令。第二条命令的目录由 `business/runtime` 的 `package.json` 和 `package-lock.json` 经 `npm ci` 安装得到。冒烟加载锁定的 `wx-server-sdk` 4.0.2、`@cloudbase/node-sdk` 3.17.2 和 `@cloudbase/database` 1.5.1，以内存传输替身验证两种 SDK 的主键读写、缺失键、插入冲突、回滚、提交结果未知和清理索引查询编码。

```sh
node --test tests/cloud-media-store/*.test.ts tests/community-media-server/*.test.ts
node --permission --allow-fs-read='*' tests/cloud-media-store/sdk-smoke.mjs /path/to/locked-runtime
```

使用 Node.js 24.11.1 执行 `node server/adapters/cloudbase/business/build.mjs`。解包 ZIP 后，在宿主禁网环境中执行 `node tests/cloud-community-route/package-smoke.mjs /path/to/unpacked-function`。冒烟使用包内锁定的微信 SDK、CloudBase SDK 和 COS SDK，覆盖配置缺失、正式空登记、上传和封存，并通过同一 SDK 传输替身验证本地登记的联合提交。用例覆盖回执写失败和提交响应丢失、两账号争用成绩、旧任务及旧凭证、并发审核推进、作者修订和下架证据。

目标环境仍需验证各函数角色与集合规则、索引执行计划、跨实例隔离及可见性，并实测九图首发、九图替换和九图五话题最后一图公开在 10 秒事务上限内的耗时与重试。管理员需确认私有桶和清理生命周期、固定出口及微信白名单、定时触发器、HTTP 域名、临时凭据、微信消息安全模式及真实审核回调。 [验收矩阵](../../../../openspec/changes/add-mini-program-experience/cloud-delivery.md#验证与交付矩阵)
