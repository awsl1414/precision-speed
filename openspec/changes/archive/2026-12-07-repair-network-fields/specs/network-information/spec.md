# Spec Delta

## ADDED Requirements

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
