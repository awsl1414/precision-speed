# 排行客户端接入

实际 `src/pages/ranking/index.vue` 使用 `composeAnonymousRankingPage`。公开读与比较同属 `VITE_PRECISION_SPEED_HUB_ORIGIN` / `VITE_PRECISION_SPEED_HUB_APP` 确定的应用，分别注入端口；配置本身不授予发送权限。`VITE_PRECISION_SPEED_HUB_TRUSTED` 门控打开且配置合格时，`platform/wechat/hub-runtime.ts` 注入可信榜单端口；否则闭锁：榜单显示「暂不可用」（不当成空榜），重试不走替身或旧云；旧本机读数保留，但不能充当比较登记或未私存证明。公开列表不查身份、不展示本人、不提供撤回，仍有去历史确认及管理的入口。不将匿名列表当作本人公开状态的证据。

## 开放真实接线前

- 榜单的 `trusted.board` 必须满足[匿名榜单读端口](./anonymous-board-candidate.md)（经准入的同 Hub/app、独立验证回复出处、无跳转/凭据/缓存/自动重发，可取消、有界）。发布装配无替代路径，不能以 `wx.request` 默认行为或 Web mock 代签微信能力。
- 比较另外注入 `trusted.comparison.transport` 和同步 `readEvidence(record, scope)`。后者只从**同部署／应用、当前可信本机轮次、独立比较用途的登记和原保存事实**取得 canonical `Summary` 和归因：明确未私存为 `not-saved`；已确认私存必须交该摘要精确用途键及有效保留截止；待确认、失去原凭据不能查证、或缺证据均不放行。由保存消费者按原身份与动作查原回执，不让排行查身份/回执。禁止根据旧登记、设备换算后的读数、候选 ID、公开 ID 或没有回执推断资格及归因。

- 仅在用户主动打开说明并点「发送并比较」后发独立只读 `POST /leaderboard/comparisons`。匿名、无写入，摘要与用途键仅在 JSON body，不进入 URL、视图或持久化；只展示经校验的聚合，两百分位在 20 条以下必须为 `null`。刷新榜单不触发比较。切换轮次、期限到达或离页丢弃旧确认和在途回调；同轮失败保留并标记上次查询结果。

当前实现：`platform/wechat/hub-trusted.ts` 的 `readEvidence` 只读本机记录上的持久溯源（`features/ranking/provenance-evidence.ts`），比对作用域标识、保留截止与完成时刻后返回 `{ summary, attribution: { status: 'saved', comparisonKey, retainedUntilMs } }`。它是同步读取，不发请求；无溯源、过期或换号都只收敛为不可比较，不会被「服务暂不可用」顶替。回执由测速上报在 `confirmed` 时写入本机记录（见 `features/history/README.md`）。

## 生产引用：现状与迁移边界

- 历史页已改接 Hub 本人成绩端口（`features/history/hub-results-*`）：本机记录与远端私存分开，预览、上榜、撤回、远端删除、认领和原回执查证都走同一会话作用域，不再使用本模块的旧云排行客户端、发布日志或微信会话。
- `src/community/pages/compose.vue` → `features/community-author/score-attachment.ts` 与 `features/history/runtime.ts` 的 `hubHistoryResults`。附件选择器直接读 Hub 的 `GET /me/results`，用私存 `resultId` 和不透明私存版本组装 `{resultId, expectedRevision}`，不接受本机历史、旧登记或榜单 ID。
- 社区读写、作者、登录和举报维护只有 Hub 一个来源：`features/community-author/sources.ts` 与 `features/moderation/sources.ts` 在 `platform/wechat/hub-runtime.ts` 的受信装配成功时给出 Hub 端口，未装配时给出闭锁端口。页面只看装配层给出的结论，不按后端分支。
- 配图走 `features/community-media` 的 Hub 出口；随帖测速附件 Hub 尚未交付，带附件的提交会被 Hub 以未实现拒绝。用户已选的图片和附件不会被剥离后照发。
- 旧云排行客户端（`client.ts`、`page-state.ts`、`view-state.ts` 与 `RankingCloudPort`、`tests/ranking-client/{client,page-state}.test.ts`）已在 S0 删除，排行只保留 Hub 榜单与匿名比较。
- `ranking-runtime.ts`、`use-confirmation.ts` 和只服务历史发布/预览的 `publication.ts` 已删除。
- T96 删除了只服务旧云排行的类型链：`ranking-services.ts`（读 `server/` 的发布登记）、`report.ts`、`validation.ts`、`contracts.ts` 与 `index.ts`。附件选择器改读 Hub 私存成绩后，`rankingScoreCatalog` 与 `ScoreReportV1` 都不再有调用方，旧 RPC 的请求/响应信封也随旧的共享云类型目录一起退场。此处不签整个应用退云，不改公网详情入口。

## 定向验证

冻结合同为 Hub `.git/ps-speed-score-reconciled.HE1rfb9i/{result-api.md,cases.md,fixture-v1.json}`；组合用例校验 fixture SHA-256 后取 S05 读数与聚合、F08 应用与时钟。端口只收本进程合成请求；固定 Web 用预编译真实页面和 Chrome 离线文件沙箱，禁止出站并监测 Web/微信替身调用，在具合成 Hub 与旧云配置时验证刷新、重试、不可比较和导航，不代表实际 Hub 或微信。

```sh
PS_SCORE_FIXTURE=/path/to/fixture-v1.json node --test tests/ranking-client/{anonymous-board,anonymous-ranking-page}.test.ts
VITE_PRECISION_SPEED_HUB_ORIGIN=https://hub.example.invalid VITE_PRECISION_SPEED_HUB_APP=ps-a pnpm build:web
PS_RANKING_CHROME=/path/to/Chrome node --test tests/ranking-client/rendered-ranking.test.ts
```

该命令原先注入的 `VITE_PRECISION_CLOUD_ENV` 已随退云删除：`src/` 内已无该键的读取方，保留它只会让读者以为构建仍有云环境分支。

实测 Node 26.13.1 / weapp-vite 7.12.2 / Chrome 158：排行、历史公开和广告共 85 个相关合成用例通过；另一个真实编译 Web 页的离线测试通过。定向 `vue-tsc --strict`（继承 `.weapp-vite/tsconfig.app.json`，入口限排行页、比较组件和生成声明）、`tsc --strict`、`eslint --max-warnings 0`、两份 SFC 的 Stylelint、微信和 Web 构建均通过；Web 有体积提示。定向 OpenSpec `add-mini-program-experience` 严格校验通过，未更改任务或规格。额外运行项目级 `pnpm typecheck` 仍在未改的 `src/features/community-hashtags/hub-topic-client.test.ts`（该测试文件此后已不在仓内，记录保留原样）报 Node 声明和分支收窄错误。

本切片未运行全仓测试、真实 Hub 联调、微信 IDE 或真机；需在获准端口和可信比较资格链分别接入后做正向验收。
