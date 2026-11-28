# 排行领域接入

以 [成绩接入及排行计算](../../../openspec/changes/add-mini-program-experience/cloud-delivery.md#成绩接入及排行计算) 和 [排行规格](../../../openspec/changes/add-mini-program-experience/specs/speed-test-ranking/spec.md) 为准。

## 业务入口

从 `index.ts` 导入 `createRankingService(options)`。每个实例绑定一个 AppID、环境及相应数据分区。传入已核对来源的 `TrustedIdentityContext`、对应的 `IdentityPort.authenticate`、`RankingStore`、时钟、比较限频函数及至少 32 字节的服务端游标签名密钥。用 `createScoreCatalog({ revision, combinations, deviceModels })` 装配已签收的登记，其中 `revision` 对应 `SCORE_CATALOG_REVISION`。保留历史组合的登记及节点名，退役组合将 `acceptsReports` 设为 `false`。由部署侧提供真实登记，测试节点仅在 `tests/ranking`。

| V1 操作            | 服务签名                                            | 返回数据          |
| ------------------ | --------------------------------------------------- | ----------------- |
| `ranking.list`     | `list(context, input, sessionToken?)`               | `RankListData`    |
| `ranking.compare`  | `compare(context, input)`                           | `RankCompareData` |
| `ranking.status`   | `status(context, input, sessionToken?)`             | `RankStatusData`  |
| `ranking.publish`  | `publish(context, input, mutation, sessionToken?)`  | `RankStatusData`  |
| `ranking.withdraw` | `withdraw(context, input, mutation, sessionToken?)` | `RankStatusData`  |

请求的 `input` 按上述顺序为 `{cursor?, limit?, checkRecordIds?}`、`{scoreReport}`、`{roundId}`、`{scoreReport, expectedRevision}`、`{recordId, expectedRevision}`。`limit` 允许 1–50，默认 20。`checkRecordIds` 最多 100 项。首次公开使用 `expectedRevision: 0`。

服务校验 `input`，按 V1 直接传入 `request.input` 和确认时保存的 `request.mutation`。业务入口负责请求信封、可信微信上下文以及响应包装。普通结果为 `RankingResult<Data>`，把失败的 `issue` 转为 `issues` 数组。将 `RATE_LIMITED` 和适配器异常映射为可重试的业务响应，异常使用脱敏的 `UNAVAILABLE`。会话无效时列表按游客查询，若旧游标为登录态签发会返回 `CURSOR_INVALID`，此时从首屏恢复。比较限频按可信调用上下文执行，比较输入与阈值只用于当次聚合。

`validateScoreReport(input, catalog, asOfMs)` 校验设备报告、登记和时间合法性，返回规范报告、登记名称和按设备完成时刻计算的截止时间。排行入口另应用 168 小时窗口。接入和公开的来源语义为设备读数与 `userShared`。帖子可用同一校验和 `prepareScoreClaim(transaction, scope, validated, ownerId, acceptedAtMs)`，并在确认帖子版本的事务内执行必要的 `insertScoreClaim(newClaim)`。同轮同账号同摘要时 `newClaim` 为 `null`，否则冲突返回 `INVALID_SCORE`。排行与附件共用轮次登记和相同的事务并发条件。

## 数据和事务

| 端口数据                 | 存储约定                                                                                                                                                                                                                                      |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ScoreClaim`             | `score_claims` 以 `scoreKey` 寻址。使用模块导出的 `scoreKeyFor` 统一派生，存账号内部 ID、摘要和首次接受时间。                                                                                                                                 |
| `RankRecord`             | `rank_records` 以 `recordId = scoreKey` 寻址。公开状态持有 `score` 投影、`publishedAtMs` 和开放区间的 `sampleFromRevision`。适配器可把 `score` 字段平铺以使用索引。撤回和到期后保留 `recordId`、`ownerId`、`expiresAtMs`、`revision` 和状态。 |
| 样本版本                 | `rank_clocks` 以 `(nodeId, methodId)` 确定性寻址。缺失返回 `0`。每个组合独立推进。                                                                                                                                                            |
| `SampleInterval`         | `rank_intervals` 主键由 `(scoreKey, fromRevision)` 确定性派生。开放端为 `openSampleRevision`，撤回仅更新对应区间的 `toRevision`。在 `purgeAtMs` 后可清理，该时刻为成绩完成后 336 小时。                                                       |
| `RankingMutationReceipt` | `mutation_receipts` 以传入的 `receiptKey` 寻址。请求键按应用、环境、账号、操作和 `requestId` 隔离。摘要覆盖 `startedAtMs`、记录、版本及发布报告。成功回执保存 30 天。                                                                         |

`transaction` 把回调中的记录、轮次登记、版本、区间、回执和公开配额作为一个原子单元提交。使用确定键读取并在提交时检测并发修改，包括读到缺失的文档。插入方法要求键空闲，关闭区间要求现有区间仍开放。发生写冲突时有限次数重跑整个回调，每次重试重新读取业务时钟。存储异常应回滚并抛出。`reservePublication(ownerId, asOfMs)` 在同一事务绑定配额，返回 `false` 时须保持状态不变。实际转入公开状态时计一次，包括重新公开。重复确认和撤回按状态幂等处理。旧请求回执读取该记录的当前状态。请求号在 `asOfMs - 7 天 < startedAtMs <= asOfMs + 5 分钟` 内有效。

超时后通过 `ranking.status` 确认状态，到期由查询时钟即时判定。清理任务可把记录压缩为 `ended`，保留身份和版本，并在事务中核对截止时刻和当前记录。由于历史比较依赖样本区间，清理记录投影与清理样本采用各自的截止条件。

## 查询契约

- `getSampleRevision(pair)` 必须跨实例读到调用时最新已提交版本，包括此前已成功返回的撤回。`countSamples(query)` 聚合该组合满足 `finishedAfterMs < finishedAtMs <= asOfMs`、`fromRevision <= sampleRevision < toRevision` 且 `scoreKey != excludeScoreKey` 的区间。用同一版本和条件得到总数、`downloadBps < query.downloadBps` 的数、`uploadBps < query.uploadBps` 的数，返回非负安全整数。速率和延迟使用双精度数值存储和读取。聚合超出预算时抛出异常。
- `recalculateComparison(originalReport, { asOfMs, sampleRevision })` 是内部复算方法。传入当次原报告和响应时点、版本，按相同条件和阈值重新聚合。整个窗口的复算保证为查询时点之后 7 天，退役组合仍可按历史版本复算。
- `scanRankCandidates` 按 `publishedAtMs <= firstPageAsOfMs` 及 `firstPageAsOfMs - 168 小时 < finishedAtMs <= firstPageAsOfMs` 筛选 `published` 记录。严格沿 `finishedAtMs DESC, publishedAtMs DESC, recordId DESC` 取 `after` 之后的候选，最多返回传入 `limit` 个，并用 `hasMore` 标记剩余。相同时间使用小写十六进制 ID 的词典序。后续页沿用同一首屏锚点。
- 扫描返回排序元组加记录版本。服务在 `getRecords` 批量重读当前记录并核对状态、版本、排序元组、查询时间窗和锚点。批量读须覆盖所有传入 ID，按数据库上限分批，缺失键可省略。`unavailableRecordIds` 依据当前记录与同一分页锚点筛出不可用的缓存项。返回的 `asOfMs` 是该页的查询时点，游标记录最后扫描项和首屏时点。客户端仍按 ID 合并，刷新时重置游标。

本地运行 `node --test tests/ranking/*.test.ts`。`tests/ranking/memory-store.ts` 提供事务回滚、并发写入和查询的参考实现。CloudBase 适配验收需用同一端口验证跨实例读、事务回滚、索引排序及聚合精度。
