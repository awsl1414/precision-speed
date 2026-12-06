# Design

## Context

三处缺陷的证据与动机见 `proposal.md`。这里只记录影响实现选择的现状约束。

**下行读数。** `measurement-adapter.ts` 的下行有两条路径（直链 `Range` 分段、节点 `?size=` 分段串行），各自维护 `firstAt` / `lastCompletedAt` / `nodeLastAt` 等时刻。`windowStart()` 返回 `firstAt ?? startedAt`，而 `firstAt` 只在 `onChunkReceived` 内赋值；字节则分别在 `success`（`completedBytes` / `nodeBytes`）与分块回调（`segmentBytes` / `nodeSegmentBytes`）累加。抓包证明该宿主对带 `Content-Length` 的响应不回调分块，于是 `firstAt` 恒 `undefined`，窗口起点退化为 `startedAt`；但 `settle()` 用的终点是末个事件时间，而 `succeed()` 在达到预算时立刻用 `finishedAt - windowStart()` 结算——两个分支的字节覆盖范围不同。已确认的反交流程：字节在 `success` 里按整段累加，`onProgress` 只在分块回调里触发，因此`阶段进行中没有读数`与`结算时分子含多段、分母只含末段`是同一处设计的两个表现。

**登录提示。** 身份面 `ensureSession(action)` 把提示写入 `snapshot.prompt` 并 `publish()`；`subscribe()` 在注册时先同步回调一次 `getSnapshot()`。因此未消费的提示会滞留到下一个订阅者。`use-community-login-prompt.ts` 已经实现了正确的订阅方式，`detail` / `topic` / `mine` / `compose` 四个页面都在用；`src/pages/community/index.vue` 没有用。

**成绩溯源。** `original-round.ts` 在 `confirmed` 状态里持有 `receipt`（`resultId` / `resultRevision` / `retainedUntilMs` / `comparisonKey`），但只活在 `ReportingRound` 闭包里。`composeV1SpeedTest` 的 `reporting.status()` 只暴露 `kind`，`home` 视图完全不读它。`saveV1Completion` 写入的 `V1LocalRecord` 字段集合里没有任何远端标识，`parseResult` 也不接受它们。`hub-trusted.ts:788` 的 `readEvidence` 显式返回 `undefined` 并注明了原因：装配层「当前没有这两个来源」。比较与公开的 Hub 侧接口已定稿（`comparison_key` 绑定本轮、`publication-preview` → `publication` 两步确认），缺的只有客户端持有回执。

## Goals / Non-Goals

**Goals**

- 下行读数在两种宿主行为（回调分块 / 只在完成时交付整段）下都产出与真实传输一致的实时读数与结算读数。
- 登录提示由触发页消费，且不跨页滞留。
- 本机成绩持久持有远端私存事实，比较资格与公开入口从中读取，跨冷启动有效。

**Non-Goals**

- 不改 Hub 仓。比较与公开的接口、字段、窗口语义都已定稿。
- 不改测量协议（`Range` 分段 / `?size=` 分段串行 / 定长分段上传）、不改 `SPEEDTEST_CN_V3_METHOD_ID`。
- 不为「保存失败的成绩」补造远端事实；未保存的轮次就是不提供比较与公开。
- 不新增第二条后端路径，不做本地推算的伪回执。

## Decisions

### 决策 1：窗口起点统一为「该方向开始传输的时刻」，删除 `firstAt` 这条独立时间轴

把 `windowStart()` 从 `firstAt ?? startedAt` 改为该方向本次 `download()` / `upload()` 调用的 `startedAt`。理由：`startedAt` 是本方向所有字节的唯一共同起点——无论是分块回调还是段完成回调，都在它之后。`firstAt` 引入了一条平行的、只在一种宿主行为下存在的时间轴，正是它让分子分母覆盖区间错位。

代价：读数会把建连与首字节延迟计入分母，读数值比「只算传输态」略低。这是诚实的——测速窗口的定义本来就是墙钟窗口，Hub 的预算也按墙钟下发。

备选方案：保留 `firstAt` 但在 `success` 里也赋值。缺点是要维护两条时间轴的一致性，且「首字节时刻」在只回调完成的情况下根本不可知（完成回调的时刻是末字节）。放弃。

### 决策 2：段完成时也推进实时读数，而不是只靠分块回调

在节点路径的 `success` 分支里，继 `nodeBytes += delivered` 之后调用一次 `limits.onProgress(received(), at - windowStart())`；直链路径同理。理由：宿主不回调分块时，这是唯一的字节到达信号。已有的 `streamed` 标志本来就在区分这两种宿主行为，读数上报也应复用它——但不要 Gate 在 `streamed === false` 上，两种路径都报；重复上报无害，`report()` 已有节流与单调性检查。

保留分块回调里的上报：宿主回调分块时它提供更细的粒度。两者共用同一个 `received()` 与 `windowStart()`，所以口径天然一致。

### 决策 3：读取 `reporting.status()` 的回执，写入本机历史

`composeV1SpeedTest` 已经把 `currentReport` 握在手里。改为在 `localResult` 与 `dispatch()` 完成后，把 `report.status()` 走到 `confirmed` 时的 `receipt` 交给本机历史，更新对应记录。

时序问题：本机记录在 `retainCompletion` 里由测量成功就写入（先于上报），而回执要等 `PUT` 返回。因此绑定是一次**后续更新**，不是写入时的一次性字段。需要：

1. `V1LocalRecord` 增加可选溯源字段（`remote`），`parseResult` 接受并校验。
2. 本机历史增加一个「按记录 id 附加溯源」的写口，沿用现有「一次替换整份快照」的写入语义。
3. 记录 id 已由 `saveV1Completion` 返回并一路带到 `localHistory`，可作为关联键。

备选方案：等回执回来再一次性写入本机记录。缺点是把本机留存变成依赖网络的路径，保存失败或断网时本机读数会丢，违反「本机读数与远端保存解耦」的既有设计。放弃。

### 决策 4：溯源记录身份作用域，跨作用域失效

溯源结构里带上取得它的作用域标识。评估 `readEvidence(record, scope)` 时比对当前作用域；不匹配即视为无溯源。理由：换号后旧回执对当前主体无效，Hub 也会按 `deployment/app/subject` 拒绝。不清除本机记录，只是不再提供资格。

### 决策 5：`readEvidence` 由装配层用「本机记录 + 当前作用域」实现

`hub-trusted.ts` 的 `readEvidence` 从恒 `undefined` 改为：读出记录上的溯源 → 校验作用域匹配 → 校验保留截止未过 → 返回 `{ summary, attribution }`。`summary` 取自记录上的远端事实（`nodeId` / `methodId` / `completedAtMs` / 三个读数），**不要**用本机记录的 Mbps 重新换算 bps——本机记录是展示精度，远端事实是原始整数。这意味着溯源里要存原始 `downloadBps` / `uploadBps` / `latencyMs`，或存整份 `summary`。

选择：**存整份 summary**。理由是与 `ComparisonSummary` 形状一致，`registeredSummary` 的校验可以直接复用，且避免了「展示值反推原始值」的舍入问题。

`attribution` 取 `{ status: 'saved', comparisonKey, retainedUntilMs }`——保存成功就意味着已私存，比较请求带上 `comparisonKey` 让 Hub 排除本轮。

### 决策 6：列表页补齐订阅，并核对「提示跨页」的通用防线

列表页加 `useCommunityLoginPrompt` + `IdentityLogin`，与其余四页同构。同时核对：`pages/index/index.vue`（测速首页）不得订阅社区动作提示（它不触发社区写动作）；社区内所有 `guardOperation` 调用点必须有对应消费方。

关于「不跨页滞留」：`entered` 语义上，触发页卸载时应 `cancelLogin()` 清掉提示。但四个既有页面现在都没有这么做，它们依赖 `useCommunityLoginPrompt` 的 `dispose()` 只解订阅、不清提示。需要在共用的 hook 里补：卸载时若提示仍属本页触发的动作，则调用 `identity.cancelLogin()`。这样五处一致，且不需要各页分别实现。

## Risks / Trade-offs

- **读数略降** → 决策 1 会把建连延迟计入分母。若线上读数明显低于用户预期，那是测速窗口的定义问题，应在窗口口径层面讨论，不要退回两条时间轴。
- **溯源更新失败** → 本机记录写入成功但随后附加溯源失败（存储异常）。该记录此后不可比较、不可公开，但读数不丢。可接受，且用户重新测速即可。
- **旧记录没有溯源** → 本次变更前产生的本机记录都没有溯源，升级后一律不可比较。不迁移、不推断：那些成绩确实没有可核验的私存证据。文案需区分「未保存到远端」与「服务暂不可用」。
- **作用域标识的稳定性** → 若作用域标识本身不稳定（如每次启动变化），所有溯源都会失效。需确认装配层给出的作用域标识在同一主体下稳定。
- **提示滞留的修复面** → 在共用 hook 里调 `cancelLogin()` 会改变四个既有页面的行为。需确认卸载时清提示不会误伤「登录已完成后返回原页继续原动作」的路径。

## Migration Plan

无数据库或契约迁移。已有本机记录因缺少溯源而不可比较，属预期；不写迁移脚本。

上线顺序：先合读数修复（纯客户端行为），再合溯源（需要真实 Hub 回执验证），最后合提示修复（纯前端交互）。

回滚：三处改动互相独立，任一可单独回退。

## Open Questions

- 宿主不回调分块时，直链路径的「末个有效事件时间」是否可靠到能作为结算终点。抓包里直链未实测，需真机确认。
- 附加上下文：问题 1 里 7820.2 ms 那一段既可能是链路抖动，也可能是节点分段生成的固有延迟。读数修复后需要再看一次抓包，确认结算数值合理。
