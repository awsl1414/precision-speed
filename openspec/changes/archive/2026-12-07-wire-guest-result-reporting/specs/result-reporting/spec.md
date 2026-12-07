# Spec Delta

## ADDED Requirements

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
