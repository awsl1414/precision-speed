# 排行 CloudBase 接入

排行在共用 V1 事件入口提供 `ranking.list`、`ranking.compare`、`ranking.status`、`ranking.publish` 和 `ranking.withdraw`。数据形状继续使用 [排行领域 DTO](../../../modules/ranking/model.ts)，与排行客户端的请求和响应一致。

## 合并到业务入口

1. 在 `business/index.ts` 的 `BusinessHandlerOptions` 增加可选的 `rankingForRequest?: () => RankingService`。为可分派排行的处理器把 `CloudResponseV1<RankingRouteData>` 加入泛型落空时的返回值联合，并为纯身份重载约束 `rankingForRequest?: undefined`。如需给排行调用提供按操作推断，可沿用 `RankingService` 各方法的返回 DTO。
2. 在同一入口的可信微信上下文核验和 `parseRequest` 成功之后、未知操作判定之前，加入下列分支。SDK、配置和存储抛错沿用外层 `catch`，统一得到脱敏、可重试的 `UNAVAILABLE`。业务请求号仍由入口生成。

   ```ts
   if (isRankingRequest(decoded.request)) {
     const result = await handleRankingRequest(decoded.request, context, rankingForRequest?.())
     return { ...result, requestId, serverTimeMs }
   }
   ```

3. 在 `business/cloudbase.ts` 将正常 SDK 数据库类型扩展为 `CloudbaseDatabase & CommunityCloudbaseDatabase & RankingCloudbaseDatabase`，排行通过已有的延迟 `getDatabase()` 使用同一个 `database({ throwOnNotFound: false })`。将现有 `createIdentityService` 结果保存为 `identity`，并在工厂中记忆排行服务。保持纯身份环境可以省略排行配置，让非法的排行配置只在排行请求内归一化为 `UNAVAILABLE`。

   ```ts
   let ranking: RankingService | undefined
   const rankingForRequest = environment.SCORE_CATALOG_REVISION === undefined
     ? undefined
     : () => ranking ??= createCloudbaseRankingService({
         scope: { appId, environmentId },
         getDatabase: getRankingDatabase,
         runTransaction: work => runCloudbaseTransaction(getRankingDatabase(), work),
         identity,
         identityHashKey,
         environment,
         now,
       })
   ```

   `getRankingDatabase` 返回该 SDK 对象的排行视图 `RankingCloudbaseDatabase`。它与社区共用事务执行器的完整回调冲突重试策略，排行存储只实现事务内的确定键读写。未知提交结果按原 V1 `mutation` 重发，由回执返回当前状态。运行入口若已有含社区的响应类型，同步拓宽其响应联合即可。

4. 未来启用社区成绩附件时，在帖子版本写入的同一 SDK 事务调用 `cloudbaseScoreClaimTransaction(transaction)`，与 `validateScoreReport`、`prepareScoreClaim` 一起复用发布版本和 `score_claims`。重复报告保留第一次接受时间，附件可在独立于排行的生命周期内使用。

## 发布登记和配置

用 `selectRankingRelease(revision)` 从受版本控制的登记同时取得测速 `transportManifest` 和云端排行 `catalog`。小程序发布装配构建时选择其 `transportManifest`，同次云端发布设置相同的 `SCORE_CATALOG_REVISION`。当前登记只有 `precision-speed-empty-v1`，可验证路由和空榜，成绩接收未开放。

新版本结合 [测速节点签收](../../../../openspec/changes/add-network-speed-test/transport-decision.md#核心接口与可用替身) 提供正式登记。现有测速清单验证域名许可、协议、档位字节边界及 iOS 和 Android 证据。每个通过的档位须有该次签收对应的上传、下载数值上限。历史已签收档位退役时，把原 ID、名称、档位和上限移入 `retiredCombinations`，使旧记录可以显示、查询状态、撤回和按历史版本复算。部署环境只能从包内已登记的修订选取版本。验收替身放在测试目录，`kind: 'fixture'` 的登记会被拒绝。签收证据的审阅发生在登记入库之前。

| 参数                                                              | 用途                                                                                                                                       |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `PRECISION_WX_APPID`、`CLOUDBASE_ENV`、`ALLOW_WX_DEVTOOLS`        | 共用入口核验调用方和环境。每个业务数据库数据分区仅服务一个 AppID。                                                                         |
| `SCORE_CATALOG_REVISION`                                          | 小程序和业务环境共同选用的发布登记版本。                                                                                                   |
| `CURSOR_SIGNING_KEY`                                              | 服务端注入 32 个随机字节的无填充 base64url。轮换时已签发游标从首屏恢复。                                                                   |
| `IDENTITY_HASH_KEY`                                               | 沿用身份密钥。以独立用途摘要生成可信 OpenID 的比较限频键。限频记录保存键、计数和清理时间。缺失 OpenID 的可信微信调用共享该环境的游客额度。 |
| `RANKING_PUBLICATION_LIMIT`、`RANKING_PUBLICATION_WINDOW_SECONDS` | 每账号每固定时段可转入公开状态的次数，含重发公开。配置正整数，时段最长 86400 秒。配额和发布原子提交。                                      |
| `RANKING_COMPARISON_LIMIT`、`RANKING_COMPARISON_WINDOW_SECONDS`   | 每可信微信调用者每固定时段的有效比较次数。配置正整数，时段最长 86400 秒。计数包含已开始但聚合失败的查询。                                  |
| `RANKING_MAX_SAMPLES`                                             | 单次聚合允许的匹配样本数。整型，至少 1。达到预算上限后再发现一条即返回 `UNAVAILABLE`。按隔离环境的索引和配额验证结果设定。                 |

## 集合与索引

每个集合应用客户端规则 `{"read":false,"write":false}`。下表未标方向的字段采用升序。数据格式、投影、窗口和保留期限见 [成绩接入及排行计算](../../../../openspec/changes/add-mini-program-experience/cloud-delivery.md#成绩接入及排行计算)。

| 集合                | 主键与复合索引                                                                                                                                                                                      |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `score_claims`      | 同排行与附件的 `scoreKey`。保留已接受轮次的所有者、摘要和首次接受时钟。                                                                                                                             |
| `rank_records`      | `recordId = scoreKey`。索引 `(state, finishedAtMs DESC, publishedAtMs DESC, _id DESC)`、`(expiresAtMs, _id)`。撤回时整文档替换为最小状态。到期即时从读结果移出，后续清理保留状态和版本。            |
| `rank_clocks`       | 由应用、环境、节点和口径派生。变更时在同一事务更新版本；比较每次直接读最新已提交的版本。                                                                                                            |
| `rank_intervals`    | 由 `scoreKey` 和 `fromRevision` 派生。索引 `(nodeId, methodId, finishedAtMs, fromRevision, toRevision)`、`(purgeAtMs, _id)`。速率与记录中的速率及延迟使用 EJSON Double。样本在原截止后再保留 7 天。 |
| `mutation_receipts` | 复用社区回执集合及 `(purgeAtMs, _id)` 索引。排行键有独立的哈希用途，并保存结果记录 ID 和摘要 30 天。                                                                                                |
| `rank_rate_limits`  | 由应用、环境、操作类型、调用者、窗口宽度和时段起点派生。索引 `(purgeAtMs, _id)`。时段结束后额外留一段同等长度供清理延迟。                                                                           |

本地运行 `node --test tests/cloud-ranking/*.test.ts tests/ranking/*.test.ts`。锁定 SDK 的查询与聚合序列化已用本地替身核对。等获得云端验收授权后，在隔离环境验证复合索引计划、事务冲突与跨实例读、EJSON Double 的落库和读取、7 天容量以及保留清理。聚合在同一管道产出三个数量，匹配样本预算之外的查询超时依赖 SDK 与平台限制。 [事务](https://docs.cloudbase.net/database/transaction) · [索引](https://docs.cloudbase.net/database/data-index) · [聚合](https://docs.cloudbase.net/api-reference/server/node-sdk/database/aggregate)
