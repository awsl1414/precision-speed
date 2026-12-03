# Spec Delta

## ADDED Requirements

### Requirement: 公开榜单与对比的客户端请求预算

公开榜单与对比请求的客户端截止时间 MUST 大于 Hub 的请求总预算（`REQUEST_TIMEOUT_MS`，默认 5000ms），取值 MUST 与本仓其它 Hub 调用一致（8000ms）。这样服务端返回 `408 request_timeout` 或 `503 service_unavailable` 时，客户端能拿到带业务信息的响应，而不是被本地截止抢先截断成无诊断信息的传输超时。

超时 MUST 仍归入 `timeout` 失败分类，MUST NOT 自动重发。本要求不改请求 URL、方法、头、响应解析与重试策略。

#### Scenario: 服务端到达请求天花板

- **WHEN** Hub 处理公开榜单或对比请求接近 `REQUEST_TIMEOUT_MS` 并以 `408`/`503` 返回
- **THEN** 客户端仍在等待，收到该结构化错误并按业务失败分类处理，不先抛本地传输超时。

#### Scenario: 网络真的中断

- **WHEN** 请求在 8000ms 内没有任何响应
- **THEN** 客户端按 `timeout` 失败结束本轮读取，不自动重发。
