# Proposal

## Why

「网络体验」和「宽带套餐」适合快速浏览，但用户讨论的具体问题会不断变化。让发帖人自建或选择话题，可以把分散的经验归到同一个入口。

## What Changes

- 保留现有分类，发帖可关联 0–5 个自定义话题。第一项为主话题。
- 从发帖表单搜索已有话题或输入新名称。输入 `#` 可打开话题选择。
- 列表提供话题入口，详情展示全部关联话题。话题页按最新帖子聚合，同话题可继续发帖。
- 公开话题及其帖子数以公开帖子为准。带图帖子进入审核时保留话题关联，公开后才进入话题页。

## Capabilities

### New Capabilities

- `community-hashtags` 定义自定义话题、帖子关联和话题聚合浏览。

### Modified Capabilities

## Impact

涉及发帖、社区列表、帖子详情及话题聚合页。依赖 `add-mini-program-experience` 的发帖和权限规则，可与 `add-community-post-images` 组合使用。 [产品文档](../../../docs/product/precision-speed.md#自定义话题)

目标包按 [`adapt-community-to-miniapp-hub`](../adapt-community-to-miniapp-hub/proposal.md) 接入标准 Hub；旧云只作历史，不并行兼容或回退。保留原交互，采用前端单仓验证及用户手测。
