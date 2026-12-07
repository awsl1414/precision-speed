# Proposal

## Why

用户完成测速后，需要理解结果、回看自己的记录，并在愿意时与近期公开成绩比较或分享网络体验。首版配套功能让用户一次测速后可以继续完成这些操作，并把登录安排在需要身份的操作上。

## What Changes

- 增加测速、排行、社区和说明四个一级入口，以及按操作触发的微信登录。
- 提供成功轮次的本机历史及当前网络详情，保留设备字段和已获准同一 Hub 公网出口手动自查；合格摘要默认向 Hub 私存，是否保存由 Hub 部署配置决定，客户端不提供用户开关。
- 提供近 7 天的公开记录和匿名同口径对比。登录本人可逐条认领、预览上榜和撤回，彼此独立。
- 提供网络体验和宽带套餐讨论、测速附件、回复、举报及内容下架。
- 在主功能可用后展示符合条件的页面广告。
- 单轮测速本身由并行变更 `add-network-speed-test` 定义和交付。本变更基于其成功结果和测量状态。

## Capabilities

### New Capabilities

- `mini-program-shell` 定义一级入口、使用权限和常见问题。
- `speed-test-history` 定义本机保留、回看和删除测速成绩。
- `network-information` 定义当前连接摘要、信号强度和两类 IP。
- `speed-test-ranking` 定义七天成绩池、个人对比和公开记录生命周期。
- `network-community` 定义讨论、测速附件、回复、举报和下架。
- `in-app-advertising` 定义广告展示条件与测速期间的处理。

### Modified Capabilities

## Impact

涉及小程序导航、设备本地历史、唯一 Hub 的身份、成绩与公开内容管理。交互与展示以正式设计为交付入口。 [Figma 正式设计](https://www.figma.com/design/h5kEfXMxmHn6mYVNgOKEPl/precision-speed?node-id=12-2749)
