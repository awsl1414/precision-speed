# precision-speed-hub-api Specification

## Purpose

TBD - created by archiving change fix-publication-preview-eligibility. Update Purpose after archive.

## Requirements

### Requirement: 上榜预览的可发布性与公开项是两个独立事实

`GET /me/results/{resultId}/publication-preview` 的 `eligible` MUST 表示「这次能否公开」，MUST NOT 由「当前是否已有公开项」推导；`publicItem` MUST 表示当前已公开项，未公开（从未公开、已撤回）时 MUST 为 `null`。

客户端 MUST 接受 `publicItem: null` 且 `eligible: true` 的预览，MUST 据 `eligible` 决定能否签发上榜确认，MUST NOT 要求先存在公开项才能首次公开。确认上榜的读数 MUST 取自当前远端成绩摘要，MUST NOT 依赖 `publicItem`。`publicItem` 非空时，其 `expiresAtMs` MUST 与预览的 `expiresAtMs` 相等，否则按协议异常处理。

#### Scenario: 从未公开过的合格成绩

- **WHEN** 本人对一条未公开、仍在 168 小时公开窗口内、节点标签可用的成绩请求预览，Hub 返回 `{state:"notPublished", publicItem:null, eligible:true, expiresAtMs:"<completedAtMs+168h>"}`
- **THEN** 客户端签发上榜确认对象并允许确认；确认后该成绩写入公开投影，榜单可读到它。修复前这里返回 `eligible:false`，确认被判 `INVALID`，首次上榜永远走不通。

#### Scenario: 已撤回的成绩再次公开

- **WHEN** 一条已撤回的成绩（公开行 `publication_id` 为空）在窗口内重新预览，Hub 返回 `publicItem:null` 且 `eligible:true`
- **THEN** 客户端允许重新确认上榜，不因缺少当前公开项而拒绝。

#### Scenario: 已公开的成绩预览

- **WHEN** 一条正在公开的成绩请求预览，Hub 返回 `state:"published"` 且带 `publicItem`
- **THEN** 客户端不提供「上榜」入口（该状态只能撤回），`publicItem` 仅用于展示当前公开项。

#### Scenario: 不合格的成绩

- **WHEN** 成绩超出公开窗口、节点标签缺失或成绩版与登记不符，Hub 返回 `eligible:false` 与 `publicItem:null`
- **THEN** 客户端不签发确认对象、不发写请求，并按原状态提示重新预览。准入判据仍完全由 Hub 决定。
