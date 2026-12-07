# result-reporting Specification

## Purpose

成绩上报把一轮本机测量交给 Miniapp Hub 私存。它区分两件性质不同的事：**身份绑定**（这轮属于谁）在测速开始时捕获且不可变，**凭证**（手上有没有令牌）在提交时按绑定解析。这个拆分让测速永远不为签发等待，也让「凭证还没到手」不再被误判成「本轮不可上报」。

## Requirements

### Requirement: 起测只捕获身份绑定，凭证在提交时解析

成绩核心 MUST 在测速开始时只捕获身份绑定（部署、API 目标、应用、主体类型与 ID、提交窗与查证窗），
MUST NOT 在此时读取凭证。身份绑定 MUST 不含 `credentialInstance` / `continuity` 等凭证引用标记。
起测 MUST NOT 等待凭证签发，也 MUST NOT 因为「手上还没有凭证」而把本轮定型为不可上报。

端口 MUST 提供 `resolveCredential(binding, deadlineMs)` 在提交阶段按同一份绑定解析凭证：
成员现取当前会话凭据，游客在没有令牌时等待签发。等待签发 MUST 有明确上限，
取「本轮窗口剩余」与「一次 Hub 请求超时」中较小者；超出上限 MUST 按凭证不可用收敛，MUST NOT 无界等待。

`authorizeSend → requestOnce` 之间 MUST 仍然没有 await；该约束只约束出站那一步，MUST NOT 扩展到起测。

#### Scenario: 冷启动首轮上报成功

- **WHEN** 内核快照为 `unavailable`，组合方确认游客轮，用户完成第一次测速
- **THEN** 起测只捕获游客身份绑定，不签发也不等待凭证
- **AND** 提交阶段解析凭证时触发签发，拿到令牌后本轮按 `PrecisionGuest` 保存成功

#### Scenario: 签发慢于测速

- **WHEN** 凭证签发耗时 2 秒、测速耗时 10 秒
- **THEN** 测速照常开始并完成，提交阶段等到凭证后正常上报
- **AND** 本轮 MUST NOT 因为「签发中」被判为本机只存

#### Scenario: 测速启动不受影响

- **WHEN** 签发始终不回执
- **THEN** 起测仍在同一次同步调用内启动测量，不被签发阻塞
- **AND** 提交阶段等待到达上限后本轮按凭证不可用收敛

#### Scenario: 页面重载后首轮仍能上报

- **WHEN** 端口实例重建（页面重载、进程重启），实例内缓存的游客凭证已丢失
- **THEN** 起测仍能捕获绑定，提交阶段重新签发并上报成功

### Requirement: 「签发中」不再是一种本轮结果

上报未完成的原因分类 MUST NOT 包含「游客凭证还在签发」。凭证在提交时解析，签发只是提交阶段的中间态。

签发失败、限流（429）与超时 MUST 归入 `guest-credential`：它表示游客凭证没能签发，用户可见文案 MUST
说明是凭证没能签发，MUST NOT 声称「还在签发中」，MUST NOT 承诺「下一轮起会正常上报」。
`guestBlocked`（签发端点未交付，本实例不再重试）与 `guestRetryAtMs`（429 退避）的语义 MUST 保持不变。

#### Scenario: 签发端点不存在

- **WHEN** 提交阶段签发返回 404
- **THEN** 本轮按 `guest-credential` 收敛，本实例不再尝试签发
- **AND** 本轮 MUST NOT 发出任何成绩请求

#### Scenario: 签发被限流

- **WHEN** 提交阶段签发返回 429 且带 `Retry-After`
- **THEN** 退避期内本轮按 `guest-credential` 收敛且不再签发
- **AND** 退避到期后重新签发成功，后续轮次正常上报

#### Scenario: 结果区显示提交阶段的原因

- **WHEN** 失败原因在提交阶段才确定（凭证没能签发、出站失败）
- **THEN** 结果区在提交结束后重算一次反馈并显示该原因
- **AND** MUST NOT 停留在起测时的旧结论上

### Requirement: 固定微信装配注入可信上报端口

固定微信装配 MUST 在联调门内把受信 Hub 装配给出的身份与出站来源装成 `reporting` 端口传给首页组合层，
MUST 与历史页共用同一份本人成绩会话与唯一 Bearer。门控关闭、缺本人成绩出口或缺可信凭证到期时 MUST 保持
不注入，页面照旧只保存本机，不得自建游客或匿名上报。上报端口 MUST NOT 接受 token，也 MUST NOT 读取页面、
候选或本机缓存来合成授权。

#### Scenario: 联调门关闭

- **WHEN** 构建未开启 Hub 联调门或配置不合格
- **THEN** 不构造上报端口，测速仍可进行并写本机历史，零上报请求。

#### Scenario: 成员测速成功

- **WHEN** 已登录成员完成一轮合格测速，部署接收上报
- **THEN** 首页在 `localResult` 后调用一次 `dispatch()`，经本人成绩出口发出一次
  `PUT /precision-speed/me/results/{roundId}`，正文只有 `summary` 与 `intent:"auto"`，重复调用不再发第二次。

### Requirement: 授权随当前凭证实例到期，失效事件同步作废原轮

`readAuthorization()` MUST 只在同一部署、同一 API 目标、同一应用 UUID、同一主体与当前确切凭证实例下返回，
`credentialExpiresAtMs` MUST 取自该成员凭证的确切到期时刻。退出、换号、部署或应用切换、凭证丢失或替换时
MUST 同步调用 `invalidateAuthorization()`；失效后迟到的回执 MUST NOT 复活原轮，也 MUST NOT 用新主体查原动作。

#### Scenario: 换号

- **WHEN** 测速保存仍在途时会话切到另一主体
- **THEN** 该轮立即作废并保持本机结果；随后到达的原轮 201 已应用回执不被采用，也不为旧轮查回执。

### Requirement: 部署关停上报时报告 disabled

Hub 返回 200 `{outcome:"disabled"}` 时 MUST 以 `disabled` 状态报告，MUST NOT 当作已保存、MUST NOT 进入待核、
MUST NOT 重发。首页 MUST 显示本轮未保存到远端。

#### Scenario: 部署关停

- **WHEN** 保存返回 200 且正文为 `{outcome:"disabled"}`
- **THEN** 状态为 `disabled`，首页标记本轮未保存到远端，重复 `dispatch()` 与 `checkReceipt()` 都不再发请求。

### Requirement: 数值政策与读数上限来自部署契约

提交窗、查证窗与读数上限 MUST 由部署装配显式注入，取值对齐 Hub 定稿契约（提交窗 `retention_ms`、
查证窗 `receipt_ttl_ms`、读数上限 `max_*_bps` / `max_latency_ms`），MUST NOT 使用测试夹具值，
MUST NOT 因本机缓存缺失而默认放行。口径未登记或读数超限的轮次 MUST NOT 出站；不合格不影响本机结果。

#### Scenario: 读数超出部署上限

- **WHEN** 本地合格轮次的下载、上传或时延超过注入的上限
- **THEN** 本地读数照常保留，但不产生保存请求，状态保持本机。

#### Scenario: 口径未登记

- **WHEN** 完成的轮次不属于本装配登记的测量口径
- **THEN** 不上报；首页仍需展示本轮本机读数。

### Requirement: 游客主体同样上报

上报 MUST NOT 按主体类型裁剪：`subjectKind` 为 `guest` 时，只要存在可信游客作用域就同样上报。
当前装配没有游客凭证来源（Hub 游客凭证路由已设计、前端尚未接入）时，游客 MUST 保持本机保存并
MUST NOT 退化为匿名重试或伪造游客身份。

#### Scenario: 游客作用域可用

- **WHEN** 组合层拿到 `subjectKind:"guest"` 的可信授权
- **THEN** 合格轮次与成员一样发出一次保存，正文 `intent:"auto"`。

#### Scenario: 游客凭证缺位

- **WHEN** 当前装配没有游客凭证来源
- **THEN** 游客不产生保存请求，只保存本机，不报错、不重试。

### Requirement: 游客主体在首次需要时签发并缓存上报专用凭证

上报端口 MUST 在快照为 `guest` 且本实例没有可用凭证时签发一次
`POST {resultsBase}/precision-speed/results/guest-credentials`，并把返回的令牌与到期时刻
缓存在端口实例内。凭证 MUST NOT 落盘，MUST NOT 写入会话内核，MUST NOT 交给成绩核心。
授权 MUST 取自该凭证的到期时刻，不得由本端推测有效期。

游客凭证是上报专用的匿名归属桶，MUST NOT 被当作「当前用户是游客」的身份断言：它不改变会话内核对
身份的认定，社区发帖、举报与维护仍只接受成员会话。

#### Scenario: 游客首轮没有凭证

- **WHEN** 快照为 `guest` 且端口还没有凭证，成绩核心读取授权
- **THEN** 本次读取不给授权并触发一次签发，本轮按本机只存处理；签发完成后同一凭证供后续轮次复用，
  不为每轮重复签发。

#### Scenario: 游客测速成功

- **WHEN** 游客轮已取得授权并保存成功
- **THEN** 经成绩出口发出一次 `PUT /precision-speed/me/results/{roundId}`，认证头为
  `Authorization: PrecisionGuest <token>`，正文只有 `summary` 与 `intent:"auto"`。

### Requirement: 成员与游客按快照档位分别出站

端口 MUST 按当前快照决定认证档位：`member` 走唯一 Bearer 且行为不变，`guest` 走游客令牌，
`unavailable` MUST NOT 上报。成绩出口的游客档位 MUST 只在 `guest` 快照下出站，MUST 按同一套路径、
查询与头策略校验，MUST 按最小权限只放行保存与查询原 save 回执，发布、撤回、认领 MUST 继续只对成员开放。

#### Scenario: 退出登录后按游客上报

- **WHEN** 组合方在「本轮没有成员会话」时给出显式本地决定、内核确认游客，游客轮完成合格测速
- **THEN** 该轮以 `PrecisionGuest` 保存成功，成员会话不被恢复，也不被当作仍已登录。

#### Scenario: 成员轮不受影响

- **WHEN** 当前是成员快照
- **THEN** 保存仍只经成员出口带唯一 Bearer 发出，一次都不进入游客档位，也不签发游客凭证。

### Requirement: 游客路径按契约降级，不重试

签发返回 404/501 时 MUST 降级为本机只存且本实例不再尝试签发；返回 429 时 MUST 按 `Retry-After`
退避，退避期内 MUST NOT 签发、MUST NOT 上报；令牌或上报返回 401 时 MUST 重签一次并只重发一次，
重签不成时 MUST 按本轮未上报收敛。上报返回 200 `{outcome:"disabled"}` 时 MUST 仍只报告 disabled，
MUST NOT 重发、MUST NOT 进入待核。游客令牌 401 MUST NOT 关闭成员会话或改变快照。

#### Scenario: 签发端点不存在

- **WHEN** 签发返回 404
- **THEN** 游客成绩只保存本机，后续轮次不再尝试签发，也不发出任何成绩请求。

#### Scenario: 签发被限流

- **WHEN** 签发返回 429 且带 `Retry-After`
- **THEN** 退避期内本轮不上报且不再签发，退避到期后才允许重新签发。

#### Scenario: 游客令牌失效

- **WHEN** 上报返回 401
- **THEN** 端口重签一次并只重发一次；重签成功则本轮按新令牌完成保存，重签失败则本轮按未上报收敛。
  重签只替换令牌，不更换授权纪元，已在途轮次的授权快照不因重签失效。
