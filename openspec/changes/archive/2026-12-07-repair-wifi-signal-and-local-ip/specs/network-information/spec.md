# Spec Delta

## ADDED Requirements

### Requirement: 信号强度读不到时必须给出可分类原因

小程序 SHALL 区分「宿主调用失败」「调用成功但强度不可读」与「当前环境没有实测值」三种情形，MUST NOT 把真机上强度不可读归入无原因的「暂不可用」。

Android 与 iOS 上 `getConnectedWifi` 调用成功但 `signalStrength` 缺失、不是有限数字、为负或超出该平台量程时，MUST 分类为 `incomplete`，页面文案 MUST 能解释「Wi-Fi 已连接但系统不提供强度」，并给出用户可执行的下一步。

开发者工具等非真机平台没有实测强度，MUST 保持无原因的「暂不可用」，MUST NOT 编造用户无法执行的下一步。

`getConnectedWifi` 的 `fail` 回执为 `errCode: 12010` 时 MUST 同样分类为 `incomplete`：两种情形对用户是同一件事。

#### Scenario: 成功回执缺少强度字段

- **WHEN** Android 上 `getConnectedWifi` 成功，回执的 `wifi` 对象没有 `signalStrength`
- **THEN** 信号强度字段为 `unavailable` 且 `reason` 为 `incomplete`
- **AND** 页面显示「系统未提供」而不是「暂不可用」
- **AND** 详情页给出说明 Wi-Fi 已连接、系统未提供强度的下一步

#### Scenario: 强度值超出平台量程

- **WHEN** Android 回执的 `signalStrength` 大于 100，或 iOS 回执的 `signalStrength` 不在 0 与 1 之间（不含 0）
- **THEN** 该读数判为不可读，`reason` 为 `incomplete`

#### Scenario: 宿主报 12010

- **WHEN** `getConnectedWifi` 的 `fail` 回执带 `errCode: 12010`
- **THEN** 信号强度字段为 `unavailable` 且 `reason` 为 `incomplete`
- **AND** 与「成功但强度不可读」使用同一页面结论

#### Scenario: 开发者工具没有实测值

- **WHEN** `getDeviceInfo().platform` 不是 `android` 或 `ios`
- **THEN** 信号强度字段为不带 `reason` 的 `unavailable`
- **AND** 页面显示「暂不可用」，不提示去授权、开定位或开 Wi-Fi

#### Scenario: 两个字段同时读不到

- **WHEN** 信号强度与局域网 IP 同时读不到
- **THEN** 详情页提示同时给出两者的结论与下一步
- **AND** 一条结论不遮住另一条

### Requirement: Wi-Fi 强度只从完整 WifiInfo 读取

小程序 MUST 以 `partialInfo: false` 调用 `getConnectedWifi`。部分信息的回执不含 `signalStrength`，MUST NOT 用它替代完整回执，也 MUST NOT 为规避 `errCode: 12010` 改成请求部分信息。

#### Scenario: 部分信息回执不含强度

- **WHEN** 回执的 `wifi` 对象只有 SSID（部分信息的形态）
- **THEN** 按「调用成功但强度不可读」处理，`reason` 为 `incomplete`
- **AND** 不把 SSID 当作强度，也不据此显示任何百分比

### Requirement: 局域网地址单次取证，不自动重试

`wx.getLocalIPAddress` 的每次读取 MUST 只调用一次宿主接口。失败或返回空值时 MUST 如实上报本次回执（含宿主给出的 `errCode` 与 `errMsg`），MUST NOT 自动重试，也 MUST NOT 用第二次回执替换第一次。

#### Scenario: 单次调用失败

- **WHEN** `getLocalIPAddress` 的 `fail` 回执到达
- **THEN** 页面显示「读取失败」并保持该结论
- **AND** 诊断输出的是这一次回执的错误码与原始文案
- **AND** 不产生第二次宿主调用

#### Scenario: 单次调用返回空值

- **WHEN** `getLocalIPAddress` 成功但 `localip` 为空串或非字符串
- **THEN** 页面显示「暂不可用」并保持该结论
- **AND** 不产生第二次宿主调用

#### Scenario: 用户主动刷新

- **WHEN** 页面显示「读取失败」后用户点「刷新」，或检测到切换网络
- **THEN** 重新发起一次读取
- **AND** 这是失败后唯一的重新读取路径
