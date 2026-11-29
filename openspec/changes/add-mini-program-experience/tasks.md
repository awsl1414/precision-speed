# Tasks

## 1. 一级入口和基础工具

- [x] 1.1 接入四个一级入口和说明页，按规格验证默认进入测速、手风琴问答和信号强度说明入口。
- [ ] 1.2 实现网络信息摘要和详情，真机验证切换连接、字段独立失败以及完整 IPv4 或 IPv6 地址复制。Node 24.11.1 的微信宿主替身验证未配置时公网字段从首次读取起为「未启用」，局域网字段照常可用且刷新零公网请求。获配置的替身覆盖供应商字段、显式查询、测速互斥、切网和迟到回执及完整 IPv6 复制。空配置微信构建通过，详情产物包含用途说明。已有 DevTools 局域网 IPv4 复制观察，仍待获批供应商、微信域名、双端自查及蜂窝 dBm 宿主证据。 [空配置与配置替身](../../../tests/speed-test-home/release-runtime.test.ts) · [独立自查的发布条件](../../../src/platform/speed-test/README.md#网络详情自查及恢复条件)
- [x] 1.3 接入本机测速历史，验证 100 条容量、空状态、保存失败、详情和本机删除。已有存储回归及 DevTools 样本记录的导航、确认和删除。 [历史测试](../../../tests/history/history.test.ts) · [首页与历史验收](../../../tests/speed-test-home/ACCEPTANCE.md)

## 2. 身份与排行

- [ ] 2.1 接入微信登录及业务权限校验，验证游客使用、会话失效、取消登录、失败重试和回到原操作。客户端和云业务替身已覆盖，待正式 AppID 的登录、换号和越权联验。 [客户端会话测试](../../../tests/identity-client/identity.test.ts) · [云身份适配测试](../../../tests/cloud-identity/cloudbase-adapter.test.ts)
- [ ] 2.2 接入主动公开、撤回和同时撤回的历史删除，验证 168 小时边界、重复操作、失败保留及本人身份校验。已有确认、跨设备撤回及数据库事务替身回归，待登记可发布口径并在目标云用两账号联验。 [历史联动测试](../../../tests/history-publication/publication.test.ts) · [云排行测试](../../../tests/cloud-ranking/ranking.test.ts)
- [ ] 2.3 接入近期公开记录和百分位，验证公开列表跨节点汇总、个人对比使用同节点同口径样本，以及排序、去重、加载失败、样本数边界及目标切换。固定样本覆盖边界及目标，待目标云的组合索引、真实口径和跨实例结果。 [排行领域测试](../../../tests/ranking/service.test.ts) · [客户端状态测试](../../../tests/ranking-client/page-state.test.ts) · [发布登记](../../../server/adapters/cloudbase/business/ranking-integration.md)
- [x] 2.4 在微信适配器隔离业务请求和平台转发字段，用已部署 ZIP、新 ZIP 和编译微信包离线验证新旧协议、拒绝路径及授权，并交付校验和与回退顺序。 [实包兼容验证](../../../tests/cloud-community-route/wechat-envelope-smoke.mjs)
- [ ] 2.5 先更新业务云入口并复验旧客户端，再用独立新版正式包复验 Mac 游客社区、登录回跳及已有权限校验。

## 3. 社区和广告

- [ ] 3.1 接入两个讨论主题、列表、帖子和回复，验证字段校验、草稿保留、附件替换或移除，以及本人删除。纯文字读写已在 DevTools 用云调用替身验收，附件替换、清除及公开详情显示已通过本地回归。待目标云联验。 [文字写入测试](../../../tests/community-client-write/write.test.ts) · [附件草稿测试](../../../tests/community-author-client/client.test.ts) · [公开附件展示测试](../../../tests/community-client/client.test.ts) · [社区业务包冒烟](../../../tests/cloud-community-route/package-smoke.mjs)
- [ ] 3.2 接入帖子与回复举报和维护权限，验证重复举报、提交失败、下架和不同用户所见状态。已有客户端和 SDK 替身覆盖，待目标环境验收账号赋权、去权及可见性。 [举报交互测试](../../../tests/moderation/client-interaction.test.ts) · [云举报测试](../../../tests/cloud-moderation/moderation.test.ts)
- [x] 3.3 接入首版广告位。测速首页在主操作、网络和历史之后接入，排行在第三条公开成绩之后接入，社区列表和说明页沿用已有宿主。本地验证主内容优先、素材失败收起、分页门槛和测速期间暂停。 [列表回归](../../../tests/advertising/inline-ad-list.test.ts) · [平台宿主测试](../../../tests/advertising/inline-ad-host.test.ts) · [广告接入规则](../../../src/features/advertising/README.md)

## 4. 联动验收

- [ ] 4.1 按正式 Figma 和规格走查游客测速、历史回看、登录公开、社区附件及撤回删除的完整流程。Figma 已列出对照状态，DevTools 已验收游客测速与本机历史路径。待用目标云和登记成绩走通登录、公开、附件及撤回。 [Figma 状态索引](visual-delivery.md#页面状态和验收截图) · [DevTools 验收](../../../tests/speed-test-home/ACCEPTANCE.md)
- [ ] 4.2 运行 `pnpm typecheck`、`pnpm lint`、`pnpm build` 和 `pnpm spec`，按规格验证 iOS 和 Android 的主要交互。本地四项检查及云包预检有证据，双端真机待验。 [云验收矩阵](cloud-delivery.md#验证与交付矩阵) · [云包预检与管理员配置](../../../server/adapters/cloudbase/README.md#本地构建)
