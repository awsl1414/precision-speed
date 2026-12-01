# Tasks

旧构建、云测试和 DevTools 结果为历史证据；括号内的原勾选不计本轮 Hub 进度。

## 1. 发帖话题

- [x] 1.1 接入话题搜索、创建、去重和主话题调整，覆盖 0–5 项、名称校验及并发同名。 [话题草稿测试](../../../tests/community-hashtags/draft-topics.test.ts) · [名称校验测试](../../../tests/community-hashtags/topic-name.test.ts) · [同名并发测试](../../../tests/cloud-topics/lifecycle.test.ts)
- [x] 1.2 接入正文 `#` 触发和发帖表单入口，验证取消、恢复光标、登录回跳与图片上传失败时保留话题。正文处理和注入上传工厂的草稿回归通过。 [正文触发测试](../../../tests/community-hashtags/compose-body.test.ts) · [带图草稿测试](../../../tests/community-author-client/images.test.ts)

## 2. 公开浏览

- [x] 2.1 接入列表、详情和话题聚合页，验证前两项与溢出提示、跨分类、按时间排序、空状态、错误重试和借用话题发帖。 [公开投影与路由测试](../../../tests/community-client/client.test.ts) · [聚合页状态测试](../../../tests/community-topic-client/state.test.ts) · [空话题和排序测试](../../../tests/cloud-topics/reads.test.ts)
- [ ] 2.2 将聚合和计数接入公开生命周期，验证图帖审核通过前不可见、删除和下架后同步变化。已通过事务替身和富内容业务包冒烟，目标用 Hub 正式发布事务合同对照，本仓用替身，真实资质另签。 [事务测试](../../../tests/cloud-topics/lifecycle.test.ts) · [业务包冒烟](../../../tests/cloud-community-route/rich-sdk-smoke.mjs)
- [ ] 2.3 按 Figma 走查自定义话题与配图共用的流程，验证零话题旧帖和微信真机输入行为。已有旧帖兼容及输入处理的本地回归，待核对双端输入法、光标、胶囊避让和长列表滚动。 [视觉状态索引](../add-mini-program-experience/visual-delivery.md#页面状态和验收截图) · [公开投影测试](../../../tests/community-client/client.test.ts) · [光标回归](../../../tests/community-hashtags/body-trigger.test.ts)

- [ ] 2.4 F-COM-05：Hub 话题页、搜索、同版聚合以及预算/零帖在本仓替身中验收，保留用户手测，再删旧云边。

## 候选验收记录

- 前端 `432b84b` 在本仓禁网通过话题、文字、共享会话和词法共 51 项；话题搜索独立匿名，聚合按当前会话语义处理，仍未接真实页面或微信宿主。
- Hub `a6fb957` 的标准接口在 Hub 单仓独立验收，概要最多两项及 `remainingTopicCount`，详情保留全序；搜索非法输入用 `query` 问题字段，已知零帖与 `404`、`503` 分开。与前端冻结合同仅作静态核对，未进行跨仓联调，不代签 2.4。
