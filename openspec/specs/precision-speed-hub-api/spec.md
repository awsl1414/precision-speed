# precision-speed-hub-api Specification

## Purpose

Precision Speed 与 Miniapp Hub 之间的成绩接口契约：本人成绩的保存、预览与公开如何共用同一份资格判据，使预览端与提交端对「这条成绩能否公开」给出相同结论。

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

### Requirement: 游客上报的确认条件只保留无法避免的

游客成绩上报的确认 SHALL 只拒绝「功能不可用」的情况。MUST NOT 因时序状态、在途请求或快照引用变化而拒绝。

#### Scenario: 有其它 Hub 请求在途

- **WHEN** 测速完成时恰好有其它 Hub 请求在途
- **THEN** 游客确认成功，本轮成绩照常上报。

#### Scenario: 登录确认在途

- **WHEN** 有登录确认正在进行
- **THEN** 游客确认仍成功，本轮按游客上报。

#### Scenario: 状态切换中

- **WHEN** 会话状态正在切换
- **THEN** 游客确认成功，不等待、不重试。

#### Scenario: 功能不可用

- **WHEN** 受信装配未启用，或请求出口不可用
- **THEN** 游客确认失败，成绩只存本机。
- **AND** 这是唯一应当拒绝的情况。

#### Scenario: 已经是目标状态

- **WHEN** 快照已是成员或游客
- **THEN** 不重复确认，直接按当前状态处理。

### Requirement: 上报被拒时给出原因

成绩上报被拒绝时 SHALL 给出可分类的原因，MUST NOT 只留下「没有保存回执」。

#### Scenario: 授权未就绪

- **WHEN** 成绩核心调用 `authorizeSend` 得到否定结果
- **THEN** 结果区说明原因类别：游客确认失败 / 凭证过期 / 作用域不符 / 出口不可用。

#### Scenario: 出站请求失败

- **WHEN** 已授权但 HTTP 请求失败
- **THEN** 结果区说明失败类别（网络、超时、服务端拒绝）与服务端返回的原始错误文本（有则显示）。
