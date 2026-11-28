# Tasks

## 1. 广告位

- [ ] 1.1 接入帖子详情广告位并保持写回复固定，验证零条、一条和两条以上回复，以及带图加载失败和举报弹层。门槛和图片待重试已有规则测试，详情页尚未挂载广告宿主。 [广告状态测试](../../../tests/advertising/session.test.ts) · [公开帖子详情](../../../src/pages/community/detail.vue)
- [ ] 1.2 接入话题与历史列表广告位，验证未达门槛、刚好达标、刷新和加载更多。历史已放置第五条后的锚点，话题页仍缺第三篇后的锚点。门槛有规则测试，待补相关页面的刷新及话题分页回归。 [列表门槛测试](../../../tests/advertising/session.test.ts) · [历史列表](../../../src/pages/history/index.vue) · [话题页](../../../src/pages/community/topic.vue)

## 2. 展示策略和验收

- [ ] 2.1 对已有和新增广告位使用统一的接近视口加载、迟到延后、关闭及错误处理，验证每页最多一处和原阅读位置保留。共享宿主已有迟到、关闭、失败及滚动补偿回归，待补其余页接线和宿主滚动验证。 [宿主测试](../../../tests/advertising/inline-ad-host.test.ts) · [页面接入规则](../../../src/features/advertising/README.md)
- [ ] 2.2 在微信真机上用实际广告模板复核六类浏览入口和测速待测、结果两态，覆盖写回复、登录、确认及测速全局暂停。当前无广告单元 ID，待管理员开通流量主并提供各页的内容流原生模板 ID。 [微信广告配置](../../../src/platform/wechat/advertising-config.ts) · [广告宿主接入说明](../../../src/features/advertising/ui/README.md)
