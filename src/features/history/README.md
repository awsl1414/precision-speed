# 本机测速历史接线

测速页和历史页从 `runtime.ts` 共用 `speedUnitPreference`。历史列表、详情、排行和社区附件读取 `speedHistory` 中的既有记录，按需调用 `list()` 或 `getRecord(id)`。测速入口用 `openPage({ path: 'pages/history/index' })`，列表用 `openPage({ path: 'pages/history/detail', query: { id } })`。历史列表返回时重新读取本机记录。

[微信测速装配](../../platform/wechat/speed-test-runtime.ts)创建 `speedTestHome` 时不传历史端口。Hub 当次结果不调用 `saveSuccessfulResult`、不占用历史容量，也不提示保存失败。`saveSuccessfulResult` 只用于既有可保存口径；`saved` 和 `already-saved` 都表示该 ID 已保留。`onDeleted` 通知在本机删除写入成功后发出，不影响独立的 Hub 当次结果。行为边界见[历史规格](../../../openspec/changes/add-mini-program-experience/specs/speed-test-history/spec.md#scenario-hub-测速完整成功)。

微信适配层以一个键保存整份成绩列表，新增和淘汰在同一次同步写入完成。存储端口的 `read()` 用 `undefined` 表示缺少快照。读取错误和不识别的快照形状保留原数据并向调用方报告失败。有效快照中的损坏条目会被跳过。存储保留成绩提供的 `nodeId`、`nodeLabel`、`methodId`，缺少这三项的旧记录仍可回看和删除。同一 ID 的重复保存保留已存成绩，同一时间的新成绩优先。容量淘汰只影响本机历史。

历史详情从 `runtime.ts` 使用 `rankingPublication` 和 `historyPublication`，沿用排行服务的客户端、发布日志、服务时钟和微信会话。未匹配已签收登记的既有成绩仍可在本机查看。Hub 节点候选不改变既有记录或资格。

- `getSnapshot(record)` 提供当前公开状态、待核对标记、准入状态和公开字段预览。页面进入时可以刷新已有会话和公开状态。
- 打开预览时调用 `createConfirmation(record, 'publish-score')` 或 `createConfirmation(record, 'withdraw-score')`。用户明确确认后才调用该实例的 `confirm()`。
- 订阅共用身份快照，将该实例的 `prompt(snapshot)` 交给 `IdentityLogin`，并将登录及取消事件转给同一实例。`confirm-again` 时继续展示原确认层，用户再次确认才提交。关闭确认层或卸载页面时调用 `dispose()`。
- 删除按公开状态分流。已确认未公开、已撤回或已到期时，用户确认后调用 `speedHistory.deleteRecord(id, 'local')`。状态未知、账号不匹配或查询失败时，保留记录，使用 `historyPublication.createDeleteCheck(record)` 核对后再显示对应确认。
- 仍公开时使用 `historyPublication.createDeleteConfirmation(record)`。用户确认撤回并删除后，`confirmDelete()` 先核对撤回或到期，再走本机删除检查。已核对的状态在本机写入前保存。写入失败时保留成绩和公开状态，可重试删除。
- 公开状态和未决请求按云环境存于独立的本机存储项。请求结果未知时先查状态，重试相同请求时沿用确认输入和幂等参数。存储失败时当前运行仍保留已核对状态和待重试请求。

历史删除确认复用 `ActionOverlay`。微信宿主将弹层移出页面渲染树时，弹层根节点从共用主题取得遮罩、面板和按钮的颜色变量。
