# 举报 CloudBase 接入

适用行为见[举报领域接入](../../../modules/moderation/README.md)和 [Cloud Delivery V1](../../../../openspec/changes/add-mini-program-experience/cloud-delivery.md)。路由模块提供 `community.report`、`moderation.reports`、`moderation.report` 和 `moderation.takeDown`。

## 合并到业务入口

在排行接线合入后，按以下顺序接入共用入口。

1. 在 `business/index.ts` 的 `BusinessHandlerOptions` 加入 `moderation?: ModerationPort`，在纯身份重载加入 `moderation?: undefined`。将 `ModerationRequestV1`、`ModerationResponseV1` 和 `ModerationDataByOperation` 合入现有的相应请求、响应和数据类型。运行入口沿用扩展后的处理器类型。
2. 在宿主微信上下文和 `parseRequest` 核验通过后、未知操作判定前，加入分派。现有 `request.ts` 已接收需要的 V1 信封字段。服务通过共用身份端口读取会话和当前维护角色。入口生成独立的诊断号和服务器时间。

   ```ts
   if (isModerationRequest(decoded.request)) {
     const result = await handleModerationRequest(decoded.request, context, moderation)
     return { ...result, requestId, serverTimeMs }
   }
   ```

3. 在 `business/cloudbase.ts` 的共享 `BusinessDatabase` 交叉类型加入 `ModerationCloudbaseDatabase`。令 `getModerationDatabase(): ModerationCloudbaseDatabase` 返回已有的延迟 SDK 数据库视图，沿用同一 `database({ throwOnNotFound: false })`。在实例化处理器时共用 `identity`、`now`、AppID 和环境。将已经按现有入口验证的游标签名密钥传入装配函数。装配函数派生独立的举报用途密钥，并纳入 AppID 与环境。密钥轮换后从首屏恢复分页。

   ```ts
   const moderation = createCloudbaseModerationService({
     scope: { appId, environmentId },
     getDatabase: getModerationDatabase,
     runTransaction: work => runCloudbaseTransaction(getModerationDatabase(), work),
     identity,
     now,
     cursorSigningKey,
   })
   ```

4. 将 `moderation` 传入 `createBusinessHandler`。把以下 `runCommunityTransaction` 传给 `createCommunityService` 的 `runTransaction`，继续使用同一个事务执行器。社区的所有权、版本和幂等检查发生在删除写入前。封装从同一删除写入取得目标、删除前版本和时间，只关闭该目标的待处理案件。回复永远使用版本 `1`。帖子删除后，用其已提交的状态屏蔽公开回复。启用接线前先建 `report_cases`，社区作者删除也会读该集合。

   ```ts
   function runCommunityTransaction<T>(work: (transaction: CommunityTransaction) => Promise<T>) {
     return runCloudbaseTransaction(
       getModerationDatabase(),
       transaction => work(cloudbaseCommunityTransactionWithModeration(transaction)),
     )
   }
   ```

社区与举报共用既有的完整回调冲突重试。确定键插入依赖唯一主键，让读取到同一个空键的竞争方至多有一方提交。下架在一次事务内写目标状态、可见回复数、案件、审计、回执及工作项。提交结果不明时重发原 V1 `mutation`，由服务读取回执和案件并返回原结论。

## 集合、权限与索引

为下表每个集合应用小程序客户端规则 `{"read":false,"write":false}`。业务函数仅使用目标环境的运行身份，微信端只经 `precision_business` 调用。函数权限保持 `precision_business.invoke: true`，`precision_maintenance.invoke: false`、`precision_media_http.invoke: false` 和通配拒绝。维护角色由环境管理员设置 `maintainers.enabled`，业务函数每次重新读取。以下索引使用内置唯一 `_id`，额外组合索引为普通索引，方向缺省为升序。

| 集合                 | 业务权限和主键                                                                              | 组合索引                                                                                                                                                                         |
| -------------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `users`              | 身份读写，沿用内部用户键                                                                    | —                                                                                                                                                                                |
| `nickname_claims`    | 身份读写，沿用昵称短码键                                                                    | —                                                                                                                                                                                |
| `sessions`           | 身份读写，沿用会话凭证摘要键                                                                | `(expiresAtMs, _id)`                                                                                                                                                             |
| `maintainers`        | 业务只读，键为内部用户 ID。环境管理员开通及撤销                                             | —                                                                                                                                                                                |
| `posts`              | 社区与举报读写，沿用帖子 ID 与正文格式                                                      | `(state, publishedAtMs DESC, _id DESC)`、`(state, category, publishedAtMs DESC, _id DESC)`。后续本人查询及清理预留 `(ownerId, submittedAtMs DESC, _id DESC)`、`(purgeAtMs, _id)` |
| `replies`            | 社区与举报读写，沿用回复 ID 与正文格式                                                      | `(postId, state, publishedAtMs, _id)`。后续清理预留 `(purgeAtMs, _id)`                                                                                                           |
| `reports`            | 举报读和插入，由举报人、目标类型及目标 ID 派生 `_id`。保留原因和举报时间                    | `(reportedAtMs DESC, _id DESC)`、`(targetType, targetId, reportedAtMs, _id)`，后一索引用于按案清理                                                                               |
| `report_cases`       | 举报及作者删除读写，以 `moderationCaseId` 寻址，保存摘要、证据版本和结论                    | `(purgeAtMs, _id)`                                                                                                                                                               |
| `moderation_actions` | 举报仅插入，由维护确认键寻址，保存内部维护者 ID、目标版本、动作、时间和请求号               | `(purgeAtMs, _id)`                                                                                                                                                               |
| `mutation_receipts`  | 复用既有读写集合。举报使用独立用途摘要键，结果和 `reportId` 与旧社区回执并存                | `(purgeAtMs, _id)`                                                                                                                                                               |
| `work_items`         | 业务入队，维护运行身份后续领取及推进。主键由 `kind`、`entityId`、`revision`、`attempt` 派生 | `(state, nextRunAtMs, _id)`                                                                                                                                                      |

每个环境的数据分区只服务一个 AppID。维护运行身份后续依清理职责获得本环境有关集合的读写和删除权限。上表覆盖举报上线所需集合。话题关联、媒体及其回调集合随对应功能接入。 [Cloud Delivery 集合和索引](../../../../openspec/changes/add-mini-program-experience/cloud-delivery.md#云文档模型与索引)

## 下架联动与清理工作

工作项类别为 `moderation.cleanup`，目标为 `targetType` 与 `targetId`。使用案件 ID 作为 `entityId`，用变更前版本作为 `revision`，首次 `attempt` 为 `1`，并以这组字段生成主键。状态为 `pending`，首次 `nextRunAtMs` 在下架后 24 小时。维护工作者领取后需重新核对目标状态、版本及有效案件引用。按 `evidencePurgeAtMs` 核对直接目标的留存，并独立检查子回复的待处理或尚未到期案件。证据仍被引用时保留，并随案件处理及到期推进。物理清理还需按案件、审计和回执索引处理到期记录。

后续开启话题或媒体后，装配可注入 `stageRelatedEffects(transaction, removal)`。它收到同一个原始 SDK 事务，可在同次提交中关闭话题关联并更新公开计数，也可登记媒体后续工作。该协作者只执行事务内存储操作，因为冲突会重跑整个回调。对象读写由已提交工作项驱动。媒体另通过现有 `readEvidenceImageIds` 接收案件 ID、帖子 ID、证据版本和候选图片，校验引用及权限后返回可授权图片。凭证签发和下载时由媒体入口重验当前权限。

## 验证范围

运行 `node --test tests/cloud-moderation/*.test.ts tests/moderation/*.test.ts tests/cloud-community-route/*.test.ts tests/cloud-identity/*.test.ts`。替身验证复合排序、时间上界、100 条分批和严格续页，以及跨服务实例读、并发冲突、事务失败回滚、去权、旧文字记录及父帖移除后的回复案件。模拟话题写入与清理工作在回执写入失败时一并回滚。

隔离云环境验收仍需验证实际索引及执行计划、确定键缺失读和插入冲突的 SDK 行为、跨实例提交可见性、回滚及未知提交结果重放、客户端拒绝规则和运行身份最小权限。物理清理工作者、作者删除后的清理工作、真实话题和图片都需要后续实现与验收。本次未访问云环境。 [Cloud Delivery 的清理与留存](../../../../openspec/changes/add-mini-program-experience/cloud-delivery.md#清理留存与运行恢复)
