# T1 共享宿主装配与页面接线验证

本记录对应“双仓联调编排 T1：小程序共享宿主装配层与页面接线”，基线 `dev@0f2fa62`（已含可信候选端口）。本轮只做前端装配与页面接线，不改 Hub 仓，不启用真实会话、生产配置或 OpenSpec 归档。

## 装配入口

| 组成     | 位置                                         | 行为                                                                                                                                                                                                                                                                                                                                                    |
| -------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 原生交换 | `src/platform/wechat/hub-exchange.ts`        | 统一 `wx.request`：精确目标、`enableCache/enableProfile: false`、无凭据、限体、有界取消、剥离 URL 自带的 `_wx_redirect`；严格 UTF-8 与拒绝重复键的 JSON 解码。开发者工具在 `redirect: 'manual'` 时于发送时追加 `_wx_redirect=manual`，Hub 按设计拒绝未声明的查询键，发送前剥离挡不住，因此 T31 起按 D-09 在 DevTools 宿主下不发送该选项，真机仍禁跳转。 |
| 会话宿主 | `src/platform/wechat/hub-trusted.ts`         | 把内核 `HubHttpRequest` 解码后交给 `HubSessionHost`；`wx.login` 取码（`timeout` 有界、无法中止时只放弃等待）；`wx.getRandomValues` 供安全随机动作键。                                                                                                                                                                                                   |
| 成绩出口 | `src/platform/hub/results-port.ts`           | 独立路径绑定：只接受 `/precision-speed/me/results` 合同路由、`limit/cursor` 查询、`Issue` 头与写动作键；非成员一律拒绝。                                                                                                                                                                                                                                |
| 排行端口 | `src/platform/wechat/hub-trusted.ts`         | 匿名榜单 GET 与比较 POST，复用同一精确目标与取消语义；`readEvidence` 返回 `undefined`，不伪造比较资格。                                                                                                                                                                                                                                                 |
| 门控     | `src/platform/wechat/hub-env.ts`             | `VITE_PRECISION_SPEED_HUB_TRUSTED === '1'` 的判定只在这里读一次，受信装配与测速运行时共用同一个值。                                                                                                                                                                                                                                                     |
| 装配     | `src/platform/wechat/hub-trusted.ts`         | 门控关闭（未配置）返回 `undefined`，调用方保持闭锁；门控打开即声明「这是正确配置的构建」，origin/app/部署/应用 UUID/偏差任何一项不合格都在模块导入期抛错，不再退化成与「未配置」相同的 `undefined`。                                                                                                                                                    |
| 页面     | `src/app.vue`、`src/pages/ranking/index.vue` | 应用启动绑定历史与话题单例；排行页把端口传给 `composeAnonymousRankingPage`。                                                                                                                                                                                                                                                                            |

新增环境键（公开形状见 `.env.example`）：`VITE_PRECISION_SPEED_HUB_TRUSTED`、`_ORIGIN`、`_APP`、`_ENVIRONMENT`、`_APP_ID`、`_CLOCK_SKEW_MS`。`TRUSTED` 缺省或不是 `1` 即闭锁；`TRUSTED=1` 时其余键不合格会让构建立即失败。

HTTPS origin 的语法、主机卫生和端口范围只由 `src/platform/hub/origin.ts` 的 `readHttpsOrigin()` 判定一次（应用根、候选与公网自查地址、媒体目标、清单登记都用它的结果），`readAppSegment()` 判定应用段；`appBase()` 只负责把两者拼成 `/api/v1/apps/{app}`。

## 失败与取消语义

- 无会话：`hubHistoryResults.available()` 为 `false`，历史页显示“远端暂不可用”；榜单仍可匿名读取。
- 网络失败、非 2xx：成绩端口返回业务错误码（`UNAVAILABLE`/`PROTOCOL` 等）或拒绝；榜单控制器落为 `failed`/`stale`。
- 取消：成绩任务结算 `CANCELLED`；原生 `abort()` 只调用一次，迟到回调被丢弃。
- 换号/401：当前代 401 关闭成绩出口；换号后旧作用域请求与迟到结果都不会落到新代。

## 未完成项

- 社区文字页（列表、详情、发帖、我的、话题页之外的 R7 文字）仍走 `cloudRuntime` 旧云；R7 客户端已可经共享会话出口工作，但页面 DTO/交互替换按 `adapt-community-to-miniapp-hub` 另行授权，本切片不重写页面。**该缺口已在 T94 关闭：页面 DTO 与来源层只接 Hub，旧云客户端整体删除。**
- 话题页的公开读取端口已绑定，但按 B6 合同“冷启动不是游客”，装配层未取得独立无会话决策，因此未调用 `confirmGuest()`；在此之前话题页保持不可用（与接线前一致）。
- 身份投影：页面仍消费 `cloudRuntime.identity`（含昵称与审核位）。Hub `HubUser` 只有 `userId`；本切片未静默替换该身份源，历史/排行/话题均不依赖昵称，故不引入新投影；页面级身份统一待 C2 页面接管一并处理。**T94 起页面身份只来自 Hub 投影（`hub-identity.ts`），未装配时为闭锁身份。**
- 比较资格与认领双证没有可信来源，保持关闭；真实 Hub 端点（T6）合入前只以注入替身验证。

## 验证

```sh
pnpm typecheck
pnpm build
node --test tests/hub-trusted/
node --test tests/hub-session/session.test.ts tests/community-hub-r7/client.test.ts \
  tests/history-hub-results/client.test.ts tests/history-publication/publication.test.ts \
  tests/community-hashtags/hub-topic-client.test.ts \
  tests/speed-test-home/rendered-start.test.ts tests/speed-test-home/release-runtime.test.ts
```

`pnpm lint` 在基线 `0f2fa62` 已存在 522 个错误（依赖既有风格的 `curly`、`max-statements-per-line` 等），本切片新增文件无新增规则类别；`tests/hub-trusted/` 单独 lint 干净。

新增测试在未接线代码上失败、在接线后通过：移除页面 `trusted` 注入后 `rendered-wiring` 的排行用例失败；移除 `app.vue` 的绑定调用后历史用例失败（均已在本地复现）。未连接真实 Hub、微信 DevTools、真机或生产配置。
