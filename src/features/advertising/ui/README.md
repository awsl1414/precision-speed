# 微信内容流广告宿主

在广告位对应的正文锚点处放置一个 `InlineAd.vue`，整个页面停留期间保持同一个实例。锚点的位置与有效项的计数口径见[内容流广告接入](../README.md)。让宿主与正文节点在同一个滚动内容流，父容器可用正文节点自身的边距控制间距，避免在零高度的宿主周围产生 `gap`。

- `page` 和 `adUnitIds` 在创建组件时确定。`adUnitIds` 是以 `AdvertisingPage` 为键的显式广告单元 ID 配置，缺省、缺该页键、空字符串或全空白时整块不挂载。实投时在该小程序的微信公众平台开通流量主，按页面创建已启用的内容流原生模板广告位，录入对应 ID，使用自带「广告」标识与关闭能力的模板。
- 传入 `contentReady`、当前 `validItemCount` 和帖子详情的 `hasPendingImageRetry`。`operationActive` 来自页面弹层或操作状态，`speedTestActive` 来自全局测速状态。关闭操作、列表刷新或回到缓存页面时沿用组件实例，页面卸载后再次进入时创建新实例。
- `viewport` 提供实际可读区域在微信窗口内的 `{ top, height }`，单位为逻辑像素。页面滚动可使用 `readWechatInlineAdWindow()`，有固定栏遮挡时扣除对应区域。独立 `scroll-view` 用该容器可视区域在窗口中的实际位置和高度。暂时不可测时传 `null`。页面把 `onPageScroll` 或 `scroll-view` 的 `scroll` 事件，以及会移动锚点的布局变化，接到 `layoutRevision`，例如每次更新递增；宿主会在渲染后测量自身顶部，素材返回也会主动复测。
- Wevu SFC 的 `@layoutchange` 处理函数直接接收 `{ previousHeight, height, delta, anchorTop }`，原生 WXML 处理函数从 `event.detail` 读取。各值为实测逻辑像素，`anchorTop` 相对于所传视口顶部，失去测量时沿用最近结果或为 `null`。广告尺寸变化发生于当前阅读锚点之前时，页面用 `原滚动偏移 + delta` 修正所属滚动容器，或按保存的正文锚点恢复。固定操作和底栏独立于滚动内容流。

使用独立滚动容器的页面可复用 `useInlineAdPlacement(page, scrollSelector, readLayout, options?)`。`readLayout` 读取列表、折叠态等会移动锚点的数据。用增强版 `scroll-view` 的 `:bindscroll="scrollEvent"` 接入滚动观察，`enabled` 为假时绑定为空，跳过广告宿主、测量和测速订阅。满足接入条件时，将返回的 `scrollSelector`、可视区域和布局修订传给 `InlineAd`，并用 `@layoutchange="restoreScroll"` 修复其所属容器的偏移。页面异步操作可通过 `runOperation` 执行，有独立弹层状态时把该状态与 `operationActive` 一并传给 `InlineAd`。当固定控件覆盖滚动区底部时，通过 `options.readBottomOverlay` 返回该控件的选择器，以控件上沿作为可读区域的底边。会改变自然高度的图片可在宿主加载事件中调用 `updateAnchor`。

## 微信构建配置

项目默认没有原生模板广告配置。管理员在微信公众平台为目标小程序开通流量主并创建原生模板广告位后，可在微信构建环境注入下表中的公开广告单元 ID。每个环境变量单独启用一处，未设置或仅有空白时该页不会创建广告宿主。 [微信广告配置](../../../platform/wechat/advertising-config.ts)

| 页面                 | 构建环境变量                    |
| -------------------- | ------------------------------- |
| 测速待测与结果页共用 | `VITE_PRECISION_AD_SPEED_TEST`  |
| 排行                 | `VITE_PRECISION_AD_RANKING`     |
| 社区列表             | `VITE_PRECISION_AD_COMMUNITY`   |
| 公开话题             | `VITE_PRECISION_AD_TOPIC`       |
| 公开帖子详情         | `VITE_PRECISION_AD_PUBLIC_POST` |
| 测速历史列表         | `VITE_PRECISION_AD_HISTORY`     |
| 说明                 | `VITE_PRECISION_AD_ABOUT`       |

微信 `ad-custom` 挂载即自动请求。宿主通过父节点 `hidden` 保留已挂载实例并折叠空间，暂停时同一请求返回的素材可在恢复后复用。加载失败（包括无填充）和关闭均结束本次停留的投放。矩阵格子触发型模板的 `hide` 是用户关闭，宿主同样终止本次投放。广告自动刷新保持关闭。广告位启用后，使用对应 AppID 和 ID 在微信真机复核隐藏时的素材加载、恢复后的模板高度与关闭回调，以及页面的滚动补偿。 [微信组件参考](https://developers.weixin.qq.com/miniprogram/dev/component/ad-custom.html) · [原生模板广告接入](https://developers.weixin.qq.com/miniprogram/dev/framework/open-ability/ad/custom-ad.html) · [Figma 07](https://www.figma.com/design/h5kEfXMxmHn6mYVNgOKEPl/precision-speed?node-id=12-21334)
