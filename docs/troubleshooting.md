# 排障指南

本页只写入门：症状 → 责任层 → 下一步。字段语义、状态表和模块职责由对应模块文档维护，
这里链接过去，不复制。

## 诊断开关

面向排查的详细输出都由构建期开关控制，默认关闭，正式包不含这些代码（判断是
`import.meta.env.X === '1'` 的静态比较，会被构建工具整体摇掉）。

| 开关                                             | 覆盖范围                                  | 输出前缀                                                  |
| ------------------------------------------------ | ----------------------------------------- | --------------------------------------------------------- |
| `VITE_PRECISION_SPEED_NETWORK_DIAGNOSTICS=1`     | 宿主回执：制式、Wi-Fi、局域网地址、剪贴板 | `[network] <能力> <状态>[ errCode=<码>][: <宿主 errMsg>]` |
| `VITE_PRECISION_SPEED_PUBLICATION_DIAGNOSTICS=1` | 历史页审阅与确认的本地拒绝条件            | `[history] INVALID <条件> kind=<类型> resultId=<id>`      |

本机可写进 `.env.local`，再 `pnpm dev:open`；真机用真机调试或 vConsole 读 console。
宿主测试以纯 Node 加载这些模块时没有 `import.meta.env`，因此开关在测试里始终为关，
用例通过注入的回传入参断言分类，不依赖环境变量。

## 当前网络信息

| 症状                         | 责任层                                                | 下一步                                                                                                                                                  |
| ---------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 局域网 IP 显示「设备不支持」 | 宿主能力缺失                                          | 对比目标基础库是否提供 `wx.getLocalIPAddress`；这条路径刷新不会变好，不要按可重试处理                                                                   |
| 局域网 IP 显示「读取失败」   | 宿主本次调用 fail 或适配层抛错                        | 开 `NETWORK_DIAGNOSTICS` 看 `[network] getLocalIPAddress failed errCode=<码>: <errMsg>`（无错误码时省略该段），按原始文案与码位区分授权、系统限制与时序 |
| 局域网 IP 显示「暂不可用」   | 宿主返回空值，或地址被 `readIpAddress` 判为占位/非法  | 看回执里的实际地址：`0.0.0.0`、全零与非法形态都不展示                                                                                                   |
| 信号强度显示「暂不可用」     | 缺 `startWifi`/`getConnectedWifi`，或读数不在可信量程 | 看 `[network] startWifi` / `[network] getConnectedWifi` 是哪一段失败，再按 `errCode` 分辨原因；码位见下方「宿主回执错误码」                             |
| 连接类型显示「未知」         | `[network] getNetworkType` 的三种非成功回执之一       | 能力缺失、调用失败、返回空串处理方式不同，先分清是哪一种                                                                                                |
| 复制地址提示失败             | `setClipboardData` 非成功回执                         | 看 `[network] setClipboardData` 的状态；页面只区分成功与失败                                                                                            |

局域网 IP 的完整定位步骤与状态表见[网络信息模块](../src/features/network-info/README.md#局域网-ip-读不到怎么定位)。

## 宿主回执错误码

宿主 `fail` 回执除 `errMsg` 外常带 `errCode`。包装层（`src/platform/wechat/host-call.ts`）只在它是有限数字时
保留，其余（缺失、字符串、`NaN`、`Infinity`）一律省略，因此诊断里出现的 `errCode=` 一定来自宿主，不是占位值。
同一句 `errMsg`（例如 `getConnectedWifi:fail`）在部分机型上不区分原因，区分它们的就是错误码。

Wi-Fi 类接口（`startWifi`、`getConnectedWifi`）的 `fail` 参数声明为 `WifiError`，码表逐字附在
`miniprogram-api-typings` 的 `WifiError` 注释里。与本项目相关的码位：

| 错误码 | errMsg                | 官方说明                          | 对本项目的含义                                         |
| ------ | --------------------- | --------------------------------- | ------------------------------------------------------ |
| 12000  | not init              | 未先调用 `startWifi`              | 读取顺序被改坏时全部命中，属实现缺陷                   |
| 12001  | system not support    | 当前系统不支持相关能力            | 按能力不可用处理                                       |
| 12005  | wifi not turned on    | 未打开 Wi-Fi 开关（仅 Android）   | Wi-Fi 关闭时的常见原因                                 |
| 12006  | gps not turned on     | 未打开 GPS 定位开关（仅 Android） | 安卓读取 Wi-Fi 信息的前置条件                          |
| 12010  | system internal error | 系统其他错误，具体原因在 `errMsg` | 例如 `can't gain current wifi`、`no wifi is connected` |
| 12011  | weapp in background   | 应用在后台无法配置 Wi-Fi          | 小程序切后台时会命中                                   |

`getLocalIPAddress` 的 `fail` 声明只有 `errMsg`（`GeneralCallbackResult`）；宿主仍可能附加 `errCode`，
包装层同样原样保留。局域网地址失败或空值会重试一次，两次都失败时输出的 `errCode` 来自**第二次**回执，
首轮错误码不保留；页面只看「读取失败」这个结论，不受影响。

## 历史页与 Hub

| 症状                                         | 责任层                              | 下一步                                                                                                         |
| -------------------------------------------- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| 点按后提示「没有可核对的原动作」或操作不可用 | 本地审阅与确认流程拒绝（`INVALID`） | 开 `PUBLICATION_DIAGNOSTICS` 看条件：未签发、已用过、类型不符、过期、预览不满足、已有待核动作、查证无待查记录  |
| 请求失败提示与重试相关                       | Hub 传输或依赖故障                  | 小程序侧原因码见 `src/platform/hub/failure.ts`；Hub 侧诊断入口由 Hub 仓的 catalog 模块文档维护（与本变更同步） |
| 候选为空、榜单加载不出                       | Hub 侧                              | 小程序只消费结果；候选与诊断接口（例如 503 的候选原因）按 Hub 仓的 catalog 模块文档定位                        |

## 验收入口

- `node --test tests/`：全部用例
- `pnpm typecheck`、`pnpm lint`、`pnpm spec`、`pnpm rulesync:check`
- 真机复验须使用包含本次修改的构建；构建成功与替身测试都不替代宿主回执证据
