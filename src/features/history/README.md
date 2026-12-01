# 本机测速历史接线

测速首页和排行从 `speed-unit-preference.ts` 使用同一单位实例，从 `local-runtime.ts` 使用纯本机历史，两者均不加载云运行时。排行只调用 `localSpeedHistory.list()` 读取本机记录，不从记录推断比较资格。历史和社区仍通过 `runtime.ts` 取得单位与历史服务；历史服务包装同一本机历史实例，并按需调用 `list()` 或 `getRecord(id)`。测速入口用 `openPage({ path: 'pages/history/index' })`，列表用 `openPage({ path: 'pages/history/detail', query: { id } })`。历史列表返回时重新读取本机记录。

[微信测速装配](../../platform/wechat/speed-test-runtime.ts)注入 `localSpeedHistory`。V1 只有可信同站同轮时延和双向完成才尝试写入，不从展示值构建记录，也不等待私存。失败时首页保留当次读数并显示「本次成绩未保留在本机测速历史中」；不会补写或重测。明确删除且写入成功后，`onDeleted` 只清除首页正在显示的同一条本机结果；容量淘汰不发通知、不碰远端。行为边界见[历史规格](../../../openspec/changes/add-mini-program-experience/specs/speed-test-history/spec.md)。

微信适配层以一个键保存整份成绩列表，新增和淘汰在同一次同步写入完成。存储端口的 `read()` 用 `undefined` 表示缺少快照。读取错误和不识别的快照形状保留原数据并向调用方报告失败。有效快照中的损坏条目会被跳过。现有 `precision-speed:speed-history:v1` 数组继续读取旧本机记录（旧记录可缺少 `nodeId`、`nodeLabel`、`methodId`）。同一数组里的 `source: 'v1-local'` 记录保存原精度读数、节点、完成时刻和网络类型，不含通道、方法、Hub roundId 或回执。`local-v1-*` 键由本机存储生成并核对现有键；与测量序列和远端安全随机源独立。同一 ID 的重复保存保留已存成绩，同一时间的新成绩优先。容量淘汰只影响本机历史。

V1 本机记录不参与既有公开状态读写，`getPublication` 返回 `unassociated`（没有已接线关联，不表示远端已撤回、未保存或不存在），本机删除不发远端操作。正式 Hub 历史本人读删和同意接线不在此模块内；不要沿用旧排行判断作为 Hub 证据。

对于旧记录，历史详情从 `runtime.ts` 使用 `rankingPublication` 和 `historyPublication`，沿用排行服务的客户端、发布日志、服务时钟和微信会话。未匹配已签收登记的既有成绩仍可在本机查看。Hub 节点候选不改变既有记录或资格。

- `getSnapshot(record)` 提供当前公开状态、待核对标记、准入状态和公开字段预览。页面进入时可以刷新已有会话和公开状态。
- 打开预览时调用 `createConfirmation(record, 'publish-score')` 或 `createConfirmation(record, 'withdraw-score')`。用户明确确认后才调用该实例的 `confirm()`。
- 订阅共用身份快照，将该实例的 `prompt(snapshot)` 交给 `IdentityLogin`，并将登录及取消事件转给同一实例。`confirm-again` 时继续展示原确认层，用户再次确认才提交。关闭确认层或卸载页面时调用 `dispose()`。
- 删除按公开状态分流。已确认未公开、已撤回或已到期时，用户确认后调用 `speedHistory.deleteRecord(id, 'local')`。状态未知、账号不匹配或查询失败时，保留记录，使用 `historyPublication.createDeleteCheck(record)` 核对后再显示对应确认。
- 仍公开时使用 `historyPublication.createDeleteConfirmation(record)`。用户确认撤回并删除后，`confirmDelete()` 先核对撤回或到期，再走本机删除检查。已核对的状态在本机写入前保存。写入失败时保留成绩和公开状态，可重试删除。
- 公开状态和未决请求按云环境存于独立的本机存储项。请求结果未知时先查状态，重试相同请求时沿用确认输入和幂等参数。存储失败时当前运行仍保留已核对状态和待重试请求。

历史删除确认复用 `ActionOverlay`。微信宿主将弹层移出页面渲染树时，弹层根节点从共用主题取得遮罩、面板和按钮的颜色变量。
