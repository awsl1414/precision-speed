# Tasks

## 1. 契约拆分

- [x] 1.1 `contracts.ts` 新增 `ReportingBinding`（身份 + 政策窗，无凭证）与 `ReportingCredential`
      （`scope` + `credentialExpiresAtMs`），删除 `ReportingAuthorization`。
- [x] 1.2 `ReportingPorts` 用 `readBinding()` + `resolveCredential(binding, deadlineMs)` 取代 `readAuthorization()`；
      `readSaveRegistration` / `startMeasurement` / `resolveApprovedMethod` 改收绑定。
- [x] 1.3 `SaveOperation` 改为 `{ binding, roundId, deadlineMs, authorizeSend(credential) }`；
      `ReportingStatus.confirmed` 携带 `binding`。
- [x] 1.4 `ReportingFailureKind` 删除 `guest-pending`，新增 `guest-credential`。

## 2. 成绩核心

- [x] 2.1 `original-round.ts` 起测只 `captureBinding(ports)`；`recheck()` 只比身份绑定。
- [x] 2.2 `request()` 把本轮窗口截止交给端口，`authorizeSend(credential)` 在同一同步段核对身份与凭证有效期。
- [x] 2.3 `sending` 状态在凭证到期时放弃（新增 `sendEnd`）：拆分后 `recheck()` 不再覆盖凭证过期，
      不补这一条会让在途保存永远停在「发送中」。

## 3. 微信端口

- [x] 3.1 `readBinding()`：`unavailable` 时按组合方决定确认游客轮，返回成员或游客绑定；不含凭证。
- [x] 3.2 `resolveCredential()`：成员现取会话凭据；游客缺令牌时 `awaitGuestToken(deadlineMs)` 等签发。
- [x] 3.3 等待上限 `min(deadlineMs - now, HUB_REQUEST_TIMEOUT_MS)`；定时器经可注入的 `schedule`，
      宿主默认 `setTimeout`，测试注入可控实现。
- [x] 3.4 `dispatch()` 先解析凭证、再 `authorizeSend(credential)`、随后同一同步段出站。
- [x] 3.5 签发失败 / 限流 / 超时按 `guest-credential` 记录；`guestBlocked` 与 `guestRetryAtMs` 语义不变。

## 4. 组合层与页面

- [x] 4.1 `home-v1.ts` 用 `readBinding` / `resolveCredential` 接线；`confirmed` 的溯源取 `status.binding`。
- [x] 4.2 提交结束后重算结果区反馈，让提交阶段才确定的原因显示出来。
- [x] 4.3 `pages/index/index.vue` 删除 `guest-pending` 文案，改为「游客凭证没能签发」。

## 5. 验证

- [x] 5.1 `reporting-port-guest.test.ts`：G01 冷启动首轮提交时签发并上报、G02 401 重签、
      G03 404 判 `guest-credential`、G04 429 退避、G05 退出后按游客上报、G06 成员回归、
      G07 签发 2 秒 / 测速 10 秒首轮上报成功、G08 签发不回执时等待有上限且起测不被阻塞、
      G09 端口重建后首轮仍上报成功。
- [x] 5.2 `reporting-failure.test.ts`：`guest-credential` 分类与「预热/签发中不再产生失败」。
- [x] 5.3 `original-round.test.ts`：凭证晚到不再作废本轮（旧「late 不回填」用例改写），
      凭证替换由失效广播作废，出站复核按身份。
- [x] 5.4 `reporting-port.test.ts` / `reporting-contract.test.ts` / `reporting-dispatch.test.ts` /
      `v1-home.test.ts` 夹具改为绑定 + 凭证两件。
- [x] 5.5 `pnpm typecheck`、`node --test tests/`（729 项，684 pass / 45 skipped / 0 fail）、
      `pnpm lint`、`pnpm spec`。

## 6. 文档

- [x] 6.1 `docs/troubleshooting.md`：`guest-pending` 行改为 `guest-credential`，并说明提交阶段等签发的上限。
- [x] 6.2 `src/features/result-reporting/README.md`：接线顺序改为「起测捕获绑定 / 提交解析凭证」。

## 7. 残留

- [ ] 7.1 真机复验：新用户首次测速后 Hub 实际落一行游客成绩；签发 404 时文案显示「游客凭证没能签发」。
- [ ] 7.2 签发耗时接近上限（例如 25 秒）时的真机表现未验证：本轮会在窗口内等待，
      用户看到的是结果区的在途状态，需要确认这段时间的界面反馈是否可接受。
