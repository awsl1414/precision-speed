# Proposal

## Why

用户裁定「所有用户（含游客）成绩都上报」，客户端侧的上报核心（`features/result-reporting`）、
首页组合层（`platform/speed-test/home-v1.ts`）与 Hub 本人成绩出口（`platform/hub/results-port.ts`）
都已实现并有合成用例，但固定的微信装配 `platform/wechat/speed-test-runtime.ts` 从未注入
`reporting` 端口。结果是测速完成后成绩只有本机历史，真机不会向上报，测试全绿也掩盖了这条缺口。

## What Changes

- 受信 Hub 装配（`platform/wechat/hub-trusted.ts`）只建一份本人成绩会话，并把身份与出站来源
  （会话端口、成绩出口、部署、应用 UUID、Hub origin 与应用根）作为 `reporting` 暴露给运行时；
  历史页与测速上报因此共用同一份 `credentialInstance` / `continuity` 和唯一 Bearer。
- 新增微信上报端口 `platform/wechat/reporting-port.ts`：`readAuthorization()` 由该会话合成，
  `credentialExpiresAtMs` 取当前成员凭证的确切到期时刻；`save` / `readSaveReceipt` 在
  `authorizeSend(exactScope)` 返回 true 后于同一同步段经本人成绩出口发出一次，成绩核心始终看不到 token。
- `speed-test-runtime.ts` 在联调门内把该端口传给 `composeV1SpeedTest`；门控关闭或装配缺成绩出口时
  保持不注入，行为与今天一致（只本机保存）。
- 数值政策与读数上限按 Hub 定稿契约注入：提交窗等于 `results.retention_ms`（默认 30 天），
  查证窗等于 `results.receipt_ttl_ms`（默认 7 天），读数上限等于 `results.max_{download,upload}_bps`
  与 `max_latency_ms` 的默认值。不新增上报开关；是否接收由部署 `reporting_enabled` 决定。
- 结果出口新增可选的凭证到期访问器，供上报授权取可信终止点；缺该能力时上报闭锁。

## Capabilities

### New Capabilities

- result-reporting：固定微信装配注入可信上报端口的接线、失效与数值政策边界。

### Modified Capabilities

无。

## Impact

`src/platform/wechat/{hub-trusted,hub-runtime,speed-test-runtime,measurement-adapter}.ts`、
新增 `src/platform/wechat/reporting-port.ts` 与 `src/platform/speed-test/reporting.ts`、
`src/platform/hub/{results-port,index}.ts`、新增 `tests/result-reporting/reporting-port.test.ts` 与
`tests/speed-test-home/reporting-dispatch.test.ts`。不改 `features/result-reporting/original-round.ts`
的判定逻辑，不改 Hub 仓，不引入兼容层，不动 CloudBase 分支。
