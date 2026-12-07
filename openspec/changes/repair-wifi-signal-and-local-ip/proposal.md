# Proposal

## Why

Android 真机上 Wi-Fi 已连接、公网 IP 正常，但首页与网络详情页显示「信号强度：暂不可用」「局域网 IP：读取失败」，iOS 上两者都正常。两条缺陷的责任层不同：

1. **信号强度落入无原因分支。** `getConnectedWifi` 成功但 `signalStrength` 缺失或不在平台量程内时，适配层返回不带 `reason` 的 `unavailable`，页面只能显示「暂不可用」。用户已经连上 Wi-Fi、也已授权位置信息，看到这句没有任何下一步。官方文档写明「在某些情况下，可能 Wi-Fi 已经连接成功，但会因为获取不到完整的 WifiInfo 对象报错（`errCode: 12010`）」——同一种「系统没给完整信息」的现象，失败分支有分类、成功分支没有，用户看到两个不同结论却都无法行动。

2. **局域网地址的自动重试掩盖首轮回执。** `readLocalIp` 在 `failed`/`empty` 时自动重试一次，只上报第二次回执。首轮的错误码（最接近真实原因的那次）被丢弃；两次错误码不同时，页面与诊断都只看到后者。这条重试还与本能力既有规格冲突：规格要求「读取失败后 MUST 保持失败状态，不产生自动重试请求」。

## What Changes

- **成功但强度不可读 → 给出分类。** 真机平台（Android/iOS）上 `getConnectedWifi` 成功而 `signalStrength` 缺失、非有限、为负或超出该平台量程时，分类为 `incomplete`，页面文案改为能解释「Wi-Fi 已连接但系统不提供强度」的结论，并给出可执行下一步。开发者工具等非真机平台没有实测值，保持无原因的「暂不可用」，不编造下一步。
- **`partialInfo` 固定为 `false`。** 只有完整 `WifiInfo` 带 `signalStrength`；官方文档写明 `partialInfo: true` 时 Android 只返回 SSID、iOS 只返回 SSID 与 BSSID。因此不用部分信息规避 `12010`，也不加重试：拿不到强度就如实分类，而不是换一个读不到强度的成功回执。
- **局域网地址改为单次取证。** 删除 `readLocalIp` 的自动重试，失败或空值按本次回执如实上报（`errCode` 原样进诊断），页面保持结论直到用户刷新或切网。
- **文案与文档对账。** `incomplete` 的短标签与提示改为「系统未提供」及对应说明；网络信息模块 README 与排障表同步。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `network-information`：信号强度失败分类覆盖「调用成功但强度不可读」，局域网地址读取改为单次取证不自动重试。

## Impact

只影响 `src/features/network-info/` 的失败分类与文案、`src/platform/wechat/network.ts` 的宿主回执判读，以及对应测试与排障文档。不改测速读数、结算口径、Hub 接入与页面结构。
