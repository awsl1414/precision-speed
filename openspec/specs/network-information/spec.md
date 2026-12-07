# network-information Specification

## Purpose

用户可查看当前连接的网络类型、实测信号强度、公网出口地址与局域网地址。首页摘要与网络详情共用同一份数据，按字段独立反馈可用值或失败原因；宿主回执跨层时保留排查所需的上下文。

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

小程序 SHALL 在跨宿主边界的失败回执中保留排查所需的上下文，使「设备不支持」「调用失败」「返回空值」可以互相区分，并能在失败时定位责任层。失败的分类 MUST 能映射到用户可执行的下一步。

#### Scenario: 失败回执保留错误码

- **WHEN** 宿主回调式 API 通过 `fail` 回执报告失败，且回执带有 `errCode`
- **THEN** 适配层逐字保留 `errCode` 与 `errMsg`，不加工、不截断、不换算成自定义文案。
- **AND** `errCode` 不是有限数字时不记录该字段，不填入占位值。

#### Scenario: 诊断输出可定位责任层

- **WHEN** 宿主回执非成功
- **THEN** 开发构建输出一条包含能力名、失败分类、错误码与原始错误文本的诊断记录。
- **AND** 正式版不输出。

#### Scenario: 依赖顺序不可省略

- **WHEN** 读取 Wi-Fi 信号
- **THEN** 必须先 `startWifi` 再 `getConnectedWifi`：未初始化时后者返回 `errCode: 12000`。
- **AND** `startWifi` 失败时整条读取判失败，不继续调用，不把该失败说成「没有 getConnectedWifi」。

#### Scenario: Wi-Fi 强度按平台契约换算

- **WHEN** 宿主返回 Wi-Fi 强度
- **THEN** Android 取值 0–100 时原样作为百分比；iOS 取值 0–1 时乘 100 作为百分比。
- **AND** 负值、非有限数或超出该平台范围的值判为不可读。

### Requirement: 网络字段失败的诊断在开发构建中默认可见

网络字段的宿主回执失败 SHALL 在开发构建（`wv dev` / 开发者工具）中默认输出，正式构建默认关闭。
显式设置 `VITE_PRECISION_SPEED_NETWORK_DIAGNOSTICS=1` 或 `=0` MUST 能覆盖默认值。
诊断 MUST 包含能力名、失败分类与宿主原始错误文本，有错误码时一并输出。

#### Scenario: 开发构建下的宿主失败

- **WHEN** 在开发者工具里读取 Wi-Fi 或局域网地址失败
- **THEN** 控制台输出一条包含能力名、失败分类、`errCode` 与 `errMsg` 的记录。
- **AND** 不需要额外设置构建期开关。

#### Scenario: 体验版需要显式打开

- **WHEN** 构建体验版（正式构建）且未设置 `VITE_PRECISION_SPEED_NETWORK_DIAGNOSTICS`
- **THEN** 不输出诊断。
- **AND** 要在体验版上排障时，用 `VITE_PRECISION_SPEED_NETWORK_DIAGNOSTICS=1` 重新构建再上传。

#### Scenario: 正式版不留调试输出

- **WHEN** 构建正式版
- **THEN** 上述诊断被静态移除，产物里搜不到 `[network]`，用户设备上不产生任何调试输出。

### Requirement: Wi-Fi 读取前请求所需权限

小程序 SHALL 在读取 Wi-Fi 信号前确认所需的系统权限，被拒绝时给出可操作的提示，MUST NOT 静默失败。

#### Scenario: Android 缺少定位权限

- **WHEN** Android 设备上 `getConnectedWifi` 返回 `errCode: 12006`（定位未开）
- **THEN** 页面说明需要开启定位权限才能读取 Wi-Fi 信号，并提供打开设置或重试的入口。
- **AND** 不把该失败显示成笼统的「暂不可用」。

#### Scenario: 权限正常但取不到完整信息

- **WHEN** `getConnectedWifi` 返回 `errCode: 12010`（取不到完整 WifiInfo）
- **THEN** 页面说明本次读不到信号强度，可刷新重试。
- **AND** 诊断记录保留原始错误码与文案。
