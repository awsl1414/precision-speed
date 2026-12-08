# 社区话题浏览

[话题规格](../../../openspec/changes/add-community-hashtags/specs/community-hashtags/spec.md) · [话题页设计](https://www.figma.com/design/h5kEfXMxmHn6mYVNgOKEPl/precision-speed?node-id=12-18480) · [Hub 接线和验收](./hub-topic-integration.md)

- 社区广场和帖子详情通过 `openCommunityTopic(topicId)` 打开 `/pages/community/topic?topicId=…`，不交接话题名称。返回沿用微信页面栈。
- 广场已用 Hub 读取（`createHubCommunityReads`）；`CommunityPostCard.vue` 与 `HubTopicPostCard.vue` 两份卡片尚未收敛。广场卡片的话题标签取自 Hub 投影的两项 `topics` 和 `remainingTopicCount`，详情的 `CommunityTopicTags.vue` 仍消费既有社区服务并展示全部有序话题；两处的旧图片、作者和附件处理不属于话题页接线。
- Hub 聚合页用 `HubTopicPostCard.vue` 展示原投影的两项 `topics` 和 `remainingTopicCount`。分类筛选作用于已读取帖子，可继续加载同一聚合页。广告仍在第三篇符合筛选条件的帖子后。
- 从聚合页发帖时只传已读取话题的 ID。接线方明确允许进入既有表单时，表单使用 `resolveTopicComposePrefill` 从当前作用域重新查名。发帖选择器直接走 Hub 匿名搜索，成功空结果和查询失败分别显示。缺可信读取配置时，聚合及搜索均可手动重试，不回退旧查询。Hub 草稿可保留选择，不能交给旧投稿端。Hub 帖子 ID 不能由旧详情页解析，点击只提示详情暂不可用，不转发到会显示误导错误的旧页面。
