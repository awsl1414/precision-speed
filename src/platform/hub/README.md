# Hub 传输与会话内核

本模块只实现 Hub `miniapp-sessions` 的 `POST /api/v1/apps/{app}/sessions`、`GET /api/v1/apps/{app}/me` 和 `DELETE /api/v1/apps/{app}/sessions/current`。应用、页面及现有云端调用没有引用这里；不新增环境变量、配置开关、持久化或替代认证。社区、成绩和测速的产品端点不属于本模块。

## 下游接口

入口为 `createHubSessionClient({ origin, app }, host?, now?)`。装配方从现有可信配置取得 origin/app，不接受页面输入、服务响应或外链提供的地址。这里只接受 HTTPS DNS 名及可选端口，不含非根路径、userinfo、查询或片段；根斜线和默认 HTTPS 端口会被归一化。配置无效或缺少宿主时返回 `unavailable`，不会尝试网络或登录。每个实例固定一个 origin/app；仅内存持有凭据，不向调用方暴露 token，也不跨实例共享凭据。

- `loginFromIntent()` 只能由上层明确的用户登录/重新确认意图调用。它先丢弃旧代凭据，取消旧代请求，然后向注入的宿主取新码。首次或已知同一 Hub 用户返回 `signed-in`；如果 Hub 用户 UUID 改变，则只返回 `confirm-identity`，新令牌暂不可用。相同 UUID 只确认这一次兑换所得的 Hub 身份，不证明未来微信账号不变。内核不保存业务写入意图，也不会重放写入。
- `confirmIdentity(confirmation)` 采用该实例当前代的待确认凭据，只接受上次登录返回的原对象，且只能采用一次。不确认时调用 `invalidate()` 丢弃。确认不重新登录，不触发网络或业务写入。
- `getMe()` 仅用当前未到期凭据请求服务端，不从本地身份返回授权。当前代 401、发现活动凭据已过期或返回身份不匹配时，丢弃当前代。`getMe()` 查询已发放的 Hub 会话，不证明当前宿主微信账号未变。
- `revokeCurrent()` 在发出撤销之前即清空本地授权并取消旧代工作。服务端成功则返回空结果；失败或取消意味着服务端结果可能未知，本地不会恢复凭据或重试。`invalidate()` 只清本地，不保证服务端撤销；保留已确认用户 UUID 仅用于下次显式登录的换号比较。保留同一实例可延续这项比较；销毁实例会丢失比较基线。
- 异步操作返回 `{ result, cancel }`。公开结果只有用户 UUID、确认句柄或脱敏错误；不返回原始错误、响应、请求头或诊断内容。取消后本地立即结算，不采用迟到结果；无法回滚服务端已经发生的副作用。

兑换每个码最多发起一次（即使发送失败或结果未知也不释放）。进程内共享一次性码账本，不存储到磁盘，也不按 origin/app 重发。达到 4096 次提交后在该模块实例剩余生命周期内拒绝新兑换，不淘汰旧码；重启后的新鲜码由宿主负责，服务端仍执行真正的一次性校验。这是有界且不依赖宿主验码能力的保守限制，不是服务端配额。

## 宿主接线门槛

`HubSessionHost` 是受信任的注入边界，不是对 `wx.request` 或 `wx.login` 的能力声明。`requestOnce` 必须在发送前保证：只访问给定 URL，HTTPS 正常校验，拒绝任何跳转（含同源），不借用 Cookie 或自动附加凭据，不缓存、不自动重试/重放，有有限请求时限，并返回真正取消原生任务的句柄。还需提供解码后的 JSON、无正文 204 和可辨认的响应头，且不把凭据写入日志、埋点或错误。**事后观察到 3xx、抑制 Promise 回调或设置同名选项都不能证明这些特性。** `requestLoginCode` 一个调用只启动一次取码，不能用缓存码或静默重试；若目标宿主不能取消实际取码任务，同样不能把忽略回调当作满足端口。这个模块只额外防御迟到回调。生产路径未注册，无可证实端口就保持关闭。

独立接线阶段应在目标微信版本、基础库、renderer 和设备上使用专用验收服务，用合成凭据和接收日志验证同源/跨源跳转零转发、缓存隔离、网络切换/超时下零重发及取消实际生效，并验证两账号切换的显式重新登录与换号确认。`checkSession`、前后台事件或旧 `/me` 不能当作宿主账号证明。如果平台没有所需的不可跳转、禁重放或取消能力，不使用直接宿主路径；由接线与平台 owner 单独设计并验收能满足同等约束的受控传输/宿主方案，否则继续阻断。不使用 CloudBase 回落，也不把匿名游客凭据当作 Hub Bearer。

## 本地验证与契约基线

```sh
node --test tests/hub-session/session.test.ts
tsc --ignoreConfig --noEmit --strict --target ES2022 --module esnext --moduleResolution bundler --allowImportingTsExtensions --lib ES2022 src/platform/hub/*.ts
```

测试只使用合成宿主，不连接微信或 Hub。前端基线 `dev` 为 `6865ea3aebac498e31776fd14485d4cf461085c6`（`openspec/specs` 树 `d564d0bc3dd917926892c55e3706cc116d5b165e`）；Hub 读自 `dev` 的 `f045c4d6e3175130f2d76e297a39abb35c3f20e6`（`openspec/specs` 树 `e2a9539e3215f09a0be7553b859021982d39aa1f`，`miniapp-sessions/spec.md` blob `1a5b7887e67f8436a4da0ec39098a26f4fe92092`）。本切片未改变两仓主规格，也未执行宿主验收或两仓联调。
