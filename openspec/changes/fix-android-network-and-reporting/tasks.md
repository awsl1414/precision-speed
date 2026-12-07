# Tasks

## 1. 上报失败必须可见

- [ ] 1.1 `src/platform/hub/index.ts` 的 `confirmGuest()`：返回 `boolean` 改为返回分类结果 `{ ok: true } | { ok: false, reason: 'no-community' | 'unavailable' | 'already-set' }`。验证：每个分支有用例。
- [ ] 1.2 `src/platform/wechat/reporting-port.ts` 的 `readAuthorization()`：记录 `confirmGuestRound` 的失败原因，供上层读取。新增 `lastAuthorizationFailure()` 或等价出口。
- [ ] 1.3 成绩核心拒绝出站时，把原因传到结果区。`SpeedTestResultFeedback` 增加 `reportingFailure?: ReportingFailureKind`。
- [ ] 1.4 `src/pages/index/index.vue` 的 `PUBLIC_SCORE_NEEDS_SAVE` 按原因分类给文案：未登录 / 凭证过期 / 出口不可用 / 网络失败。
- [ ] 1.5 用例：模拟 `confirmGuest` 每个拒绝分支，断言结果区文案不同。

## 2. 拆掉时序性门禁（用户裁定：一切从简）

- [ ] 2.1 `confirmGuest()` 的判定条件从 7 项缩减到 3 项：
  ```ts
  if (!community || !available || snapshot.kind !== 'unavailable') return false
  ```
  删除 `transitioning`、`pending`、`active.size`、`expected !== snapshot` 四项。
- [ ] 2.2 `confirmGuest(expected)` 的 `expected` 参数一并删除（调用方刚读过快照，二次引用校验没有价值）。
- [ ] 2.3 同步更新 `src/platform/wechat/hub-trusted.ts:831` 的 `confirmGuestRound` 调用（不再传参）。
- [ ] 2.4 用例：有在途请求、登录确认在途、状态切换中三种情况都成功；`!community` 与 `!available` 仍拒绝。

## 3. 诊断在开发构建中默认可见

- [ ] 3.1 `src/platform/wechat/network-diagnostics.ts`：默认值从「恒关」改为「开发构建开、正式构建关」。
  - 判定依据：`import.meta.env.DEV` 或 `import.meta.env.MODE !== 'production'`。
  - 显式设置 `VITE_PRECISION_SPEED_NETWORK_DIAGNOSTICS=0` 仍可关闭。
  - 显式设置 `=1` 在正式版也打开（保留给排障）。
- [ ] 3.2 用例：开发构建零配置时有输出；正式构建零配置时无输出；显式 0/1 覆盖生效。
- [ ] 3.3 编译产物断言：`pnpm build`（production）后产物不含 `[network]` 字面量。

## 4. 补权限请求

- [ ] 4.1 新增 `src/platform/wechat/wifi-permission.ts`：封装「确认/请求定位权限」的宿主调用（`wx.getSetting` / `wx.authorize` / `wx.openSetting`）。
- [ ] 4.2 `readWifiSignal` 在 `startWifi` 之前调用它。权限被拒时不发起读取，直接给出 `permission-denied` 结论。
- [ ] 4.3 错误码映射：`12006`（GPS 未开）→ 提示开启定位；`12005`（Wi-Fi 未开）→ 提示开启 Wi-Fi；`12010` → 提示刷新重试。
- [ ] 4.4 页面侧：`LocalIpField` 之外新增 `signalReason?: 'permission-denied' | 'location-off' | 'wifi-off' | 'incomplete'`，用于给可操作提示。
- [ ] 4.5 用例：每个错误码映射到不同提示；权限被拒时不调用 `startWifi`。

## 5. 局域网 IP 回归排查

- [ ] 5.1 核实 `getLocalIPAddress` 在当前基础库下的失败码。若为「接口不可用」，说明 1.0.5 的产物不含 `3a77a12`。
- [ ] 5.2 用第 3 节的默认诊断，让真机能直接看到 `errCode`，不再依赖构建期开关。
- [ ] 5.3 若失败码是 12000（未 init）等可修复原因，补对应的初始化步骤。

## 6. 文档

- [ ] 6.1 `docs/product/precision-speed.md`「当前网络信息」：补权限说明与失败原因分类。
- [ ] 6.2 `docs/troubleshooting.md`：诊断默认可见的说明；上报失败原因分类的排查路径。
- [ ] 6.3 `openspec/changes/fix-android-network-and-reporting/specs/` 与本变更一致。

## 7. 自检

- [ ] 7.1 `node --test tests/`（基线 704 / 659 pass / 45 skipped / 0 fail）
- [ ] 7.2 `pnpm typecheck`
- [ ] 7.3 `pnpm lint`（基线 0 error / 10 warning）
- [ ] 7.4 `pnpm spec`
- [ ] 7.5 `pnpm build` 并确认正式产物无诊断输出
