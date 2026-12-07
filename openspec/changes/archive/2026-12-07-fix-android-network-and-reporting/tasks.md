# Tasks

## 1. 上报失败必须可见

- [x] 1.1 `src/platform/hub/index.ts` 的 `confirmGuest()`：`boolean` 改为分类结果 `{ ok: true } | { ok: false, reason: 'no-community' | 'unavailable' | 'already-set' }`。每个分支都有用例（`tests/hub-session/session.test.ts`、`tests/result-reporting/reporting-failure.test.ts`）。
- [x] 1.2 `src/platform/wechat/reporting-port.ts` 的 `readAuthorization()` 记录失败原因，出口为 `lastReportingFailure()`。分类覆盖授权阶段（`no-community` / `unavailable` / `signed-out` / `credential-expired` / `scope-mismatch` / `guest-pending`）与出站阶段（`network`）。用例：`tests/result-reporting/reporting-failure.test.ts`（7 条）。
- [x] 1.3 `SpeedTestResultFeedback` 增加 `reportingFailure?: ReportingFailureKind`；`createV1HomeView` 新增 `readReportingFailure` 选项，由 `src/platform/speed-test/home-v1.ts` 从上报端口注入，只在没有保存回执时下发。用例：`tests/speed-test-home/v1-view-feedback.test.ts`。
- [x] 1.4 `src/pages/index/index.vue` 的 `REPORTING_FAILURE_NOTES` 按原因分类给文案（未登录 / 凭证过期 / 出口不可用 / 网络失败 / 作用域不符 / 游客凭证签发中 / 未开启远端保存），无分类时退回原来的 `PUBLIC_SCORE_NEEDS_SAVE`。
- [x] 1.5 用例断言不同原因给出不同文案与不同结论（`reporting-failure.test.ts`、`v1-view-feedback.test.ts`）。

## 2. 拆掉时序性门禁（用户裁定：一切从简）

- [x] 2.1 `confirmGuest()` 的判定从 7 项缩到 3 项，删除 `transitioning`、`pending`、`active.size`、`expected !== snapshot`：

  ```ts
  if (!community) {
    return { ok: false, reason: 'no-community' }
  }
  if (!available) {
    return { ok: false, reason: 'unavailable' }
  }
  if (snapshot.kind !== 'unavailable') {
    return { ok: false, reason: 'already-set' }
  }
  ```

- [x] 2.2 `expected` 参数一并删除（`HubSessionClient.confirmGuest: () => GuestConfirmation`）。
- [x] 2.3 `src/platform/wechat/hub-trusted.ts` 的两处调用同步更新：`confirmGuestRead()` 取 `.ok`，`confirmGuestRound()` 返回完整结果。
- [x] 2.4 用例：有在途请求、登录确认在途两种情况都成功（`tests/hub-session/session.test.ts` 新增 3 条）；`!community` 与 `!available` 仍拒绝并给出原因。
- [x] 2.5 `transitioning` 竞态分析写进代码注释与 `docs/troubleshooting.md`：`transition` 同步完成，JS 单线程下确认不会被别的转换插入；**唯一例外**是从 `onChange`/`onTermination` 回调里重入 `confirmGuest()`，那会当场改写快照。仓库里没有这种订阅方，用例把该不变量写成断言（`B2 同形 GET 终止回调…`）。
- [x] 2.6 记录删除 `pending` 的代价：游客确认会清掉待确认的换号会话，用户需重新登录；`transition` 的既有语义如此，本轮不加分支规避。

## 3. 诊断在开发构建中默认可见

- [x] 3.1 `src/platform/wechat/network-diagnostics.ts`：默认值改为 `import.meta.env.DEV`（开发构建开、正式构建关）；显式 `=1` / `=0` 覆盖。
  - 选 `DEV` 而非 `MODE !== 'production'`：后者把任何自定义 mode 都算成开发构建，会让 `[network]` 混进非正式包。`wv dev` 设 `NODE_ENV=development`、`wv build` 设 `production`，`DEV` 正好对应。
- [x] 3.2 用例：开发构建零配置有输出、正式构建零配置无输出、显式 0/1 双向覆盖（`tests/network-info/network-diagnostics.test.ts`，6 条）。
- [x] 3.3 编译产物断言：`pnpm build` 后 `grep -ro "\[network\]" dist/ | wc -l` → `0`。用例里同样断言 `code.includes('[network]') === false`。
- [x] 3.4 记录一个实测陷阱：`weapp-vite` 把 `import.meta.env` 整体替换成运行时对象，`typeof import.meta.env` 那半句不会被摇掉；只有三元两支都能算成字面 `false` 时整段才会被移除。第一版条件里单独加了 `typeof import.meta.env !== 'undefined' &&`，正式产物里留下 1 处 `[network]`，已改正并写进注释与排障文档。

## 4. 补权限请求

- [x] 4.1 新增 `src/platform/wechat/wifi-permission.ts`：`ensureWifiLocationPermission()` 用 `getSetting` → `authorize` 给出 `granted` / `denied` / `unknown`。已明确拒绝时不再调 `authorize`。
- [x] 4.2 `readWifiSignal` 在 `startWifi` 之前调用它；`denied` 时不发起读取，直接返回 `{ status: 'unavailable', reason: 'permission-denied' }`。用例断言此时不调用 `startWifi`。
- [x] 4.3 错误码映射：`12006` → `location-off`，`12005` → `wifi-off`，`12010` → `incomplete`；`12000` 等没有可执行下一步的码不给分类。
- [x] 4.4 `NetworkSummary` 增加 `signalReason?: 'permission-denied' | 'location-off' | 'wifi-off' | 'incomplete'`；`formatSignalField` 给短标签，`formatSignalFailureHint` 给可执行提示，详情页 `notice` 使用它。
- [x] 4.5 用例：每个错误码映射到不同提示、权限被拒时不调用 `startWifi`（`tests/network-info/wifi-permission.test.ts` 7 条 + `wechat-network.test.ts` 的码位分类）。
- [x] 4.6 `src/app.vue` 的 `defineAppJson` 补 `permission['scope.userLocation']`：没有这份声明 `wx.authorize` 会被直接拒绝且不弹窗。未声明 `requiredPrivateInfos`（本项目不调 `wx.getLocation`）。

## 5. 局域网 IP 回归排查

- [x] 5.1 失败码结论：代码侧已保留 `errCode`（`3a77a12`），本轮**没有**再改局域网地址的读取逻辑；本地正式产物里 `[network]` 与诊断都在构建期被移除，因此 1.0.5 真机上不可能看到 `errCode`。见报告的「为什么 1.0.5 会失败」。
- [x] 5.2 开发构建现在零配置即可看到 `errCode`，不再依赖构建期开关。
- [x] 5.3 失败码 12000（未 init）不需要额外初始化步骤：`getLocalIPAddress` 不依赖 `startWifi`，它自己的初始化由基础库负责；本端已有的「同一接口最多重试一次」保持不变。

## 6. 文档

- [x] 6.1 `docs/product/precision-speed.md`「当前网络信息」：补权限说明与信号失败原因分类。
- [x] 6.2 `docs/troubleshooting.md`：诊断默认值（含体验版说明）、权限前置、上报失败原因分类表、`confirmGuest` 的重入不变量。
- [x] 6.3 `openspec/changes/fix-android-network-and-reporting/specs/` 与本变更一致：体验版场景改为「需显式 `=1` 构建」，与「正式产物静态无诊断」对齐。
- [x] 6.4 `src/features/network-info/README.md`：权限前置表、`SignalReading` 原因分类、诊断默认值与开关形状约束。

## 7. 自检

- [x] 7.1 `node --test tests/` → `ℹ tests 726 / pass 681 / fail 0 / skipped 45`（基线 704 / 659 / 0 / 45，新增 22 条用例）。
- [x] 7.2 `pnpm typecheck` → 通过，无输出。
- [x] 7.3 `pnpm lint` → `0 error / 10 warning`（与基线相同的 10 条 `ts/no-use-before-define`）。
- [x] 7.4 `pnpm spec` → `Totals: 21 passed, 0 failed (21 items)`。
- [x] 7.5 `pnpm build` → 成功；`grep -ro "\[network\]" dist/ | wc -l` → `0`；`grep -rl "errCode=" dist/` 只剩 `dist/weapp-vendors/wevu-runtime.js`（wevu 自身文案，基线同样存在）。
- [x] 7.6 开发构建复验：`pnpm dev` 后 `dist/common.js` 含 `[network]`，且注入的 env 为 `{"MODE":"development","DEV":true}`。
