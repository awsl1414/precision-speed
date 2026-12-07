# Design

## 取证结论与缺口

### 已验证（静态证据 + 官方文档逐字）

1. **`signalStrength` 缺失会让代码走到无原因分支。** `readWifiSignal` 在 `getConnectedWifi` 成功之后先做平台归一，最后一步是
   `typeof strength !== 'number' || !Number.isFinite(strength) || strength < 0 → unavailableSignal()`（无 `reason`），
   Android 上超量程同样落在这句之后。用户截图显示「暂不可用」，因此本次真机命中的就是这条成功但强度不可用的路径，而不是 12010 的 `fail` 分支（那条会显示「读取失败」）。
2. **`WifiInfo.signalStrength` 只在完整信息里存在。** `miniprogram-api-typings` 的 `WifiInfo` 注释逐字写明：
   「安卓 `wx.connectWifi` / `wx.getConnectedWifi` 若设置了 `partialInfo:true`……将会返回只包含 SSID 属性的 WifiInfo 对象」「iOS……只包含 SSID、BSSID 属性」。
   结论：`partialInfo: true` 在任何平台都读不到强度，用它规避 `12010` 只会把「失败」换成「永远没有强度」。
3. **官方对 `12010` 的说明**：「在某些情况下，可能 Wi-Fi 已经连接成功，但会因为获取不到完整的 WifiInfo 对象报错。具体错误信息为 `errCode: 12010`……」。
   即 `12010` 与「成功但无强度」对用户是同一件事：Wi-Fi 已连接，系统不给强度。

### 未验证（缺口，必须由下一次真机复验补齐）

- **没有拿到 Android 真机回执。** 本机没有 Android 模拟器（`/opt/android-sdk` 只有 `platform-tools` 与 `ndk`，无 `emulator`，`adb devices` 为空），
  WeChat DevTools 的 automator 服务端口未开启（`wv ide doctor` 报 `IDE connect` 超时），且开发者工具模拟器的 `platform` 是 `devtools`，
  本来就不产生 Android 回执。因此「成功但 `signalStrength` 缺失」还是「超出量程」哪一种具体形态，仍未经真机确认。
- **Android 上 `getLocalIPAddress` 的失败码未知。** 没有回执就没有 `errCode`，本变更不新增错误码映射，只保证下一次真机复验拿到的是**第一次**、未经重试替换的回执。
- **iOS 的 mDNS 说法与观测矛盾。** 用户 iOS 上局域网 IP 正常（`192.168.255.189`），因此不新增 iOS 专属分支：按观测，iOS 这条路当前是通的。

## 判据设计

### 信号强度

| 情形                                                             | 判据           | 结论                                       |
| ---------------------------------------------------------------- | -------------- | ------------------------------------------ |
| `getConnectedWifi` 成功，平台是 `android`，强度是 0–100 的有限数 | 原样百分比     | `available`                                |
| 同上，平台是 `ios`，强度在 (0, 1]                                | 乘 100         | `available`                                |
| 成功，但强度缺失 / 非有限 / 为负                                 | 系统没给可用值 | `unavailable` + `incomplete`               |
| 成功，但超出该平台量程（Android > 100，iOS ≤ 0 或 > 1）          | 读数不可解释   | `unavailable` + `incomplete`               |
| 成功，平台不是 `android`/`ios`（开发者工具）                     | 环境没有实测值 | `unavailable`（无原因）                    |
| `fail` 且 `errCode` 是 12005 / 12006 / 12010                     | 既有映射       | `wifi-off` / `location-off` / `incomplete` |

理由：页面只有一句话和一行提示的位置。把「失败 12010」与「成功但无强度」拆成两个分类，用户读到的仍是同一件事，却要多维护一套文案和分支；
合并到 `incomplete` 让两种来源共用一个可执行结论（刷新重试 + 检查 Android 的「精确位置」授权），符合「一切从简」。

非真机平台保持无原因，是因为那里没有可执行动作：让开发者工具显示「系统未提供」会把环境限制说成设备问题。

### `partialInfo`

固定 `false`。理由见上：部分信息不含强度。不加「先试 `true` 再试 `false`」的重试，因为 `true` 的成功回执读不到强度，
重试只会把一次调用变成两次，并把「没有强度」伪装成「读到了信息」。

### 局域网地址

删除重试。三点理由：

1. 本能力规格已要求「读取失败后 MUST 保持失败状态，不产生自动重试请求」，重试是实现与规格的分歧。
2. 只上报第二次回执会丢掉最接近真实原因的首轮 `errCode`，真机排障时看到的是被替换过的结论。
3. 用户已有「刷新」入口，切网也会重读；自动重试没有提供用户拿不到的能力。

## 影响面

`src/features/network-info/index.ts`（文案与类型注释）、`src/platform/wechat/network.ts`（回执判读）、
对应测试与 `src/features/network-info/README.md`、`docs/troubleshooting.md`。页面结构、字段状态机、刷新时机不变。
