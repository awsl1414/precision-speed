# 内容流广告接入

从 `@/features/advertising` 导入 `createAdvertisingSession(page)`。每个页面停留创建一个会话。刷新、筛选和暂时打开操作界面时沿用该会话，退出当前页面停留后释放会话。只有下表页面创建广告会话。

| `page`       | `session.placement`             | 页面提供的就绪条件和有效计数                                                               |
| ------------ | ------------------------------- | ------------------------------------------------------------------------------------------ |
| `speedTest`  | `{ after: 'speedTestContent' }` | 待测或本次结果可用，锚点位于测速主操作、个人历史和当前网络信息之后                         |
| `ranking`    | `{ after: 'item', count: 3 }`   | 当前列表的公开成绩                                                                         |
| `community`  | `{ after: 'item', count: 3 }`   | 当前筛选的有效帖子                                                                         |
| `topic`      | `{ after: 'item', count: 3 }`   | 公开话题的可见帖子                                                                         |
| `publicPost` | `{ after: 'item', count: 2 }`   | 公开帖子可浏览，按当前可见有效回复计数，锚点位于正文、话题、配图、附件和第二条有效回复之后 |
| `history`    | `{ after: 'item', count: 5 }`   | 已加载的本机成功记录                                                                       |
| `about`      | `{ after: 'faq' }`              | 完整的常见问题可查看，锚点位于问答列表之后                                                 |

1. 业务、页面位置或操作状态变化时调用 `session.update(input)`。`contentReady` 表示当前主内容可用，`validItemCount` 是表中指定的当前有效条数，`publicPost` 在配图有待重试项时传入 `hasPendingImageRetry: true`。编辑、登录、回复、举报、确认等操作期间传入 `operationActive: true`。所有页面从同一个测速状态来源传入 `speedTestActive`。
2. `viewport: { anchorTop, height }` 使用相同的坐标单位。`anchorTop` 是内容流插入点到视口顶部的有符号距离，`height` 是视口高度。页面暂时隐藏或锚点不可测时传 `null`。首次加载和插入允许的范围是 `0 <= anchorTop <= 2 * height`。区块一旦插入就随内容滚动，直到页面暂停、业务条件失效、锚点不可测或素材关闭、失效。
3. `decision.canLoad` 为 `true` 时调用 `session.beginLoad()`，只在拿到 `request` 后启动平台加载。每次请求把返回的对象原样保存在回调里。`request.id` 可作为会话内的组件键，回调归属用 `request` 对象身份判定。
4. 用 `session.handlePlatformEvent({ type, request })` 传入 `loaded`、`failed` 或 `closed`。平台无填充按 `failed` 处理。`decision.paused` 表示业务或素材状态阻止广告。暂停时如果平台支持取消尚在加载的请求，确认取消后可传入 `cancelled`，恢复条件后可以重新申请。平台仍返回有效素材时可缓存 `loaded`。
5. 使用最近一次 `update` 或 `handlePlatformEvent` 返回的 `decision.shouldShow` 控制广告是否占据内容流空间。`status` 为 `idle`、`loading`、`ready`、`failed` 或 `closed`。素材暂时收起时保持可复用，失败和用户关闭均结束本次停留的广告投放。页面和平台适配负责更新锚点、维持阅读位置以及持有素材。

运行 `node --test tests/advertising/session.test.ts` 验证固定输入和事件序列。

规则来源为 [小程序广告规格](../../../openspec/changes/add-mini-program-experience/specs/in-app-advertising/spec.md) 和 [内容流广告规格](../../../openspec/changes/add-content-ad-placements/specs/content-ad-placements/spec.md)。
