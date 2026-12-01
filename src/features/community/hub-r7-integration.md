# Hub R7 文字／作者客户端接线

这是内部消费层，未连接现有页面或 `cloudRuntime`。合同来自固定前端基线 `0c93d2f7d75e37e593baf70a7f62d6e91a908203` 与冻结配对变更 [`adapt-community-to-miniapp-hub`](../../../openspec/changes/adapt-community-to-miniapp-hub/design.md) / Hub `add-precision-speed-community` 的设计、规格与 F1/F2/F3/F4/F6/F8/F9 夹具。只实现 R7 首发 12 个 method/path，不接话题、媒体、附件、举报或维护；当前无真实启用入口。

## 真实装配交给共享宿主工位

`createHubR7Community()`（`hub-r7-client.ts`）仅供接受可信配置的组合层调用。`origin/app/environment` 缺失、不匹配或能力未开放时不发送受影响操作；读与写可独立关闭。不要从页面、调试链接或服务响应更换权威。`capabilities` 是组合层传入的可用性，不是 Hub 的另一个社区注册开关。

B6 `createHubSessionClient()` 只有显式登录、换号确认、`getMe()`、撤销及本机失效；没有业务请求出口或公开凭据／身份代次。需要在**同一 B6 凭据持有方**提供 `CommunitySessionPort`，不能从社区复制令牌甚至通过存储取回它，也不能拿 `checkSession` 或旧 `/me` 证明微信未换号：

- 提供同一配置绑定的 `appBase/environment` 和 `current()`。`member` 必须是 B6 当前已确认且有效的同应用 UUID；真正无会话才用 `guest`，待确认、身份不可确定、过期/401 待重新验证或依赖故障用 `unavailable`。代次不可复用；退出、换号、过期、环境或访问权变化时同步通知 `onChange`。
- `requestOnce(expectedSession, request)` 必须在同一代检查发生之后才真正发出请求；只给对应 `member` 注入唯一 `Authorization: Bearer …`，游客完全不加认证头。需真实宿主验证 HTTPS、目标源约束、禁止所有重定向、无 Cookie、无缓存、有限时限、零隐式重发、实际取消原生任务，以及请求/响应中凭据不进入日志。必须返回可辨认的单值头与严格 JSON；JSON 重复成员（含嵌套）须在解码为 `body` 前拒绝，一旦折叠成 JS 对象客户端无法恢复重复键。`invalidateUnauthorized()` 只能清理捕获的当前代，不能清另一代或降为游客后自动重读。当前仅在替身证明接口行为，不声明 `wx.request` 能满足这些义务。
- 不在工厂或登录里自动读取或发送确认动作。会话通知到来时组合层清空旧视图、作者快照、游标及其它受保护缓存并取消未完任务；使用 `current()/isCurrent()` 守护调用方异步回填。失去处置权即禁用相应按钮。若环境配置被撤回，停用或销毁原实例，不将其原动作转发到另一个实例。临时停写且授权读仍开放时保留原实例。

## 页面写窗的使用方式

- 社区列表、详情与回复使用 `list/post/replies`，本人列表、详情和草稿用 `mine/myPost/draftStatus`，确认页可读 `context`。`nextCursor` 是客户端的作用域句柄，只用在原实例/代次/筛选/页长/路径；`null` 才结束。`CURSOR_INVALID` 或换代后丢弃游标，从新范围首屏明确刷新。响应毫秒取服务端字段，不用本机时间补造。
- 真实确认方提供一次动作的合法 `key` 和确认时刻 `startedAtMs`；`prepare*` 只存内存快照，不发 HTTP。发帖、回复与删回复分别使用 `prepareFirstPost/prepareReply/prepareDeleteReply`，删回复可附原父帖 ID 供只读查证（不上行到 DELETE）。作者页面使用 [`hub-r7-author.ts`](../community-author/hub-r7-author.ts) 的三个助手消费当前代的**原始** `myPost` 详情，不使用列表、公开版、昵称、旧/自造对象或 Vue 深代理作为权威。下架删除取当前版且不带 `unpublishedOnly`；被拒/审核暂不可用版删除保留该条件。`revise` 发确实编辑的文字字段，未提供的字段由 Hub 继承；审核、NFC/字素限制、有意义的规范变更及对应问题项判定由 Hub 作准，客户端不以 UTF-16 长度或本机归一化替代。不得剥离用户选择的富字段后调用文字接口。
- 一次显式确认才调用 `confirm(handle)`。`201` 首做、`200` 合同回执会明确保留原版，贴文校验首版或目标的下一版，删除只认 `{removed:true}`。确认后的移除由页面收口：退出对应集合同一条，并重新读可见状态，不靠普通 404 减计数。回执可见条件和一次副作用仍由 Hub 保证。限流按 `Retry-After` 等待；没有后台自动重放。
- 网络中断、取消、坏响应或依赖异常后保留原句柄，`inspectOriginal` 仅用同权威、同应用、同环境且当前重新验证的同 UUID 查原草稿、本人目标或原父帖/回复。它返回当前资源证据，不会把空草稿、同文回复、普通 404 或后来版本改判成动作结果。停写期间不能调用会发网的原操作。恢复写后仍仅能在原窗内由用户再确认原句柄；窗口截止、冲突或其它不明结果不要创建替换键。`superseded` 停止原键，但允许经当前版本重新确认真正的新业务动作；`unattributed` 停止原键并保留待查、无成功或失败认定。`discardUnsent` 只用于未发送的确认。客户端不持久化凭据、草稿或动作账本；进程/实例销毁后的待查交给后续恢复设计，不可以新实例换键代替恢复。

## 本地验证与界限

```sh
node --test tests/community-hub-r7/client.test.ts tests/hub-session/session.test.ts
tsc --ignoreConfig --noEmit --strict --exactOptionalPropertyTypes --noUnusedLocals --noUnusedParameters --target ES2022 --module esnext --moduleResolution bundler --allowImportingTsExtensions --lib ES2022 src/features/community/hub-r7-*.ts src/features/community-author/hub-r7-author.ts
```

Node v26.13.1 / TS 7.0.2：社区替身 13/13、基线 B6 9/9，定向源码类型检查和新测试的定向类型检查通过（测试引用 Pi 本地已有 `@types/node`）。两组用例分别验证消费层和共享会话，不是已接通的会话联验。没有连真实 Hub、微信、测速节点或其他外网，也没有构建、安装依赖、切换现有流量或运行真实授权/案件保全验收。无真实宿主、真实资格或可信配置仍须保持关闭；不据本切片勾选 OpenSpec 或判全包退云完成。
