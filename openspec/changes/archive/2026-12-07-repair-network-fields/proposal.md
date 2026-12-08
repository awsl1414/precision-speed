# Proposal

## Why

2026-12-07 真机实测（Xiaomi 2211133C / Android 16 / Wi-Fi）暴露三处网络字段问题，首页与网络详情页同时命中：

1. **信号强度恒为「暂不可用」。** Wi-Fi 已连接、公网 IP 正常，只有信号强度读不到。
2. **局域网 IP 恒为「读取失败」。** 首页与详情页一致。
3. **失败原因不可取证。** `callHost` 只保留 `errMsg`，**丢弃宿主 `errCode`**。按官方文档，`getConnectedWifi` 的 `errCode` 12005 是「Android 未开 Wi-Fi 开关」、12006 是「Android 未开 GPS 定位」、12010 是「取不到完整 WifiInfo」；`getLocalIPAddress` 的失败同样带 `errCode`。没有错误码，四态回执只能区分「失败」，无法判断是权限、系统开关还是宿主能力，用户与维护者都拿不到下一步动作。

这两项都属于「出现时需要人工介入才能解决」的失败（用户去开定位/权限，或维护者改实现），按项目错误处理规则必须带上下文且可按开关输出。

## What Changes

- **四态回执保留 `errCode`。** `HostReply` 的 `failed` 分支增加可选 `errCode`，`callHost` 从 `fail` 回执里逐字取出，不加工。
- **诊断输出带错误码。** `[network] <operation> failed errCode=<n>: <errMsg>`，仍受 `VITE_PRECISION_SPEED_NETWORK_DIAGNOSTICS=1` 控制。
- **Wi-Fi 信号按文档契约复核。** Android 0–100 直接为百分比，iOS 0–1 乘 100；精确零在 iOS 判为不可读（无法区分实测零与未读到）。判据与官方文档逐条对齐，并把「`startWifi` 失败即整条读取失败」这一依赖写进注释。
- **局域网 IP 读回执全字段。** 成功但 `localip` 为空判 `empty`；失败保留 `errCode` 与 `errMsg`。
- **不改展示文案与四态语义。** 「设备不支持 / 读取失败 / 暂不可用」的区分保持不变。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `network-information`：宿主回执的失败上下文。不改变用户可见的四态文案，只补齐取证能力与按文档契约复核的判据。

## Impact

只影响 `src/platform/wechat/` 的宿主适配层与其测试。页面文案、状态机与刷新时机不变。
