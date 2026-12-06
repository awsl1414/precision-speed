# network-information Specification

## Purpose

TBD - created by archiving change show-network-ips-always. Update Purpose after archive.

## Requirements

### Requirement: 两个 IP 始终显示，不因测速暂停

首页与网络详情页 MUST 在进入时展示公网出口 IP 与局域网 IP，MUST NOT 因测速开始、进行或结束而暂停、隐藏或清空这两个字段。

测速状态 MUST NOT 作为这两个字段可见性的输入。

#### Scenario: 测速期间查看网络信息

- **WHEN** 用户开始测速后打开首页网络区块或网络详情页
- **THEN** 公网出口 IP 与局域网 IP 照常显示已取得的地址
- **AND** 不出现「测速中暂停」或等价的状态
- **AND** 已显示的地址在测速全程保持不变

#### Scenario: 测速结束后

- **WHEN** 一轮测速结束
- **THEN** 两个 IP 的值与测速开始前一致
- **AND** 不触发重新查询

#### Scenario: 首页与详情页一致

- **WHEN** 用户在首页网络区块看到的公网出口 IP 与局域网 IP
- **THEN** 打开网络详情页看到同一份地址
- **AND** 两处使用同一数据来源，不存在只有详情页才查询的路径

### Requirement: 刷新只由切网与用户主动操作触发

两个 IP MUST 在进入页面时读取一次，此后只在检测到网络切换时清除并重读。

MUST NOT 因测速、页面切换、定时器或失败后自动重试而重新读取。读取失败后 MUST 保持失败状态，直到用户主动刷新或发生网络切换。

#### Scenario: 切换网络

- **WHEN** 设备检测到 Wi-Fi 与蜂窝之间切换，或断开重连
- **THEN** 两个 IP 清除旧值并重新读取
- **AND** 新地址在新网络上取得

#### Scenario: 读取失败后不自动重试

- **WHEN** 局域网 IP 读取失败
- **THEN** 页面显示对应的失败结论并保持
- **AND** 不产生自动重试请求
- **AND** 用户点「刷新」后重新读取

#### Scenario: 重复进入页面不重读

- **WHEN** 用户离开并重新进入网络详情页，期间网络未切换
- **THEN** 展示已取得的地址，不重新读取

### Requirement: 宿主回执保留失败上下文

小程序 SHALL 在跨宿主边界的失败回执中保留排查所需的上下文，使「设备不支持」「调用失败」「返回空值」可以互相区分，并能在失败时定位责任层。

#### Scenario: 失败回执保留错误码

- **WHEN** 宿主回调式 API 通过 `fail` 回执报告失败，且回执带有 `errCode`
- **THEN** 适配层逐字保留 `errCode` 与 `errMsg`，不加工、不截断、不换算成自定义文案。
- **AND** `errCode` 不是有限数字时不记录该字段，不填入占位值。

#### Scenario: 诊断输出可定位责任层

- **WHEN** 构建期开关 `VITE_PRECISION_SPEED_NETWORK_DIAGNOSTICS` 为 `1`，且宿主回执非成功
- **THEN** 输出一条包含能力名、失败分类与原始错误文本的诊断记录；有错误码时一并输出。
- **AND** 开关不为 `1` 时不留任何用户设备上的诊断输出。

#### Scenario: 依赖顺序不可省略

- **WHEN** 读取 Wi-Fi 信号
- **THEN** 必须先 `startWifi` 再 `getConnectedWifi`：未初始化时后者返回 `errCode: 12000`。
- **AND** `startWifi` 失败时整条读取判失败，不继续调用，不把该失败说成「没有 getConnectedWifi」。

#### Scenario: Wi-Fi 强度按平台契约换算

- **WHEN** 宿主返回 Wi-Fi 强度
- **THEN** Android 取值 0–100 时原样作为百分比；iOS 取值 0–1 时乘 100 作为百分比。
- **AND** 负值、非有限数或超出该平台范围的值判为不可读。
