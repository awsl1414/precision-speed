# 排行客户端接入

页面通过 `index.ts` 使用排行模块。用已有的 `createWechatCloud(config)` 实例创建 `createRankingClient(cloud)`。同一云环境中的排行、测速结果和历史共用该客户端，从 `getClockOffsetMs()` 读取最近已校验回执估计的偏移，或用 `serverNowMs()` 直接取得服务端时间估计。首次回执到达前以本机时间为准。

## 最近记录与我的对比

- 用 `createRankingPageState({ client, history, catalog, readSessionToken, schedule })` 装配排行页，`history` 可直接传入本机历史实例。游客使用未设置的 `readSessionToken` 或由该函数返回 `undefined`。账号变更后调用 `refreshList()` 获取新的本人标记及游标。
- 进入页和整页刷新用 `refresh()`，列表和对比独立加载。列表重试用 `refreshList()`，翻页用 `loadMore()`，对比重试用 `refreshComparison()`。用 `subscribe(listener)` 接收快照并在离页时解除订阅。`schedule(delayMs, callback)` 可选，返回取消函数。提供后订阅中的快照会在截止时刷新。每次 `getSnapshot()` 也会按当前服务时钟清理到期项。
- 列表的 `updatedAtMs` 来自上次首屏成功响应的查询时间。对比的查询时间使用其自身的 `data.asOfMs`。对比失败或样本不足时，状态仍带本机 `record`，可显示原始读数及完成时间。

## 成绩、公开和历史

- `toScoreReport(record, catalog)` 投影成功测量或本机历史。用当前环境已签收的节点和测量口径实现 `catalog.getCombination(pair)`，提供是否接收、网络类型及速率上限。映射返回 `null` 时保留本机记录。映射仅使用本机历史模型中的成绩字段，当前历史模型没有设备型号字段。
- `compare(report)` 支持游客。`status(roundId, sessionToken)` 返回本人当前的公开状态和版本，可用 `toHistoryPublication(data, client.serverNowMs())` 转为历史状态。查询失败时由历史接入方保留待核对状态。
- 榜单只在已验证的会话中请求 `includeMineRevision: true`。使用 `getWithdrawalSession(item)` 核对该项仍属于当前列表和会话，再打开撤回确认。即使该设备没有本机历史，也可用榜单返回的 `recordId` 和 `mineRevision` 撤回。会话变更或版本冲突后，从刷新后的本人记录重新确认。
- `publish(report, expectedRevision, sessionToken, mutation)` 和 `withdraw(recordId, expectedRevision, sessionToken, mutation)` 使用调用方确认时保存的操作参数。失败结果的 `error` 保留业务错误码、可重试标记和字段信息。`outcome: 'unknown'` 表示写入结果未确认，先查询当前状态，重试同一确认时复用原请求号、时间、版本和负载。
- 成功回执可能是重复请求后读取的**当前**状态。页面按回执中的状态决定是否公开或已撤回。把已核对状态交给排行页的 `applyPublicationStatus(data)`，已撤回或已到期项会立即从当前列表移除。
- 榜单撤回不持有轮次 ID。结果不明时，用户再次确认可按原请求号和版本重试。服务端通过回执或事务中的版本检查处理重放。

服务端 DTO 和既有微信云调用签名均通过类型导入复用。V1 响应数据的校验在 `validation.ts` 维护，字段更新时需同时核对服务端模型及 [成绩接入契约](../../../openspec/changes/add-mini-program-experience/cloud-delivery.md#成绩接入及排行计算)。
