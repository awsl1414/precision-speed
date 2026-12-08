# Hub 传输与会话内核

本模块实现 Hub 的 `POST /api/v1/apps/{app}/platform/auth/sessions`、`GET /api/v1/apps/{app}/platform/auth/me` 和 `DELETE /api/v1/apps/{app}/platform/auth/sessions/current`，并给内部组合层提供可选的同代社区与成绩请求出口。创建会话是设计文件里必须带 `Idempotency-Key` 的 POST，因此调用方须注入 `HubSessionKeys`（宿主安全随机源取键）；缺键时登录判 `unavailable` 且零请求，不伪造键。`src/platform/wechat/hub-trusted.ts` 是这里的唯一装配者，页面与业务模块不直接引用。不新增环境变量、配置开关、持久化或替代认证。产品端点表及 DTO 仍由产品契约负责。

## 下游接口

入口为 `createHubSessionClient({ origin, app }, host?, now?)`。装配方从现有可信配置取得 origin/app，不接受页面输入、服务响应或外链提供的地址。这里只接受 HTTPS DNS 名及可选端口，不含非根路径、userinfo、查询或片段；根斜线和默认 HTTPS 端口会被归一化。配置无效或缺少宿主时返回 `unavailable`，不会尝试网络或登录。每个实例固定一个 origin/app；仅内存持有凭据，不向调用方暴露 token，也不跨实例共享凭据。

- `loginFromIntent()` 只能由上层明确的用户登录/重新确认意图调用。它先丢弃旧代凭据，取消旧代请求，然后向注入的宿主取新码。首次或已知同一 Hub 用户返回 `signed-in`；如果 Hub 用户 UUID 改变，则只返回 `confirm-identity`，新令牌暂不可用。相同 UUID 只确认这一次兑换所得的 Hub 身份，不证明未来微信账号不变。内核不保存业务写入意图，也不会重放写入。
- `confirmIdentity(confirmation)` 采用该实例当前代的待确认凭据，只接受上次登录返回的原对象，且只能采用一次。不确认时调用 `invalidate()` 丢弃。确认不重新登录，不触发网络或业务写入。
- `getMe()` 仅用当前未到期凭据请求服务端，不从本地身份返回授权。当前代 401、发现活动凭据已过期或返回身份不匹配时，丢弃当前代。`getMe()` 查询已发放的 Hub 会话，不证明当前宿主微信账号未变。
- `revokeCurrent()` 在发出撤销之前即清空本地授权并取消旧代工作。服务端成功则返回空结果；失败或取消意味着服务端结果可能未知，本地不会恢复凭据或重试。`invalidate()` 只清本地，不保证服务端撤销；保留已确认用户 UUID 仅用于下次显式登录的换号比较。保留同一实例可延续这项比较；销毁实例会丢失比较基线。
- 异步操作返回 `{ result, cancel }`。公开结果只有用户 UUID、确认句柄或脱敏错误；不返回原始错误、响应、请求头或诊断内容。取消后本地立即结算，不采用迟到结果；无法回滚服务端已经发生的副作用。

兑换每个码最多发起一次（即使发送失败或结果未知也不释放）。进程内共享一次性码账本，不存储到磁盘，也不按 origin/app 重发。达到 4096 次提交后在该模块实例剩余生命周期内拒绝新兑换，不淘汰旧码；重启后的新鲜码由宿主负责，服务端仍执行真正的一次性校验。这是有界且不依赖宿主验码能力的保守限制，不是服务端配额。

## 同代社区出口（仅组合层）

`createHubSessionClient(target, host, now, binding)` 用可信 `binding` 固定 `environment`、应用根下的 `pathPrefix` 及 `access` 范围策略。省略或无效则不提供出口；缺合格传输则即使配置有效也闭锁。`client.community` 结构兼容 R7 的 `CommunitySessionPort`：组合时 R7 必须匹配 `appBase` 和 `environment`。不要把 `binding`、`client` 或 `client.community` 交给页面；页面只消费 R7 的领域操作。配置改变时先失效并撤下原实例，不转移授权或在途动作。

- 平台固定 HTTPS origin、应用根和注册前缀，检查规范路径、查询、HTTP 方法及保留头，只接受已知传输策略；用校验后的数据构造单次请求。唯一 Bearer 在最终核对代次之后才由 B6 加入；不允许传入认证、Cookie 或环境头。产品范围策略只看方法、相对路径、查询及 JSON 快照，必须显式限定方法/路径/查询/负载及是否仅成员。合成装配允许新 R7 和 B2 `GET /topics/{topicId}/posts`，不允许 B2 搜索、旧路径、媒体、举报或其它产品。范围策略是可信组合配置，不是业务调用者可注册的回调。
- 冷启动、显式登录开始、换号待确认、宿主未知（调用 `invalidate()`）、退出、到期和当前代 401 都不是游客。只有组合方获得独立、明确的本地无会话决策，才调用 `confirmGuest()`。它只拒绝功能不可用（社区出口未装配、请求出口不可用）与已是目标状态（`already-set`），并返回带原因的分类结果；时序状态（登录或撤销在途、换号待确认、状态切换中）与快照引用变化不再构成拒绝理由。代价是这次确认会按 `transition` 的既有语义取消在途任务并清掉待确认的换号会话，用户需重新发起登录；因此不要在 `onChange` / `onTermination` 回调里重入它。不要在 401、404、依赖故障或丢失凭据后自动调用它。当前的组合决策只有两处，且不共用路径：成绩上报的 `guest.confirmGuestRound()`（本轮没有成员会话）与社区页打开的 `community.confirmGuestRead()`（本页按游客读公开列表，见 `features/community/hub-r7-integration.md`）。
- 代次在模块实例内不会在不同客户端之间复用。状态变更同步发布新快照，并取消旧任务一次；到期（含等号）在访问或结算时检查，不新增后台计时器。当前任务收到 401 时，内核先检查是否为合同挑战，封闭原代，再同步调用该任务自己的 `onTermination`，最后取消同代其余任务并通知订阅方。唯一 Bearer challenge、合同头及严格 `unauthorized` JSON 都通过才报告 `unauthorized`；畸形 401 报告 `invalid-401`，同样闭锁但不归因为需重新认证。回调只交脱敏终止原因，不交原响应；`result` 在两种情况下都拒绝。取消或换代后的旧 401 不触发回调、不清新代。404 和依赖故障仍交给产品解析，不降为游客或重发。取消句柄抛错则关闭实例。
- [合成测试](../../../tests/hub-session/session.test.ts)是当前唯一的 R7 + B6 装配示例；[R7 接线说明](../../features/community/hub-r7-integration.md)中的生产接线约束仍适用。这不是注册真实端口的证据。

## 宿主接线门槛

`HubSessionHost` 是受信任的注入边界，不是对 `wx.request` 或 `wx.login` 的能力声明。`requestOnce` 必须在发送前保证：只访问给定 URL，HTTPS 正常校验，拒绝任何跳转（含同源），不借用 Cookie 或自动附加凭据，不缓存、不自动重试/重放，有有限请求时限（统一取 `platform/wechat/hub-timeout.ts` 的 `HUB_REQUEST_TIMEOUT_MS`，默认 31000ms，必须严格大于 Hub 的服务端天花板），并返回真正取消原生任务的句柄。还需提供解码后的 JSON、无正文 204 和可辨认的响应头，且不把凭据写入日志、埋点或错误。**事后观察到 3xx、抑制 Promise 回调或设置同名选项都不能证明这些特性。** `requestLoginCode` 一个调用只启动一次取码，不能用缓存码或静默重试；若目标宿主不能取消实际取码任务，同样不能把忽略回调当作满足端口。这个模块只额外防御迟到回调。生产路径未注册，无可证实端口就保持关闭。

独立接线阶段应在目标微信版本、基础库、renderer 和设备上使用专用验收服务，用合成凭据和接收日志验证同源/跨源跳转零转发、缓存隔离、网络切换/超时下零重发及取消实际生效，并验证两账号切换的显式重新登录与换号确认。`checkSession`、前后台事件或旧 `/me` 不能当作宿主账号证明。如果平台没有所需的不可跳转、禁重放或取消能力，不使用直接宿主路径；由接线与平台 owner 单独设计并验收能满足同等约束的受控传输/宿主方案，否则继续阻断。不使用 CloudBase 回落，也不把匿名游客凭据当作 Hub Bearer。

## 本地验证与契约基线

```sh
node --test tests/hub-session/session.test.ts tests/community-hub-r7/client.test.ts
tsc --ignoreConfig --noEmit --strict --exactOptionalPropertyTypes --noUnusedLocals --noUnusedParameters --target ES2022 --module esnext --moduleResolution bundler --allowImportingTsExtensions --lib ES2022 src/platform/hub/*.ts src/features/community/hub-r7-*.ts src/features/community-author/hub-r7-author.ts
```

测试只使用合成宿主，不连接微信或 Hub。前端基线 `dev` 为 `6865ea3aebac498e31776fd14485d4cf461085c6`（`openspec/specs` 树 `d564d0bc3dd917926892c55e3706cc116d5b165e`）；Hub 读自 `dev` 的 `f045c4d6e3175130f2d76e297a39abb35c3f20e6`（`openspec/specs` 树 `e2a9539e3215f09a0be7553b859021982d39aa1f`，`miniapp-sessions/spec.md` blob `1a5b7887e67f8436a4da0ec39098a26f4fe92092`）。本切片未改变两仓主规格，也未执行宿主验收或两仓联调。
