# Tasks

## 1. 四态回执保留错误码

- [ ] 1.1 `src/platform/wechat/host-call.ts`：`HostReply` 的 `failed` 分支增加可选 `errCode: number`。`callHost` 从 `fail` 回执取 `errCode`，仅当其为有限数字时写入，否则省略。验证：新增用例覆盖「有 errCode」「无 errCode」「errCode 非数字」「errCode 为 NaN/Infinity」四种回执。
- [ ] 1.2 `HostFailure` 类型随 `HostReply` 自动带上 `errCode`；检查所有 `reportHostFailure` 调用点仍能编译。

## 2. 诊断输出带错误码

- [ ] 2.1 `src/platform/wechat/network-diagnostics.ts`：`failed` 分支输出 `[network] <operation> failed errCode=<n>: <errMsg>`，无 `errCode` 时退回 `[network] <operation> failed: <errMsg>`。`empty` 与 `unsupported` 分支输出保持不变。验证：用例断言两种格式各自的完整输出串，且开关关闭时零输出。

## 3. Wi-Fi 信号判据对齐文档

- [ ] 3.1 `src/platform/wechat/network.ts` 的 `readWifiSignal`：按官方 `WifiInfo` 契约复核——Android `0 ≤ value ≤ 100` 原样为百分比，iOS `0 < value ≤ 1` 乘 100，其余判不可读。验证：用例覆盖 Android 0 / 1 / 55 / 100 / 负数 / 100.1、iOS 0 / 0.005 / 0.5 / 1 / 1.5 / 负数。
- [ ] 3.2 在 `startWifi` 之前补注释说明依赖链：未初始化时 `getConnectedWifi` 返回 `errCode: 12000`，`startWifi` 失败必须整条判失败。
- [ ] 3.3 复核 `startWifi` 失败分支仍上报 `startWifi` 而非 `getConnectedWifi`，并有用例锁定两者不混用。

## 4. 局域网 IP 回执全字段

- [ ] 4.1 `readLocalIpSample`：成功但 `localip` 为空或非字符串时判 `empty`；失败保留 `errCode` 与 `errMsg`。验证：用例覆盖 available / empty / failed+errCode / unsupported。

## 5. 文档

- [ ] 5.1 更新 `openspec/changes/repair-network-fields/specs/network-information/spec.md`（本变更内）。
- [ ] 5.2 核对 `docs/product/precision-speed.md`「当前网络信息」章节：四态文案不变，无需改；若诊断格式写进 `docs/troubleshooting.md`，与实现逐字对齐。
- [ ] 5.3 在 `src/platform/wechat/README.md` 记录 `errCode` 的取值来源与常见码位（12000/12005/12006/12010），供后续排查。
