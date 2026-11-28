# 作者帖子查询接入与验收

三个只读操作使用已有 V1 事件云函数。输入和返回类型见 [作者查询 DTO](../../../../shared/cloud/community-author.ts)，行为依据 [云端 V1 契约](../../../../openspec/changes/add-mini-program-experience/cloud-delivery.md#v1-请求和响应) 和 [社区配图规格](../../../../openspec/changes/add-community-post-images/specs/community-post-images/spec.md)。

## 共用业务入口

1. `business/index.ts` 的 `BusinessHandlerOptions` 提供 `communityAuthor?: CommunityAuthorPort`，业务处理器类型包含 [作者查询 DTO](../../../../shared/cloud/community-author.ts) 的请求、响应和操作数据映射。纯身份重载继续返回身份响应。
2. 共用入口验证微信上下文的 AppID、环境和直达来源。`parseRequest` 成功后，在处理未知操作前分派以下分支。诊断请求号、服务器时间以及未识别的异常沿用共用入口。`handleCommunityAuthorRequest` 使用现有 `IdentityPort.authenticate` 绑定会话和本次微信身份，所有作者查询都要求有效凭证。

   ```ts
   if (communityAuthor && isCommunityAuthorRequest(decoded.request)) {
     const result = await handleCommunityAuthorRequest(decoded.request, context, identity, communityAuthor)
     return { ...result, requestId, serverTimeMs }
   }
   ```

3. `business/cloudbase.ts` 为 `createBusinessHandler` 装配作者查询服务，复用延迟 `getCommunityDatabase`、时钟和同一环境的签名密钥。作者查询只使用 SDK 的点读及索引查询。每个实例使用一致的签名密钥，游标同时绑定 AppID、环境、账号和操作，首屏后 30 分钟到期。

   ```ts
   const communityAuthor = createCloudbaseCommunityAuthorService({
     getDatabase: getCommunityDatabase,
     scope,
     cursorSigningKey,
     now,
     verifyPublishedContent,
   })
   ```

4. 启用富媒体发布时，通过 `createCloudbaseBusinessHandler` 的选项传入 `verifyPublishedContent`。依赖收到当前 `{postId,ownerId,revision,imageIds,topicIds,hasAttachment}`。用同一已公开版本核验图片的作者、绑定、通过审核及可读派生对象，核验话题的公开关联，并在持久化字段是此帖当版已确认的分享快照时返回 `attachment: true`。返回允许呈现的 ID 和附件标识即可。领域从主帖有序内容中挑选，并在核验返回后点读父帖确认版本及状态。当前 ZIP 未注入该依赖，已发布详情只显示文本及状态，列表显示零图。作者私有详情使用帖子当版的内容，图片只返回资产 ID。媒体入口启用后由 `community.imageGrant` 实时核验本人访问资格。
5. 配图提交、审核处理与成绩接入沿用 `posts` 当版字段。`imageIds` 存有序资产 ID，`topics` 存有序选择或引用，公开时存最终的 `{topicId,name}`。私有话题审核的内部证据可单独保存。`reviewFailure.issues` 保留 `field,index?,reason`，配图使用 `imageIds`、话题使用 `topics`，序号从 0 开始。`attachment` 保存发帖时已验证的服务端分享快照，含 `source: 'userShared'`、登记的 `nodeLabel` 和预览列明的读数，可在同一快照保留内部节点及口径字段。作者查询只投影分享字段。已下架仍保留 `title`、`revision`、`submittedAtMs` 与归属用于作者识别。

## 提交换页与恢复

- 首次提交及修订都保留原 `draftId`。文字写入和 `draftStatus` 使用同一个 `communityDraftPostId(userId, draftId)`。在首次提交、修订或重试的传输结果未知时，先查 `draftStatus`。已出现目标版本即进入相应状态。若还没有帖子，或修订仍处于请求所带的 `expectedRevision`，在原请求的有效窗口内沿用原载荷和 `mutation` 重传。
- 已确认 `rejected` 或 `reviewUnavailable` 后，用户可再次确认修改或重试，提交原 `draftId`、查询所得的 `postId` 与最新 `expectedRevision`，并重新生成本次确认的请求号。下架只显示列表识别字段和状态。删除后详情返回 `NOT_FOUND`，草稿状态为 `{post:null}`，列表跳过该项。
- 分页首屏固定 `asOfMs`，使用 `(submittedAtMs DESC, _id DESC)`。批次只读取候选 ID 和排序时间。域层点读确认归属、当前可见性和排序时间后才返回一项。继续读时从最后消费的排序键往后，用同一时点锚定窗口。空页携带 `nextCursor` 时还能继续读取。

## 部署索引和验收

1. 在待验收环境的 `posts` 集合创建普通复合索引 `(ownerId ASC, submittedAtMs DESC, _id DESC)`。保留内置主键及已有公开查询索引。确认小程序数据库安全规则为 `{ "read": false, "write": false }`，事件函数身份有服务端查询权限。 [CloudBase 索引管理](https://docs.cloudbase.net/database/data-index) · [数据库安全规则](https://docs.cloudbase.net/database/security-rules)
2. 通过真实业务云函数调用两页作者列表，用相同 `submittedAtMs` 的帖子核对 `_id` 倒序。加入另一账号的帖子、已删除的候选和两页之间的重新提交。核对索引命中、字段投影以及次页沿用首屏 `asOfMs`。以 50 项请求和超过 100 个候选验证 SDK 分批及跨批严格续读。验证换号、轮换密钥及 30 分钟到期时返回 `CURSOR_INVALID`。
3. 使用两个微信账号验证同一会话在当前账号有效，移到另一个账号或撤销、过期后返回 `AUTH_REQUIRED`。以另一个账号访问本人帖 ID 得 `NOT_FOUND`，同一草稿键返回各自的状态。用小程序 SDK 验证对 `posts` 直接读写均被拒绝。
4. 文字发帖模拟请求发出后丢失响应，先查草稿再用原请求号重传，核对单一帖子和版本。用驳回、服务暂不可用、同帖成功修订、下架及删除覆盖各状态，并以另一函数实例验证已提交状态即时可见。启用富媒体时，核对图片顺序和问题索引、公开授权及撤销、私有话题和成绩分享快照的字段边界。

本地替身运行 `node --test tests/community-author/*.test.ts tests/cloud-community-route/*.test.ts`。使用 [解包冒烟命令](../README.md#举报与下架-v1) 复查真实 CommonJS 入口的五条读取路由。部署验证在已授权的 CloudBase V1 环境执行。
