# Design

## 为什么不能只加日志

本轮真机两条失败（信号强度、局域网 IP）都停在「宿主回执无法区分原因」。只把 `errMsg` 打出来仍不够：`getConnectedWifi` 的多种失败在部分机型上 `errMsg` 都是同一句 `getConnectedWifi:fail`，区分它们的是 `errCode`。

## 四态扩展

`HostReply<T>` 的 `failed` 分支从 `{ status, errMsg }` 扩展为 `{ status, errMsg, errCode? }`。`errCode` 是可选字段：

- 不是所有宿主 API 的 `fail` 回执都带 `errCode`（如 `setClipboardData`），缺失即省略，不填 0。
- 不是数字就不收，避免把 `'undefined'` 之类字符串当错误码打印。

`HostFailure`（诊断入参）随之带上 `errCode`，页面侧的 `LocalIpReading.failed` 保持只有 `errMsg` —— 页不消费错误码，只用于诊断输出。

## 判据对齐

按官方 `WifiInfo` 文档逐条复核：

| 平台     | 契约                             | 处理            |
| -------- | -------------------------------- | --------------- |
| Android  | `signalStrength` 0–100，即百分比 | 原样作为 `%`    |
| iOS      | `signalStrength` 0–1             | 乘 100 作为 `%` |
| 任一平台 | 负值、非有限数、超范围           | 判不可读        |

iOS 精确零保持「暂不可用」：该回执无法区分实测 0% 与未读到强度。这是既有已裁定行为，不在本次改动。

## 依赖链要写在代码里

`getConnectedWifi` 在未调用 `startWifi` 时返回 `errCode: 12000`（not init）。因此 `startWifi` 失败时整条 Wi-Fi 读取必然失败，不能继续调用。这条依赖现在靠代码顺序隐式表达，改为注释明写，避免后来者把 `startWifi` 当成可选预热步骤删掉。

## 不做的

- 不引入 `partialInfo: true` 绕开 12010。它虽能消除「取不到完整 WifiInfo」失败，但只返回 SSID 与 BSSID，拿不到 `signalStrength`，与本次目标相反。
- 不对失败自动重试。失败后的重读入口仍是用户「刷新」与切网，与规格一致。
