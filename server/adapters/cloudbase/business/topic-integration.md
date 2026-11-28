# 社区话题 CloudBase 接入

[社区话题领域接入](../../../modules/community-topics/README.md)定义读写语义。本文件供部署公开读取和后续接入话题写事务时使用。

## V1 读取

共用业务处理器验证微信上下文并成功执行 `parseRequest` 后，在未知操作判定前分派。业务入口负责生成 V1 元数据。

```ts
if (topics && isTopicRequest(decoded.request)) {
  const result = await handleTopicRequest(decoded.request, context, identity, topics)
  return { ...result, requestId, serverTimeMs }
}
```

业务工厂用 `createCloudbaseTopicService({ getDatabase: getCommunityDatabase, now, cursorSigningKey: topicCursorKey })` 初始化服务。数据库视图包含 `TopicCloudbaseDatabase & CommunityCloudbaseDatabase`，沿用共用的 `database({ throwOnNotFound: false })`。话题游标从现有密钥按用途、AppID 和环境派生，聚合页再绑定话题、访问账号或游客身份，以及首屏时间。搜索允许游客，聚合页只从已验证会话取 `CommunityActor`。话题聚合点读父帖，复核发布状态、关联和公开时间。零帖话题保留直达空页，并从搜索结果隐藏。

当前话题装配向聚合投影提供空图片集合，直到能按已公开的当前版本核验派生对象。现有文字入口继续接受空的 `topics` 和 `imageIds`。后续发帖路由从 `mapTopicCommunityError(error)` 转发带 `index` 的话题问题。社区列表可用领域的 `summarizeTopicPost`，详情通过 `publicTopicReferences` 读取已核验的公开主帖。

## 后续与社区写操作共用事务

启用话题写入和媒体公开前，扩展共用 SDK 事务类型，使其同时提供 `CommunityCloudbaseCollections`、`TopicCloudbaseCollections` 及对应的媒体或举报集合。通过现有 `runCloudbaseTransaction` 从同一原始 SDK 事务装配每个端口。作者删除沿用 `cloudbaseCommunityTransactionWithModeration` 的案件联动，维护下架可从 `moderation.stageRelatedEffects` 接入。每次重试从新的 SDK 事务对象创建端口。下例展示社区与话题端口的共同事务。

```ts
return runCloudbaseTransaction(getDatabase(), async (transaction) => {
  const { community, topics } = cloudbaseCommunityTopicTransactions(transaction)
  return stagePostChange({ community, topics, transaction })
})
```

`stagePostChange` 代表调用方已有的状态转换。所有回执、目标、版本、资产和权限复核沿用各自写入流程。操作完成后由同一个 SDK 事务提交。

- **纯文字发帖**按现有回执规则识别重放。事务外用 `parseTopicSelections`、`prepareTopicSubmission` 生成与帖子、作者及版本绑定的批准。话题名称复用微信文本审核 V2 的论坛场景 3，可调用 `reviewText(openId, { kind: 'postTitle', text: name })`。事务内重读回执及目标，验证允许公开后用 `attachPublicTopics(topics, nextPublishedPost, approval)` 取得有序引用，与主帖和回执一起保存。
- **带图提交和媒体公开**在提交待审核版本的事务中调用 `confirmTopicSubmission(topics, pendingVersion, approval)`。将批准作为该版本的私有数据与待审核主帖、资产绑定和回执一同保存。最后一张图审核通过时，在新事务中重读待审核主帖、该版本的私有批准和所有资产绑定及审核结果。状态和版本符合条件后调用 `attachPublicTopics`，与主帖公开状态及媒体写操作一同提交。外部审核与对象 IO 放在事务外。
- **已公开版本替换**在事务内重读原公开版本，通过作者及版本校验后调用 `replacePublicTopics(topics, previous, nextPublishedPost, approval)`，与更新后的主帖一起保存返回的引用。
- **作者删除**在原作者删除流程中重读回执、检查所有者及版本，在写入删除状态前将原记录传给 `removePublicTopics(topics, previous)`，同事务保存回执和清理任务。
- **维护下架**在维护流程验证权限并重读目标、版本及举报处理状态后，对主帖调用 `removePublicTopics(topics, previous)`，同事务提交下架、举报处理结果、回执和清理任务。下架回复沿用原回复流程。

确定键点读覆盖缺失文档，首次写入用唯一主键插入。SDK 冲突由共用执行器有限次重跑整个回调。已知话题的名称和计数都在重试后的视图中重新核验。提交结果不明确时沿用原 `mutation` 重发并读取回执。

## 集合、索引与验证

- `topics` 使用 `_id = topicIdFor(normalizedName)`，`normalizedName` 唯一，复合索引为 `(discoverable ASC, normalizedName ASC, _id ASC)`。
- `topic_links` 使用 `_id = topicLinkIdFor(topicId, postId)`。聚合页使用 `(topicId ASC, publishedAtMs DESC, postId DESC)`，近期使用 `(publishedAtMs DESC, topicId ASC, postId ASC)`。
- `posts` 沿用主键和社区点读器。

两个话题集合配置客户端规则 `{ "read": false, "write": false }`，事件函数在本阶段仅需读取权限。组合索引的字符串排序需与 UTF-8 字节序一致。前缀查询使用字面区间，包含查询按索引分批做字面判断，每个名称探测最多读取 400 个候选。关联查询多取一条判断后续页，领域最多核查 400 条近期关联或每个聚合页请求数量的五倍。计数和父帖以主键分批读取，要求看见此前已提交的删除或下架。

在本地运行 `node --test tests/cloud-topics/*.test.ts tests/community-topic-server/*.test.ts`。SDK 替身覆盖索引排序、查询预算及后续写事务的缺失键冲突、并发首发和回滚。用 [解包冒烟命令](../README.md#举报与下架-v1) 复查搜索优先顺序、零帖直达、跨分类分页、游标绑定及陈旧关联过滤。实际索引计划、排序规则、客户端拒绝和跨实例读取由协调方在目标环境用预置数据验证。话题计数的实时写入和媒体权限随完整发布事务验收。
