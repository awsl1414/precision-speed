# Tasks

旧构建、云测试和 DevTools 结果为历史证据；括号内的原勾选不计本轮 Hub 进度。

## 1. 发帖与上传

- [x] 1.1 接入选图及草稿预览，验证 0–9 张、移除、设为首图、权限取消及无效文件反馈。发布构建已接入配图开关，草稿替身回归和 DevTools 沙箱文件实测通过。双端相册、相机和权限纳入 3.1 真机验收。 [草稿测试](../../../tests/community-media/selection.test.ts) · [微信平台验收](../../../tests/community-media-wechat/README.md#开发者工具实测) · [构建接线测试](../../../tests/community-author-client/images.test.ts)
- [ ] 1.2 F-COM-06：接 Hub F1 私有预留、暂存、封存；验证原槽恢复、停写和局部失败，不继续验证旧 COS 配置。

## 2. 审核和浏览

- [ ] 2.1 按 Hub 目标合同接入审核状态和「我的发帖」，覆盖通过、未通过、暂不可用、重新提交和作者删除。作者端已接入问题图替换与移除、原样重试和未公开帖确认删除。离线回归覆盖原草稿和附件复用、换号、版本冲突、回执重放及读图授权撤销。真实微信回调和对象权限由获准方另签，本仓不联调。 [作者页](../../../src/pages/community/mine.vue) · [草稿回归](../../../tests/community-author-client/images.test.ts) · [社区业务包冒烟](../../../tests/cloud-community-route/rich-sdk-smoke.mjs)
- [ ] 2.2 实现列表首图、详情图组和全屏预览，验证文字帖兼容、单图失败、原图可读与退出后的位置保留。投影与单图重试已有本地回归，待真机用长图验证全屏缩放、切图及返回位置。 [图组测试](../../../tests/community-media/read.test.ts) · [社区投影测试](../../../tests/community-client/client.test.ts)
- [ ] 2.3 在举报详情展示有权限的配图，验证未公开图片隔离、删除及下架后的访问撤销和元数据移除。举报配图已接入，授权撤销和净化已有本地回归，正式角色与精确案证授权待证，不代签。 [举报详情](../../../src/pages/moderation/detail.vue) · [授权回归](../../../tests/community-media-server/grants.test.ts) · [图片净化测试](../../../server/adapters/cloudbase/media-processing/tests/processing.test.ts)

## 3. 单仓与用户手测

- [ ] 3.1 按 Figma 和 OpenSpec 走查游客发帖到已公开的完整流程，覆盖 iOS、Android、蜂窝慢网及连续重试，运行项目检查和微信构建。项目检查和微信构建通过，DevTools 已覆盖沙箱文件及宿主接口探测，待双端发帖到公开走查。 [视觉状态索引](../add-mini-program-experience/visual-delivery.md#页面状态和验收截图) · [微信平台验收](../../../tests/community-media-wechat/README.md)

- [ ] 3.2 F-COM-06/07：装配真实消费、宿主替身、构建闭包，故障不走旧媒体；用户手测选图、长图、返回和慢网。
