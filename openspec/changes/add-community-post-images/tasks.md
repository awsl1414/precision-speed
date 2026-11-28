# Tasks

## 1. 发帖与上传

- [x] 1.1 接入选图及草稿预览，验证 0–9 张、移除、设为首图、权限取消及无效文件反馈。发布构建已接入配图开关，草稿替身回归和 DevTools 沙箱文件实测通过。双端相册、相机和权限纳入 3.1 真机验收。 [草稿测试](../../../tests/community-media/selection.test.ts) · [微信平台验收](../../../tests/community-media-wechat/README.md#开发者工具实测) · [构建接线测试](../../../tests/community-author-client/images.test.ts)
- [ ] 1.2 接入登录后的私有上传及进度显示，验证登录回跳、停止上传、单图失败重试和重复提交。发布构建已读取云环境、读图 HTTPS origin 和 COS 上传 origin，本地回归通过。待注入三个实际值后验证私有 COS 上传和慢网进度。 [上传和回跳测试](../../../tests/community-author-client/images.test.ts) · [小程序配图构建配置](../../../server/adapters/cloudbase/README.md#小程序配图构建配置)

## 2. 审核和浏览

- [ ] 2.1 验证目标微信环境的媒体审核、回调和对象权限，实现审核状态和「我的发帖」，覆盖通过、未通过、暂不可用、重新提交和作者删除。作者端已接入问题图替换与移除、原样重试和未公开帖确认删除。离线回归覆盖原草稿和附件复用、换号、版本冲突、回执重放及读图授权撤销。待微信真回调及对象权限联验。 [作者页](../../../src/pages/community/mine.vue) · [草稿回归](../../../tests/community-author-client/images.test.ts) · [社区业务包冒烟](../../../tests/cloud-community-route/rich-sdk-smoke.mjs)
- [ ] 2.2 实现列表首图、详情图组和全屏预览，验证文字帖兼容、单图失败、原图可读与退出后的位置保留。投影与单图重试已有本地回归，待真机用长图验证全屏缩放、切图及返回位置。 [图组测试](../../../tests/community-media/read.test.ts) · [社区投影测试](../../../tests/community-client/client.test.ts)
- [ ] 2.3 在举报详情展示有权限的配图，验证未公开图片隔离、删除及下架后的访问撤销和元数据移除。举报配图已接入，授权撤销和净化已有本地回归，待用目标环境角色及实际私有对象联验。 [举报详情](../../../src/pages/moderation/detail.vue) · [授权回归](../../../tests/community-media-server/grants.test.ts) · [图片净化测试](../../../server/adapters/cloudbase/media-processing/tests/processing.test.ts)

## 3. 联动验收

- [ ] 3.1 按 Figma 和 OpenSpec 走查游客发帖到已公开的完整流程，覆盖 iOS、Android、蜂窝慢网及连续重试，运行项目检查和微信构建。项目检查和微信构建通过，DevTools 已覆盖沙箱文件及宿主接口探测，待双端发帖到公开走查。 [视觉状态索引](../add-mini-program-experience/visual-delivery.md#页面状态和验收截图) · [微信平台验收](../../../tests/community-media-wechat/README.md)
