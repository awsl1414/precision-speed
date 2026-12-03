# Tasks

## 1. 受信装配暴露上报来源

- [x] 1.1 `hub-trusted.ts` 只建一份本人成绩会话（`createResultsSession`），历史页与上报共用同一引用标记。
- [x] 1.2 装配新增 `reporting`（会话端口、成绩出口、部署、应用 UUID、Hub origin、应用根），缺出口时为 undefined。
- [x] 1.3 `results-port.ts` / `hub/index.ts` 增加可选凭证到期访问器，缺能力时上报闭锁。

## 2. 微信上报端口

- [x] 2.1 新增 `platform/wechat/reporting-port.ts`：授权合成、安全 UUID 池、登记与口径、失效订阅。
- [x] 2.2 `save` / `readSaveReceipt` 在 `authorizeSend(exactScope)` 后同一同步段经成绩出口发出一次；
      正文发送前用 `isSaveBody` 再核，回执作用域取实际使用的作用域。
- [x] 2.3 新增 `platform/speed-test/reporting.ts`：`TrustedReporting` 与契约默认政策窗、读数上限。

## 3. 运行时接线

- [x] 3.1 `speed-test-runtime.ts` 在联调门内构造上报端口并传给 `composeV1SpeedTest`。
- [x] 3.2 口径令牌落在测量适配器旁（`SPEEDTEST_CN_V2_METHOD_ID`；采集口径改版后已升为 `SPEEDTEST_CN_V3_METHOD_ID`），换实现须同步改。
- [x] 3.3 `hub-runtime.ts` 导出上报来源，门控关闭时为 undefined。

## 4. 验证

- [x] 4.1 新增 `tests/result-reporting/reporting-port.test.ts`：授权合成、出站路径/头/正文、作用域归属、失效订阅、登记与口径、UUID 池。
- [x] 4.2 新增 `tests/speed-test-home/reporting-dispatch.test.ts`：成功上报一次且 `intent:"auto"`、换号作废迟到回执、`disabled` 状态、游客主体同样上报。
- [x] 4.3 `pnpm typecheck`、`pnpm build`、`node --test tests/`（702 → 714 tests，14 个旧云/夹具失败不变）、`pnpm spec`。

## 5. 文档与残留

- [x] 5.1 更新 `features/result-reporting/README.md` 与 `platform/speed-test/README.md` 的装配描述。
- [ ] 5.2 游客凭证接入（Hub 已签发 `PrecisionGuest`，前端尚无签证来源）——另立变更。
- [ ] 5.3 真机复验：登录态测速后 Hub 实际落一行、关停上报显示 disabled、换号后旧轮不复活。
