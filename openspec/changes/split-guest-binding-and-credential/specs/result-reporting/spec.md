# Spec Delta

## ADDED Requirements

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
