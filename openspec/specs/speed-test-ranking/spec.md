# speed-test-ranking Specification

## Purpose

公开榜单与对比在读取 Hub 时的客户端请求预算：客户端截止时间必须严格大于 Hub 的请求总预算并留出余量，让服务端返回的 `408`/`503` 先于本地超时到达，避免把可诊断的服务端失败变成无业务信息的传输超时。

## Requirements

### Requirement: 公开榜单与对比的客户端请求预算

公开榜单与对比请求的客户端截止时间 MUST 严格大于 Hub 的请求总预算（`REQUEST_TIMEOUT_MS`，默认 30000ms），并留出余量让服务端响应先于本地截止到达；取值 MUST 与本仓其它 Hub 调用一致（当前 31000ms，比天花板多 1 秒）。这样服务端返回 `408 request_timeout` 或 `503 service_unavailable` 时，客户端能拿到带业务信息的响应，而不是被本地截止抢先截断成无诊断信息的传输超时。

数值只是本约束在当下的实例，一致性才是要求本身：Hub 调整 `REQUEST_TIMEOUT_MS` 时，本仓四处客户端预算与说明它的注释 MUST 同步，且始终严格大于天花板。

超时 MUST 仍归入 `timeout` 失败分类，MUST NOT 自动重发。本要求不改请求 URL、方法、头、响应解析与重试策略。

#### Scenario: 服务端到达请求天花板

- **WHEN** Hub 处理公开榜单或对比请求接近 `REQUEST_TIMEOUT_MS` 并以 `408`/`503` 返回
- **THEN** 客户端仍在等待，收到该结构化错误并按业务失败分类处理，不先抛本地传输超时。

#### Scenario: 网络真的中断

- **WHEN** 请求在 31000ms 内没有任何响应
- **THEN** 客户端按 `timeout` 失败结束本轮读取，不自动重发。
