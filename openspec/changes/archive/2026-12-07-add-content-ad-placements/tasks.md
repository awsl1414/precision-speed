# Tasks

## 1. 广告位

- [x] 1.1 接入帖子详情广告位并保持写回复固定。本地验证零条、一条和两条以上有效回复的门槛，覆盖待重试图片、操作暂停及固定栏可读区域。 [列表回归](../../../tests/advertising/inline-ad-list.test.ts) · [宿主测试](../../../tests/advertising/inline-ad-host.test.ts) · [公开帖子详情](../../../src/community/pages/detail.vue)
- [x] 1.2 接入话题与历史列表广告位。话题按筛选和移除后的可见帖子计数，在分页达标、刷新降至门槛以下及恢复后分别验证；历史沿用第五条后的锚点和门槛回归。 [列表回归](../../../tests/advertising/inline-ad-list.test.ts) · [列表门槛测试](../../../tests/advertising/session.test.ts) · [历史列表](../../../src/history/pages/index.vue) · [话题页](../../../src/community/pages/topic.vue)

## 2. 展示策略和验收

- [ ] 2.1 对已有和新增广告位使用统一的接近视口加载、迟到延后、关闭及错误处理，验证每页最多一处和原阅读位置保留。各页已接入统一宿主，本地已验证迟到、关闭、无填充及滚动补偿算法，待微信宿主验证真实滚动和素材变高收起。 [宿主测试](../../../tests/advertising/inline-ad-host.test.ts) · [页面接入规则](../../../src/features/advertising/README.md)
- [ ] 2.2 在微信真机上用实际广告模板复核各浏览入口和测速待测、结果两态，覆盖写回复、登录、确认及测速全局暂停。待管理员开通流量主并提供七处内容流原生模板广告单元 ID。 [微信广告配置](../../../src/platform/wechat/advertising-config.ts) · [广告宿主接入说明](../../../src/features/advertising/ui/README.md#微信构建配置)
