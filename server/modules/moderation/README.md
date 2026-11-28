# 社区举报领域接入

行为与验收依据见 [社区规格](../../../openspec/changes/add-mini-program-experience/specs/network-community/spec.md) 和 [Cloud Delivery V1](../../../openspec/changes/add-mini-program-experience/cloud-delivery.md#v1-请求和响应)。

## 路由

从 `index.ts` 导入 `createModerationService(dependencies)`。服务与社区使用同一 AppID、环境、业务库和服务端时钟。每个 AppID 与环境使用独立的游标签名密钥，至少 32 字节。请求和响应数据类型见 `shared/cloud/moderation.ts`。

| 操作                  | 服务方法                                               |
| --------------------- | ------------------------------------------------------ |
| `community.report`    | `submitReport(context, input, mutation, sessionToken)` |
| `moderation.reports`  | `reports(context, input, sessionToken)`                |
| `moderation.report`   | `report(context, input, sessionToken)`                 |
| `moderation.takeDown` | `takeDown(context, input, mutation, sessionToken)`     |

路由先校验 V1 信封与微信来源，再从宿主构造 `TrustedIdentityContext`。两条写入路由传 V1 `mutation`，两条读取路由拒绝 `mutation`。服务通过同一 `IdentityPort` 校验会话。三个维护入口每次调用 `requireMaintainer`。响应封装按 V1 逐项投影，包含独立的服务端诊断号和时间。将 `ModerationError` 的 `code`、`retryable` 和 `issues` 放入错误信封，其他异常归一化为 `UNAVAILABLE`。

同举报人的原确认请求重放保留原结果。另开请求命中已有举报时返回 `duplicate` 和原 ID，即使目标后来关闭。新举报须在事务里看到目标公开，回复还须有公开父帖。举报自身返回 `FORBIDDEN`。帖子详情使用本次可核查版本，已处理案件保留处理时的目标版本。文字回复不可编辑，沿用版本 `1`。如果清理已移除证据，详情的正文和题录可以省略。详情的 `postId` 用于按举报请求该帖的图片授权。

`readEvidenceImageIds` 可选。接入媒体时按 `reportId`、同一帖子及证据版本核对可看的净化资源，只返回可授权的图片 ID。签发及使用图片能力凭证时，由媒体入口重新核对维护会话、角色和当前授权范围。公开读、公开图片授权及新回复均通过帖子和回复当前状态即时判定。

## 事务装配

| 数据                     | 存储约定                                                                                                               |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `ReportRecord`           | `reports` 用服务给出的 `reportId` 寻址。该 ID 由举报人、目标类型及目标 ID 确定性派生。                                 |
| `ReportCaseRecord`       | `report_cases` 用 `moderationCaseId({ targetType, targetId })` 寻址。所有同目标举报读取同一结论。                      |
| `ModerationActionRecord` | `moderation_actions` 用服务给出的 `actionId` 寻址，记录首次由维护确认推进案件的动作、内部维护者 ID、目标版本和请求号。 |
| `ModerationReceipt`      | `mutation_receipts` 用服务传入的键寻址。键按账号、操作及请求号派生，摘要绑定确认时间和规范化入参。                     |

`runTransaction` 接入社区使用的 `runTransaction`，使用同一事务句柄读写主帖、回复、举报、案件、维护审计、幂等回执和清理意图。点读采用确定键，包含缺失键的读取也要参与冲突检测。有限次重跑整个回调，任一写入失败时全部回滚。适配器按平台要求将文档字段映射到领域记录。

`stageTakeDownEffects` 在该事务内写入清理工作，并在有话题关联时关闭关联和更新公开计数。传入的 `targetRevision` 是变更前版本。工作项按目标和版本确定性寻址，处理端核对当前状态及证据保留期。关闭父帖时将公开回复数置零并即时屏蔽子回复。存在独立待处理举报的子回复仍需保留给对应案件。实际对象 IO 由提交后的工作者执行。

作者删除入口通过依赖注入接入 `closeReportCaseForAuthorDeletion(tx, target, targetRevision, removedAtMs)`。在所有权检查和预期版本检查通过后，把社区删除所用的同一事务句柄适配成 `ReportCaseWriter`，并在该事务中调用协作者、写入删除与幂等回执。主帖传递删除前版本，回复传 `1`，时间与社区删除写入一致。协作者只关闭直接目标的待处理案件。主帖作者删除或维护下架后，独立回复案件仍可读。已处理案件保留原结论和时间。

## 分页与验收

`scanReports` 以 `reportedAtMs <= asOfMs` 为上界，按 `reportedAtMs DESC, reportId DESC` 排序，并严格从 `after` 之后读取。返回最多 `limit` 条，仍有候选时返回 `hasMore: true`。举报和案件点读须反映已提交状态。服务按当前案件状态和期限过滤，同一页共用对应案件的点读结果。游标随最后扫描项前推，并绑定首屏时点、维护者和筛选，30 分钟到期。

案件处理后 30 天即时停止读取，清理任务随后移除对应举报和案件留存。维护审计和幂等回执按各自 `purgeAtMs` 清理。清理按 Cloud Delivery V1 处理仍有案件引用的正文、图片和子回复。

本地用 `node --test tests/moderation/*.test.ts` 验证。正式装配时，用同一端口验证 CloudBase 跨实例点读、并发事务重试、报告索引排序和清理工作入队。
