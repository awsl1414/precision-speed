# Design

## 目标与边界

把「需要登录」从分散的判断改为一处声明加一处执行，并让登录成功继续原动作。改动只在身份与社区模块的协作面上，不动 Hub 契约、不动准备—确认协议、不动测速模块。

## 动作声明

`src/features/identity/gate.ts` 维护动作目录：

```ts
type GateOperation
  = | 'community.browse' | 'community.viewPost' // 读，无需登录
    | 'community.publishPost' | 'community.reply'
    | 'community.delete' | 'community.report' // 写，需要登录
```

每个动作声明 `requiresAuth` 与提示用的身份动作键（`IdentityAction`）。读动作没有身份动作键：它们没有登录提示，也不需要身份投影。

页面拿到的动作声明是只读对象 `{ op, requiresAuth, prompt? }`，`requiresAuth` 不从环境或页面状态推断，避免同一动作在不同页面出现两种要求。

## 执行入口

`createIdentityGate(identity)`：

- `execute(动作, run)`：判定顺序见下，通过后执行 `run`。
- `guard(动作)`：入口用，只判断能不能继续。
- `executeOperation(动作名, run)`、`guardOperation(动作名)`：按名字申明再执行，页面入口用这两个。

判定顺序：

1. `requiresAuth === false` → 直接 `run()`，不读会话、不弹提示。
2. `requiresAuth === true` 且 `identity.currentCredential()` 非空 → 直接 `run(credential)`。`currentCredential` 是同步投影读取，不发请求；因此已登录路径零额外开销。
3. 否则 `await identity.ensureSession(action.prompt)`：
   - `ready` → `run(credential)`
   - `confirm-again`（登录成功）→ 重读 `currentCredential()`，非空即 `run()`。这一步就是「登录后自动继续」，不需要页面再拦一次。
   - `cancelled` → 不执行
   - `busy` → 不执行，页面沿用「另一项操作正在确认」的说法
   - `failed` → 不执行，用「暂时无法核验登录状态，请稍后重试。」（`UNAVAILABLE`）或「登录已失效，请重新登录。」（`AUTH_REQUIRED`）

`GateOutcome` 是 `{ status: 'ready' | 'cancelled' | 'busy' | 'failed', credential?, message?, error? }`。页面只看 `status` 和 `message`，不解析错误码。

### 为什么不用 `ensureSession` 兜底一切

`ensureSession` 在成员会话下会顺带触发 `me/context` 读取（昵称与维护能力）。在入口处用它做判断，会把「点一下发帖按钮」变成一次请求，违反零额外开销。入口只读投影；`ensureSession` 只用在没有会话时走登录。

## 入口拦截

| 入口   | 文件                                                                                             | 校验的位置                                          |
| ------ | ------------------------------------------------------------------------------------------------ | --------------------------------------------------- |
| 发帖   | `src/pages/community/index.vue`、`src/community/pages/topic.vue`、`src/community/pages/mine.vue` | `compose()` 打开页面前                              |
| 写回复 | `src/community/pages/detail.vue`                                                                 | `openReply()` 打开输入框前                          |
| 删除   | `src/community/pages/detail.vue`                                                                 | `offerDeletePost`/`offerDeleteReply` 打开删除确认前 |
| 举报   | `src/community/pages/detail.vue`                                                                 | `openReport()` 打开举报前                           |

入口用 `guard`，写请求仍由 `hub-write.ts` 的 `confirm` 经 `execute` 执行。两层共用同一份动作目录：入口是「动作开始的地方」，执行入口是「动作真正发出去的地方」，都不是各自的判断。

## 写路径接入

`hub-write.ts` 的 `confirm` 原来自己做 `ensureSession` + 句柄比对，现在改为：

写入器把原来的「校验会话 + prepare + confirm」整段作为 `run` 交给 `gate.execute`：
`run` 收到的凭据就是这一轮要用的凭据，不需要在写入器里再读一次会话。

`authorize`（归属校验）仍在 `execute` 内部执行：它依赖动作真正要发生时的一致状态，不能提前到入口。准备分支（`WritePreparation`）不动。

## 文案

`src/features/identity/index.ts` 维护三份说法：

- `identityDescriptions[action]`：登录弹层的说明，读作「需要登录后才能<动作>。」
- `loginRequirementMessage(action)`：「需要登录后才能<动作>。」用于入口拦截后不弹层时的行内提示
- `authFailureMessage(error)`：「登录已失效，请重新登录。」「暂时无法核验登录状态，请稍后重试。」

`hub-write.ts`、`write.ts`（`AUTH_REQUIRED` 分支）与 `draft.ts`（上传时鉴权失效）都指向这里，不再各写一份。

## 验收与证据

- 单元测试：动作目录、`execute` 的一轮判定（直接执行 / 弹登录后继续 / 取消 / 失败）、已登录零请求。
- 契约测试：未登录点写入口时，事件序列里没有任何写请求。
- 端到端：WeChat DevTools 手动走读（本机是否有 DevTools 条件见交付报告）。

## 不做

- 不改排行、历史与成绩公开路径（它们已用 `ensureSession`，不属于本次范围）。
- 不改准备—确认协议与 Hub 接口。
- 不引入「登录后自动重放被后端拒绝的请求」：会话过期仍要用户重新登录，避免把一次拒绝变成自动重试。
