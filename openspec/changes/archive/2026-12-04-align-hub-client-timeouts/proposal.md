# Proposal

## Why

Hub 的请求总预算是 `REQUEST_TIMEOUT_MS`。客户端的请求截止时间必须严格大于它：服务端到达天花板时会返回结构化的 `408 request_timeout` / `503 service_unavailable`，客户端若在同一瞬间或更早止步，就只能抛无业务信息的传输超时，把排障线索丢掉。

这个变更是同一条约束的两轮落地，因为 Hub 抬高了天花板：

- 第一轮：Hub 天花板是 5000ms。榜单（`anonymous-board.ts`）与对比（`anonymous-comparison.ts`）的客户端预算原先也是 5000ms，正好等于服务端天花板，两者会在同一瞬间止步。本仓其它 Hub 调用（`hub-trusted.ts`、`hub-exchange.ts`）当时用 8000ms，榜单与对比偏离了这个约定，于是两处都提到 8000ms。
- 第二轮：Hub 把天花板提到 30000ms（Hub 侧 T120）。8000ms 这时已经小于天花板，客户端会先于服务端超时，失败现场变成客户端超时，运维看不到服务端返回的真实原因。四处客户端预算因此统一提到 31000ms。

取 31000ms 而不是 30000ms：客户端预算必须严格大于 Hub 天花板，并留 1 秒余量拿到服务端响应，而不是本地抢先超时。这是跨仓契约，不是随手取的数；Hub 侧再改天花板时，四处常量与说明它的注释要同步改。

## What Changes

第一轮（已交付）：

- `src/features/ranking/anonymous-board.ts`：`REQUEST_TIMEOUT_MS` 5000ms → 8000ms。
- `src/features/ranking/anonymous-comparison.ts`：`TIMEOUT_MS` 5000ms → 8000ms。

第二轮（已交付）：

- `src/features/ranking/anonymous-board.ts`：`REQUEST_TIMEOUT_MS` 8000ms → 31000ms。
- `src/features/ranking/anonymous-comparison.ts`：`TIMEOUT_MS` 8000ms → 31000ms。
- `src/platform/wechat/hub-exchange.ts`：`DEFAULT_TIMEOUT_MS` 8000ms → 31000ms。
- `src/platform/wechat/hub-trusted.ts`：`REQUEST_TIMEOUT_MS` 8000ms → 31000ms。
- 更新 `tests/ranking-client/anonymous-board.test.ts` 里断言请求 `timeoutMs` 和按截止推进时钟的用例，随常量一起改到当时取值。

两轮都只改数值与注释，不改请求形状、错误分类或重试策略：超时仍归 `timeout`，不自动重发。四处常量各自独立，不抽公共超时常量模块——跨层抽公共常量会引入新的耦合。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- speed-test-ranking：公开榜单与对比的客户端请求预算必须严格大于 Hub 的请求天花板。

## Impact

只影响四个 Hub 客户端的本地截止时间；请求 URL、方法、头、响应解析、失败分类与重试语义不变。Hub 侧的下行测速协议与时序（`measurement-adapter.ts`、`candidate-round-contract.ts`、`candidate-dto-v1.ts`）属于另一项正在进行的变更，本变不碰，测速的 `downloadMaxMs` / `uploadMaxMs` 预算也不受影响。
