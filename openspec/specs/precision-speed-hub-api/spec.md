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

### Requirement: 前端以定稿契约作为唯一调用来源

前端 MUST 以 Hub `openspec/changes/finalize-precision-speed-api/contract.md` 作为 precision-speed 接口的唯一来源，
MUST NOT 读 Hub 实现源码推断行为，MUST NOT 在代码里发明契约未写的约定。错误 `code` MUST 取自契约闭集，
一个 HTTP 状态只对应闭集内的取值；`409` MUST 带 `details.kind`，`422` 有 `kind` 时 MUST 在闭集内、
无 `kind` 时 MUST 有非空 `issues[]`。每个 `code` MUST 映射到契约给出的用户文案与恢复动作。

#### Scenario: 409 缺少 kind

- **WHEN** 服务端返回 `409 conflict` 但 `details.kind` 缺失或不在闭集内
- **THEN** 前端按协议异常处理，不猜测冲突类型，也不把它当普通失败文案展示。

#### Scenario: 422 无 kind 且 issues 为空

- **WHEN** 服务端返回 `422 invalid_input`，`details` 既无 `kind` 也无非空 `issues[]`
- **THEN** 前端按协议异常处理，不用默认文案冒充字段错误。

### Requirement: 成绩域字段与版本头按契约命名

私存成绩版本 MUST 命名为 `resultRevision`，MUST NOT 再出现旧名 `revision`。无正文的删除请求 MUST 用
`X-Expected-Result-Revision` 传私存版本，MUST NOT 发送旧头 `X-Expected-Revision`。回执动作 MUST 只取
`save|delete|claim|publish|unpublish`；已作废的 `reporting` MUST NOT 保留分支。

#### Scenario: 删除私存成绩

- **WHEN** 用户确认删除一条私存成绩
- **THEN** 请求带 `X-Expected-Result-Revision` 与 `Idempotency-Key`，不带 `X-Expected-Revision`。

### Requirement: 客户端不再发送动作时间头

前端 MUST NOT 发送 `X-Mutation-Started-At-Ms`；动作窗口由服务端时钟与 `receipt_ttl_ms` 决定。
社区、举报、配图三类写请求 MUST 只带 `Idempotency-Key`。

#### Scenario: 社区写请求

- **WHEN** 前端发出任一社区写请求
- **THEN** 请求头不含 `X-Mutation-Started-At-Ms`，本地动作时间只用于本地记账，不上线。

### Requirement: 幂等键是规范小写 UUID v4

`Idempotency-Key` MUST 是规范小写 UUID v4。成绩出口 MUST 在出站前校验并拒绝非规范键；动作键 MUST 由宿主
安全随机源铸成规范 UUID v4。保存成绩 MUST 用路径上的 `resultId` 作幂等键，MUST NOT 携带 `Idempotency-Key`；
认领预览等安全动作 MUST NOT 携带动作键。

#### Scenario: 保存成绩

- **WHEN** 测速结束自动上报或用户显式上传
- **THEN** 请求为 `PUT /me/results/{resultId}`，正文 `{ summary, intent }`，不带 `Idempotency-Key`。

#### Scenario: 认领预览携带动作键

- **WHEN** 认领预览请求带了 `Idempotency-Key`
- **THEN** 请求在出站前被拒绝，不发出。

### Requirement: 保存意图区分自动上报与显式上传

保存正文 MUST 携带 `intent`，取值 `auto|explicit`。测速结束的自动上报 MUST 用 `auto`；用户在历史里手动
选择上传 MUST 用 `explicit`。`explicit` MUST 只绕过部署开关，MUST NOT 绕过提交窗与数值上限。
选择列表 MUST NOT 展示超出提交窗（即保留期）的记录，且 MUST 用 Hub 下发的 `retainedUntilMs` 判定，
MUST NOT 写死 30 天。

#### Scenario: 部署关闭自动上报

- **WHEN** 部署未开启成绩接收且自动上报使用 `auto`
- **THEN** 回执为 `disabled`，本轮未写入，页面显示未上报而不是已保存。

#### Scenario: 超出提交窗的记录

- **WHEN** 一条私存记录的 `retainedUntilMs` 不晚于当前时刻
- **THEN** 它不出现在上传选择列表中。

### Requirement: 未交付能力按能力探测隐藏入口

对契约标注为已设计未注册或未交付的端点，前端 MUST 按能力探测处理：`404` 表示端点不存在、`501` 表示能力
未交付，两者 MUST 走同一套「隐藏入口」判定，MUST NOT 写平台分支或部署开关，MUST NOT 自动重试。
游客凭证不可用时 MUST 降级为「游客仅本机保存」。发帖附件 `scoreReport` 未交付时前端 MUST NOT 提交该字段，
但 MUST 固定契约第 6 节的调用形状。

#### Scenario: 游客取凭证返回 404

- **WHEN** `POST /results/guest-credentials` 返回 `404`
- **THEN** 前端单次请求后降级为本机保存，隐藏云端上传入口，不重试。

#### Scenario: 发帖携带附件返回 501

- **WHEN** 发帖响应为 `501 not_implemented`，或旧实现返回 `422 invalid_input` 且 `issues[]` 含
  `{ field: "scoreReport", reason: "unsupported" }`
- **THEN** 前端隐藏附件入口，不把该响应展示成普通字段错误。

### Requirement: 预算与读数只从 Hub 读取

前端 MUST 只执行候选下发的 `budget`，MUST NOT 写死预算上限。解析时的安全上界 MUST 不低于契约 1.8 声明的
合计预算上限（11,000,000,000 B），否则合法发布会被整条拒绝。用户可见速率 MUST 保持 Mbps，由前端从
`Bps`（bit/s）换算。

#### Scenario: 契约默认预算

- **WHEN** Hub 下发下载 10,000,000,000 B、上传 1,000,000,000 B、合计 11,000,000,000 B
- **THEN** 候选被接受并原样保留，不截断，不替换成客户端常量。
