# 取证与判据修复报告（repair-network-fields）

基线 `52cf866`。本工位只改宿主适配层与对应测试、文档，未动 `src/features/`、`src/pages/`、`src/components/`、结算与测速逻辑。

## 一、这次改了什么

| 文件                                              | 改动                                                                                                               |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `src/platform/wechat/host-call.ts`                | `HostReply.failed` 增加可选 `errCode`；`failureErrCode` 按未知值读取，仅有限数字保留；`HostFailure` 自动继承       |
| `src/platform/wechat/network-diagnostics.ts`      | `failed` 输出加 `errCode=<n>` 段，其余分支格式不变                                                                 |
| `src/platform/wechat/network.ts`                  | 局域网回执内部形态保留 `errCode`（`LocalIpSample` + `localIpReading`）；`startWifi` 依赖链注释；Wi-Fi 判据复核未改 |
| `tests/network-info/host-call.test.ts`            | 新增 5 项：错误码保留与省略规则                                                                                    |
| `tests/network-info/network-diagnostics.test.ts`  | 新增 4 项：开关 1 / 非 1 / 纯 Node 三种加载方式下的输出                                                            |
| `tests/network-info/wechat-network.test.ts`       | 新增 4 项：Wi-Fi 平台契约穷举、失败能力归属、局域网 `errCode`、局域网空值                                          |
| `docs/troubleshooting.md`                         | 诊断格式行与排查入口对齐实现；新增「宿主回执错误码」一节（码表见下）                                               |
| `openspec/changes/repair-network-fields/tasks.md` | 勾选并补实际命令与输出                                                                                             |

## 二、下一次真机验证能读到什么

开 `VITE_PRECISION_SPEED_NETWORK_DIAGNOSTICS=1` 重新构建后，在真机调试或 vConsole 里会看到：

- 信号强度失败：`[network] startWifi failed errCode=<码>: <errMsg>` 或 `[network] getConnectedWifi failed errCode=<码>: <errMsg>`
- 局域网 IP 失败：`[network] getLocalIPAddress failed errCode=<码>: <errMsg>`
- 回执没有错误码时（`getLocalIPAddress` 的声明只有 `errMsg`）：`[network] getLocalIPAddress failed: <errMsg>`

`errCode=` 一定来自宿主：包装层只在有限数字时保留，缺失、字符串、`NaN`、`Infinity` 都不写。

## 三、待真机回答的问题（本工位不猜）

1. 局域网 IP 的「读取失败」是哪一类：12005（Wi-Fi 未开）/ 12006（GPS 未开）/ 12010（系统内部错误）/ 其它。目标机 Wi-Fi 已连接，因此 12005 与 12006 仍需看回执才能排除——安卓侧 `getLocalIPAddress` 也会受系统限制与时序影响。
2. 信号强度恒「暂不可用」是否与局域网 IP 同一原因。目前只能确定两条路径**各自独立**取证：`startWifi` / `getConnectedWifi` 与 `getLocalIPAddress` 是不同接口、不同码链。若诊断里 `startWifi` 成功而 `getConnectedWifi` 回 12000，则说明依赖链被改坏（本例不可能，顺序未动）；若回 12005/12006，则与局域网 IP 的失败可能同源；若回 12010（`can't gain current wifi` / `no wifi is connected`），则是宿主拿不到完整 `WifiInfo`，与 `readWifiSignal` 判据无关（该分支此时根本没拿到 `signalStrength`）。
3. 是否 `signalStrength` 拿到了但判据拒收：本工位判据与官方契约一致（Android 0–100 原样、iOS 0–1 乘 100），若回执成功却仍「暂不可用」，只可能是值越界或非有限数——当前实现没有为这种情况留诊断点，这是已知取证缺口（见第五节）。

## 四、重试是否掩盖首轮错误码（判断）

现状：`readLocalIp` 在 `failed` 或 `empty` 时重试一次，且**只上报最终那次回执**（`failures` 里没有首轮记录，既有用例「重试成功不是失败，不输出失败回执」锁定这一点）。

判断：

- **掩盖是事实**：首轮 `errCode` 与 `errMsg` 完全不进诊断，只看得到第二次的值。
- **但对当前目标无损失的最小选择**：诊断记录的存在意义是解释用户看到的「读取失败」。只有两次都失败才产生这个用户可见结论，此时上报第二次回执就能对应用户看到的结果；首轮失败、次轮成功的情况用户看到的是地址，不需要错误码。所以「两次都失败时该报哪一个码」的回答是：**报第二次**，因为它离用户看到的结果最近（页面刷新也只会再走一次同样的两连读）。
- **残留缺口**：若首轮 12000 而次轮 12010（例如刚启动后 `startWifi` 时序），首轮码丢失，逐条时序证据不完整。要补齐必须要么记录两条回执、要么调整重试策略，两者都会改动现有用例锁定的「重试成功不输出诊断」语义，超出本工位硬约束（不改四态语义、不改用户可见行为）范围，因此只记录、不实施。
- 另注：`design.md` 写「不对失败自动重试」，而局域网 IP 的这一次重试是 `e9c0143` 之前就存在的行为，本轮没有改动它；两者口径不一致属既有文档缺口，建议协调方在 design 或产品文档里裁定后统一。

## 五、已知缺口（交接）

1. **真机未复验**：本工位无目标机型，`errCode` 的具体取值需下一次真机验证回答。
2. **Wi-Fi 成功回执但判据拒收无诊断**：`readWifiSignal` 在 `reply.status === 'ok'` 之后遇到越界/非有限 `signalStrength` 时静默返回 `null`，页面显示「暂不可用」，但诊断里没有任何记录。若真机出现「`getConnectedWifi` 成功却仍暂不可用」，需要再加一条诊断点（例如记录原生值与平台），本轮未加，因为无法确认真机是否命中该分支，且新增输出格式需要同步 `docs/troubleshooting.md`。
3. **`src/features/network-info/README.md` 文档漂移**：其中「局域网 IP 读不到怎么定位」表仍写 `failed: <errMsg>`，未含 `errCode=`，且未提到 `getLocalIPAddress` 也可能带 `errCode`。该路径不在本工位可写范围，需协调方或后续工位同步一行。
4. **`openspec validate` 的 3 个失败项与本变更无关**：`spec/network-information`、`spec/precision-speed-hub-api` 的 Purpose 占位符警告，以及 `change/smooth-measurement` 的 MODIFIED 场景遗漏错误，均为基线既有；`change/repair-network-fields` 本身校验通过。

## 六、验证

| 命令                 | 结果                                                                       |
| -------------------- | -------------------------------------------------------------------------- |
| `node --test tests/` | `tests 675`、`pass 630`、`fail 0`、`skipped 45`（基线 662 / 617 / 45 / 0） |
| `pnpm typecheck`     | 通过（无输出，退出码 0）                                                   |
| `pnpm lint`          | `10 problems (0 errors, 10 warnings)`，与基线一致，改动文件无告警          |
| `pnpm spec`          | `change/repair-network-fields` ✓；其余 3 项为基线既有失败                  |

测试仍为 `node:test`，未引入 `vitest`；诊断相关用例通过 Vite 编译真实产物验证，关闭开关时产物里不含 `[network]` 字面量。
