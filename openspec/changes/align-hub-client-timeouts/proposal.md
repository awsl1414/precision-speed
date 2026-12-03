# Proposal

## Why

Hub 的请求总预算是 `REQUEST_TIMEOUT_MS`（默认 5000ms）。榜单（`anonymous-board.ts`）与对比（`anonymous-comparison.ts`）的客户端预算原先都是 5000ms，正好等于服务端天花板：两者会在同一瞬间止步，服务端本可返回结构化的 `408 request_timeout` / `503 service_unavailable`，客户端却先抛无业务信息的传输超时，把排障线索丢掉。

本仓其它 Hub 调用（`hub-trusted.ts`、`hub-exchange.ts`）已用 8000ms，大于 5 秒天花板。榜单与对比偏离了这个约定。

## What Changes

- `src/features/ranking/anonymous-board.ts`：`REQUEST_TIMEOUT_MS` 5000ms → 8000ms。
- `src/features/ranking/anonymous-comparison.ts`：`TIMEOUT_MS` 5000ms → 8000ms。
- 两处只改数值与注释，不改请求形状、错误分类或重试策略：超时仍归 `timeout`，不自动重发。
- 更新 `tests/ranking-client/anonymous-board.test.ts` 里断言请求 `timeoutMs` 和按旧 5000ms 推进时钟的用例。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- speed-test-ranking：公开榜单与对比的客户端请求预算必须大于 Hub 的请求天花板。

## Impact

只影响榜单与对比两个 Hub 客户端的本地截止时间；请求 URL、方法、头、响应解析、失败分类与重试语义不变。Hub 侧的下行测速协议与时序（`measurement-adapter.ts`、`candidate-round-contract.ts`、`candidate-dto-v1.ts`）属于另一项正在进行的变更，本变不碰。
