# 社区图片服务端契约

`createCommunityMedia` 接收业务存储、对象存储、时钟、随机数和媒体配置。业务路由使用 [共享请求类型](../../../shared/cloud/media.ts)；授权代理、图片处理和清理通过本模块公开的服务端接口接入。 [私有上传、审核与读图](../../../openspec/changes/add-mini-program-experience/cloud-delivery.md#私有上传审核与读图) · [社区配图规格](../../../openspec/changes/add-community-post-images/specs/community-post-images/spec.md)

## 业务存储

- `MediaStore.transaction` 提供可串行化的点读和写入，包括对不存在主键的读取。事务冲突可有限重跑。适配器将帖子、媒体、会话、维护角色和举报读取接入同一事务，确保授权读取反映已提交的状态。按 AppID 和环境隔离存储，客户端关闭直读直写。写入时省略值为 `undefined` 的可选字段。
- 草稿索引使用 `(ownerId,draftId)`，每份草稿最多九个活跃槽位，并按 `localImageId` 唯一匹配。资产以 `imageId` 寻址，对象登记以桶内准确键寻址，授权以 token 的 SHA-256 摘要寻址。索引到期扫描按最早的 `cleanupAtMs` 或 `expiresAtMs` 先取，批次上限 50。状态和租约以事务内点读结果为准。
- 业务入口先用可信微信上下文取得 `ownerId`，再调用上传方法。输入 ID 使用 1–128 位 ASCII 字母、数字、下划线或连字符。替换不同的本地文件时分配新 `localImageId`。若客户端放弃已预留的图片，调用 `cancelImages` 释放草稿名额。已封存且未绑定的图片可在同账号、同草稿复用 24 小时。
- 首次发帖与拒绝或审核暂不可用后的重提，先在写帖事务调用 `bindPostImages`，再按原序写入图片 ID 和 `expectedRevision + 1`。将帖子变更、审核任务及业务幂等回执一起提交。更新时可保留仍绑定当版的图片。
- 帖子删除或下架递增版本时，先在同一事务调用 `removePostImages`，再写入新状态和版本。持有证据留存的净化图随帖子版本更新。举报留存结束后调用 `releaseRemovedPostImages` 回收。该入口也处理保留原版本号的移除操作。调度端需再次处理此前因留存而跳过的帖子。`hasEvidenceHold` 按帖子和资产核验全部相关举报，包括复用该资产的历史版本。转入物理删除后不再创建该资产的留存引用。

## 对象存储及处理

- `bucket` 指向同地域独立私有桶。配置 staging 前缀 2 天生命周期，关闭公开 ACL 和 CDN。`signPost` 将桶、准确 `key`、`Content-Type`、`success_action_status=204` 和 `content-length-range=1..20_000_000` 都写入签名约束。表单通常有效五分钟，临近 15 分钟预留租约结束时以租约为上限。使用最小权限临时凭证，签名和凭证有效期均不得扩大策略权限。客户端 multipart 文件字段为 `file`，其余字段用业务返回值原样提交。上传资料仅包含客户端直接写入所需的 staging 键。
- `head` 用 `null` 表示对象缺失，返回精确字节数和强 ETag。适配器将 `sourceETag` 原样用于 `x-cos-copy-source-If-Match`，前置条件失败返回 `source-changed`。连续或并发重试只能写已登记的独占目标键。封存成功要求目标对象的字节数与预留一致。
- `objectLeaseMs` 须覆盖一次工作者执行的上限。写入和删除适配器把业务截止时刻转换为操作时限，确保封存或派生写入不会跨过登记的清理安全窗口。为 `uploadSafetyMs` 配置上传请求从许可截止到最晚落盘的上界及需要的时钟偏差。对象键采用服务端随机数且永不复用。默认随机数使用 32 字节安全熵，`randomId` 可注入以测试重放和竞争。
- 使用 `beginDerivation` 获取当前帖子版本的原件及已经登记的净化目标。工作者在事务之外处理、写入并核验字节，随后用当次租约 ID 调用 `commitDerivation` 提交两种变体的净化 MIME、大小和 SHA-256。原件随净化提交进入清理；超过租约、重复、替换版本和已移除帖子的结果不能推进。审核和帖子公开仍由社区侧按规格推进。
- 定时清理运行 `cleanupMedia`。清理领取先复核登记和期限，删除期间持有租约，只有对应租约的成功结果才能完成记录。对象已缺失视为删除成功。多次失败会暂停自动领取，运维处理后可以 `resumeObjectCleanup` 恢复。对象清单巡检用 `observeUnregisteredObject` 登记三个媒体前缀下的陌生对象，至少保留 24 小时后再清理。已登记对象由其业务状态和租约决定何时清理。

## 读图入口

- `issueImageGrant` 接收 `imageGrant` 输入和可信的业务会话记录键。会话键可使用现有会话摘要，避免另存原始会话令牌。签发和下载都核对当前帖子、图片绑定及访问范围。维护范围额外核对当前角色和仍可访问的举报目标。举报证据可在已移除帖子的当前版本保留。
- `downloadBaseUrl` 指向业务 HTTPS 代理的 `/v1/community/image`。客户端请求 `/v1/community/image/{imageId}/{variant}`，使用 `Authorization: Bearer <token>`。每次请求都调用 `authorizeImageRead`。返回 `200` 时代理用内部 `objectKey` 读取净化对象并按 `mime` 返回字节。已失效或不可见用 `404`，暂时故障用 `503`。代理所有响应设置 `Cache-Control: private, no-store`。网关和业务日志须排除授权头、签名字段和私有键。单次签发可在 90 秒内分别下载凭证允许的图片。会话、可见状态或版本变化可即时使后续请求失败。
- 业务适配器将 `MediaError` 映射到共享错误码和字段提示，其他异常映射到可重试的 `UNAVAILABLE`。部署所需角色权限、净化处理、HTTP 代理、微信审核回调和真实环境验收按交付文档接入。

本地运行 `node --test tests/community-media-server/*.test.ts`。测试使用内存事务、对象替身和可控时钟。
