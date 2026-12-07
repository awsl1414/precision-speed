# Proposal

## Why

用户裁定「所有用户（含游客）成绩都上报」，但微信上报端口只接受成员主体：`readAuthorization()` 要求
`kind === 'member'`，出站也只在成员快照下经唯一 Bearer 发出。游客轮因此一律只存本机。
Hub 侧早已交付 `POST /precision-speed/results/guest-credentials` 与 `Authorization: PrecisionGuest <token>`
（T89 `cd63c46`），前端也已写好签发请求与解析（`platform/hub/guest-credential.ts`），但没有任何调用方，
这条能力一直悬空。T93 的 `wire-result-reporting-ports` 已把这一项记为 5.2「另立变更」。

## What Changes

- 微信上报端口新增游客路径：游客主体在首次需要时签发一次 `PrecisionGuest` 凭证，缓存在端口实例内
  （不落盘、不进会话内核），过期或 401 时重签一次；游客成绩经成绩出口的游客档位带
  `Authorization: PrecisionGuest <token>` 出站，成员仍走唯一 Bearer。
- 成绩出口新增游客档位 `requestAsGuest(token, request)`：只在 `guest` 快照下出站，按同一套路径、查询与头策略
  校验，按最小权限只放行保存与查询原 save 回执（发布、撤回、认领仍只对成员开放），并在最终出站绑定游客认证。
  游客令牌 401 原样交回调用方重签，不关闭成员会话、不改快照。
- 游客失败语义：签发 404/501 降级为本机只存且本实例不再重试；429 按 `Retry-After` 退避、本轮不上报；
  令牌或上报 401 重签一次再发一次，重签不成按未上报收敛；上报 `disabled` 仍只报 disabled、不重发。
- 组合方（受信装配）在「本轮没有成员会话」时给出显式本地决定，确认游客；端口自己不会把 `unavailable`
  当成游客。游客凭证是**上报专用的匿名归属桶**，不是对「当前用户是游客」的身份断言，不改变会话内核对
  身份的认定：社区发帖、举报、维护仍只接受成员会话。

## Capabilities

### New Capabilities

- result-reporting：游客主体的凭证来源、出站档位与失败降级。

### Modified Capabilities

无。会话内核、成员路径与成绩核心的判定逻辑均不改变。

## Impact

`src/platform/wechat/reporting-port.ts`、`src/platform/wechat/hub-trusted.ts`、
`src/platform/hub/{results-port,index}.ts`；新增 `tests/result-reporting/reporting-port-guest.test.ts`
并扩写 `tests/hub-trusted/results-port.test.ts`。不改 Hub 仓，不新增开关，不改会话内核身份语义。
