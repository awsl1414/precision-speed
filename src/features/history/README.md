# 本机测速历史与 Hub 本人成绩

测速首页和排行从 `speed-unit-preference.ts` 使用同一单位实例，从 `local-runtime.ts` 使用纯本机历史，两者均不加载云运行时。排行只调用 `localSpeedHistory.list()` 读取本机记录，比较资格取自记录上持久保存的保存回执（`remote`），不从本机展示读数、候选节点或榜单内容推断。历史和社区仍通过 `runtime.ts` 取得单位与历史服务；历史服务包装同一本机历史实例，并按需调用 `list()` 或 `getRecord(id)`。测速入口用 `openPage({ path: 'pages/history/index' })`，本机记录详情用 `openPage({ path: 'pages/history/detail', query: { id } })`，Hub 本人成绩用 `query: { resultId }`。历史列表返回时重新读取本机记录。

[微信测速装配](../../platform/wechat/speed-test-runtime.ts)注入 `localSpeedHistory`。V1 只有可信同站同轮时延和双向完成才尝试写入，不从展示值构建记录，也不等待私存。失败时首页保留当次读数并显示「本次成绩未保留在本机测速历史中」；不会补写或重测。明确删除且写入成功后，`onDeleted` 只清除首页正在显示的同一条本机结果；容量淘汰不发通知、不碰远端。行为边界见[历史规格](../../../openspec/changes/add-mini-program-experience/specs/speed-test-history/spec.md)。

保存回执晚于本机记录到达，所以 `attachProvenance(id, provenance)` 是后续更新：测量成功先写本机记录，`composeV1SpeedTest` 读到 `confirmed` 回执后按记录 id 附加溯源。它沿用「一次替换整份快照」，非法绑定与写入失败都返回明确结果且不改原快照；校验口径与 `parseResult` 同一份（`resultId` 为 UUID v4、`summary.completedAtMs` 等于记录完成时刻），避免落盘一条下次读取就会被丢掉的记录。`readResultProvenance(record)` 与 `provenanceScopeKey(scope)` 供排行与首页读取同一份事实。

微信适配层以一个键保存整份成绩列表，新增和淘汰在同一次同步写入完成。存储端口的 `read()` 用 `undefined` 表示缺少快照。读取错误和不识别的快照形状保留原数据并向调用方报告失败。有效快照中的损坏条目会被跳过。现有 `precision-speed:speed-history:v1` 数组继续读取旧本机记录（旧记录可缺少 `nodeId`、`nodeLabel`、`methodId`）。同一数组里的 `source: 'v1-local'` 记录保存原精度读数、节点、完成时刻和网络类型，不含通道、方法或 Hub roundId；保存回执另放在可选的 `remote` 里（私存 `resultId`、`resultRevision`、`comparisonKey`、`retainedUntilMs`、原始 `summary` 与取得它的作用域标识），存量记录没有该字段即视为无溯源。`local-v1-*` 键由本机存储生成并核对现有键；与测量序列和远端安全随机源独立。同一 ID 的重复保存保留已存成绩，同一时间的新成绩优先。容量淘汰只影响本机历史。

## 本机记录与远端本人成绩分开

本机记录没有远端版本，也没有可发布、可撤回的远端事实：`createSpeedHistory(storage, undefined, localSpeedHistory)` 不接远端端口，`getPublication` 对 V1 记录返回 `unassociated`。回执里的 `resultId` 只用于比较资格与公开入口的跳转，公开预览、上榜和撤回仍走 Hub 本人成绩端口。本机清除只写本机存储，不发远端请求、不声称撤榜（`speedHistory.deleteRecord(id, 'local')`）。Hub 私存成绩另走 `hubHistoryResults`，列表与详情只显示服务端读数、完成时间和上榜状态；不得把本机记录当作本人状态，也不得用本机时间或读数推定远端版本。旧云排行发布、旧发布日志与微信会话不再参与这些页面；社区附件选择器也改读本模块的 `hubHistoryResults.list()`（`GET /me/results`），不再经过已删除的排行登记查询。

## 绑定与请求边界

`bindHubHistoryResults({ origin, app, environment, session, createActionKey })` 只由受信组合层调用。`origin` 必须是 HTTPS DNS 名（可带端口、不含路径），`app` 是应用段，`environment` 是非空部署标识；`session` 是当前会话端口，提供 `current()`、`onChange()` 与 `requestOnce(expectedScope, request)`。页面参数不构成准入；只有 `platform/wechat/hub-runtime.ts` 在 `VITE_PRECISION_SPEED_HUB_TRUSTED=1` 且配置合格时由应用入口绑定。未开启时历史页显示「远端暂不可用」，零请求、零登录、零旧云，本机历史照常可用。替换绑定会销毁旧客户端并取消在途任务。

- 请求只带 `Cache-Control: no-store`；认证与游客令牌由组合层在最终出站时按精确作用域加入。响应必须同时有 `x-request-id`、`no-store` 与 JSON 类型，否则按协议异常丢弃。
- `createActionKey` 是宿主安全随机源；只有规范小写 UUID v4 会被采用，否则不发写请求。
- 本人范围由作用域快照（部署、API 目标、应用 UUID、主体、凭证实例、连续性引用）围栏。提前换号、退出或凭证替换使请求在发出前失败；迟到响应不会落到新账号上，一律按会话已切换丢弃。
- 列表用 `limit`（默认 20，1–50）与不透明 `cursor` 分页；换号后旧游标不续读。`404` 表示「当前账号下未查到」，`503` 表示依赖不可用，两者分开显示，未知不显示为不存在。

## 读删与上榜行权

- `GET /me/results`、`GET /me/results/{resultId}` 只读本人私存。DTO 严格核对 `resultId`、`roundId`、不透明 `revision`、`summary` 与 `retainedUntilMs`；到期等号立即断读，视为协议异常而不继续展示。
- 上榜分两步：`preparePublish` 只调 `GET .../publication-preview`，确认 `publish` 才用 `expectedPublicationRevision` 与动作键 `PUT .../publication`；撤回同样先预览，确认后用 `X-Expected-Publication-Revision` `DELETE .../publication`。预览与确认是两种独立事实，确认函数只接受本模块签发、尚未使用且仍在 168 小时窗口内的原审阅对象；页面重新渲染也不影响该记账。
- 远端删除先重新读取当前私存版本，用户明确确认后才用 `X-Expected-Revision` 与动作键 `DELETE /me/results/{resultId}`；成功只返回原 `resultId`，不连带本机历史、其他设备或社区帖子。
- 认领只在当前账号与原游客双证同时成立时可用：先 `POST .../claim-preview`（201，空正文，必须带 `Idempotency-Key`），再 `PUT .../claim`（`claimToken` 与动作键）。不批量、不重传、不自动上榜。
- 结果未知（`503`、协议异常、取消或限流）时保留原状态并记下原动作与原键，只通过 `GET /me/results/receipts/{action}/{key}` 查证。`unresolved` 与普通 `404` 都不推断未写。换号、退出或换部署立即丢弃这些待核项。
- `publicationActions(view, { pending, now })` 是页面唯一的操作判断入口：已上榜只能撤回，未上榜且未过期才能预览上榜，待核时只显示核对，过期不再发布。

历史确认与弹层复用 `ActionOverlay`。微信宿主将弹层移出页面渲染树时，弹层根节点从共用主题取得遮罩、面板和按钮的颜色变量。

## 定向证据

```sh
node --test tests/history-hub-results/contract.test.ts tests/history-hub-results/client.test.ts \
  tests/history-publication/publication.test.ts
node --test tests/history-hub-results/rendered-history.test.ts
```

前两组用合成会话端口与冻结 DTO 夹具覆盖列表、详情、删除、预览、确认、撤回、认领、回执、`404/503`、换号、迟到、取消及本机与远端独立；第三组编译真实历史页入口，默认闭锁时零请求，注入合成端口后走完预览、上榜、撤回、核对、删除和认领。没有真实微信宿主、真实 Hub、真实账号或双仓联调证据。
