# Tasks

第 1–2 节勾选项记录 `28f9f49` 及以前的验收，不表示 Hub 模式已实施或验收。旧清单、出口查询及成绩保存关联的 Hub 模式复核单独列于第 4 节。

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

- [ ] 3.1 由另行授权的人员按 [真实验收与人工恢复](transport-decision.md#真实验收与人工恢复) 核对 Hub、节点许可、`request` 合法域名与最小真测。既有[体验版接线测试](../../../tests/speed-test-home/release-runtime.test.ts)为旧装配基线，不代替 Hub 或真机证据。
- [ ] 3.2 对拟启用的节点及档位完成 iOS 与 Android 的 Wi-Fi/蜂窝验收。至少签收两个跨运营商或地域节点；记录真实选点、双向字节、时限、档位、短窗、取消尾量、断网/切网/后台、重试，同类型 Wi-Fi 观测缺口单列。协调者审核签收及未覆盖组合后才另行决定是否发布。
- [ ] 3.3 交付阶段重新运行项目检查并同步[产品文档](../../../docs/product/precision-speed.md#测速)和[项目入口](../../../README.md)。旧装配已通过的本地检查不算 Hub 验证；真机签收前不更新成已发布状态。
- [ ] 3.4 用微信 WebView 分开验证动效媒体条件和页面前后台。记录支持且允许动作时的 2.5 秒周期、减少动作与媒体条件未知时的静态环、切页及切后台时停止、回待测时恢复，以及点击时页面几何保持一致。

## 4. Hub 模式接入与复核

- [ ] 4.1 按 [68ab7ae 共用用例](transport-decision.md#候选-api-与两端共用用例) 对照 Hub H3 Bruno/OpenAPI 和本地客户端替身。验证独立配置缺省关闭、首页零请求、非离线用户开始一次、主动重试、用户同意/跳过、单条候选及错误映射。断言无 UAPI、GPS、Wi-Fi 身份读取、凭据或用户数据透传，无静态候选或云业务回退。
- [ ] 4.2 复核核心与平台：严格 DTO、URL 和有界响应；三条共享 1.2 秒或两条共享不超过 2 秒、慢首选/打平、全落选、同节点双向；现有两档字节、阶段总时限及原较短截止；实际字节、短窗和部分失败。用假时钟及任务替身验证取消、宿主网络事件、前台切页、后台与晚回调不续测；替身命中拒绝跳转路径，真机再验目标零命中。
- [ ] 4.3 复核首页结果隔离和待测稳定性：Hub 不持久化、不发排行或附加成绩请求，既有历史、已发布状态及资格不变；回归单位、选点不闪动、前台换页和详情独立入口，验证同类型 Wi-Fi 缺口不靠 BSSID 补偿。
- [ ] 4.4 交付跨端受控验证记录：逐例标出预期与实际 HTTP 状态、头、JSON/错误码、客户端请求序列和失败阶段，两端互引提交；运行下列客户端检查，相关设备/基础库实证缺失注明待验。不得将替身、编译或 Hub 返回一条候选当成发布签收。

### C1 后续写入边界

| 工作 | 允许的客户端写路径 |
| --- | --- |
| 轮次、预算与结果状态 | `src/features/speed-test/**`（核心、首页会话及测速组件） |
| 候选接口、协议适配及接线说明 | `src/platform/speed-test/**`（含 `README.md`）；不修改网络详情自查的行为 |
| 微信宿主、首页 | `src/platform/wechat/speed-test-runtime.ts`、`src/platform/wechat/network.ts`（后者仅新增/导出测速专用边界）、`src/pages/index/index.vue`（仅测速交互） |
| 替身、回归与验收证据 | `tests/speed-test/**`、`tests/speed-test-http/**`、`tests/speed-test-home/**`、`tests/network-info/wechat-network.test.ts`（仅边界回归）；构建和运行输出放未跟踪的 `.tmp/` |

代码阶段仍不允许改构建/私有/项目配置、依赖、Hub、云适配、社区、历史/排行实现或详情行为；若需越界，先请协调者授权。C0 仅改本活跃变更的规格文件。

```sh
node --test tests/speed-test*/*.test.ts tests/network-info/*.test.ts tests/history/*.test.ts tests/speed-units/*.test.ts
pnpm typecheck
pnpm spec
pnpm exec eslint src/features/speed-test src/platform/speed-test src/platform/wechat/speed-test-runtime.ts src/platform/wechat/network.ts src/pages/index/index.vue tests/speed-test tests/speed-test-http tests/speed-test-home tests/network-info/wechat-network.test.ts
VITE_PRECISION_SPEED_HUB_ORIGIN='' VITE_PRECISION_SPEED_HUB_APP='' VITE_PRECISION_SPEED_TEST_MANIFEST='' VITE_PRECISION_SPEED_TEST_EGRESS='' VITE_PRECISION_SPEED_TEST_QUALIFICATION='' VITE_PRECISION_NETWORK_INFO_PUBLIC_IP='' pnpm build --outDir .tmp/precision-speed-disabled
VITE_PRECISION_SPEED_HUB_ORIGIN='https://hub.example.invalid' VITE_PRECISION_SPEED_HUB_APP='precision-speed' VITE_PRECISION_SPEED_TEST_MANIFEST='' VITE_PRECISION_SPEED_TEST_EGRESS='' VITE_PRECISION_SPEED_TEST_QUALIFICATION='' VITE_PRECISION_NETWORK_INFO_PUBLIC_IP='' pnpm build --outDir .tmp/precision-speed-fixture
git diff --check
```

两次构建仅验证接线和产物，不启动网络。合成 Hub origin 的运行时行为只用请求、时钟和连接替身验证；旧配置变量留空用于避免沿用旧试验装配，不是 Hub 模式依赖。
