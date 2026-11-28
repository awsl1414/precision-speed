# 本机测速历史接线

测速页和历史页从 `runtime.ts` 共用 `speedHistory` 和 `speedUnitPreference`。测速入口用 `openPage({ path: 'pages/history/index' })`，列表用 `openPage({ path: 'pages/history/detail', query: { id } })`。历史列表在返回时重新读取本机记录。详情、排行选取和社区附件等调用方可按需使用 `list()` 和 `getRecord(id)`。

测速轮次成功时，在测速 session 的 `onSuccess(result)` 调用一次 `speedHistory.saveSuccessfulResult(result)`。收到 `saved` 或 `already-saved` 时该 ID 已保留。其他结果表示当前成绩未保留，测速页继续显示成功成绩并按当前结果 ID 提示「本次成绩未存入测速历史」。记录原始数值，页面按共用偏好换算。测速页通过 `speedHistory.onDeleted(id => …)` 接收删除事件。仅在当前仍展示同一 ID 时回到待测，组件订阅在卸载时解除。事件在确认删除且本机写入成功后发出。

微信适配层以一个键保存整份成绩列表，新增和淘汰在同一次同步写入完成。存储端口的 `read()` 用 `undefined` 表示缺少快照。读取错误和不识别的快照形状保留原数据并向调用方报告失败。有效快照中的损坏条目会被跳过。存储保留成绩提供的 `nodeId`、`nodeLabel`、`methodId`，缺少这三项的旧记录仍可回看和删除。同一 ID 的重复保存保留已存成绩，同一时间的新成绩优先。容量淘汰只影响本机历史。

历史详情从 `runtime.ts` 使用 `rankingPublication` 和 `historyPublication`。结果页与历史详情共享排行客户端、发布日志、服务时钟、确认状态机和微信会话。发布清单未匹配已签收登记时，未登记成绩仍可在本机查看。

- `getSnapshot(record)` 提供当前公开状态、待核对标记、准入状态和公开字段预览。页面进入时可以刷新已有会话和公开状态。
- 打开预览时调用 `createConfirmation(record, 'publish-score', { resultSaved })` 或 `createConfirmation(record, 'withdraw-score')`。用户明确确认后才调用该实例的 `confirm()`。
- 订阅共用身份快照，将该实例的 `prompt(snapshot)` 交给 `IdentityLogin`，并将登录及取消事件转给同一实例。`confirm-again` 时继续展示原确认层，用户再次确认才提交。关闭确认层或卸载页面时调用 `dispose()`。
- 删除按公开状态分流。已确认未公开、已撤回或已到期时，用户确认后调用 `speedHistory.deleteRecord(id, 'local')`。状态未知、账号不匹配或查询失败时，保留记录，使用 `historyPublication.createDeleteCheck(record)` 核对后再显示对应确认。
- 仍公开时使用 `historyPublication.createDeleteConfirmation(record)`。用户确认撤回并删除后，`confirmDelete()` 先核对撤回或到期，再走本机删除检查。已核对的状态在本机写入前保存。写入失败时保留成绩和公开状态，可重试删除。
- 公开状态和未决请求按云环境存于独立的本机存储项。请求结果未知时先查状态，重试相同请求时沿用确认输入和幂等参数。存储失败时当前运行仍保留已核对状态和待重试请求。

历史删除确认复用 `ActionOverlay`。微信宿主将弹层移出页面渲染树时，弹层根节点从共用主题取得遮罩、面板和按钮的颜色变量。
