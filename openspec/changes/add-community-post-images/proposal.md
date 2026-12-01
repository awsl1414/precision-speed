# Proposal

## Why

讨论网速波动和宽带套餐时，测速截图、路由器照片和套餐说明能帮助读者理解现场情况。社区需要让发帖人补充这些图片，同时保持文字列表的浏览效率。

## What Changes

- 发帖可选添加图片，支持从相册选择或拍照、预览、移除和设为首图。图片可与测速附件一起使用。
- 确认发布后上传图片。显示上传进度，失败时保留草稿并允许重试。
- 带图帖子在图片审核通过后公开。作者可从「我的发帖」跟进状态，在未通过时修改后重新提交。
- 公开列表显示一张首图和图片数量。详情显示全部图片并支持全屏查看。
- 本变更依赖 `add-mini-program-experience` 的发帖、权限及内容处理能力。正文依然必填，回复沿用现有文字流程。

## Capabilities

### New Capabilities

- `community-post-images` 定义帖子配图选择、发布、审核、公开浏览以及访问权限。

### Modified Capabilities

## Impact

涉及社区列表、发帖、帖子详情、作者发布记录及举报详情。实施时需要验证微信真机的媒体选择、上传与审核链路。产品看稿见[精准测速产品文档](../../../docs/product/precision-speed.md#帖子配图)。

目标包按 [`adapt-community-to-miniapp-hub`](../adapt-community-to-miniapp-hub/proposal.md) 接入标准 Hub；旧云只作历史，不并行兼容或回退。保留原交互，采用前端单仓验证及用户手测。
