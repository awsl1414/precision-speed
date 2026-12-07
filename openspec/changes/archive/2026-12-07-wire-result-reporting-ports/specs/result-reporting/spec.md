# Spec Delta

## ADDED Requirements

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
