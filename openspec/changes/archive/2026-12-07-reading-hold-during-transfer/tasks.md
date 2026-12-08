# Tasks

## 1. 传输状态上报

- [x] 1.1 `src/features/speed-test/contracts.ts`：新增 `SpeedTestTransferReporter`，写明它存在的原因是宿主整段不回调分块时没有中间字节样本。
- [x] 1.2 `src/features/speed-test/candidate-measurement.ts`：`PhaseLimits` 新增 `onTransfer`，`MeasurementInput` 新增按方向补齐的 `onTransfer`；正式窗口的 `limits` 接到入口，预热用的 `limits` 不带它（预热不产读数）。
- [x] 1.3 `src/platform/wechat/measurement-adapter.ts`：下行直链、下行节点、上传三条路径在「发出请求」时上报 `true`、在每个终止路径（结算、失败、取消）上报 `false`；只在状态翻转时上报，段与段之间的同步续发不产生「无传输」边沿。

## 2. 读数有效性判据

- [x] 2.1 `src/features/speed-test/home/v1-round.ts`：`Run.transferring` 随阶段重置；`readingLapsed` 在本方向有在途请求时恒为 false；新增 `reportTransfer` 按方向写入（方向对不上即忽略）。
- [x] 2.2 `settleReading` 的拍内样本分支删掉 `lapsed` 丢弃路径：样本是刚到达的真实字节、窗口是从锚点到它的真实耗时，总能发布。传输状态到位后该分支已不可达，留着就是一条闪动路径。
- [x] 2.3 保持期仍是 `2 × 节拍`，节拍仍固定 1 秒可配置：本变更不动节拍与保持期的数值，只改「什么时候算空档」。

## 3. 测试

- [x] 3.1 `tests/speed-test-home/live-reading.test.ts`：段间隙 2.5 秒内有在途传输时读数不回待测占位，段完成后的下一拍按含间隙的窗口发布。 [用例](../../../tests/speed-test-home/live-reading.test.ts)
- [x] 3.2 `tests/speed-test-home/live-reading.test.ts`：确认已无在途请求的空档超过保持期仍回待测占位。 [用例](../../../tests/speed-test-home/live-reading.test.ts)
- [x] 3.3 `tests/speed-test-measurement/live-progress.test.ts`：适配器的状态序列（首段即 `true`，段间不重复上报，结算时 `false`）。 [用例](../../../tests/speed-test-measurement/live-progress.test.ts)
- [x] 3.4 `tests/speed-test-measurement/live-progress.test.ts`：真实适配器 + 候选层 + 轮次层全链路，宿主整段不回调分块、段间隙 2.5 秒，下载阶段只在进入阶段出现过一次占位。 [用例](../../../tests/speed-test-measurement/live-progress.test.ts)
- [x] 3.5 反向验证：把 `src/` 退回基线后，3.1 / 3.3 / 3.4 三条用例失败（全链路用例的实际值是 `null`，即用户看到的占位），3.2 两条路径都通过（它是保持原有行为的守卫）。

## 4. 验证与文档

- [x] 4.1 `pnpm typecheck`、`node --test tests/`、`pnpm lint`、`pnpm spec` 全绿。
- [x] 4.2 `src/features/speed-test/CANDIDATE-CORE.md`：读数节拍一段补上传输状态判据。
- [x] 4.3 `src/platform/speed-test/README.md`：仪表盘读数与结算同窗口一段补上「在途请求期间不判空档」。
- [x] 4.4 `docs/product/precision-speed.md`：空档期保留读数一句补上传输状态前提。
