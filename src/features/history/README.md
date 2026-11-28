# 本机测速历史接线

测速页和历史页从 `runtime.ts` 共用 `speedHistory` 和 `speedUnitPreference`。测速入口用 `openPage({ path: 'pages/history/index' })`，列表用 `openPage({ path: 'pages/history/detail', query: { id } })`。历史列表在返回时重新读取本机记录。详情、排行选取和社区附件等调用方可按需使用 `list()` 和 `getRecord(id)`。

测速轮次成功时，在测速 session 的 `onSuccess(result)` 调用一次 `speedHistory.saveSuccessfulResult(result)`。收到 `saved` 或 `already-saved` 时该 ID 已保留。其他结果表示当前成绩未保留，测速页继续显示成功成绩并按当前结果 ID 提示「本次成绩未存入测速历史」。记录原始数值，页面按共用偏好换算。测速页通过 `speedHistory.onDeleted(id => …)` 接收删除事件。仅在当前仍展示同一 ID 时回到待测，组件订阅在卸载时解除。事件在确认删除且本机写入成功后发出。

微信适配层以一个键保存整份成绩列表，新增和淘汰在同一次同步写入完成。存储端口的 `read()` 用 `undefined` 表示缺少快照。读取错误和不识别的快照形状保留原数据并向调用方报告失败。有效快照中的损坏条目会被跳过。存储保留成绩提供的 `nodeId`、`nodeLabel`、`methodId`，缺少这三项的旧记录仍可回看和删除。同一 ID 的重复保存保留已存成绩，同一时间的新成绩优先。容量淘汰只影响本机历史。

排行交付时在 `runtime.ts` 装配 `HistoryPublicationPort`。其 `read(record)` 返回权威公开状态及适用的截止时间，`withdraw(id)` 负责登录校验与撤回，以拒绝表示取消或失败。用户确认后历史会重新查询公开状态。需要撤回时须使用「删除并撤回」的确认并等到云端操作成功，才写入本机删除。撤回成功后若本机写入失败，下次重试会重新查状态，按已撤回状态直接处理本机记录。游客版只有本机记录，公开、单独撤回和登录的页面操作随排行接入。

删除确认层留在详情页主题下方的同一渲染树中。微信 DevTools 将公共弹层的 `root-portal` 移出页面后，确认层无法继承遮罩、表面和操作颜色所需的变量。
