# Hub B2 话题读取接线

话题页与发帖选择器消费冻结配对 `add-community-hashtags`、`adapt-community-to-miniapp-hub`（F7）与 Hub `a6fb957ed4f66d40d98fd6c024a3ee67fbfe61f3` 的两条普通 GET。`app` 是 Hub 应用段，不是微信 AppID；替身的应用、域名和账号不是可信登记。微信正式包未注册端口，没有写话题、发帖、旧云兼容或失败回退。

## 组合依赖与返回值

- `public-runtime.ts` 的 `bindCommunityTopics` 仅由受信组合层主动调用，一次绑定一个 HTTPS DNS origin、Hub app、部署标识及独立端口，不把环境变量或页面参数当作准入。替换绑定会销毁旧客户端、撤销旧搜索与游标、同步清空可见数据；搜索不随普通会话切换而失效。手动重试读取当前绑定，不携带上一绑定的数据。
- `topic.vue` 默认显示不可用并保留重试。有效聚合数据直接进入 `HubTopicPostCard.vue`；无图片、附件或旧作者入口，继续保留分类、广告锚点及显式的帖子/话题/返回导航。不会把旧云删除标记应用到 Hub 帖子。翻页保留空续页，只有 `nextCursor:null` 表示结束；重复游标视为协议失败。
- `ComposeTopicPicker.vue` 只在匿名查询成功后允许选用 Hub 返回的话题或添加本地新候选。查询失败不创建、不用历史名；改词和关闭取消在途查询，原正文和草稿由现有表单保留。预填传 ID 后实时按当前范围查询，且只有组合层明确允许沿用现有表单的 `canPrefillCompose` 与当前明确会话同时成立才读或导航；仅开放读端口不意味着可安全打开发帖页。换会话期间的预填回包丢弃，不采用旧页或 URL 中的名称，该门不是投稿授权。
- Hub 选项（含本地新名称）进入草稿时带同一部署来源，不与其他部署的选项合并。来源标记只用于部署隔离与去重，不是投稿开关：`prepareAuthorDraft` 把任一来源的话题按同一形状映射为 `{topicId}` 或 `{name}` 投给当前后端，不因来源保留草稿或拒绝发布。组合层已把发帖页接成 Hub 写入路径，`canPrefillCompose` 由当前会话决定是否沿用预填。旧资料和本机草稿可编辑，不作为 Hub 名称或写权限的证明。
- `createHubTopicClient`（`hub-topic-client.ts`）由组合层传入可信 `origin/app/environment`、端口及 R7 `postSummary` guard。客户端复用 B6 `appBase()`，锁定 HTTPS 权威与应用段，并校验每个端口各自绑定同一 `appBase/environment`。未提供或错配的端口只闭锁受影响入口。配置或能力撤回时销毁原实例，不把旧请求或游标转给新实例。
- `searchTopics({ query?, limit? })` 走独立 `AnonymousTopicPort`，只发 `/topics` 的 `query/limit`，即使已登录也不读取会话或经会话端口发送。校验沿用共享 Unicode 规则（含搜索允许的空、单字与连字符）；查询按原文字面编码，保留 Hub 的排序与计数。响应形状按 Hub `TopicSearch` 契约要求 `items` 与 `asOfMs` 同时存在：`asOfMs` 是本次读取快照的可信毫秒时点，属必返回字段，只能放进 required 校验；把它误当可省略键会让空结果也整份判违约。只有 `exactTopicId` 可省略；不自行推断命中。`503` 预算不足不是空结果。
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

Node 26.13.1、TypeScript 6.0.3：禁网定向 51/51（B2 16、R7 13、B6 18、Unicode 4），严格类型检查通过。组合用例由真实 B6 持有方和 R7/B2 客户端共享合成宿主，覆盖原任务归因、同代取消、视图和游标清理、换号及取消后迟到、匿名搜索隔离。禁网微信构建通过，产物未包含 B2 测试；未运行真实 HTTP、微信宿主或双仓联调。该组保持原 51 个测试。另见本页的应用入口验证。

启用前仍需共享宿主接线：独立零凭据 GET（无 Cookie、Authorization 或环境凭据），以及同一 B6 持有方的当前代、同代原子发送、失效通知和原生任务取消。两端口都须验证同源 HTTPS、零重定向/缓存/隐式重发、有限超时、严格 JSON（解码前拒绝重复键）、单值合同头和无敏感日志。正式 B2 的接收范围、已登记应用与真实微信验收不由替身代签；未验之前保持未装配，不以本交付勾选 OpenSpec 或确认整包退云。

## 应用入口验证与接管

禁网编译正式微信包（合成 Hub 与旧云配置同时存在），用 Node VM 执行实际产物，触发话题页 `onLoad`、选择器、手动重试，并监测宿主请求、登录、旧凭据读取及云调用。使用只在测试构建注入的合成端口执行相同页面/组件：公开 200/零帖/空页续翻/失效游标、404 与 503、独立匿名搜索及重试/取消、作用域变更、成员 401 清页，运行现有草稿域的预填与投稿拒绝。未验证真实渲染、宿主或 Hub 交易，不运行 Hub。

- `pnpm typecheck`、原 51 个用例的 Node 严格类型检查、定向 ESLint 和 `pnpm build` 通过。前端定向组合 111/111（含原 51 和实际编译入口 3 个）。独立额外旧查询 `tests/community-topic-client/client.test.ts` 在父提交复现 2/3：第 43 行在未同步的云请求记录形状上取 `op.startsWith`；此测试只覆盖未修改的旧查询和云适配，未删断言或修改该路径（该文件及其 2/3 失败用例已由 T46 在确认前端无调用方后删除，服务端话题路由改由 `tests/cloud-topics/reads.test.ts` 覆盖）。
- 直接剩余：社区广场已用 Hub 读取（`createHubCommunityReads`），两份卡片 `CommunityPostCard.vue` 与 `HubTopicPostCard.vue` 尚未收敛；详情仍用原社区读、全量话题标签及旧图片/附件；两者只复用 `openCommunityTopic` 导航。`public-client.ts` 的旧查询无正式话题入口调用，已连同其契约测试删除；原卡片依赖的摘要类型改由 `community/contracts.ts` 的 `PostSummary` 提供。旧云服务端路由已随 `server/` 删除。话题页上的帖子点击只显示「帖子详情暂不可用。」，不导航到既有详情：Hub 帖子 ID 与旧详情页的云查询标识不同域，转发后只会显示误导性的读取失败。详情页接管需要单列工位连同图片、附件和作者动作一起替换。发帖仍由原来 `compose.vue` 和作者模块维护，进表单已有的旧身份恢复属于原编排、不是搜索或预填的依赖；新话题页不在未授权时跳转触发它。
- 接管时先核受信匿名端口和 B6 宿主（游客决策、成员同代、失效/换号先清页、合法和非法 401 只归原请求），再授权实际表单入口，替换现有身份恢复、确认与提交。Hub 写应按原应用、部署、原主体、原草稿和原键查证丢响应，不把未知视为未提交；同 ID/同名不允许把 Hub 草稿或回执送旧云。Hub 写接管后移除旧作者边界的临时拒绝逻辑。媒体、附件和完整退云另验。
