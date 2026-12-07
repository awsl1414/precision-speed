# 网络信息模块

本模块拥有「当前网络信息」页面使用的字段状态与展示文案，不直接调用微信 API。

| 文件                                     | 职责                                                                                                            |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `index.ts`                               | 字段状态类型（`NetworkField`、`LocalIpField`、`PublicIpField`）、状态合并与刷新编排、展示文案                   |
| `ip-address.ts`                          | 局域网地址形态校验（占位值、非法 IPv4/IPv6 一律判未读到）                                                       |
| `public-ip.ts`                           | 公网出口回执的地址提取                                                                                          |
| `platform/wechat/network.ts`             | 宿主回执包装：`getNetworkType`、`startWifi`、`getConnectedWifi`、`getLocalIPAddress`、`setClipboardData` → 四态 |
| `platform/wechat/wifi-permission.ts`     | 读 Wi-Fi 前的位置权限确认（`getSetting` / `authorize`），不降级成门禁                                           |
| `platform/wechat/network-diagnostics.ts` | 回执失败的诊断输出，开发构建默认开、正式构建默认关                                                              |

## 字段状态

`LocalIpField` 在通用的「读取中 / 有值 / 暂不可用」之外保留宿主回执给出的两个原因：

| 状态          | 页面文案   | 含义                                             | 能否重试 |
| ------------- | ---------- | ------------------------------------------------ | -------- |
| `loading`     | 读取中     | 尚未回执                                         | 等待     |
| `available`   | 地址       | `readIpAddress` 校验通过                         | —        |
| `unavailable` | 暂不可用   | 宿主返回空值，或地址是 `0.0.0.0`、全零、非法形态 | 是       |
| `unsupported` | 设备不支持 | 平台没有 `wx.getLocalIPAddress`                  | 否       |
| `failed`      | 读取失败   | 接口存在但本次调用 fail，或读取本身抛错          | 是       |

三句话不能合并成「暂不可用」：`unsupported` 再刷新也不会成功，`failed` 可重试，
而地址形态不合格与宿主没给值都需要用户再看一次。宿主原始 `errMsg` 不进页面文案，
只进诊断输出。

信号强度同理：`SignalReading` 带 `reason`（`permission-denied` / `location-off` / `wifi-off` / `incomplete`），
页面按分类显示「未授权」「定位未开」「Wi-Fi 未开」「读取失败」。原因由宿主 `errCode` 映射
（12005 → `wifi-off`，12006 → `location-off`，12010 → `incomplete`）；没有可执行下一步的码（如 12000）
不给分类，避免编造一条做不到的建议。

## 局域网 IP 读不到怎么定位

1. 开发构建（`pnpm dev` / `pnpm dev:open`）已经默认输出，不需要设置任何开关。
   体验版是正式构建，需要 `VITE_PRECISION_SPEED_NETWORK_DIAGNOSTICS=1` 重新构建后再上传。
2. 真机调试或 vConsole 里读 `[network] getLocalIPAddress ...` 输出，按状态分流：

   | 输出                              | 结论                        | 下一步                                                                                                                       |
   | --------------------------------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
   | 没有该行，页面显示「设备不支持」  | 目标基础库没有该接口        | 查基础库版本与 `wx.canIUse`，不是代码问题                                                                                    |
   | `failed[ errCode=<码>]: <errMsg>` | 接口存在，本次调用失败      | 按 `errCode` 与 `errMsg` 区分隐私授权、系统限制与时序；只有真机可复验。码表见 `docs/troubleshooting.md` 的「宿主回执错误码」 |
   | `empty`                           | 调用成功但 `localip` 为空串 | 疑 Wi-Fi/蜂窝未就绪或系统隐藏地址，换网络对照                                                                                |
   | 有地址但页面仍「暂不可用」        | 地址未通过 `readIpAddress`  | 看回执里的实际值（`0.0.0.0`、全零、非法形态）                                                                                |

3. 读不到时同一接口最多重试一次（偶发 `fail` 与空串都按偶发处理）。重试成功不会有诊断输出；
   两次都失败才记录，因此「有一次输出」等于「重试也没能拿到地址」。
4. 正式构建产物里不含这些输出：两个分支在正式构建里都算成字面 `false`，构建工具会整段摇掉。
   不要在开关条件里单独加 `typeof import.meta.env !== 'undefined' &&`：那会把整句变成运行时判断，
   `[network]` 就会留在正式包里（已实测）。

## Wi-Fi 读取的权限前置

`ensureWifiLocationPermission()` 在 `startWifi` 之前确认 `scope.userLocation`：

| 结论      | 触发                                         | 后续                                   |
| --------- | -------------------------------------------- | -------------------------------------- |
| `granted` | `getSetting` 已授权，或 `authorize` 成功     | 继续读取                               |
| `denied`  | `getSetting` 已明确拒绝，或 `authorize` 失败 | 不发起读取，直接给 `permission-denied` |
| `unknown` | 宿主没有这些接口，或调用失败                 | **照常读取**：查不出权限不等于没有权限 |

`authorize` 需要 `app.json` 里声明 `permission['scope.userLocation']`（见 `src/app.vue` 的
`defineAppJson`），否则调用会被直接拒绝且不弹窗。系统定位开关（12006）不在小程序可改范围内，
只能靠页面提示用户去系统设置打开。

## 验证入口

- 宿主回执四态：`node --test tests/network-info/wechat-network.test.ts`
- 字段状态与文案：`node --test tests/network-info/network-information.test.ts`
- 权限确认与错误码映射：`node --test tests/network-info/wifi-permission.test.ts`
- 诊断默认值与静态移除：`node --test tests/network-info/network-diagnostics.test.ts`
