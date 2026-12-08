# Proposal

## Why

真机联调暴露三处缺陷，各自都有抓包与代码证据，且都属于「事实来源放错位置」而非局部笔误：

1. **下载阶段仪表盘不出读数，且读数可能虚高一个数量级。** 抓包（`node-103-27-27-20.speedtest.cn:51090`，2026-12-06 21:57–21:58）显示同一轮三段下行：10 MiB / 421.9 ms、10 MiB / 7820.2 ms、10 MiB / 840.7 ms，响应头带 `Content-Length` 且无 `Transfer-Encoding: chunked`。上报读数为 847.334141 Mbps，反解等于 30 MiB ÷ 297 ms；诚实读数应为 30 MiB ÷ 9082.8 ms ≈ 27.7 Mbps。原因是字节在 `success` 回调里累加、而窗口起点只在 `onChunkReceived` 里赋值——分子分母来自不同事件源，窗口成了字节区间的真子集；同时该宿主不回调分块，实时读数一次都不触发。
2. **发帖登录弹层弹进帖子内部。** 社区列表页没有订阅身份面、也没有挂登录弹层，点「发帖」时提示被写进全局身份面却无处呈现（表现为「点了没反应」）；用户随后打开帖子，详情页的订阅在挂载时立刻回调 `getSnapshot()`，把那条仍挂着的提示画在详情页里。
3. **没有上传入口，且「我的对比」恒显示「无法确认这条成绩的比较口径，请重新测速」。** 比较资格读取口 `readEvidence` 硬返回 `undefined`；更根本的是，保存回执（含 `resultId` / `comparisonKey` / `retainedUntilMs`）只留在内存，本机历史记录不带任何远端标识，测速一结束资格事实即丢失。同一缺口使首页「公开成绩」入口从未出现（`canOpenPublicPreview` 从未被设置、首页也没有该事件的处理）。「重新测速」因此永远治不好。

三处都不接受兼容分支或降级路径；按用户裁定，从双仓整体最优设计出发做根本性修复。

## What Changes

- **下行读数：字节与耗时同源。** 窗口起点改为「本轮该方向开始传输的时刻」，与字节累加共用同一事件源；到点结算用该方向已收字节与末个有效事件的时间，不再依赖宿主是否回调分块。实时读数（仪表盘）与方向结算口径统一，宿主不回调分块时也必须能按已完整返回的段推进读数。
- **登录提示：由触发页承载。** 身份面提示是全局状态，凡能触发 `ensureSession` 的页面必须消费它；不能让提示跨页滞留到用户随后打开的页面才显形。社区列表页补齐订阅与弹层，并核对全部写入口页面。
- **成绩溯源：本机成绩持久携带远端私存事实。** 保存回执落库到本机历史（`resultId`、`comparisonKey`、`retainedUntilMs`、私存 `revision`），比较资格与公开入口都从这份绑定读取，不再依赖单轮内存状态。`readEvidence` 由该绑定实现，不再硬返回 `undefined`。
- **公开入口：首页接上既有能力。** `resultFeedback.canOpenPublicPreview` 与 `publicationAction` 按私存事实给出，首页处理 `open-public-preview` 并跳转历史详情。

## Capabilities

### New Capabilities

- `speed-result-provenance`：本机成绩与 Hub 私存回执的持久绑定，以及基于该绑定的比较资格与公开发布凭证。

### Modified Capabilities

- `network-speed-test`：下行实时读数与方向结算的窗口口径统一，字节与耗时必须同源。
- `community-auth-gate`：登录提示由能触发它的页面消费，不得跨页滞留。
- `speed-test-ranking`：比较资格从持久化的成绩溯源读取，不再恒为「未登记」。

## Impact

- 小程序：`src/platform/wechat/{measurement-adapter,hub-trusted}.ts`、`src/features/speed-test/{candidate-measurement,home/v1-round,home/v1-view}.ts`、`src/features/history/{index,local-runtime}.ts`、`src/features/ranking/anonymous-comparison.ts`、`src/pages/{index/index,community/index}.vue`、`src/features/identity/*`。
- 测试：`tests/speed-test-measurement/`、`tests/speed-test-home/`、`tests/history/`、`tests/ranking-client/`、`tests/identity/`、`tests/community-*`。
- 文档：`docs/product/precision-speed.md`、`src/features/{speed-test,history,ranking}/README.md`、`src/features/result-reporting/README.md`。
- 不改 Hub 仓：比较接口已用 `comparison_key` 绑定本轮并排除自身，回执字段已定稿；缺口全在客户端接线与本机持久化。
