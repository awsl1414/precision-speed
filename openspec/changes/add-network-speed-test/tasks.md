# Tasks

## 1. 核心与第三方接入

- [x] 1.1 实现并用固定样本验证既有核心的中位数、Mbps、单轮状态和终止语义。
- [x] 1.2 将同步开通道改为读取当前连接后的可取消选点。用时钟和请求替身验证排序与降级、有限探测、节点锁定、旧回调隔离、线上空名单及 30 秒全轮截止。对照 [公开接口](transport-decision.md#核心接口与可用替身)。
- [x] 1.3 实现版本化清单、出口查询及微信请求适配。用内存响应验证来源解析、合法 origin、轻量响应和传输的长度/回执、错误与取消，确认固定 10 MiB 和回执为空的协议进不了启用池。
- [x] 1.4 映射成功结果、历史和云业务的成绩字段。用替身验证口径隔离、同轮去重、用户分享标识、旧记录仅本机可用，以及提交非法或冲突附件时保留草稿。公开帖附件已显示「用户分享」、读数说明和网络类型。 [排行契约测试](../../../tests/ranking-client/client.test.ts) · [附件草稿测试](../../../tests/community-author-client/client.test.ts) · [社区业务包冒烟](../../../tests/cloud-community-route/rich-sdk-smoke.mjs) · [公开附件展示测试](../../../tests/community-client/client.test.ts)

## 2. 小程序测速流程

- [x] 2.1 在首页接入流量提示、主动开始、选点与测量进度、节点及三项结果。用替身验证重复点击、无可用节点、各阶段失败及对比不可用时的页面状态。已有 DevTools 替身交互和测速卡对比失败画面。 [首页验收](../../../tests/speed-test-home/ACCEPTANCE.md) · [各阶段失败测试](../../../tests/speed-test/session.test.ts) · [排行状态测试](../../../tests/ranking-client/page-state.test.ts)
- [x] 2.2 验证选点和测量均可取消，断网、检测到的切网或切后台时停止。前台切页继续同一轮，重试重新选点。 [本地与开发者工具验收](../../../tests/speed-test-home/ACCEPTANCE.md)
- [x] 2.3 接入速率单位切换，验证待测、测速中和结果页的换算，以及选项在重新打开后保留。 [本地与开发者工具验收](../../../tests/speed-test-home/ACCEPTANCE.md)
- [x] 2.4 实现待测单环律动。验证编译后的媒体条件、循环范围及首页显示、隐藏、弹层与发起测速时的启停，复跑无节点流程。 [编译产物回归](../../../tests/speed-test-home/rendered-start.test.ts)

## 3. 真机验收

- [ ] 3.1 由有权限的人员恢复 [真实验收与人工恢复](transport-decision.md#真实验收与人工恢复) 的接入条件，记录首个候选在正式 AppID 体验版的最小真测结果。已有受限配置的替身回归，待运营方授权、正式 `request` 域名和真机小样本及全轮记录。 [体验版接线测试](../../../tests/speed-test-home/release-runtime.test.ts) · [首测操作](../../../src/platform/speed-test/README.md#31-首次受限联调)
- [ ] 3.2 对拟启用节点完成 iOS 与 Android 的 Wi-Fi 和蜂窝验收。记录真实选点、双向字节、耗时、档位预算、取消尾量、断网/切网/后台和重试。向协调者交付测过的覆盖范围、未通过项及可发布清单。
- [ ] 3.3 运行 `pnpm spec`、`pnpm typecheck`、`pnpm lint` 和 `pnpm build`，并在交付阶段同步产品文档与 README 的产品状态。四项本地检查通过，待真机签收后同步正式发布状态。 [产品文档](../../../docs/product/precision-speed.md#测速) · [项目入口](../../../README.md)
- [ ] 3.4 用微信 WebView 分开验证动效媒体条件和页面前后台。记录支持且允许动作时的 2.5 秒周期、减少动作与媒体条件未知时的静态环、切页及切后台时停止、回待测时恢复，以及点击时页面几何保持一致。
