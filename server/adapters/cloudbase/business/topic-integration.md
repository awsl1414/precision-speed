# 社区话题 CloudBase 接入

[社区话题领域接入](../../../modules/community-topics/README.md)定义读写语义。本文件供公开话题读取、纯文字写入和后续带图公开接入使用。

## V1 读取

共用业务处理器验证微信上下文并成功执行 `parseRequest` 后，在未知操作判定前分派。业务入口负责生成 V1 元数据。

```ts
if (topics && isTopicRequest(decoded.request)) {
  const result = await handleTopicRequest(decoded.request, context, identity, topics)
  return { ...result, requestId, serverTimeMs }
}
```

业务工厂用 `createCloudbaseTopicService({ getDatabase: getCommunityDatabase, now, cursorSigningKey: topicCursorKey })` 初始化服务。数据库视图包含 `TopicCloudbaseDatabase & CommunityCloudbaseDatabase`，沿用共用的 `database({ throwOnNotFound: false })`。话题游标从现有密钥按用途、AppID 和环境派生，聚合页再绑定话题、访问账号或游客身份，以及首屏时间。搜索允许游客，聚合页只从已验证会话取 `CommunityActor`。话题聚合点读父帖，复核发布状态、关联和公开时间。零帖话题保留直达空页，并从搜索结果隐藏。

话题聚合投影提供空图片集合，待媒体入口能按当前公开版本核验派生对象后接入。纯文字入口接受省略或传空的 `topics`，继续要求 `imageIds: []`。发帖路由从 `mapTopicCommunityError(error)` 转发带 `index` 的话题问题。社区列表和话题聚合共用 `summarizeTopicPost`，社区详情通过 `publicTopicReferences` 返回当前公开主帖的完整话题。

## 共用写事务

纯文字发布与作者删除从同一个 SDK 事务句柄装配 `cloudbaseCommunityTransactionWithModeration` 和 `cloudbaseTopicTransaction`。维护下架在 `stageRelatedEffects` 中接收已核对的下架前版本并移除话题关联。每次重试从新的 SDK 事务对象创建端口。后续媒体接入可扩展同一事务的集合类型并复用这些端口。

```ts
return runCloudbaseTransaction(getDatabase(), async (transaction) => {
  const { community, topics } = cloudbaseCommunityTopicTransactions(transaction)
  return stagePostChange({ community, topics, transaction })
})
```

`stagePostChange` 代表调用方已有的状态转换。所有回执、目标、版本、资产和权限复核沿用各自写入流程。操作完成后由同一个 SDK 事务提交。

- **纯文字发帖**按现有回执规则识别重放。事务外用 `parseTopicSelections`、`prepareTopicSubmission` 生成与帖子、作者及版本绑定的批准。话题名称复用微信文本审核 V2 的论坛场景 3，可调用 `reviewText(openId, { kind: 'postTitle', text: name })`。事务内重读回执及目标，验证允许公开后用 `attachPublicTopics(topics, nextPublishedPost, approval)` 取得有序引用，与主帖和回执一起保存。
- **审核失败和历史回执**沿用私有的 `rejected` 和 `reviewUnavailable` 版本。失败版本按去重顺序保存候选项，公开列表和计数都只包含审核通过的版本。提交响应把话题问题位置映射回本次请求。幂等摘要包含去重后的有序话题及候选显示名。空话题沿用部署前的摘要和读出形状。
- **带图提交和媒体公开**在提交待审核版本的事务中调用 `confirmTopicSubmission(topics, pendingVersion, approval)`。将批准作为该版本的私有数据与待审核主帖、资产绑定和回执一同保存。最后一张图审核通过时，在新事务中重读待审核主帖、该版本的私有批准和所有资产绑定及审核结果。状态和版本符合条件后调用 `attachPublicTopics`，与主帖公开状态及媒体写操作一同提交。外部审核与对象 IO 放在事务外。
- **已公开版本替换**在事务内重读原公开版本，通过作者及版本校验后调用 `replacePublicTopics(topics, previous, nextPublishedPost, approval)`，与更新后的主帖一起保存返回的引用。
- **作者删除**在原作者删除流程中重读回执、检查所有者及版本，在写入删除状态前将原记录传给 `removePublicTopics(topics, previous)`，同事务保存回执和清理任务。
- **维护下架**在维护流程验证权限并重读目标、版本及举报处理状态后，对主帖调用 `removePublicTopics(topics, previous)`，同事务提交下架、举报处理结果、回执和清理任务。下架回复沿用原回复流程。

确定键点读覆盖缺失文档，首次写入用唯一主键插入。SDK 冲突由共用执行器有限次重跑整个回调。已知话题的名称和计数都在重试后的视图中重新核验。提交结果不明确时沿用原 `mutation` 重发并读取回执。

## 集合、索引与验证

- `topics` 使用 `_id = topicIdFor(normalizedName)`，`normalizedName` 唯一，复合索引为 `(discoverable ASC, normalizedName ASC, _id ASC)`。
- `topic_links` 使用 `_id = topicLinkIdFor(topicId, postId)`。聚合页使用 `(topicId ASC, publishedAtMs DESC, postId DESC)`，近期使用 `(publishedAtMs DESC, topicId ASC, postId ASC)`。
- `posts` 沿用主键和社区点读器。

两个话题集合配置客户端规则 `{ "read": false, "write": false }`。纯文字发布、删除和下架要求业务事件函数拥有话题集合读写权限。组合索引的字符串排序需与 UTF-8 字节序一致。前缀查询使用字面区间，包含查询按索引分批做字面判断，每个名称探测最多读取 400 个候选。关联查询多取一条判断后续页，领域最多核查 400 条近期关联或每个聚合页请求数量的五倍。计数和父帖以主键分批读取，要求看见此前已提交的删除或下架。

在本地运行 `node --test tests/cloud-topics/*.test.ts tests/community-topic-server/*.test.ts tests/cloud-community-route/*.test.ts`。SDK 替身覆盖查询预算、写事务的缺失键冲突、并发首发和回滚。[解包冒烟命令](../README.md#举报与下架-v1) 覆盖纯文字审核和公开、提交结果丢失后的回执重放、删除和下架后的计数，以及查询排序与陈旧关联过滤。实际索引计划、排序规则、客户端集合拒绝、跨实例提交可见性与事务隔离留在目标环境验收。仍只接受空话题响应的已安装小程序需要发布兼容读取版本，才能读取包含新话题帖的列表及详情。
