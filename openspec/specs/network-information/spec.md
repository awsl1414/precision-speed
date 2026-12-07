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

### Requirement: 展示当前网络摘要与详情

小程序 SHALL 在测速待测及进行中展示当前网络类型和信号强度。测速结果页的网络入口展示网络类型。两类 IP 在首页摘要与详情页同时展示，共用同一份数据，测速状态不作为这两个字段的输入。

#### Scenario: 打开当前网络信息

- **WHEN** 用户进入详情或手动刷新
- **THEN** 读取当前连接并分别显示以下字段。

| 字段      | 内容                                                                 | 无法取得时                                                                   |
| --------- | -------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| 网络类型  | Wi-Fi、蜂窝网络制式（已识别时为 2G、3G、4G、5G）或离线。             | 无法识别已连接网络时显示「未知」。                                           |
| 信号强度  | 有效的 Wi-Fi 强度以百分比显示。可读到蜂窝实测强度时，以 `dBm` 显示。 | 显示「暂不可用」，并可查看相关说明。                                         |
| 局域网 IP | 显示本机在当前局域网中的 IP 地址。                                   | 设备不支持时显示「设备不支持」，调用失败时显示「读取失败」，用户可刷新重试。 |

#### Scenario: 字段独立加载

- **WHEN** 只有部分字段返回或连接切换
- **THEN** 网络类型、信号和局域网 IP 独立显示读取中、可用值或暂不可用。切换连接后清除上一连接的实时值并重新读取设备字段。
- **AND** 首页部分摘要不可用时，其他摘要、详情入口和测速继续可用。

#### Scenario: 详情四行标签对齐

- **WHEN** 网络详情显示「当前连接」「信号强度」「公网出口 IP」「局域网 IP」
- **THEN** 四行标签共用同一左边缘，行首不放置图标；值列按行型右对齐或换行显示完整地址。
- **AND** 蜂窝信号只在 Android 或 iOS 真机取到负值且不低于 −140 dBm 时以 `dBm` 显示；开发者工具、非负占位值和离群值一律按「暂不可用」。

#### Scenario: 显示低于 1% 的 Wi-Fi 信号

- **WHEN** 设备返回有效 Wi-Fi 强度，换算为百分比后大于 0 且小于 1%
- **THEN** 首页摘要和网络详情显示「<1%」。

#### Scenario: 区分不同平台的 Wi-Fi 精确零

- **WHEN** 微信返回的 Wi-Fi 强度为精确零
- **THEN** Android 显示「0%」。iOS 的当前回执无法区分实测零与未读到强度，本项目将该值显示为「暂不可用」。

### Requirement: 默认展示本次连接的公网出口

网络详情 SHALL 在打开时自动查询并展示本次连接的公网出口，无需用户点按。查询从唯一配置的 Hub 匿名 GET /api/v1/apps/{app}/precision-speed/network-info/public-egress 读取当前可信连接所见的公网 IPv4/IPv6，不用独立供应商/旧云。查询前以常驻说明交代第三方可见性；结果只留当前详情内存并可复制，不进历史、成绩、日志或追踪。缺合格 Hub 入站或无可信公网来源显示暂不可用；设备字段不受影响。候选排序独立授权，不借用本机自查结果，也不回填详情。首页 MUST 与详情页展示同一份地址，MUST NOT 只在详情页查询。测速状态 MUST NOT 影响该字段的展示与查询。

#### Scenario: 未配置 Hub 入站

- **WHEN** 唯一 Hub 配置缺失/无效，或没有获准的客户端匿名传输
- **THEN** 不发自查请求，保留常驻用途说明并把该字段显示为「暂不可用」，页面不提供查询按钮。
- **AND** 测速与否不改变这个结论。

#### Scenario: 打开详情自动查询

- **WHEN** 入口配置有效、设备未报告离线，且用户打开详情、刷新设备字段或切换连接
- **THEN** 自动发起一次独立查询，同时最多一份请求，限 1.2 秒及 4 KiB。
- **AND** 字段独立显示读取中、有效公网地址或暂不可用。超时、无效响应或非公网地址显示暂不可用，用户可点按页面「刷新」重试；失败后不自动重发。

#### Scenario: 连接变化与测速

- **WHEN** 连接变化、离开详情或开始测速
- **THEN** 连接变化时中止在途查询并清除旧地址，迟到的旧网络回执不可显示或复制。
- **AND** 开始与结束测速 MUST NOT 中止查询、清除地址或进入暂停态；已显示的地址在测速全程保持不变。
- **AND** 离线时不查询。

### Requirement: 分别标注和复制 IP

小程序 SHALL 区分公网出口 IP 和局域网 IP，取得任一有效地址后可独立复制。长地址可换行，复制结果使用完整地址。

#### Scenario: 复制地址

- **WHEN** 用户点击某个可用 IP 的复制入口
- **THEN** 复制该字段的完整地址并提示已复制哪一类 IP。失败时可重试。
