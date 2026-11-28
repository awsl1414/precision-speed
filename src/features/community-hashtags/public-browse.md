# 社区话题读取接入

[话题规格](../../../openspec/changes/add-community-hashtags/specs/community-hashtags/spec.md) · [云查询契约](../../../openspec/changes/add-mini-program-experience/cloud-delivery.md) · [正式话题页设计](https://www.figma.com/design/h5kEfXMxmHn6mYVNgOKEPl/precision-speed?node-id=12-18480)

## 社区列表与详情

- 从 `public-runtime.ts` 调用 `openCommunityTopic(topicId)`。路由是 `/pages/community/topic?topicId=…`。栈内返回沿用微信页面栈。
- 列表可使用 `CommunityPostCard.vue`。向它传入帖子摘要，用 `@open` 接收 `postId`，用 `@topic` 接收 `topicId`。摘要中的 `topics` 是按发布顺序截取的前两项，每项是 `{ topicId, name }`。`moreTopics` 传余量整数（0–3，兼容文本版的 `false`），与话题服务的摘要投影一致。图片模块取得公开首图的 `thumb` 授权地址后，可通过 `cover-url` 传入。
- 详情在正文后渲染 `CommunityTopicTags.vue`，传入全量有序话题，用 `@select` 接收 `topicId`。旧帖向两个组件传空数组。
- 普通列表与详情通过社区客户端解码纯文字公开响应。缺失的图片和话题字段补为零项。列表接收前两项和余量，详情接收最多五个有序话题。列表使用独立的帖子与标签点击区，广告仍以第三篇帖子为锚点。

## 发帖

- 公共请求可直接调用 `searchCommunityTopics({ query, limit })`。空查询沿用服务端的近期话题排序，非空查询沿用服务端的精确、前缀、包含顺序。在查询成功且没有 `exactTopicId` 时才按既有名称校验决定是否提供创建入口。
- 异步选择器可用 `createTopicSearch(searchCommunityTopics, onChange)`。开启或输入时调用 `search(query)`，失败时调用 `retry()`，关闭和卸载时调用 `clear()`。如果输入有防抖，在新输入到达时先 `clear()`，使上一字词的结果失效。
- 话题页打开 `/pages/community/compose?topicId=…`，同时交接已读取的公开名称。发帖页在 `onLoad` 调用 `resolveTopicComposePrefill(options)`，只消费一次。没有内存交接的直接访问按 ID 读取公开名称。用 `prefillDraftTopic` 更新当前草稿并处理已满等结果。预填只在首次初始化时应用，等待名字期间仍需保留用户修改，分类由发帖人选择。遇到云读取失败可用同一 `topicId` 重试。

## 话题页与广告

- 公开总数取 `topic.publicPostCount`。分类筛选使用已加载快照，继续分页时仍传相同 `topicId` 和服务端游标。分页扫描结果可能暂时为空而仍有后续游标。
- 广告接入时在话题页循环中第三篇实际可见帖子后放置统一的 `InlineAd`，使用广告模块提供的滚动适配。

## 联测

- SDK 替身覆盖同页混合新旧帖、摘要顺序与余量、详情第五项进入聚合、跨分类倒序和微信导航栈调用。完整微信构建检查标签事件、帖子事件和广告锚点的 WXML 绑定。
- 待纯文字写入与发帖表单合入后，用联测环境发布含五个有序话题的文字帖，与一个零话题旧帖同页验证。分别从列表第二项和详情第五项进入聚合，切换分类并继续分页，返回原页面核对筛选和滚动位置。从话题页发帖时核对主话题预填及必选分类。用已授权账号删除测试帖，核对公开数量和空状态。
