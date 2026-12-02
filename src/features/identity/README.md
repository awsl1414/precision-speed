# 微信身份确认接入

`createIdentityClient(port)`（`index.ts`）只依赖 [`IdentityPort`](./contracts.ts)，具体传输由装配层按门控注入；同一环境的页面共用一个客户端实例。

- 旧云：`platform/wechat/cloud-runtime.ts` 用 `createWechatCloud(config)` 取得端口并导出 `cloudRuntime.identity`。配置需同时给出 `enabled: true` 和 `env`，云函数在首次调用时初始化，凭据按环境缓存在本机存储。
- Hub：`hub-identity.ts` 的 `createHubCommunityIdentity` 从 B6 会话与 `community/me/context` 投影同一份 `IdentitySnapshot`，由 `platform/wechat/hub-runtime.ts` 一次装配，社区页与举报维护页共用这一个实例。这里给出的凭据是 `hub:{代次}:{主体}` 派生句柄，只用于页面判断归属和清理私有视图；真实 Bearer 不出平台层，`canModerate` 也按 Hub 结论投影。

## 行为

- `currentSession()` 返回游客、登录中、失败、有效或失效状态。冷启动后通过 `refreshSession()` 核实缓存中的会话，页面也可在前台恢复时调用它刷新身份和维护角色。`currentCredential()` 提供通过校验且尚未到期的凭据。
- 页面收到用户对原操作的确认后才调用 `ensureSession(action)`。并发调用返回 `busy`。只有 `ready` 提供本次确认可用的凭据。维护动作在确认时会查询最新角色。
- 用 `subscribe()` 将 `snapshot.prompt` 交给 `IdentityLogin`。组件发出 `login` 和 `cancel`，分别调用客户端的 `login()` 与 `cancelLogin()`。页面卸载时取消自己打开的提示并解除订阅。
- 有原确认层时，页面继续保留该层，并在登录提示打开时为它设置 `covered`。页面按当前叠层状态调用 `syncTabBar`，并管理草稿、附件、原确认层与业务提交状态。
- 登录成功时先发布有效会话和关闭提示的快照，再返回 `confirm-again`。页面继续展示原待确认操作，下一次用户主动确认时再校验会话。可重试的登录失败保留提示和触发动作，取消会返回 `cancelled`。`failed` 返回云端错误或维护权限不足，供当前页面展示对应反馈。
- 业务调用返回 `AUTH_REQUIRED` 时，将该请求使用的凭据传给 `invalidateSession(sessionToken)`，保留当前操作供用户再次确认。该方法按凭据匹配，避免旧请求的响应清除新会话。
