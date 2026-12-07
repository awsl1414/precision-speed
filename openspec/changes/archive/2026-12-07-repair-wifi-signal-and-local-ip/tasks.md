# Tasks

## 1. 信号强度分类

- [x] 1.1 `readWifiSignal` 在真机平台上把「成功但强度不可读」分类为 `incomplete`（缺失 / 非有限 / 负值 / 超出平台量程）。判读抽到 `wifiStrengthReading`，避免 `readWifiSignal` 继续膨胀。
- [x] 1.2 非真机平台（`platform` 不是 `android`/`ios`）保持无原因的「暂不可用」。
- [x] 1.3 注释写明 `partialInfo: false` 的原因与 `12010` 的同一结论，避免后来者改成部分信息。
- [x] 1.4 `SignalFailureReason` 的 `incomplete` 文案改为「系统未提供」并给出可执行提示。
- [x] 1.5 详情页提示同时给出两条结论：局域网 IP 失败不再遮住信号强度的下一步。

## 2. 局域网地址单次取证

- [x] 2.1 删除 `readLocalIp` 的自动重试，只上报本次回执。
- [x] 2.2 注释写明删除原因（规格禁止失败后自动重试；第二次回执会替换首轮错误码）。

## 3. 测试

- [x] 3.1 `tests/network-info/wechat-network.test.ts`：强度缺失、`12010`、部分信息回执、Android/iOS 平台差异、开发者工具无原因。
- [x] 3.2 `tests/network-info/wechat-network.test.ts`：局域网单次调用（失败与空值都不重试），错误码只来自这一次回执。
- [x] 3.3 `tests/network-info/network-information.test.ts`：`incomplete` 到页面文案与提示的映射。
- [x] 3.4 `tests/speed-test-home/rendered-start.test.ts`：编译产物里「系统未提供」与局域网失败同时出现在提示中。

## 4. 文档

- [x] 4.1 `src/features/network-info/README.md`：更新信号分类表与「局域网 IP 读不到怎么定位」的重试说明。
- [x] 4.2 `docs/troubleshooting.md`：更新信号强度「系统未提供」行与 `getLocalIPAddress` 单次取证的说明。
- [x] 4.3 `docs/product/precision-speed.md`：同步信号强度文案与局域网单次读取。

## 5. 自检

- [x] 5.1 `pnpm typecheck` — 无输出（通过）。
- [x] 5.2 `node --test tests/` — `tests 730 / pass 685 / fail 0 / skipped 45`。
- [x] 5.3 `pnpm lint` — `0 errors, 10 warnings`（与基线同量的既有 `no-use-before-define`）。
- [x] 5.4 `pnpm spec` — `21 passed, 0 failed`。
- [x] 5.5 `pnpm build` — 构建通过；`grep -r "\[network\]" dist/` 无命中，正式产物不含诊断输出。

## 未完成

- [ ] 6.1 Android 真机回执取证：本机无 Android 模拟器与 `adb` 设备，DevTools automator 服务端口未开启，
      因此没有拿到 `[network] getConnectedWifi` / `[network] getLocalIPAddress` 的真机输出。需下一次真机复验补齐。
