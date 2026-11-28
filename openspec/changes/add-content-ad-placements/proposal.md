# Proposal

## Why

用户在帖子详情和话题页会继续阅读内容，测速历史较长时也会向下回看。这些页面可以在主要内容之后提供广告位置，同时给开始测速、复制网络信息、写回复和提交表单留出清晰的操作区。

## What Changes

- 在公开帖子详情的第二条有效回复之后、话题页的第三篇可见帖子之后、测速历史列表的第五条记录之后提供随内容滚动的广告位。
- 沿用测速、排行、社区列表和说明页的广告位置与测速期间的全局暂停规则。
- 到达广告位附近才开始加载，素材就绪且当前位置适合插入时才展示。空状态、不可用页面和操作弹层继续保持清晰。

## Capabilities

### New Capabilities

- `content-ad-placements` 定义新增内容页广告及其加载和展示条件。

### Modified Capabilities

## Impact

依赖 `add-mini-program-experience` 的统一广告规则。话题页广告随 `add-community-hashtags` 接入，带图帖子详情沿用 `add-community-post-images` 的公开和加载状态。 [产品文档](../../../docs/product/precision-speed.md#广告)
