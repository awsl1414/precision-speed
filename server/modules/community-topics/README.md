# 社区话题领域接入

行为和载荷依据 [自定义话题规格](../../../openspec/changes/add-community-hashtags/specs/community-hashtags/spec.md) 和 [云端 V1 契约](../../../openspec/changes/add-mini-program-experience/cloud-delivery.md)。

## 路由和公开投影

- 在业务处理器中将 `community.topicSearch` 和 `community.topicPosts` 接到 `createCommunityTopicService({ store, now, cursorSigningKey })`。请求字段和返回值见 [topics.ts](../../../shared/cloud/topics.ts)。两者允许游客。聚合页传入解析过的可选 `CommunityActor`，用于 `mine` 和游标绑定。每个环境注入至少 32 字节的服务端密钥。同一环境的读实例共用签名密钥。
- 路由按 V1 映射 `CommunityError`，保留问题项的 `index`。接入 `query`、`topicId`、`topics` 字段及话题问题原因 `invalid`、`required`、`characters`、`length`、`rejected`、`unavailable`。存储超时或查询预算耗尽使用可重试的 `UNAVAILABLE`。
- 聚合项与社区列表共用 `summarizeTopicPost`。每个公开话题引用为 `{topicId,name}`，前两项保持关联顺序，`moreTopics` 为剩余数量，无剩余沿用 `false`。详情可通过 `publicTopicReferences` 投影已核验公开主帖的全量关联。旧帖子缺少 `topics` 或 `imageIds` 时按空数组处理。
- 已知话题按 ID 直接读取。最后一篇公开帖移除后，地址仍返回原名、计数 `0` 和空列表，发帖入口可用此 ID 预填。搜索只有公开计数大于零的话题才有结果和 `exactTopicId`。

## 发帖和审核

1. 使用 `parseTopicSelections(input.topics)` 校验 `{topicId}` 或 `{name}`，最多五项。该步骤复用固定 Unicode 18.0 校验，以确定键去重并保留第一项的位置。幂等摘要覆盖去重后的有序载荷和候选显示名，`index` 用于回填失败位置。
2. 根据已认证作者和请求推导目标 `{postId,ownerId,revision}`，在事务外调用 `prepareTopicSubmission(dependencies, actor, target, selections)`。把 `reviewTopicName` 接到微信文本审核 V2 的论坛场景 3。已有话题包括零帖话题，可沿用记录上的显示名。新候选仅审核将实际用于首次公开的规范化显示名。处理请求重放时先沿用社区回执规则，避免重复发起外部审核。
3. 在帖子事务内重读回执和父帖，检查作者、提交版本及状态允许本次转换。纯文字公开调用 `attachPublicTopics(tx, nextPublishedPost, approval)`，并把返回的有序引用写到主帖 `topics`。带图提交调用 `confirmTopicSubmission(tx, pendingPost, approval)` 验证依赖，将批准内容作为该版本的私有数据持久化。该步骤只读取话题文档。
4. 最后一张图通过后在同一数据库事务重读当前待审核版本、资产绑定和审核结果，从该版本读取批准内容。确认状态允许公开后调用 `attachPublicTopics`，再提交主帖及公开关联。被拒、失效或旧版本的回调遵循图片审核状态机。审核与对象 IO 位于事务外。
5. 同一公开帖变更话题时，在事务内重读原公开版本，调用 `replacePublicTopics(tx, previous, nextPublishedPost, approval)` 后写回有序引用。作者删除或维护下架时，将同一事务重读的原主帖传给 `removePublicTopics(tx, previous)`，再写新状态、回执和对应清理任务。各协作者通过确定键判断关联是否已经存在，重复应用只计一次。

`TopicApproval` 绑定目标帖子、作者、版本和实际提交的话题内容，随服务端状态保存。客户端只收发 V1 载荷。准备时仅因已存在而省略审核的名称，事务内须仍能读到同一身份和显示名，否则返回 `CONFLICT`。已经审核的新候选可接受同键的并发首发结果。事务读取话题键时必须覆盖缺失文档，并在提交时检测点读和写入冲突。适配器有限次重跑整个回调，每次以提交时重读的状态判定。由调用方将 `TopicTransaction` 和主帖、版本、回执及对应媒体与维护写操作绑定到同一底层事务。

## 集合与索引

| 集合          | 主键与数据                                                                                                                                                                                                    | 索引                                                                                  |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `topics`      | `_id = topicIdFor(normalizedName)`。领域记录含 `topicId`、`normalizedName`、首次公开的 `name`、`publicPostCount`、`discoverable`。计数包含当前所有公开关联，`discoverable` 等于计数大于零。零帖记录永久保留。 | `normalizedName` 唯一，`(discoverable, normalizedName, _id)`                          |
| `topic_links` | `_id = topicLinkIdFor(topicId, postId)`。存 `topicId`、`postId`、`publishedAtMs`。每对话题和帖子保存一条公开关联。                                                                                            | `(topicId, publishedAtMs DESC, postId DESC)`，`(publishedAtMs DESC, topicId, postId)` |
| `posts`       | 沿用现有主键。公开状态的 `topics` 为有序引用，待审核的批准内容由帖子当版私有字段保存。                                                                                                                        | 沿用现有帖子索引                                                                      |

集合禁止小程序直读直写。用于已知 ID、计数和父帖复核的点读与批量读取须看到最新已提交数据，包括之前已成功返回的删帖或下架。批量读取按数据库限制分批，缺失键可省略。

## 查询端口

- `probeTopicNames` 按 `discoverable=true` 和 `normalizedName, _id` 升序返回字面匹配的 ID。以 UTF-8 字节序比较规范化名称，使用与该排序一致的数据库排序规则。精确键由领域点读。前缀探测排除精确命中，包含探测排除所有前缀命中。若使用正则，按字面转义比较键，禁止数据库大小写折叠。包含可沿 `discoverable, normalizedName, _id` 分批扫描后做字面包含判断。每次探测最多核查 400 条候选，至多返回剩余页容量五倍的匹配项。若已确认仍有匹配项，置 `hasMore`。遇到预算上限且无法给出确定的探测结果，返回 `budgetExceeded`。
- `scanRecentTopicLinks` 按 `publishedAtMs DESC, topicId ASC, postId ASC` 读取 `publishedAtMs <= asOfMs` 的候选，严格跳过 `after`。领域核查父帖、同一公开时间与关联，按话题去重并读取最新计数。最多扫描 400 条。额度内可以确定目标数量或已经扫完时返回，否则报可重试错误。
- `scanTopicLinks` 过滤对应话题及 `publishedAtMs <= asOfMs`，以 `publishedAtMs DESC, postId DESC` 严格跳过 `after`。两个扫描端口在 `limit` 之外还有候选时，返回完整的限额页和 `hasMore: true`。聚合每页最多扫描请求大小的五倍，重新检查父帖公开状态、时间与关联。后续页沿用首屏时点和最后已消费的候选，可以越过连续不可见候选。

运行 `node --test tests/community-topic-server/*.test.ts`。夹具通过事务冲突重试验证同名归并、回滚及计数。CloudBase 接入后使用同一组场景验证集合读权限、事务缺失键冲突、跨实例可见性、索引顺序和查询预算。
