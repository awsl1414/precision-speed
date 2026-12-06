# Tasks

## 1. 四态回执保留错误码

- [x] 1.1 `src/platform/wechat/host-call.ts`：`HostReply` 的 `failed` 分支增加可选 `errCode: number`。`callHost` 从 `fail` 回执取 `errCode`，仅当其为有限数字时写入，否则省略。验证：新增用例覆盖「有 errCode」「无 errCode」「errCode 非数字」「errCode 为 NaN/Infinity」四种回执。
  - 实现：`failureErrCode` 按未知值读取（`WifiError` 声明 `errCode` 必填，`GeneralCallbackResult` 只声明 `errMsg`，宿主仍可能附加），`Number.isFinite` 为真才写入，缺失时连字段都不出现。
  - 用例：`tests/network-info/host-call.test.ts`（5 项）——有限数字原样保留（含 0、负数）、缺失时 `'errCode' in reply === false`、字符串/null/undefined/对象/boolean/NaN/±Infinity 一律省略、同步抛错不带码、成功与 `unsupported`/`empty` 不受影响。
  - 证据：`node --test tests/network-info/host-call.test.ts` → `ℹ tests 5 / ℹ pass 5 / ℹ fail 0`。
- [x] 1.2 `HostFailure` 类型随 `HostReply` 自动带上 `errCode`；检查所有 `reportHostFailure` 调用点仍能编译。
  - `HostFailure = Exclude<HostReply<unknown>, { status: 'ok' }>` 自动继承可选 `errCode`；`src` 内调用点只有 `src/platform/wechat/network.ts`，`pnpm typecheck` 通过。

## 2. 诊断输出带错误码

- [x] 2.1 `src/platform/wechat/network-diagnostics.ts`：`failed` 分支输出 `[network] <operation> failed errCode=<n>: <errMsg>`，无 `errCode` 时退回 `[network] <operation> failed: <errMsg>`。`empty` 与 `unsupported` 分支输出保持不变。验证：用例断言两种格式各自的完整输出串，且开关关闭时零输出。
  - 实现：`errCode=` 段与 `: <errMsg>` 段各自独立拼接；`errMsg` 为空时不留悬空冒号（`[network] startWifi failed errCode=12000`）。
  - 用例：`tests/network-info/network-diagnostics.test.ts`（4 项）编译同一源码并按构建期取值加载产物（`withoutPrecisionEnv` + `envFile: false` + 显式 `define`），断言带码/不带码/空 `errMsg` 的完整串、`empty`/`unsupported` 串不变、开关为 `''` 时零输出且产物不含 `[network]` 字面量、纯 Node 加载源码时开关为关。
  - 证据：`node --test tests/network-info/network-diagnostics.test.ts` → `ℹ tests 4 / ℹ pass 4 / ℹ fail 0`。

## 3. Wi-Fi 信号判据对齐文档

- [x] 3.1 `src/platform/wechat/network.ts` 的 `readWifiSignal`：按官方 `WifiInfo` 契约复核——Android `0 ≤ value ≤ 100` 原样为百分比，iOS `0 < value ≤ 1` 乘 100，其余判不可读。验证：用例覆盖 Android 0 / 1 / 55 / 100 / 负数 / 100.1、iOS 0 / 0.005 / 0.5 / 1 / 1.5 / 负数。
  - 复核结论：既有实现已符合契约（`WifiInfo.signalStrength` 官方文案「安卓取值 0 ～ 100，iOS 取值 0 ～ 1」），本次不改判据，只补穷举用例锁住边界；Android 侧 `NaN`/`Infinity` 一并覆盖，`devtools` 平台判不可读。
  - 用例：`tests/network-info/wechat-network.test.ts`「Wi-Fi 强度按平台契约判读……」14 个取值逐条断言。
- [x] 3.2 在 `startWifi` 之前补注释说明依赖链：未初始化时 `getConnectedWifi` 返回 `errCode: 12000`，`startWifi` 失败必须整条判失败。
  - 注释落在 `readWifiSignal` 调用 `startWifi` 之前，写明 12000（not init）与 12005 在 `errMsg` 上不可区分、`startWifi` 不是可选预热步骤。
- [x] 3.3 复核 `startWifi` 失败分支仍上报 `startWifi` 而非 `getConnectedWifi`，并有用例锁定两者不混用。
  - 用例：`tests/network-info/wechat-network.test.ts`「Wi-Fi 失败按能力归属……」——`startWifi` 回 `errCode: 12005` 时上报 `startWifi` 且 `getConnectedWifi` 通过 `assert.fail` 保证不被调用；`getConnectedWifi` 的 12000 / 12006 / 12010 逐条上报为 `getConnectedWifi` 并带各自 `errCode`。

## 4. 局域网 IP 回执全字段

- [x] 4.1 `readLocalIpSample`：成功但 `localip` 为空或非字符串时判 `empty`；失败保留 `errCode` 与 `errMsg`。验证：用例覆盖 available / empty / failed+errCode / unsupported。
  - 实现：适配层新增内部回执 `LocalIpSample`（`failed` 带可选 `errCode`）与 `localIpReading` 映射，页面形态 `LocalIpReading.failed` 仍只有 `errMsg`（页面不消费错误码，`src/features/` 未改动）。
  - 用例：`tests/network-info/wechat-network.test.ts`「局域网失败回执的错误码只进诊断……」（诊断保留 12010、页面形态无 `errCode` 键、空 `errMsg` 时仍保留错误码）、「局域网成功回执没有可用地址时判 empty……」（非字符串 `192`、全空白、缺字段三种回执判 `empty` 并重试一次）；`available` 与 `unsupported` 由既有「局域网回执区分接口缺失、调用 fail 与空串……」与「缺失原生接口时字段降级……」覆盖。

## 5. 文档

- [x] 5.1 更新 `openspec/changes/repair-network-fields/specs/network-information/spec.md`（本变更内）。
  - 复核结论：规格增量已写明「errCode 是有限数字才记录」「诊断输出有错误码时一并输出」「依赖顺序不可省略」「Wi-Fi 强度按平台契约换算」，实现逐条对齐，本次无需改动规格文本。
- [x] 5.2 核对 `docs/product/precision-speed.md`「当前网络信息」章节：四态文案不变，无需改；若诊断格式写进 `docs/troubleshooting.md`，与实现逐字对齐。
  - `docs/product/precision-speed.md` 不含诊断格式引用（`grep -n "errMsg\|errCode\|NETWORK_DIAGNOSTICS"` 无命中），四态文案未变；该文件属协调方维护范围，本工位未改。
  - `docs/troubleshooting.md` 已按实现逐字对齐：开关表的输出前缀改为 `[network] <能力> <状态>[ errCode=<码>][: <宿主 errMsg>]`，局域网 IP 与信号强度两行的排查入口同步。
- [x] 5.3 在 `src/platform/wechat/README.md` 记录 `errCode` 的取值来源与常见码位（12000/12005/12006/12010），供后续排查。
  - `src/platform/wechat/README.md` 在本基线不存在；按工位约定改在 `docs/troubleshooting.md` 新增「宿主回执错误码」一节：取值来源（`WifiError` 声明 vs `GeneralCallbackResult` + 宿主附加）、有限数字才保留的规则、12000 / 12001 / 12005 / 12006 / 12010 / 12011 码表，以及重试后只保留第二次回执错误码的说明。

## 验证记录

| 命令                                                         | 结果                                                                                                   |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `node --test tests/`                                         | `ℹ tests 675`、`ℹ pass 630`、`ℹ fail 0`、`ℹ skipped 45`（基线 662 / 617 / 45 / 0，新增 13 项）         |
| `node --test tests/network-info/host-call.test.ts`           | `tests 5`、`pass 5`、`fail 0`                                                                          |
| `node --test tests/network-info/network-diagnostics.test.ts` | `tests 4`、`pass 4`、`fail 0`                                                                          |
| `node --test tests/network-info/wechat-network.test.ts`      | `tests 16`、`pass 16`、`fail 0`                                                                        |
| `pnpm typecheck`                                             | 无输出、退出码 0                                                                                       |
| `pnpm lint`                                                  | `✖ 10 problems (0 errors, 10 warnings)`，10 条均为既有 `ts/no-use-before-define`，本工位改动文件无告警 |

## 未覆盖与交接

- 真机仍未复验：本工位没有目标机型（Xiaomi 2211133C / Android 16 / 微信 8.0.80 / 基础库 3.13.2），下一次真机验证才能读到 `errCode`，据此判断「读取失败」是 12005 / 12006 / 12010 还是其它。
- 信号强度与局域网 IP 是否同一原因仍未定论：本工位只保证两条路径各自输出带 `errCode` 的回执，不做合并假设。
- 局域网 IP 重试会丢弃首轮错误码（已知缺口，已写进代码注释与本变更报告）：两次都失败时只保留第二次回执。
- `src/features/network-info/README.md` 的「局域网 IP 读不到怎么定位」表仍写 `failed: <errMsg>`，未含 `errCode=`；该路径不在本工位可写范围，需协调方或后续工位同步一行。
