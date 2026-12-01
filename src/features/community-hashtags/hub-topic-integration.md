# Hub B2 话题读取接线

这是内部候选，只消费冻结配对 `add-community-hashtags`、`adapt-community-to-miniapp-hub`（F7）与 Hub `add-precision-speed-community` 的两条普通 GET。未注册页面、运行时或能力；没有写话题、发帖、旧云兼容或失败回退。参数 `app` 是 Hub 应用段，不是微信 AppID；替身的应用、域名和账号不是可信登记。

## 组合依赖与返回值

- `createHubTopicClient`（`hub-topic-client.ts`）由组合层传入可信 `origin/app/environment`、端口及 R7 `postSummary` guard。客户端复用 B6 `appBase()`，锁定 HTTPS 权威与应用段，并校验每个端口各自绑定同一 `appBase/environment`。未提供或错配的端口只闭锁受影响入口。配置或能力撤回时销毁原实例，不把旧请求或游标转给新实例。
- `searchTopics({ query?, limit? })` 走独立 `AnonymousTopicPort`，只发 `/topics` 的 `query/limit`，即使已登录也不读取会话或经会话端口发送。校验沿用共享 Unicode 规则（含搜索允许的空、单字与连字符）；查询按原文字面编码，保留 Hub 的排序、计数及可省略的 `exactTopicId`；不自行推断命中。`503` 预算不足不是空结果。
- `topicPosts(topicId, { limit?, cursor? })` 使用 [R7 约定的 `CommunitySessionPort`](../community/hub-r7-integration.md#真实装配交给共享宿主工位)。同代 `requestOnce` 由 B6 仅为当前成员附上唯一 Bearer。当前代的 `401` 由 B6 先关闭该代，再通过 `onTermination` 同步结算原任务：合法挑战映射为 `AUTH_REQUIRED`，坏挑战映射为 `PROTOCOL`；普通响应通道上的裸 `401` 一律为 `PROTOCOL`。会话变更通知使其他帖子任务返回 `SESSION_CHANGED`，丢弃旧游标，并让订阅方清除旧私有视图。缺端口、待验证或失效不视为游客；客户端不登录、降级或重读。`404` 不是零帖：已知话题 `200` 可返回计数零及空页。错误解码仍沿用共享协议，不透传原始错误正文，也不为尚未确认的问题字段增设专用映射。
- 概要先校验 `topics`（至多两项）和 `remainingTopicCount`（正数要求已有两项，总数不超过五），只剥离这两个字段后交给严格 R7 guard。不要传入宽松 guard；`moreTopics`、未装配的媒体/附件等不能当作合法概要。游客不能得到 `mine`。旧无话题帖需由 Hub 投影 `[]`/0，客户端不合成缺项。
- 仅 `nextCursor:null` 表示结束；空续页仍继续。游标是原实例内的对象句柄，保留原话题、页长、读者代次、`asOfMs` 和首屏起算的 30 分钟边界，不持久化、不序列化，也不转给 R7。收到 `CURSOR_INVALID` 或换会话后丢弃原游标，显式从当前范围首屏重读。调用方通过 `onSessionChange()` 清空旧页与句柄，并用 `current()/isCurrent()` 和自己的视图代次保护异步回填；输入更新、离开页面或换话题应主动 `cancel()` 对应任务。会话通知取消帖子任务但不打断匿名搜索；`dispose()` 则终止两类任务。

## 验证与剩余工作

B2 合成测试位于 `tests/community-hashtags/`，不属于 `src/` 下的小程序应用编译范围。`pnpm typecheck` 检查小程序；在仓库根目录另运行以下两条命令，分别执行 Node 测试并用项目的 TypeScript 和 `@types/node` 做严格检查。

```sh
sandbox-exec -p '(version 1) (allow default) (deny network*)' node --test \
  tests/community-hashtags/hub-topic-client.test.ts \
  tests/community-hub-r7/client.test.ts tests/hub-session/session.test.ts \
  tests/community-hashtags/topic-name.test.ts

pnpm exec tsc --ignoreConfig --noEmit --strict --exactOptionalPropertyTypes --noUnusedLocals --noUnusedParameters \
  --target ES2022 --module esnext --moduleResolution bundler --allowImportingTsExtensions --lib ES2022 \
  --types node \
  tests/community-hashtags/hub-topic-client.test.ts \
  tests/community-hub-r7/client.test.ts tests/hub-session/session.test.ts \
  tests/community-hashtags/topic-name.test.ts
```

Node 26.13.1、TypeScript 6.0.3：禁网定向 51/51（B2 16、R7 13、B6 18、Unicode 4），严格类型检查通过。组合用例由真实 B6 持有方和 R7/B2 客户端共享合成宿主，覆盖原任务归因、同代取消、视图和游标清理、换号及取消后迟到、匿名搜索隔离。禁网微信构建通过，产物未包含 B2 测试；未运行真实 HTTP、微信宿主或双仓联调。本候选未接旧云或正式页面，现有流量不变。

启用前仍需共享宿主接线：独立零凭据 GET（无 Cookie、Authorization 或环境凭据），以及同一 B6 持有方的当前代、同代原子发送、失效通知和原生任务取消。两端口都须验证同源 HTTPS、零重定向/缓存/隐式重发、有限超时、严格 JSON（解码前拒绝重复键）、单值合同头和无敏感日志。正式 B2 的接收范围、已登记应用与实际页面/微信验收不由替身代签；未验之前保持未装配，不以本交付勾选 OpenSpec 或确认整包退云。
