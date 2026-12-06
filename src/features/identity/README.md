# 微信身份确认接入

身份面是 [`IdentitySurface`](./contracts.ts)，只有两个实现：

- Hub：`hub-identity.ts` 的 `createHubCommunityIdentity` 从 B6 会话与 `community/me/context` 投影同一份 `IdentitySnapshot`，由 `platform/wechat/hub-runtime.ts` 一次装配，社区页与举报维护页共用这一个实例。这里给出的凭据是 `hub:{代次}:{主体}` 派生句柄，只用于页面判断归属和清理私有视图；真实 Bearer 不出平台层，`canModerate` 也按 Hub 结论投影。
- 闭锁：`closed.ts` 的 `createClosedIdentity` 供未装配 Hub 的构建使用。它不读本机存储、不发请求、不登录，`ensureSession` 一律返回可重试的 `UNAVAILABLE`，页面按既有失败文案呈现。

`identityDescriptions`（`index.ts`）是登录提示的统一文案来源。

## 动作声明与单一执行入口

「哪些动作需要登录」写在 [`gate.ts`](./gate.ts) 的动作目录里，页面不自己判断会话：

| 动作                                                                               | 需要登录 |
| ---------------------------------------------------------------------------------- | -------- |
| `community.browse`（浏览列表、切筛选）、`community.viewPost`（看详情与回复）       | 否       |
| `community.publishPost`、`community.reply`、`community.delete`、`community.report` | 是       |

`createIdentityGate(identity)` 给出两个入口：

- `guard(action)`：入口用。需要登录且当前没有会话时弹出该动作的登录提示，登录成功后返回 `ready`，调用方接着做原来的事。
- `execute(action, run)`：执行用。判定顺序是「不需要登录→直接跑」「已有会话→直接跑，不发请求」「没有会话→走登录，成功后继续跑」。

`currentCredential()` 是同步投影读取，不发请求，所以已登录路径零额外开销。不要用 `ensureSession` 当入口判断：成员会话下它可能触发一次 `me/context` 读取。`ensureSession` 只用在真的需要登录的时候。

登录成功后 `ensureSession` 返回 `confirm-again`。写操作不再因此停住：`execute` 在 `confirm-again` 之后重读凭据并继续原动作，用户不需要把同一次点击再做一遍。

三态文案由 `index.ts` 统一给出，不要在各模块另写：从未登录用「需要登录后才能<动作>。」（`loginRequirementMessage`），会话过期用「登录已失效，请重新登录。」，网络失败无法核验用「暂时无法核验登录状态，请稍后重试。」（`authFailureMessage`）。

## 行为

- `currentSession()` 返回游客、登录中、失败、有效或失效状态。Hub 投影的会话由 B6 代次与 401 终止保证，`refreshSession()` 不再额外发请求，页面也可在前台恢复时调用它刷新身份和维护角色。`currentCredential()` 提供通过校验且尚未到期的凭据。
- 页面收到用户对原操作的确认后才调用 `ensureSession(action)`。并发调用返回 `busy`。只有 `ready` 提供本次确认可用的凭据。维护动作在确认时会查询最新角色。
- 用 `subscribe()` 将 `snapshot.prompt` 交给 `IdentityLogin`。组件发出 `login` 和 `cancel`，分别调用客户端的 `login()` 与 `cancelLogin()`。页面卸载时取消自己打开的提示并解除订阅。
- 有原确认层时，页面继续保留该层，并在登录提示打开时为它设置 `covered`。页面按当前叠层状态调用 `syncTabBar`，并管理草稿、附件、原确认层与业务提交状态。
- 登录成功时先发布有效会话和关闭提示的快照，再返回 `confirm-again`。经 `execute` 执行的写动作会接着重读凭据并继续，入口拦截也已经由 `guard` 放行；直接调 `ensureSession` 的老路径仍保留「用户再次确认」的语义，不要依赖它做自动重放。可重试的登录失败保留提示和触发动作，供用户在弹层里重试；失败态的在途确认已结算，用户点「返回」时 `cancelLogin()` 会清掉这条提示，否则弹层关不掉、`ensureSession` 又因提示已存在只回 `busy`。有在途确认时取消会返回 `cancelled`。`failed` 返回云端错误或维护权限不足，供当前页面展示对应反馈。
- 业务调用返回 `AUTH_REQUIRED` 时，将该请求使用的凭据传给 `invalidateSession(sessionToken)`，保留当前操作供用户再次确认。该方法按凭据匹配，避免旧请求的响应清除新会话。
